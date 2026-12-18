import type { AuthUserId } from '@marmeon/auth';
import { TestClock } from '@marmeon/core/testing';
import type { Connections } from '@marmeon/database';
import { AesGcmEncrypter, generateKey } from '@marmeon/encryption';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drivers, migratedConnections } from '../__fixtures__/databases.ts';
import { marked } from '../test-helpers/social-accounts.ts';
import { OAuthSetupError } from '../config.ts';
import { removeLinkById, SocialAccountStore } from './store.ts';

// Also runs on MySQL: the variable MARMEON_TEST_MYSQL_URL of `pnpm test:mysql`; this mention selects the file for it.
// A database matches `'05'` to user 5 in a number column. The store does not take that for an answer: the id is not in the form the column
// stores it, which is the app's setup error (A10), and nothing is read as empty or deleted.
describe.each(drivers)('a user id in another form than the users table stores it, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let store: SocialAccountStore;
  let rowId: number;
  const loose = '05' as unknown as AuthUserId;
  const exact = 5 as AuthUserId;
  const rows = async () =>
    (await connections.get<any>().selectFrom('social_accounts').select(['id', 'user_id']).execute()).length;
  const refused = (promise: Promise<unknown>) => expect(promise).rejects.toThrow(OAuthSetupError);

  beforeAll(async () => {
    ({ connections, close } = await migratedConnections(driver));
    store = new SocialAccountStore(
      connections,
      new TestClock(),
      new AesGcmEncrypter(Buffer.from(generateKey().replace('base64:', ''), 'base64')),
      { registration: true, storeTokens: true },
    );
  });
  afterAll(() => close());
  beforeEach(async () => {
    await connections.get<any>().deleteFrom('social_accounts').execute();
    await connections.get<any>().deleteFrom('users').execute();
    for (const id of [5, 6]) await connections.get<any>().insertInto('users').values({ id }).execute();
    const created = await store.create(exact, marked('link', { id: 'gh-5' }, '5'));

    if (!created.ok) throw new Error(created.error.kind);
    rowId = created.value.id;
  });

  it('refuses forUser() and tokens() with A10 and answers the exact id', async () => {
    await refused(store.forUser(loose));
    await expect(store.forUser(loose)).rejects.toThrow(/A10/);
    await refused(store.tokens(loose, 'github'));
    expect(await store.forUser(exact)).toHaveLength(1);
    expect(await store.tokens(exact, 'github')).toMatchObject({ accessToken: expect.any(String) });
  });

  it('refuses remove() and removeAll() with A10 and deletes nothing', async () => {
    await refused(store.remove(loose, 'github', async () => true));
    await refused(store.removeAll(loose));
    await expect(store.removeAll(loose)).rejects.toThrow(/A10/);
    expect(await rows()).toBe(1);
    expect(await store.removeAll(exact)).toBe(1);
  });

  it("refuses removeLinkById() with A10 for a row that is not the id's in that form, and deletes nothing", async () => {
    await refused(removeLinkById(connections, loose, rowId, 'github', store.tableCheck));
    expect(await rows()).toBe(1);
    expect(await removeLinkById(connections, exact, rowId, 'github', store.tableCheck)).toBe(true);
    expect(await removeLinkById(connections, exact, rowId, 'github', store.tableCheck)).toBe(false);
  });

  it('leaves a transaction of the caller unharmed: the throw rolls back what the call did, nothing else', async () => {
    await expect(
      connections.transaction(async () => {
        await store.create(6 as AuthUserId, marked('link', { id: 'gh-6' }, '6'));
        await store.removeAll(loose);
      }),
    ).rejects.toThrow(OAuthSetupError);
    const left = await connections.get<any>().selectFrom('social_accounts').select(['id', 'provider_id']).execute();

    expect(left.map((row: { id: number | string; provider_id: string }) => [Number(row.id), row.provider_id])).toEqual([
      [rowId, 'gh-5'],
    ]);
  });
});
