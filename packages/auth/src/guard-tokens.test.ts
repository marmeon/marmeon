import { CacheServiceProvider } from '@marmeon/cache';
import {
  createApplication,
  defineModule,
  HealthChecks,
  type Application,
  type Container,
  type ServiceProvider,
} from '@marmeon/core';
import { Connections, DatabaseServiceProvider, Migrator, sql } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import { ServerServiceProvider } from '@marmeon/server';
import { SessionServiceProvider } from '@marmeon/session';
import { afterAll, describe, expect, it } from 'vitest';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';
import { drivers, freshMysqlDatabase, freshPgsqlDatabase, type AuthDriver } from './__fixtures__/databases.ts';
import { AccountSessions } from './account-sessions.ts';
import { defineGuard, type Guard } from './define-guard.ts';
import { AccessTokenStore, AuthServiceProvider, Hasher, UserProvider, type AuthUser } from './index.ts';
import { MemoryUsers } from './test-helpers/users.ts';

// Also runs on MySQL when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`).

interface OfficeUser {
  readonly id: number;
  readonly name: string;
  readonly email: string;
}

// The same id 1 in both tables: only the guard tells the accounts apart.
const app = new MemoryUsers<AuthUser>();
const office = new MemoryUsers<OfficeUser>();

class OfficeUsers extends MemoryUsers<OfficeUser> {
  constructor() {
    super();

    return office;
  }
}

const OfficeGuard = defineGuard('office', { users: OfficeUsers, tablePrefix: 'office_', accessTokens: true });

const guard = OfficeGuard as unknown as Guard;

// The same guard without the option, for the test that has the table missing.
const BareGuard = defineGuard('office', { users: OfficeUsers, tablePrefix: 'office_' });
let bare = false;

class OfficeProvider implements ServiceProvider {
  register(container: Container): void {
    (bare ? BareGuard : OfficeGuard).register(container);
  }
}

const options = { abilities: ['*'], expiresIn: null } as const;

async function boot(driver: AuthDriver, env: Record<string, string> = {}, officeTables = true, withoutOption = false) {
  bare = withoutOption;
  app.rows.clear();
  office.rows.clear();
  let cleanup = async () => {};
  let db: Record<string, string> = { DB_DATABASE: ':memory:' };

  if (driver !== 'sqlite') {
    const fresh = await (driver === 'pgsql' ? freshPgsqlDatabase() : freshMysqlDatabase());

    cleanup = fresh.drop;
    db = { DB_DRIVER: driver, DB_URL: fresh.url };
  }

  const application: Application = await createApplication(
    {
      root: workspaceTempDir('marmeon-guard-tokens-'),
      discover: false,
      providers: [
        EncryptionServiceProvider,
        HttpServiceProvider,
        ServerServiceProvider,
        SessionServiceProvider,
        DatabaseServiceProvider,
        CacheServiceProvider,
        OfficeProvider,
        AuthServiceProvider,
      ],
      modules: [
        defineModule({ name: 'guard-tokens-test', migrations: new URL('./__fixtures__/migrations/', import.meta.url) }),
        ...(officeTables
          ? [
              defineModule({
                name: 'guard-tokens-office',
                migrations: new URL('./__fixtures__/office-migrations/', import.meta.url),
              }),
            ]
          : []),
      ],
    },
    {
      env: {
        NODE_ENV: 'test',
        APP_KEY: generateKey(),
        SESSION_DRIVER: 'memory',
        LOG_LEVEL: 'silent',
        CACHE_DRIVER: 'memory',
        HASH_ARGON_MEMORY_KB: '1024',
        HASH_ARGON_TIME: '1',
        ...db,
        ...env,
      },
      override: (container: Container) => void container.instance(UserProvider, app as unknown as UserProvider),
    },
  );
  const { container } = application;

  await container.make(Migrator).migrate();
  const hash = await container.make(Hasher).make('secret');

  app.add({ id: 1, name: 'App Ada', email: 'ada@example.com' }, hash, 'app-key');
  office.add({ id: 1, name: 'Office Ada', email: 'ada@example.com' }, hash, 'office-key');

  return { application, container, cleanup };
}

