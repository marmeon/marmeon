import type { AuthUserId } from '@marmeon/auth';
import { TestClock } from '@marmeon/core/testing';
import { errorCodeOf } from '@marmeon/core';
import { sql, type Connections } from '@marmeon/database';
import { AesGcmEncrypter, generateKey } from '@marmeon/encryption';
import { afterAll, describe, expect, it } from 'vitest';
import { MYSQL_URL, migratedConnections } from '../__fixtures__/databases.ts';
import type { SocialUser } from '../definition.ts';
import { removeLinkById, SocialAccountStore } from './store.ts';

// Runs on MySQL: the variable MARMEON_TEST_MYSQL_URL of `pnpm test:mysql`; this mention selects the file for it.
const WHAT = 'the social accounts store';
const USER = 1 as AuthUserId;
const closers: (() => Promise<void>)[] = [];

const social = (overrides: Partial<SocialUser> = {}): SocialUser => ({
  provider: 'github',
  id: 'gh-1',
  email: 'ada@example.com',
  emailVerified: true,
  name: 'Ada',
  nickname: 'ada',
  avatar: null,
  raw: {},
  tokens: { accessToken: 'access', scopes: [] },
  ...overrides,
});

describe.runIf(MYSQL_URL !== undefined)('the social_accounts table on MySQL', () => {
  const clock = new TestClock();
  const encrypter = new AesGcmEncrypter(Buffer.from(generateKey().replace('base64:', ''), 'base64'));

  afterAll(async () => {
    for (const close of closers) await close();
  }, 60_000);

  /** A migrated database with the user 1 and a store on it. */
  const fresh = async () => {
    const { connections, close } = await migratedConnections('mysql');

    closers.push(close);
    await sql`insert into users (id) values (1)`.execute(connections.get<any>());

    return {
      connections,
      store: new SocialAccountStore(connections, clock, encrypter, { registration: true, storeTokens: false }),
    };
  };
  const run = (connections: Connections, statement: string) => sql.raw(statement).execute(connections.get<any>());
  const count = async (connections: Connections) =>
    Number((await sql<{ n: number }>`select count(*) as n from social_accounts`.execute(connections.get<any>())).rows[0]!.n);
  /** The names of the indexes of `social_accounts` that are unique on exactly these columns, in order. */
  const uniqueOn = async (connections: Connections, columns: readonly string[]): Promise<string> => {
    const rows = (
      await sql<{
        Key_name: string;
        Column_name: string;
        Non_unique: number;
        Seq_in_index: number;
      }>`show index from social_accounts`.execute(connections.get<any>())
    ).rows.filter((row) => Number(row.Non_unique) === 0 && row.Key_name !== 'PRIMARY');
    const names = [...new Set(rows.map((row) => row.Key_name))].filter(
      (name) =>
        rows
          .filter((row) => row.Key_name === name)
          .toSorted((a, b) => Number(a.Seq_in_index) - Number(b.Seq_in_index))
          .map((row) => row.Column_name)
          .join() === columns.join(),
    );

    expect(names, `a unique index on ${columns.join(', ')}`).toHaveLength(1);

    return names[0]!;
  };
  /** The foreign key of `user_id` goes, as a table that an app made without one (or as the tests need to drop the index it rests on). */
  const dropForeignKey = async (connections: Connections) => {
    const found = await sql<{ name: string }>`select constraint_name as name from information_schema.table_constraints
      where table_schema = database() and table_name = 'social_accounts' and constraint_type = 'FOREIGN KEY'`.execute(
      connections.get<any>(),
    );

    for (const row of found.rows) await run(connections, `alter table social_accounts drop foreign key \`${row.name}\``);
  };
  const dropUnique = async (connections: Connections, columns: readonly string[]) => {
    await dropForeignKey(connections);
    await run(connections, `alter table social_accounts drop index \`${await uniqueOn(connections, columns)}\``);
  };
  const refusedWith = async (operation: () => Promise<unknown>): Promise<string> => {
    const error = await operation().then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(errorCodeOf(error)).toBe('D6');

    return (error as Error).message;
  };
  const missingKey = (columns: string, why: string, quoted: string) =>
    `[marmeon:D6] The table social_accounts has no unique index on ${columns}, and ${WHAT} on MySQL needs one: ${why}. To make it so, run alter table social_accounts add unique (${quoted}); it fails while two rows share those values.`;
  const MISSING_PROVIDER_ID = missingKey(
    'provider, provider_id',
    'one provider account belongs to one user',
    '`provider`, `provider_id`',
  );
  const MISSING_USER = missingKey('user_id, provider', 'one user links one account per provider', '`user_id`, `provider`');

  it('lets the store of the stub migration write, find, read and remove', async () => {
    const { connections, store } = await fresh();
    const created = await store.create(USER, social());

    expect(created.ok).toBe(true);
    expect((await store.find('github', 'gh-1'))?.provider).toBe('github');
    expect(await store.forUser(USER)).toHaveLength(1);
    expect(await count(connections)).toBe(1);
    expect((await store.remove(USER, 'github', async () => true)).ok).toBe(true);
    expect(await count(connections)).toBe(0);
  }, 60_000);

  it('lets a table with a unique index on provider alone in place of (provider, provider_id) pass: it proves the pair unique', async () => {
    const { connections, store } = await fresh();

    await run(
      connections,
      `alter table social_accounts drop index \`${await uniqueOn(connections, ['provider', 'provider_id'])}\`, add unique uk_provider (provider)`,
    );
    expect((await store.create(USER, social())).ok).toBe(true);
    expect(await count(connections)).toBe(1);
  }, 60_000);

  it('refuses a table whose id is only an index, with the exact message, and runs once the statement has been run', async () => {
    const { connections, store } = await fresh();

    await run(
      connections,
      'alter table social_accounts modify id bigint unsigned not null auto_increment, drop primary key, add key ix_id (id)',
    );
    const message = `[marmeon:D6] The table social_accounts has no unique index on id, and ${WHAT} on MySQL needs one: an account is touched and removed by its id, which must name one row. To make it so, run alter table social_accounts add unique (\`id\`); it fails while two rows share those values.`;

    expect(await refusedWith(() => store.create(USER, social()))).toBe(message);
    expect(await count(connections)).toBe(0);
    await run(connections, 'alter table social_accounts add unique (`id`)');
    expect((await store.create(USER, social())).ok).toBe(true);
  }, 60_000);

  it('lets a table with a unique index on user_id alone in place of (user_id, provider) pass: it proves the pair unique', async () => {
    const { connections, store } = await fresh();

    await run(
      connections,
      `alter table social_accounts drop index \`${await uniqueOn(connections, ['user_id', 'provider'])}\`, add unique uk_user (user_id)`,
    );
    expect((await store.create(USER, social())).ok).toBe(true);
    expect(await count(connections)).toBe(1);
  }, 60_000);

  it.each([
    [
      'provider, provider_id',
      ['provider', 'provider_id'],
      MISSING_PROVIDER_ID,
      'alter table social_accounts add unique (`provider`, `provider_id`)',
    ],
    [
      'user_id, provider',
      ['user_id', 'provider'],
      MISSING_USER,
      'alter table social_accounts add unique (`user_id`, `provider`)',
    ],
  ] as const)(
    'refuses the store without the unique index on %s, writes no row, and runs once the statement of the message has been run',
    async (_name, columns, message, statement) => {
      const { connections, store } = await fresh();

      await dropUnique(connections, columns);
      expect(await refusedWith(() => store.create(USER, social()))).toBe(message);
      expect(await refusedWith(() => store.find('github', 'gh-1'))).toBe(message);
      expect(await refusedWith(() => store.forUser(USER))).toBe(message);
      expect(await count(connections)).toBe(0);

      const fix = /run (alter table [^;]+?);/.exec(message)![1]!;

      expect(fix).toBe(statement);
      await run(connections, fix);
      expect((await store.create(USER, social())).ok).toBe(true);
      expect(await count(connections)).toBe(1);
    },
    60_000,
  );

  it('refuses touch(), remove() and tokens() on a table without its key, and removeAll() still deletes', async () => {
    const { connections, store } = await fresh();
    const created = await store.create(USER, social());

    if (!created.ok) throw new Error(created.error.kind);
    const fresher = new SocialAccountStore(connections, clock, encrypter, { registration: true, storeTokens: true });

    await dropUnique(connections, ['provider', 'provider_id']);
    expect(await refusedWith(() => fresher.touch(created.value.id, social()))).toBe(MISSING_PROVIDER_ID);
    expect(await refusedWith(() => fresher.remove(USER, 'github', async () => true))).toBe(MISSING_PROVIDER_ID);
    expect(await refusedWith(() => fresher.tokens(USER, 'github'))).toBe(MISSING_PROVIDER_ID);
    expect(await count(connections)).toBe(1);
    expect(await fresher.removeAll(USER)).toBe(1);
    expect(await count(connections)).toBe(0);
  }, 60_000);

  it('refuses a table that is not InnoDB, with the engine message and the statement that mends it', async () => {
    const { connections, store } = await fresh();

    await dropForeignKey(connections);
    // MyISAM keys are at most 1000 bytes: the provider id is shortened so the table can change its engine.
    await run(connections, 'alter table social_accounts modify provider_id varchar(200) not null, engine = MyISAM');
    const engine = `[marmeon:D6] The table social_accounts uses the engine "MyISAM", not InnoDB, and ${WHAT} on MySQL needs InnoDB's transactions and row locks. To make it so, run alter table social_accounts engine = InnoDB.`;

    expect(await refusedWith(() => store.create(USER, social()))).toBe(engine);
    expect(await count(connections)).toBe(0);
    await run(connections, 'alter table social_accounts engine = InnoDB');
    expect((await store.create(USER, social())).ok).toBe(true);
  }, 60_000);

  it('refuses a missing table, naming the migration that creates it', async () => {
    const { connections, store } = await fresh();

    await dropForeignKey(connections);
    await run(connections, 'drop table social_accounts');
    expect(await refusedWith(() => store.create(USER, social()))).toBe(
      `[marmeon:D6] The table social_accounts is missing, which ${WHAT} needs: run the migration of \`marmeon make:social-accounts-table\` (marmeon migrate).`,
    );
  }, 60_000);

  it('leaves the account of another user alone when removeAll() runs on a table where two users share an id', async () => {
    const { connections, store } = await fresh();

    await run(connections, 'insert into users (id) values (2)');
    expect((await store.create(USER, social())).ok).toBe(true);
    await run(
      connections,
      'alter table social_accounts modify id bigint unsigned not null auto_increment, drop primary key, add key ix_id (id)',
    );
    await run(
      connections,
      "insert into social_accounts (id, user_id, provider, provider_id, created_at, updated_at) select id, 2, 'gitlab', 'gl-1', now(), now() from social_accounts",
    );

    expect(await store.removeAll(USER)).toBe(1);
    expect(
      (await sql<{ user_id: number }>`select user_id from social_accounts`.execute(connections.get<any>())).rows.map((row) =>
        Number(row.user_id),
      ),
    ).toEqual([2]);
  }, 60_000);

  it('refuses removeLinkById() on a refused table with D6, before it deletes anything', async () => {
    const { connections, store } = await fresh();
    const created = await store.create(USER, social());

    if (!created.ok) throw new Error(created.error.kind);
    await dropUnique(connections, ['user_id', 'provider']);

    // A store built after the change: the one that wrote the row has passed its check and keeps the answer.
    const { tableCheck } = new SocialAccountStore(connections, clock, encrypter, { registration: true, storeTokens: false });

    expect(await refusedWith(() => removeLinkById(connections, USER, created.value.id, 'github', tableCheck))).toBe(MISSING_USER);
    expect(await count(connections)).toBe(1);
    await run(connections, 'alter table social_accounts add unique (`user_id`, `provider`)');
    expect(await removeLinkById(connections, USER, created.value.id, 'github', tableCheck)).toBe(true);
    expect(await count(connections)).toBe(0);
  }, 60_000);

  it('does not check again once the table has passed, until a store is built anew', async () => {
    const { connections, store } = await fresh();

    expect((await store.create(USER, social())).ok).toBe(true);
    await dropUnique(connections, ['provider', 'provider_id']);
    expect(await store.find('github', 'gh-1')).toBeDefined();
    const second = new SocialAccountStore(connections, clock, encrypter, { registration: true, storeTokens: false });

    expect(await refusedWith(() => second.find('github', 'gh-1'))).toBe(MISSING_PROVIDER_ID);
  }, 60_000);
});
