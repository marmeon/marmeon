import { SystemClock, type Application } from '@marmeon/core';
import { Migrator, sql, type Connections } from '@marmeon/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { drivers, migratedConnections } from './__fixtures__/databases.ts';
import { newAppKit } from './__fixtures__/kit.ts';
import { PASSKEYS_TABLE, PasskeyStore } from './passkeys/store.ts';

// The migrations `make:auth` writes into a new app, on every driver. Also runs on MySQL when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`).

const AUTH_TABLES = [
  'email_changes',
  'passkeys',
  'password_reset_tokens',
  'personal_access_tokens',
  'sign_ins',
  'two_factor_authentications',
  'two_factor_recovery_codes',
  'users',
];

const tablesOf = async (connections: Connections): Promise<string[]> =>
  (await connections.get<any>().introspection.getTables())
    .map((table: { name: string }) => table.name)
    .filter((name: string) => !name.includes('migration'))
    .sort();

describe.each(drivers)('the starter kit migrations of a new app on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let kit: URL;

  beforeAll(async () => {
    kit = newAppKit();
    ({ connections, close } = await migratedConnections(driver, kit));
  }, 120_000);
  afterAll(() => close(), 60_000);

  it('migrate, roll back and migrate again, and leave the eight tables of the module', { timeout: 120_000 }, async () => {
    expect(await tablesOf(connections)).toEqual(AUTH_TABLES);
    const migrator = new Migrator(
      { modules: [{ name: 'auth', migrations: kit }], root: '/' } as unknown as Application,
      connections,
    );

    await migrator.rollback();
    expect(await tablesOf(connections)).toEqual([]);
    await migrator.migrate();
    expect(await tablesOf(connections)).toEqual(AUTH_TABLES);
  });

  it('let PasskeyStore create and find a passkey with a credential id of 1364 characters, and keep its hash', async () => {
    const id = 'Ab_-'.repeat(341);

    expect(id).toHaveLength(1364);
    const db = connections.get<any>();

    // Whatever other cases left: the raw row below is this test's own.
    await db.deleteFrom('passkeys').execute();
    await db.deleteFrom('users').execute();
    await db.insertInto('users').values({ name: 'Ada', email: 'ada@example.test', password: 'x' }).execute();
    const user = await db.selectFrom('users').select('id').where('email', '=', 'ada@example.test').executeTakeFirstOrThrow();
    const store = new PasskeyStore(connections, new SystemClock());
    const created = await store.create({
      userId: user.id,
      userHandle: 'handle-1',
      credentialId: id,
      publicKey: 'key-1',
      algorithm: -7,
      signCount: 0,
      transports: [],
      aaguid: '00000000-0000-0000-0000-000000000000',
      backupEligible: false,
      backedUp: false,
      name: 'Laptop',
    });

    expect(created.ok).toBe(true);
    expect(await store.findByCredentialId(id)).toMatchObject({ credentialId: id });
    // The store saw the hash column of these exact files: raw SQL has it filled, and the id itself is kept in full.
    const row = (
      await sql<{
        credential_id: string;
        credential_id_hash: string | null;
      }>`select credential_id, credential_id_hash from ${sql.id(PASSKEYS_TABLE)}`.execute(db)
    ).rows[0];

    expect(row).toEqual({ credential_id: id, credential_id_hash: createHash('sha256').update(id, 'utf8').digest('hex') });
  });
});