describe.each(drivers)('the personal access tokens of a package guard on %s', (driver) => {
  const cleanups: (() => Promise<void>)[] = [];

  afterAll(async () => {
    for (const cleanup of cleanups) await cleanup();
  }, 60_000);

  async function start(env: Record<string, string> = {}) {
    const booted = await boot(driver, env);

    cleanups.push(booted.cleanup);
    const { container } = booted;
    const appTokens = container.make(AccessTokenStore);
    const officeTokens = container.make(OfficeGuard.AccessTokens);
    const mine = await officeTokens.create(1, 'office', options);
    const theirs = await appTokens.create(1, 'app', options);

    return { ...booted, appTokens, officeTokens, mine, theirs };
  }

  it("keeps the guard's tokens in its own store: a token opens its own store only, for the same user id", async () => {
    const { appTokens, officeTokens, mine, theirs } = await start();

    expect(officeTokens).not.toBe(appTokens);
    expect(await officeTokens.find(mine.plainText)).toMatchObject({ userId: 1, guard: 'office' });
    expect(await appTokens.find(mine.plainText)).toBeUndefined();
    expect(await appTokens.find(theirs.plainText)).toMatchObject({ userId: 1, name: 'app' });
    expect(await officeTokens.find(theirs.plainText)).toBeUndefined();
  });

  it("the guard's AccountSessions.end() revokes its own tokens and leaves the app's", async () => {
    const { container, appTokens, officeTokens, mine, theirs } = await start();

    expect(await container.make(OfficeGuard.AccountSessions).end(1)).toMatchObject({ ok: true, value: { accessTokens: 1 } });
    expect(await officeTokens.find(mine.plainText), "the guard's token is revoked").toBeUndefined();
    expect(await appTokens.find(theirs.plainText), "the app's token stays").toBeDefined();
  });

  it("end(1, { accessTokens: false }) keeps the guard's tokens", async () => {
    const { container, officeTokens, appTokens, mine, theirs } = await start();

    expect(await container.make(OfficeGuard.AccountSessions).end(1, { accessTokens: false })).toMatchObject({
      ok: true,
      value: { accessTokens: 0 },
    });
    expect(await officeTokens.find(mine.plainText)).toBeDefined();
    expect(await appTokens.find(theirs.plainText)).toBeDefined();
  });

  it("the app's AccountSessions.end() leaves the guard's tokens", async () => {
    const { container, officeTokens, appTokens, mine, theirs } = await start();

    expect(await container.make(AccountSessions).end(1)).toMatchObject({ ok: true, value: { accessTokens: 1 } });
    expect(await appTokens.find(theirs.plainText), "the app's token is revoked").toBeUndefined();
    expect(await officeTokens.find(mine.plainText), "the guard's token stays").toBeDefined();
  });

  it("a new password of the guard revokes the guard's tokens only, and reports how many", async () => {
    const { container, officeTokens, appTokens, mine, theirs } = await start({ AUTH_REVOKE_TOKENS_ON_PASSWORD_CHANGE: 'true' });
    const hash = await container.make(Hasher).make('new password');
    const stored = await container.make(guard.tokens.newPassword).store(office, 1, hash, 'change');

    expect(stored.revoked).toBe(1);
    expect(await officeTokens.find(mine.plainText)).toBeUndefined();
    expect(await appTokens.find(theirs.plainText)).toBeDefined();
  });

  it('a new password of the guard keeps its tokens without AUTH_REVOKE_TOKENS_ON_PASSWORD_CHANGE', async () => {
    const { container, officeTokens, mine } = await start();
    const hash = await container.make(Hasher).make('new password');
    const stored = await container.make(guard.tokens.newPassword).store(office, 1, hash, 'change');

    expect(stored.revoked).toBe(0);
    expect(await officeTokens.find(mine.plainText)).toBeDefined();
  });
});

describe('a guard without the option, its token table absent', () => {
  it('ends sessions with accessTokens 0, leaves the app tokens alone, and keeps /up/ready green', async () => {
    const { container, cleanup } = await boot('sqlite', {}, true, true);

    try {
      await sql`drop table office_personal_access_tokens`.execute(container.make(Connections).get());
      const appTokens = container.make(AccessTokenStore);
      const theirs = await appTokens.create(1, 'app', options);

      expect(await container.make(BareGuard.AccountSessions).end(1)).toMatchObject({ ok: true, value: { accessTokens: 0 } });
      expect(
        await appTokens.find(theirs.plainText),
        "the app's token is never reached through a guard without its own",
      ).toBeDefined();
      expect((await container.make(HealthChecks).run(container)).ok).toBe(true);
    } finally {
      await cleanup();
    }
  });
});

describe('the readiness of a guard with access tokens', () => {
  it("keeps /up/ready red until the guard's token table exists, and names it", async () => {
    const { container, cleanup } = await boot('sqlite', {}, false);

    try {
      const report = await container.make(HealthChecks).run(container);
      const text = report.checks.flatMap((check) => (check.error instanceof Error ? [check.error.message] : [])).join('\n');

      expect(report.ok).toBe(false);
      expect(text).toContain('office_personal_access_tokens');
    } finally {
      await cleanup();
    }
  });

  it('is green with the table', async () => {
    const { container, cleanup } = await boot('sqlite');

    try {
      const report = await container.make(HealthChecks).run(container);
      const text = report.checks.flatMap((check) => (check.error instanceof Error ? [check.error.message] : [])).join('\n');

      expect(report.ok).toBe(true);
      expect(text).not.toContain('personal_access_tokens');
    } finally {
      await cleanup();
    }
  });
});
