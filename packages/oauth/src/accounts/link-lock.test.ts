import type { AuthUserId } from '@marmeon/auth';
import type { Connections } from '@marmeon/database';
import { AesGcmEncrypter, generateKey } from '@marmeon/encryption';
import { TestClock } from '@marmeon/core/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migratedConnections, MYSQL_URL, PGSQL_URL } from '../__fixtures__/databases.ts';
import { marked, world, type World } from '../test-helpers/social-accounts.ts';
import { SocialAccountStore, type SocialAccountTable } from './store.ts';

// Runs on MySQL: the variable MARMEON_TEST_MYSQL_URL of `pnpm test:mysql`; this mention selects the file for it.
// What reads an account inside a transaction writes it next (`touch()`): a share lock raised to an exclusive one deadlocks with a second
// transaction that does the same. The claim of these worlds takes no lock, as the claim of an account without a session key.
for (const driver of ['pgsql', 'mysql'] as const) {
  describe.runIf((driver === 'pgsql' ? PGSQL_URL : MYSQL_URL) !== undefined)(
    `reading an account inside a transaction, on ${driver}`,
    () => {
      let connections: Connections;
      let close: () => Promise<void>;
      let w: World;
      const link = () => marked('link', { id: 'gh-1' }, '1');
      const count = async () => (await connections.get<any>().selectFrom('social_accounts').select('id').execute()).length;

      beforeAll(async () => {
        ({ connections, close } = await migratedConnections(driver));
      });
      afterAll(() => close());
      beforeEach(async () => {
        await connections.get<any>().deleteFrom('social_accounts').execute();
        await connections.get<any>().deleteFrom('users').execute();
        w = world(connections);
        w.signInAs(await w.add({ id: 1 }));
      });

      it('lets two parallel link() calls of one linked account both answer ok, with one row, and never deadlock', async () => {
        expect((await w.accounts.link(link())).ok).toBe(true);
        for (let round = 0; round < 12; round++) {
          const answers = await Promise.all([w.accounts.link(link()), w.accounts.link(link())]);

          expect(
            answers.map((answer) => answer.ok),
            `round ${round}`,
          ).toEqual([true, true]);
          expect(await count()).toBe(1);
        }
      });

      // The other tests of this file carry the proof of the locks; this one shows that both flows answer.
      it('answers ok for both a link() and a sign-in of the same linked account in parallel, with one row', async () => {
        expect((await w.accounts.link(link())).ok).toBe(true);
        const other = world(connections);

        other.users.set(1, w.users.get(1)!);
        for (let round = 0; round < 12; round++) {
          other.state.signedIn = undefined;
          const answers = await Promise.all([w.accounts.link(link()), other.accounts.signIn(marked('sign-in', { id: 'gh-1' }))]);

          expect(
            answers.map((answer) => answer.ok),
            `round ${round}`,
          ).toEqual([true, true]);
          expect(await count()).toBe(1);
        }
      });

      it('holds an exclusive lock on the account after find() inside a transaction: a share lock of a second connection is refused at once', async () => {
        const store = new SocialAccountStore(
          connections,
          new TestClock(),
          new AesGcmEncrypter(Buffer.from(generateKey().replace('base64:', ''), 'base64')),
          { registration: true, storeTokens: false },
        );

        expect((await store.create(1 as AuthUserId, marked('link', { id: 'gh-1' }, '1'))).ok).toBe(true);
        const refused = await connections.transaction(async () => {
          const held = await store.find('github', 'gh-1');

          expect(held).toBeDefined();

          return connections
            .infrastructure<{ social_accounts: SocialAccountTable }>()
            .selectFrom('social_accounts')
            .select('id')
            .where('id', '=', held!.id)
            .forShare()
            .noWait()
            .execute()
            .then(
              () => undefined,
              (error: unknown) => error,
            );
        });
        const code =
          driver === 'pgsql'
            ? (refused as { code?: string } | undefined)?.code
            : (refused as { errno?: number } | undefined)?.errno;

        expect(code, 'a second connection could share-lock the row that find() read').toBe(driver === 'pgsql' ? '55P03' : 3572);
      });
    },
  );
}
