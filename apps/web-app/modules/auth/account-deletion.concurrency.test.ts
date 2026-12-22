import { SignInStore } from '@marmeon/auth';
import { PasskeyStore } from '@marmeon/auth/passkeys';
import { EventRegistry } from '@marmeon/core';
import { Connections, sql } from '@marmeon/database';
import { SocialAccountStore } from '@marmeon/oauth/accounts';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { AccountDeleting, AccountDeletion } from './AccountDeletion.ts';
import { UserFactory } from './factories/UserFactory.ts';
import { queued } from './lock-queue.ts';
import type { User } from './users.ts';
import { WARM_UP_TIMEOUT, warmUpDatabase } from './warm-up.ts';

beforeAll(warmUpDatabase, WARM_UP_TIMEOUT);

/**
 * Two administrators of one workspace delete themselves at once, each in its own call. The listener of docs/verification.md#unconfirmed-accounts locks
 * all the workspace's memberships of administrators (rows of its own table, which cascade with the account), so the second
 * transaction waits, finds the first one's row gone and refuses. `database: 'isolated'`
 * runs both on real connections; on SQLite there is one writer at a time and the test passes all the same.
 */
describe('two deletions of the last two administrators at once', () => {
  let app: TestApp;
  afterEach(() => app.close());

  it('refuses exactly one', async () => {
    app = await createTestApp(application, { database: 'isolated' });
    const [first, second] = (await Promise.all(
      ['first', 'second'].map((name) => app.factory(UserFactory).create({ email: `${name}@example.com` })),
    )) as User[];
    const connections = app.make(Connections);
    const db = connections.get<any>();
    await sql`create table workspace_administrators (workspace_id integer not null, user_id integer not null references users (id) on delete cascade)`.execute(
      db,
    );
    try {
      const ids = [first!.id, second!.id];
      for (const id of ids) await sql`insert into workspace_administrators (workspace_id, user_id) values (1, ${id})`.execute(db);
      app.make(EventRegistry).listen(AccountDeleting, async (event: AccountDeleting) => {
        // All the workspace's administrators, locked in the order of their ids — not only the row of the account being deleted.
        const rows = await connections
          .get<any>()
          .selectFrom('workspace_administrators')
          .select('user_id')
          .where('workspace_id', '=', 1)
          .orderBy('user_id')
          .forUpdate()
          .execute();
        if (rows.length === 1 && rows[0]?.user_id === event.user.id)
          event.refuse('This account is the last administrator of a workspace.');
      });

      const outcomes = await Promise.all(ids.map((id) => app.make(AccountDeletion).delete([id])));

      expect(outcomes.flatMap((outcome) => outcome.refused)).toHaveLength(1);
      expect(outcomes.flatMap((outcome) => outcome.deleted)).toHaveLength(1);
      await app.assertDatabaseCount('users', 1);
    } finally {
      await sql`drop table workspace_administrators`.execute(db);
    }
  });
});

/**
 * On Postgres the cascade of `delete from users` locks an account's sign-ins, passkeys and linked accounts in storage order, while
 * the stores lock them in an order of their own. The rows here are stored the other way round, so the two orders are opposite.
 */
