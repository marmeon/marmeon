import type { AuthUserId } from '@marmeon/auth';
import { TestClock } from '@marmeon/core/testing';
import { secret, sql, type Connections } from '@marmeon/database';
import { AesGcmEncrypter, generateKey } from '@marmeon/encryption';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MYSQL_URL, migratedConnections } from '../__fixtures__/databases.ts';
import type { SocialUser } from '../definition.ts';
import { marked, world, type World } from '../test-helpers/social-accounts.ts';
import { removeLinkById, SocialAccountStore, type SocialAccountTable } from './store.ts';

// Runs on MySQL: the variable MARMEON_TEST_MYSQL_URL of `pnpm test:mysql`; this mention selects the file for it.
// A database that equates `GH-1` and `gh-1` (or user 5 and '05') hands back the row of another account; the store judges every row it reads itself.
const folding = MYSQL_URL === undefined ? (['sqlite'] as const) : (['sqlite', 'mysql'] as const);

/** Makes `provider_id` compare without regard to case: a `nocase` copy of the table on SQLite, the case- and accent-insensitive collation of MySQL's default on MySQL. */
async function foldCase(driver: 'sqlite' | 'mysql', connections: Connections): Promise<void> {
  const db = connections.get<any>();

  if (driver === 'mysql') {
    await sql`alter table social_accounts convert to character set utf8mb4 collate utf8mb4_0900_ai_ci`.execute(db);

    return;
  }

  const found = await sql<{
    sql: string;
  }>`select sql from sqlite_master where tbl_name = 'social_accounts' order by type desc`.execute(db);
  const [table, ...indexes] = found.rows.map((row) => row.sql);
  const folded = table!.replace('"provider_id" varchar(255) not null', '"provider_id" varchar(255) not null collate nocase');

  expect(folded).not.toBe(table);
  await sql`drop table social_accounts`.execute(db);
  for (const statement of [folded, ...indexes]) await sql.raw(statement).execute(db);
}

const user = (overrides: Partial<SocialUser> = {}): SocialUser => ({
  provider: 'github',
  id: 'GH-1',
  email: 'ada@example.com',
  emailVerified: true,
  name: 'Ada',
  nickname: 'ada',
  avatar: null,
  raw: {},
  tokens: { accessToken: 'access', refreshToken: 'refresh', scopes: [] },
  ...overrides,
});

