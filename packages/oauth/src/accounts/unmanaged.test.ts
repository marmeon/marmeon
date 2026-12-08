import type { AuthUserId } from '@marmeon/auth';
import { ConsoleLogger } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, sql } from '@marmeon/database';
import { AesGcmEncrypter, generateKey } from '@marmeon/encryption';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migratedConnections, MYSQL_URL, PGSQL_URL } from '../__fixtures__/databases.ts';
import type { SocialUser } from '../definition.ts';
import { SocialAccountStore } from './store.ts';

// Runs on MySQL: the variable MARMEON_TEST_MYSQL_URL of `pnpm test:mysql`; this mention selects the file for it.
// An app can open its database with `managed: false`: no record of migrations, so no metadata of secret columns or key kinds. The store
// writes and reads by what the tables hold.
for (const driver of ['pgsql', 'mysql'] as const) {
  describe.runIf((driver === 'pgsql' ? PGSQL_URL : MYSQL_URL) !== undefined)(
    `the store on a connection with managed: false, on ${driver}`,
    () => {
      let migrated: Connections;
      let connections: Connections;
      let close: () => Promise<void>;

      beforeAll(async () => {
        ({ connections: migrated, close } = await migratedConnections(driver));
        // The tables stay, the record of migrations goes: a database nobody migrates with Marmeon.
        for (const table of ['migrations', 'migration_lock', 'migration_interruption'])
          await sql`drop table if exists ${sql.id(table)}`.execute(migrated.get<any>());
        const options = migrated.options();

        connections = new Connections({
          connections: { default: { ...options, managed: false } as never },
          root: '/',
          logger: Object.assign(new ConsoleLogger(), { debug() {}, info() {} }),
        });
      });
      afterAll(async () => {
        await connections.destroy();
        await close();
      });

      it('inserts an account and reads it back by provider and provider id, tokens sealed, and takes it out', async () => {
        await connections.get<any>().insertInto('users').values({ id: 1 }).execute();
        const store = new SocialAccountStore(
          connections,
          new TestClock(),
          new AesGcmEncrypter(Buffer.from(generateKey().replace('base64:', ''), 'base64')),
          { registration: true, storeTokens: true },
        );
        const user: SocialUser = {
          provider: 'github',
          id: 'gh-1',
          email: 'ada@example.com',
          emailVerified: true,
          name: 'Ada',
          nickname: 'ada',
          avatar: null,
          raw: {},
          tokens: { accessToken: 'access', refreshToken: 'refresh', scopes: ['read'] },
        };
        const created = await store.create(1 as AuthUserId, user);

        expect(created).toMatchObject({ ok: true, value: { userId: 1, provider: 'github', providerId: 'gh-1' } });
        expect(await store.find('github', 'gh-1')).toEqual((created as { value: unknown }).value);
        expect(await store.tokens(1 as AuthUserId, 'github')).toMatchObject({ accessToken: 'access', refreshToken: 'refresh' });
        expect(await store.create(1 as AuthUserId, { ...user, id: 'gh-2' })).toMatchObject({
          ok: false,
          error: { kind: 'provider-linked' },
        });
        expect(await store.create(1 as AuthUserId, user)).toMatchObject({ ok: false, error: { kind: 'taken' } });
        expect(await store.touch((created as { value: { id: number } }).value.id, user)).toBe(true);
        expect(await store.removeAll(1 as AuthUserId)).toBe(1);
      });
    },
  );
}