describe.skipIf(process.env.DB_DRIVER !== 'pgsql')(
  'an account deletion beside a store that locks the same rows, on Postgres',
  () => {
    let app: TestApp;
    beforeEach(async () => {
      app = await createTestApp(application, { database: 'isolated' });
    }, 60_000);
    afterEach(() => app.close());

    const HIGH = 'y'.repeat(22);
    const LOW = 'b'.repeat(22);

    const createUser = async (email: string) => (await app.factory(UserFactory).create({ email })) as User;

    /** An expired sign-in, so that `prune()` takes it too. */
    const signIn = async (id: string, userId: number) => {
      const long = new Date('2000-01-01T00:00:00Z');
      await app
        .make(Connections)
        .get()
        .insertInto('sign_ins')
        .values({ id, user_id: userId, signed_in_at: long, last_seen_at: long })
        .execute();
    };

    const passkey = async (id: number, userId: number) => {
      await sql`insert into passkeys (id, user_id, user_handle, credential_id, public_key, algorithm, sign_count, transports, aaguid, backup_eligible, backed_up, name)
      values (${id}, ${userId}, 'handle', ${`credential-${id}`}, 'key', -7, 0, '[]', '00000000-0000-0000-0000-000000000000', false, false, 'Laptop')`.execute(
        app.make(Connections).get(),
      );
    };

    const holdSignIn = () => sql`select id from sign_ins where id = ${LOW} for update`.execute(app.make(Connections).get());

    const nothingLeft = async () => {
      await app.assertDatabaseCount('users', 0);
      await app.assertDatabaseCount('sign_ins', 0);
      await app.assertDatabaseCount('passkeys', 0);
    };

    it.each<[string, (user: User) => Promise<unknown>]>([
      ['prune()', () => app.make(SignInStore).prune({ idleSeconds: 3600, maxSeconds: 7200 }, 30)],
      ['endEveryone()', () => app.make(SignInStore).endEveryone()],
      ['endAll() of the account', (user) => app.make(SignInStore).endAll(user.id)],
    ])(
      'lets the deletion of one account queue behind %s: both done, no deadlock',
      async (_name, call) => {
        const user = await createUser('one@example.com');
        await signIn(HIGH, user.id);
        await signIn(LOW, user.id);

        await queued(
          app,
          holdSignIn,
          () => call(user),
          () => app.make(AccountDeletion).delete([user.id]),
        );

        await nothingLeft();
      },
      60_000,
    );

    it('lets the deletion of two accounts queue behind endEveryone(), the lower account owning the higher sign-in', async () => {
      const lower = await createUser('lower@example.com');
      const higher = await createUser('higher@example.com');
      await signIn(HIGH, lower.id);
      await signIn(LOW, higher.id);

      await queued(
        app,
        holdSignIn,
        () => app.make(SignInStore).endEveryone(),
        () => app.make(AccountDeletion).delete([lower.id, higher.id]),
      );

      await nothingLeft();
    }, 60_000);

    it('lets the deletion of an account with two passkeys queue behind the removal of one: both done, no deadlock', async () => {
      const user = await createUser('passkeys@example.com');
      await passkey(2, user.id);
      await passkey(1, user.id);

      await queued(
        app,
        () => sql`select id from passkeys where id = 1 for update`.execute(app.make(Connections).get()),
        () => app.make(PasskeyStore).remove(user.id, 2, { lastFactorAllowed: true }),
        () => app.make(AccountDeletion).delete([user.id]),
      );

      await nothingLeft();
    }, 60_000);
    it('lets the deletion of an account with two linked accounts queue behind their removal: both done, no deadlock', async () => {
      const user = await createUser('linked@example.com');
      const db = app.make(Connections).get();
      // Stored against the provider order, which `removeAll()` locks in.
      for (const [id, provider] of [
        [1, 'gitlab'],
        [2, 'github'],
      ] as const)
        await sql`insert into social_accounts (id, user_id, provider, provider_id) values (${id}, ${user.id}, ${provider}, ${`${provider}-1`})`.execute(
          db,
        );
      await sql`analyze social_accounts`.execute(db);
      const plan =
        await sql`explain (costs off) select * from social_accounts where user_id = ${sql.lit(user.id)} for update`.execute(db);
      expect(
        JSON.stringify(plan.rows),
        'An index scan delivers the rows in provider order, so the test lacks the state the deadlock needs and must be rebuilt.',
      ).toContain('Seq Scan');

      await queued(
        app,
        () => sql`select id from social_accounts where provider = 'github' for update`.execute(app.make(Connections).get()),
        () => app.make(SocialAccountStore).removeAll(user.id),
        () => app.make(AccountDeletion).delete([user.id]),
      );

      await nothingLeft();
      await app.assertDatabaseCount('social_accounts', 0);
    }, 60_000);
  },
);