describe.each(folding)('a database that equates provider ids that differ in case, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let w: World;
  let owned: number;
  let store: SocialAccountStore;
  const clock = new TestClock();
  const keyed = new AesGcmEncrypter(Buffer.from(generateKey().replace('base64:', ''), 'base64'));
  const rows = () =>
    connections
      .get<{ social_accounts: SocialAccountTable }>()
      .selectFrom('social_accounts')
      .select((eb) => ['id', 'user_id', 'provider_id', 'nickname', secret(eb, 'refresh_token')])
      .orderBy('id')
      .execute();

  beforeAll(async () => {
    ({ connections, close } = await migratedConnections(driver));
    await foldCase(driver, connections);
  });
  afterAll(() => close());
  beforeEach(async () => {
    await connections.get<any>().deleteFrom('social_accounts').execute();
    await connections.get<any>().deleteFrom('users').execute();
    w = world(connections);
    // The store under test is built here, as the world builds its own: the world's accounts use the same table.
    store = new SocialAccountStore(connections, clock, keyed, { registration: true, storeTokens: false });
    // User 1 owns GH-1; user 2 is somebody else.
    await w.add({ id: 1, email: 'owner@example.com' });
    await w.add({ id: 2, email: 'other@example.com' });
    owned = (await store.create(1 as AuthUserId, user())).ok ? (await store.find('github', 'GH-1'))!.id : -1;
  });

  it('really equates the two ids in the database: the table is the one the tests need', async () => {
    const [found] = await connections
      .get<any>()
      .selectFrom('social_accounts')
      .select('id')
      .where('provider_id', '=', 'gh-1')
      .execute();

    expect(Number(found?.id)).toBe(owned);
  });

  it('finds the account only by its exact provider id', async () => {
    expect(await store.find('github', 'gh-1')).toBeUndefined();
    expect((await store.find('github', 'GH-1'))?.id).toBe(owned);
  });

  it('writes nothing into the row of GH-1 for a touch of gh-1, with tokens kept or not', async () => {
    const storing = new SocialAccountStore(connections, clock, keyed, { registration: true, storeTokens: true });
    const sealed = await storing.create(1 as AuthUserId, user({ id: 'GH-2', provider: 'gitlab' }));

    expect(sealed.ok).toBe(true);
    const before = await rows();

    expect(await store.touch(owned, user({ id: 'gh-1', nickname: 'loose' }))).toBe(false);
    expect(await storing.touch(owned, user({ id: 'gh-1', nickname: 'loose', tokens: { accessToken: 'x', scopes: [] } }))).toBe(
      false,
    );
    expect(await rows()).toEqual(before);
    // The exact id still writes.
    expect(await store.touch(owned, user({ nickname: 'exact' }))).toBe(true);
    expect((await rows())[0]!.nickname).toBe('exact');
  });

  it('does not sign in the owner of GH-1 for gh-1, and writes nothing into the row', async () => {
    const before = await rows();
    const result = await w.accounts.signIn(marked('sign-in', { id: 'gh-1', email: 'new@example.com', nickname: 'loose' }));

    expect(result.ok).toBe(false);
    expect(w.state.signedIn).toBeUndefined();
    expect(w.state.signIns).toEqual([]);
    expect(await rows()).toEqual(before);
  });

  it('links nothing and writes nothing for gh-1 while GH-1 belongs to another user', async () => {
    const before = await rows();

    w.signInAs(w.users.get(2)!);
    expect(await w.accounts.link(marked('link', { id: 'gh-1' }, '2'))).toEqual({ ok: false, error: { kind: 'taken' } });
    expect(await rows()).toEqual(before);
  });

  it('refuses a create of gh-1 and never moves the row: taken for another user, and for the owner of GH-1 the answer of the index the engine reports first', async () => {
    expect(await store.create(2, user({ id: 'gh-1' }))).toMatchObject({ ok: false, error: { kind: 'taken' } });
    // The owner breaks both indexes. MySQL reports (provider, provider_id) first: taken. SQLite reports the one it checks first, (user_id, provider), and the exact read finds no GH-1 spelled gh-1: provider-linked.
    expect(await store.create(1, user({ id: 'gh-1' }))).toMatchObject({
      ok: false,
      error: { kind: driver === 'mysql' ? 'taken' : 'provider-linked' },
    });
    expect((await rows()).map((row) => `${row.user_id}:${row.provider_id}`)).toEqual(['1:GH-1']);
  });

  it('refuses the owner of GH-1 a link of gh-1, writes nothing into the row and dispatches no event', async () => {
    const before = await rows();

    w.signInAs(w.users.get(1)!);
    expect(await w.accounts.link(marked('link', { id: 'gh-1', nickname: 'loose' }, '1'))).toEqual({
      ok: false,
      error: { kind: driver === 'mysql' ? 'taken' : 'provider-linked' },
    });
    expect(await rows()).toEqual(before);
    expect(w.state.events).toEqual([]);
  });

  it.runIf(driver === 'mysql')(
    'refuses a user id that MySQL matches loosely with A10, for every read and delete by user, and deletes nothing',
    async () => {
      // The tokens of user 1 are stored by a store that keeps them: a store that does not answers undefined before it asks the database.
      const storing = new SocialAccountStore(connections, clock, keyed, { registration: true, storeTokens: true });

      expect(await storing.touch(owned, user())).toBe(true);
      expect(await storing.tokens(1 as AuthUserId, 'github')).toMatchObject({ accessToken: 'access', refreshToken: 'refresh' });
      const stored = await rows();

      for (const loose of ['01', '1abc', ' 1', '1.0'] as unknown as AuthUserId[]) {
        const refused = (promise: Promise<unknown>) => expect(promise, String(loose)).rejects.toThrow(/A10/);

        await refused(store.forUser(loose));
        await refused(storing.tokens(loose, 'github'));
        await refused(store.remove(loose, 'github', async () => true));
        await refused(store.removeAll(loose));
        await refused(removeLinkById(connections, loose, owned, 'github', store.tableCheck));
      }

      expect(await rows()).toEqual(stored);
      expect(await store.forUser(1 as AuthUserId)).toHaveLength(1);
    },
  );
});
