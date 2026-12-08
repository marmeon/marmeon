import type { AuthUserId } from '@marmeon/auth';
import { ConsoleLogger } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, sql } from '@marmeon/database';
import { AesGcmEncrypter, generateKey } from '@marmeon/encryption';
import { setTimeout as pause } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migratedConnections, MYSQL_URL } from '../__fixtures__/databases.ts';
import { idOf, marked, world, type World } from '../test-helpers/social-accounts.ts';
import { SocialAccountStore } from './store.ts';

// Runs on MySQL: the variable MARMEON_TEST_MYSQL_URL of `pnpm test:mysql`; this mention selects the file for it.
// An unlink locks the row of its user by `user_id` and then needs the record of the (provider, provider_id) index for its delete; a read of
// the account that locked that index record first would deadlock with it. A read of an account that is not there must lock no gap either.
describe.runIf(MYSQL_URL !== undefined)('the locks of find() on mysql', () => {
  let connections: Connections;
  let close: () => Promise<void>;
  let w: World;
  let store: SocialAccountStore;

  beforeAll(async () => {
    ({ connections, close } = await migratedConnections('mysql'));
  });
  afterAll(() => close());
  beforeEach(async () => {
    await connections.get<any>().deleteFrom('social_accounts').execute();
    await connections.get<any>().deleteFrom('users').execute();
    w = world(connections);
    w.signInAs(await w.add({ id: 1 }));
    store = new SocialAccountStore(
      connections,
      new TestClock(),
      new AesGcmEncrypter(Buffer.from(generateKey().replace('base64:', ''), 'base64')),
      { registration: true, storeTokens: false },
    );
  });

  /**
   * Waits until `waiting` transactions of this database wait for a lock (a link reached the row an unlink holds, or the creates queued behind a writer); `data_lock_waits` is live
   * and server-wide, so it is joined to the locks of this database. Counts the work, caps at ten seconds.
   */
  const untilLockWait = async (waiting = 1) => {
    const deadline = Date.now() + 10_000;

    while (Date.now() < deadline) {
      const waits = await sql<{
        n: number | string;
      }>`select count(distinct w.requesting_engine_transaction_id) as n from performance_schema.data_lock_waits w
        join performance_schema.data_locks l on l.engine_lock_id = w.requesting_engine_lock_id where l.object_schema = database()`.execute(
        connections.infrastructure<any>(),
      );

      if (Number(waits.rows[0]?.n) >= waiting) return;
      await pause(20); // the poll waits for work to happen; it does not measure it
    }

    throw new Error(
      `Fewer than ${waiting} transactions of this database came into lock wait within ten seconds: the call did not reach the lock the other transaction holds.`,
    );
  };

  it('lets a link() of an account run while an unlink holds its row and waits for the index to delete: no deadlock', async () => {
    for (let round = 0; round < 5; round++) {
      expect((await store.create(1 as AuthUserId, marked('link', { id: 'gh-1' }, '1'))).ok).toBe(true);
      let locked!: () => void;
      const holding = new Promise<void>((resolve) => (locked = resolve));
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      // What `remove()` does (it reads whole rows: an index-only read of `id` would lock the index records and not the row): lock the user's rows by `user_id`, then delete the row, which needs the record of the (provider, provider_id) index.
      const unlink = connections.transaction(async () => {
        const rows = await connections
          .get<any>()
          .selectFrom('social_accounts')
          .selectAll()
          .where('user_id', '=', 1)
          .forUpdate()
          .execute();

        locked();
        await released;
        await connections.get<any>().deleteFrom('social_accounts').where('id', '=', rows[0]!.id).execute();
      });

      await holding;
      const linking = w.accounts.link(marked('link', { id: 'gh-1' }, '1'));

      try {
        await untilLockWait();
      } catch (error) {
        release();
        throw error;
      }

      release();
      const [removed, linked] = await Promise.allSettled([unlink, linking]);

      expect(removed.status, `round ${round}: ${String((removed as PromiseRejectedResult).reason)}`).toBe('fulfilled');
      expect(linked.status, `round ${round}: ${String((linked as PromiseRejectedResult).reason)}`).toBe('fulfilled');
      await connections.get<any>().deleteFrom('social_accounts').execute();
    }
  }, 30_000);

  it('answers ok to one and taken to the others of three parallel create() of one account, with no deadlock error', async () => {
    const mine = marked('link', { id: 'gh-3' }, '1');

    for (let round = 0; round < 5; round++) {
      const answers = await Promise.all([1, 2, 3].map(() => store.create(1 as AuthUserId, mine)));

      expect(
        answers.filter((answer) => answer.ok),
        `round ${round}`,
      ).toHaveLength(1);
      expect(
        answers.filter((answer) => !answer.ok).map((answer) => (answer as { error: { kind: string } }).error.kind),
        `round ${round}`,
      ).toEqual(['taken', 'taken']);
      await connections.get<any>().deleteFrom('social_accounts').execute();
    }
  });

  // The deadlock of two inserts of one key: a first transaction holds the key uncommitted, so both inserts queue for a share lock on its record; when it rolls back both are granted
  // the lock on the gap and then both want the exclusive one. InnoDB picks a victim; the create that lost runs again and finds the account taken.
  it('answers ok to one and taken to the other of two create() of an account whose first writer rolls back only after both are waiting: the deadlock victim runs again', async () => {
    const mine = marked('link', { id: 'gh-4' }, '1');

    class Abandon extends Error {}
    let written!: () => void;
    const holding = new Promise<void>((resolve) => (written = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const now = new Date();
    const writing = connections
      .transaction(async () => {
        await connections
          .get<any>()
          .insertInto('social_accounts')
          .values({ user_id: 1, provider: 'github', provider_id: 'gh-4', created_at: now, updated_at: now })
          .execute();
        written();
        await released;
        throw new Abandon();
      })
      .catch((error) => {
        if (!(error instanceof Abandon)) throw error;
      });

    await holding;
    const creating = Promise.all([store.create(1 as AuthUserId, mine), store.create(1 as AuthUserId, mine)]);

    try {
      await untilLockWait(2);
    } catch (error) {
      release();
      await Promise.allSettled([writing, creating]);
      throw error;
    }

    release();
    await writing;
    const answers = await creating;

    expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
    expect(answers.filter((answer) => !answer.ok).map((answer) => (answer as { error: { kind: string } }).error.kind)).toEqual([
      'taken',
    ]);
  }, 30_000);

  // The sign-in that registers a user opens its own transaction: two first sign-ins of one provider account queue behind a writer of the key, and when it rolls back both want the
  // exclusive lock. That transaction runs the app's `SocialUserProvider.create()` (and the listeners of `Registered`), so it runs once: the victim's deadlock reaches the caller.
  it('runs the registration of each of two first sign-ins of one provider account once, whose first writer rolls back only after both are waiting: the deadlock reaches the loser', async () => {
    class Abandon extends Error {}
    let written!: () => void;
    const holding = new Promise<void>((resolve) => (written = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const now = new Date();
    const writing = connections
      .transaction(async () => {
        await connections
          .get<any>()
          .insertInto('social_accounts')
          .values({ user_id: 1, provider: 'github', provider_id: 'gh-5', created_at: now, updated_at: now })
          .execute();
        written();
        await released;
        throw new Abandon();
      })
      .catch((error) => {
        if (!(error instanceof Abandon)) throw error;
      });

    await holding;
    const visitor = world(connections); // nobody is signed in there
    const signingIn = [
      visitor.accounts.signIn(marked('sign-in', { id: 'gh-5', email: 'first@example.com' })),
      visitor.accounts.signIn(marked('sign-in', { id: 'gh-5', email: 'second@example.com' })),
    ];
    // Handled from the start: the loser rejects as soon as the writer rolls back, possibly before `await writing` resumes.
    const outcomes = Promise.allSettled(signingIn);

    try {
      await untilLockWait(2);
    } catch (error) {
      release();
      await Promise.allSettled([writing, outcomes]);
      throw error;
    }

    release();
    await writing;
    const settled = await outcomes;

    // A rerun would call the provider's `create()` a third time.
    expect(visitor.state.createCalls).toBe(2);
    const answers = settled.filter((outcome) => outcome.status === 'fulfilled').map((outcome) => outcome.value);
    const failures = settled
      .filter((outcome) => outcome.status === 'rejected')
      .map((outcome) => outcome.reason as { errno?: number });

    expect(answers.map((answer) => answer.ok && answer.value.kind)).toEqual(['signed-in']);
    expect(
      failures.map((reason) => reason.errno),
      String(failures[0]),
    ).toEqual([1213]);
    expect(
      await connections.get<any>().selectFrom('social_accounts').select('id').where('provider_id', '=', 'gh-5').execute(),
    ).toHaveLength(1);
    // The loser's new user went with its rolled-back transaction: the table holds the baseline user and the winner's, and the account belongs to the winner.
    const winner = answers[0] as { value: { kind: 'signed-in'; user: Parameters<typeof idOf>[0] } };
    const ids = (await connections.get<any>().selectFrom('users').select('id').execute())
      .map((row: { id: number | string }) => Number(row.id))
      .sort((x: number, y: number) => x - y);

    expect(ids).toEqual([1, idOf(winner.value.user)].sort((x, y) => x - y));
    expect(
      (
        await connections
          .get<any>()
          .selectFrom('social_accounts')
          .select('user_id')
          .where('provider_id', '=', 'gh-5')
          .executeTakeFirstOrThrow()
      ).user_id,
    ).toBe(idOf(winner.value.user));
  }, 30_000);

  it('locks no gap of the index for an account that is not there: a second connection inserts it while the first transaction is open', async () => {
    const options = connections.options();
    const second = new Connections({
      connections: { default: { ...options, poolMax: 1 } as never },
      root: '/',
      logger: Object.assign(new ConsoleLogger(), { debug() {}, info() {} }),
    });

    try {
      await connections.transaction(
        async () => {
          await connections.get<any>().selectFrom('social_accounts').select('id').execute(); // fixes the snapshot
          expect(await store.find('github', 'gh-9')).toBeUndefined();
          const now = new Date();

          // One transaction pins one connection, so the timeout is the one of the insert: a lock held by the first transaction ends it with errno 1205 after a second.
          await second.transaction(async () => {
            await sql`set session innodb_lock_wait_timeout = 1`.execute(second.get<any>());
            await second
              .get<any>()
              .insertInto('social_accounts')
              .values({ user_id: 1, provider: 'github', provider_id: 'gh-9', created_at: now, updated_at: now })
              .execute();
          });
        },
        { isolationLevel: 'repeatable read' },
      );
      expect(
        await connections.get<any>().selectFrom('social_accounts').select('id').where('provider_id', '=', 'gh-9').execute(),
      ).toHaveLength(1);
    } finally {
      await second.destroy();
    }
  });
});
