import type { AuthUserId } from '@marmeon/auth';
import type { Connections } from '@marmeon/database';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migratedConnections, MYSQL_URL } from '../__fixtures__/databases.ts';
import { marked, world, type World } from '../test-helpers/social-accounts.ts';
import { AesGcmEncrypter, generateKey } from '@marmeon/encryption';
import { SocialAccountStore } from './store.ts';

// Runs on MySQL: the variable MARMEON_TEST_MYSQL_URL of `pnpm test:mysql`; this mention selects the file for it.
// An app can call the store or `SocialAccounts` inside its own repeatable-read transaction (MySQL): a plain read there answers from the
// snapshot of the transaction's first read. Each case opens a transaction, reads first, commits a change from the infrastructure
// connection (which never joins it), and then calls the path.
// MySQL only: Postgres refuses a locking read of a row that changed since the snapshot (a serialization failure) instead of reading it.
describe.runIf(MYSQL_URL !== undefined)('reads that decide, inside a repeatable-read transaction of the caller, on mysql', () => {
  const driver = 'mysql';
  let connections: Connections;
  let close: () => Promise<void>;
  let w: World;
  let store: SocialAccountStore;
  const keyed = new AesGcmEncrypter(Buffer.from(generateKey().replace('base64:', ''), 'base64'));
  const inSnapshot = async <T>(body: () => Promise<T>): Promise<T> =>
    connections.transaction(
      async () => {
        await connections.get<any>().selectFrom('social_accounts').select('id').execute(); // fixes the snapshot

        return body();
      },
      { isolationLevel: 'repeatable read' },
    );
  const other = () => connections.infrastructure<any>();

  beforeAll(async () => {
    ({ connections, close } = await migratedConnections(driver));
  });
  afterAll(() => close());
  beforeEach(async () => {
    await connections.get<any>().deleteFrom('social_accounts').execute();
    await connections.get<any>().deleteFrom('users').execute();
    w = world(connections, { active: ['idp'], oidc: ['idp'] });
    w.clock.freeze(new Date('2030-01-01T12:00:00Z'));
    store = new SocialAccountStore(connections, w.clock, keyed, { registration: true, storeTokens: true });
    w.signInAs(await w.add({ id: 1 }));
  });

  it('find() answers an unlink that committed after the snapshot', async () => {
    await store.create(1 as AuthUserId, marked('link', { id: 'idp-1', provider: 'idp' }, '1'));
    await inSnapshot(async () => {
      await other().deleteFrom('social_accounts').execute();
      expect(await store.find('idp', 'idp-1')).toBeUndefined();
    });
  });

  it('create() answers taken for an account that was linked after the snapshot, which find() does not see', async () => {
    await inSnapshot(async () => {
      await other()
        .insertInto('social_accounts')
        .values({ user_id: 1, provider: 'idp', provider_id: 'idp-2', created_at: new Date(), updated_at: new Date() })
        .execute();
      // Fails closed: the plain read of the snapshot misses the new row, and the insert then meets it.
      expect(await store.find('idp', 'idp-2')).toBeUndefined();
      expect(await store.create(1 as AuthUserId, marked('link', { id: 'idp-2', provider: 'idp' }, '1'))).toMatchObject({
        ok: false,
        error: { kind: 'taken' },
      });
    });
  });

  it('tokens() answers an unlink that committed after the snapshot: no tokens of an account that is gone', async () => {
    await store.create(1 as AuthUserId, marked('link', { id: 'idp-1', provider: 'idp' }, '1'));
    await inSnapshot(async () => {
      await other().deleteFrom('social_accounts').execute();
      expect(await store.tokens(1 as AuthUserId, 'idp')).toBeUndefined();
    });
  });

  it('confirm() opens no window for an account that was unlinked after the snapshot', async () => {
    await store.create(1 as AuthUserId, marked('link', { id: 'idp-1', provider: 'idp' }, '1'));
    await inSnapshot(async () => {
      await other().deleteFrom('social_accounts').execute();
      w.clock.travel({ minutes: 1 });
      const result = await w.accounts.confirm(marked('confirm', { id: 'idp-1', provider: 'idp' }, '1', w.clock.now() - 1_000));

      expect(result).toEqual({ ok: false, error: { kind: 'not-linked' } });
    });
    expect(w.state.proofs).toEqual([]);
  });

  it('signIn() stores no link for an address that lost its verification after the snapshot', async () => {
    const visitor = world(connections);

    await visitor.add({ id: 2, email: 'ada@example.com' });
    visitor.state.confirmedInDatabase = true;
    const answer = await inSnapshot(async () => {
      await other().updateTable('users').set({ email_verified: false }).where('id', '=', 2).execute();

      return visitor.accounts.signIn(marked('sign-in')).catch((error: unknown) => error);
    });

    expect(
      await connections.get<any>().selectFrom('social_accounts').select('user_id').where('user_id', '=', 2).execute(),
    ).toEqual([]);
    expect(answer).toBeInstanceOf(Error);
    expect((answer as Error).message).toMatch(/^SocialAccounts\.signIn\(\) must run outside a database transaction/);
  });
});
