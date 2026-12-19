import type { AuthUserId } from '@marmeon/auth';
import { ConsoleLogger } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, sql } from '@marmeon/database';
import { AesGcmEncrypter, generateKey } from '@marmeon/encryption';
import { setTimeout as pause } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migratedConnections, MYSQL_URL } from '../__fixtures__/databases.ts';
import { idOf, marked, world, type World } from '../test-helpers/social-accounts.ts';
import { removeLinkById, SocialAccountStore } from './store.ts';

/**
 * Waits until `waiting` transactions of this database wait for a lock (a link reached the row an unlink holds, or the creates queued behind a writer); `data_lock_waits` is live
 * and server-wide, so it is joined to the locks of this database. Counts the work, caps at ten seconds.
 */
const untilLockWait = async (connections: Connections, waiting = 1) => {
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
        await untilLockWait(connections);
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
      await untilLockWait(connections, 2);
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
      await untilLockWait(connections, 2);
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

// A locking read of a user's rows takes the same locks in the same order whatever plan MySQL compiles it to: the index entries of (user_id, provider) first, then the rows. Two
// removals that compiled on either side of a statistics update must not take them in opposite order. The statistics are set by hand to make that happen, and the locks the
// first removal holds while it waits show which way its statement went.
describe.runIf(MYSQL_URL !== undefined)('the locks of remove() on mysql', () => {
  const UP = 'social_accounts_user_id_provider_unique';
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

  const raw = () => connections.infrastructure<any>();
  const plan = async (query: string) => {
    const result = await sql<Record<string, string>>`${sql.raw(`explain format=tree ${query}`)}`.execute(raw());

    return Object.values(result.rows[0] ?? {}).join('\n');
  };
  // The transactions of this database that wait for a lock now.
  const waiters = async () =>
    (
      await sql<{ id: string }>`select distinct w.requesting_engine_transaction_id as id from performance_schema.data_lock_waits w
        join performance_schema.data_locks l on l.engine_lock_id = w.requesting_engine_lock_id where l.object_schema = database()`.execute(
        raw(),
      )
    ).rows.map((row) => String(row.id));
  // The indexes on whose records `transaction` holds (or waits for) a record lock.
  const indexesOf = async (transaction: string, status: 'GRANTED' | 'WAITING') =>
    (
      await sql<{
        index_name: string;
      }>`select distinct index_name from performance_schema.data_locks where engine_transaction_id = ${transaction}
        and object_schema = database() and lock_type = 'RECORD' and lock_status = ${status}`.execute(raw())
    ).rows.map((row) => row.index_name);
  const keepOne = async (rest: readonly unknown[]) => rest.length > 0;
  const accounts = (n: number) => Array.from({ length: n }, (_, index) => `p${index}`);
  const createAll = async (providers: readonly string[]) => {
    for (const provider of providers) {
      expect((await store.create(1 as AuthUserId, marked('link', { id: `${provider}-1`, provider }, '1'))).ok).toBe(true);
    }
  };
  const idOfProvider = async (provider: string) =>
    Number(
      (
        await connections
          .get<any>()
          .selectFrom('social_accounts')
          .select('id')
          .where('provider', '=', provider)
          .executeTakeFirstOrThrow()
      ).id,
    );

  const shapes = [
    {
      name: '2 accounts and statistics of an emptied table',
      providers: ['github', 'gitlab'],
      first: 'github',
      second: 'gitlab',
      survivors: 1,
      outcomes: ['last-method'],
      async prepare() {
        await sql`update mysql.innodb_index_stats set stat_value = 0 where database_name = database() and table_name = 'social_accounts' and stat_name like 'n_diff%'`.execute(
          raw(),
        );
        await sql`update mysql.innodb_table_stats set n_rows = 0 where database_name = database() and table_name = 'social_accounts'`.execute(
          raw(),
        );
        await sql`flush table social_accounts`.execute(raw());
        expect(
          await plan('select * from social_accounts where user_id = 1 order by id asc for update'),
          'These statistics no longer make the server scan the primary key for a read ordered by id, so the test lacks the state the deadlock needs and must be rebuilt.',
        ).toContain('PRIMARY');
      },
      async flip() {
        await sql`analyze table social_accounts`.execute(raw());
        expect(
          await plan('select * from social_accounts where user_id = 1 order by id asc for update'),
          'The statistics no longer make the server use the (user_id, provider) index for a read ordered by id, so the test lacks the state the deadlock needs and must be rebuilt.',
        ).toContain(UP);
      },
    },
    {
      name: '9 accounts and the statistics of a table that then grows',
      providers: accounts(9),
      first: 'p0',
      second: 'p1',
      survivors: 7,
      outcomes: [] as string[],
      async prepare() {
        await sql`analyze table social_accounts`.execute(raw());
        expect(
          await plan('select * from social_accounts where user_id = 1 for update'),
          'These statistics no longer make the server scan the table for a read of whole rows, so the test lacks the state the deadlock needs and must be rebuilt.',
        ).toContain('Table scan');
      },
      async flip() {
        const now = new Date();

        for (let from = 0; from < 2000; from += 500) {
          const ids = Array.from({ length: 500 }, (_, index) => 1000 + from + index);

          await connections
            .get<any>()
            .insertInto('users')
            .values(ids.map((id) => ({ id })))
            .execute();
          await connections
            .get<any>()
            .insertInto('social_accounts')
            .values(
              ids.map((id) => ({
                user_id: id,
                provider: 'github',
                provider_id: `other-${id}`,
                created_at: now,
                updated_at: now,
              })),
            )
            .execute();
        }

        await sql`analyze table social_accounts`.execute(raw());
        expect(
          await plan('select * from social_accounts where user_id = 1 for update'),
          'The statistics no longer make the server use the (user_id, provider) index for a read of whole rows, so the test lacks the state the deadlock needs and must be rebuilt.',
        ).toContain(UP);
      },
    },
  ];

  it.each(shapes)(
    'lets two remove() of one user queue behind the index entries it locks first, after the statistics changed: $name',
    async (shape) => {
      await sql`alter table social_accounts stats_auto_recalc = 0`.execute(raw());
      let release!: () => void;
      let started: Promise<unknown>[] = [];

      try {
        await createAll(shape.providers);
        await shape.prepare();
        const highest = await idOfProvider(shape.providers.at(-1)!);
        let held!: () => void;
        const holding = new Promise<void>((resolve) => (held = resolve));
        const released = new Promise<void>((resolve) => (release = resolve));
        const holder = connections.transaction(async () => {
          await connections.get<any>().selectFrom('social_accounts').selectAll().where('id', '=', highest).forUpdate().execute();
          held();
          await released;
        });

        started.push(holder);
        await holding;
        const a = store.remove(1 as AuthUserId, shape.first, keepOne);

        started.push(a);
        await untilLockWait(connections, 1);
        const [first] = await waiters();

        expect(
          await indexesOf(first!, 'GRANTED'),
          'The first removal holds no lock on the (user_id, provider) index: its read went another way.',
        ).toContain(UP);
        await shape.flip();
        const b = store.remove(1 as AuthUserId, shape.second, keepOne);

        started.push(b);
        await untilLockWait(connections, 2);
        const [second] = (await waiters()).filter((id) => id !== first);

        expect(await indexesOf(second!, 'WAITING'), 'The second removal does not queue behind an index entry.').toContain(UP);
        release();
        await holder;
        const [x, y] = await Promise.allSettled([a, b]);

        expect(x.status, `first: ${String((x as PromiseRejectedResult).reason)}`).toBe('fulfilled');
        expect(y.status, `second: ${String((y as PromiseRejectedResult).reason)}`).toBe('fulfilled');
        const answers = [x, y].map((outcome) => (outcome as PromiseFulfilledResult<Awaited<typeof a>>).value);

        expect(answers.filter((answer) => answer.ok)).toHaveLength(2 - shape.outcomes.length);
        expect(
          answers.filter((answer) => !answer.ok).map((answer) => (answer as { error: { kind: string } }).error.kind),
        ).toEqual(shape.outcomes);
        expect(await store.forUser(1 as AuthUserId)).toHaveLength(shape.survivors);
      } finally {
        release?.();
        await Promise.allSettled(started);
        await sql`alter table social_accounts stats_auto_recalc = default`.execute(raw());
      }
    },
    60_000,
  );

  // A delete of `id in (…)` can scan the whole table when the user owns most of it, and then locks every row of other users and the end of the table until the commit of the
  // transaction of the app around it. The rows go one by one by their id, which locks no existing row of another user (the gaps around the user's own index entries stay locked).
  it('leaves a row of another user and a new row of a later user unlocked while a removeAll() of a user who owns most of the table waits for the commit of a transaction of the app', async () => {
    await createAll(accounts(30));
    await w.add({ id: 2 });
    await w.add({ id: 3 });
    expect((await store.create(2 as AuthUserId, marked('link', { id: 'o-1', provider: 'github' }, '2'))).ok).toBe(true);
    expect((await store.create(2 as AuthUserId, marked('link', { id: 'o-2', provider: 'gitlab' }, '2'))).ok).toBe(true);
    await sql`analyze table social_accounts`.execute(raw());
    const ids = (await store.forUser(1 as AuthUserId)).map((account) => account.id);
    // The format is named: MySQL 9 explains as a tree by default, which has no `type` column.
    const explained = await sql<{
      type: string;
    }>`explain format=traditional delete from social_accounts where id in (${sql.join(ids)})`.execute(raw());

    expect(
      explained.rows[0]?.type,
      "These statistics no longer make the server scan the table for a delete of the user's ids, so the test lacks the state the danger needs and must be rebuilt.",
    ).toBe('ALL');
    const theirs = (await store.forUser(2 as AuthUserId))[0]!.id;
    const options = connections.options();
    const second = new Connections({
      connections: { default: { ...options, poolMax: 1 } as never },
      root: '/',
      logger: Object.assign(new ConsoleLogger(), { debug() {}, info() {} }),
    });

    try {
      await connections.transaction(
        async () => {
          expect(await store.removeAll(1 as AuthUserId)).toBe(30);
          const now = new Date();

          // One transaction pins one connection, so the timeout is the one of these statements: a lock held by the first transaction ends it with errno 1205 after a second.
          await second.transaction(async () => {
            await sql`set session innodb_lock_wait_timeout = 1`.execute(second.get<any>());
            await second.get<any>().selectFrom('social_accounts').select('id').where('id', '=', theirs).forUpdate().execute();
            await second
              .get<any>()
              .insertInto('social_accounts')
              .values({ user_id: 3, provider: 'github', provider_id: 'u3-1', created_at: now, updated_at: now })
              .execute();
          });
        },
        { isolationLevel: 'repeatable read' },
      );
    } finally {
      await second.destroy();
    }

    expect(await store.forUser(1 as AuthUserId)).toHaveLength(0);
    expect(await store.forUser(2 as AuthUserId)).toHaveLength(2);
    expect(await store.forUser(3 as AuthUserId)).toHaveLength(1);
  }, 30_000);

  it('lets a removeLinkById() and a remove() of one user queue behind the index entry of the provider while the take-out waits for the index record of its delete', async () => {
    let release!: () => void;
    const started: Promise<unknown>[] = [];

    try {
      await createAll(['github', 'gitlab']);
      const link = await idOfProvider('github');
      let held!: () => void;
      const holding = new Promise<void>((resolve) => (held = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      // A share lock on the record of the (provider, provider_id) index the delete of the link needs: the take-out reaches its row and then waits there.
      const holder = connections.transaction(async () => {
        await sql`select id from social_accounts where provider = 'github' and provider_id = 'github-1' for share`.execute(
          connections.get<any>(),
        );
        held();
        await released;
      });

      started.push(holder);
      await holding;
      const taking = removeLinkById(connections, 1 as AuthUserId, link, 'github', store.tableCheck);

      started.push(taking);
      await untilLockWait(connections, 1);
      const removing = store.remove(1 as AuthUserId, 'gitlab', keepOne);

      started.push(removing);
      await untilLockWait(connections, 2);
      release();
      await holder;
      const [took, removed] = await Promise.allSettled([taking, removing]);

      expect(took.status, `removeLinkById: ${String((took as PromiseRejectedResult).reason)}`).toBe('fulfilled');
      expect(removed.status, `remove: ${String((removed as PromiseRejectedResult).reason)}`).toBe('fulfilled');
      expect((took as PromiseFulfilledResult<boolean>).value).toBe(true);
      expect((removed as PromiseFulfilledResult<Awaited<typeof removing>>).value).toMatchObject({
        ok: false,
        error: { kind: 'last-method' },
      });
      expect(await store.forUser(1 as AuthUserId)).toHaveLength(1);
    } finally {
      release?.();
      await Promise.allSettled(started);
    }
  }, 30_000);
});
