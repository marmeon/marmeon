import { CacheServiceProvider } from '@marmeon/cache';
import { createApplication, defineModule, type Container } from '@marmeon/core';
import { Connections, DatabaseServiceProvider, sql } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider, type HttpContext } from '@marmeon/http';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { CsrfProtection, SessionServiceProvider } from '@marmeon/session';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Auth } from './auth.ts';
import { migratedConnections, MYSQL_URL } from './__fixtures__/databases.ts';
import {
  AccessTokenStore,
  AuthServiceProvider,
  DatabaseAccessTokens,
  DatabasePasswordResetTokens,
  DatabaseSignIns,
  Hasher,
  PasswordResetTokenStore,
  SignInStore,
  UserProvider,
  type Credentials,
  type PasswordHash,
} from './index.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';

// An app that selects MySQL with `DB_DRIVER=mysql` and adds the auth provider gets the stores the provider makes itself (sign-ins, password
// reset tokens, API tokens), and nothing else is bound for them: the one binding is the app's own `UserProvider`, which the provider cannot make.
// Runs in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.

interface TestUser {
  id: number;
  name: string;
  email: string;
}

declare module './user.ts' {
  interface AuthTypes {
    user: TestUser;
  }
}

const ada: TestUser = { id: 1, name: 'Ada', email: 'ada@example.com' };

/** The app's own accounts: Ada, with her session key kept in the `users` table. */
class TableUsers implements UserProvider<TestUser> {
  connections!: Connections;
  hash: PasswordHash | null = null;
  async #credentials(): Promise<Credentials<TestUser>> {
    const row = (
      await sql<{ session_key: string | null }>`select session_key from users where id = ${ada.id}`.execute(
        this.connections.get<any>(),
      )
    ).rows[0];

    return { user: ada, passwordHash: this.hash, sessionKey: row?.session_key ?? null };
  }

  async findById(id: number): Promise<Credentials<TestUser> | undefined> {
    return Number(id) === ada.id ? this.#credentials() : undefined;
  }

  async findForSignIn(email: string): Promise<Credentials<TestUser> | undefined> {
    return email === ada.email ? this.#credentials() : undefined;
  }

  async updatePasswordHash(): Promise<boolean> {
    return false;
  }

  async updateSessionKey(id: number, key: string, expected: string | null | undefined): Promise<boolean> {
    let update = this.connections.get<any>().updateTable('users').set({ session_key: key }).where('id', '=', Number(id));

    if (expected !== undefined)
      update = expected === null ? update.where('session_key', 'is', null) : update.where('session_key', '=', expected);

    return (await update.executeTakeFirst()).numUpdatedRows > 0n;
  }

  async updateEverySessionKey(key: string): Promise<{ accounts: number; sampleId: number }> {
    await this.connections.get<any>().updateTable('users').set({ session_key: key }).execute();

    return { accounts: 1, sampleId: 1 };
  }
}

class LoginController extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle(ctx: HttpContext) {
    const { email, password, remember } = (await ctx.input()) as { email: string; password: string; remember?: boolean };
    const result = await this.#auth.attempt(email, password, { remember: remember === true });

    return result.ok ? { signedIn: true } : { signedIn: false, error: result.error };
  }
}

class WhoController extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle() {
    return { id: (await this.#auth.user())?.id ?? null };
  }
}

const routes = openRoutes((Route) => {
  Route.post('/login', LoginController);
  Route.post('/who', WhoController);
});

describe.runIf(MYSQL_URL !== undefined)('an app on DB_DRIVER=mysql with the auth provider', () => {
  let drop: () => Promise<void>;
  let stop: () => Promise<void>;
  let connections: Connections;
  let container: Container;
  let kernel: ReturnType<typeof createHttpKernel>;
  let cookies: Map<string, string>;

  beforeAll(async () => {
    const migrated = await migratedConnections('mysql');

    drop = migrated.close;
    const url = (migrated.connections.options() as { url: string }).url;
    const users = new TableUsers();
    const application = await createApplication(
      {
        root: workspaceTempDir('marmeon-mysql-auth-boot-'),
        discover: false,
        providers: [
          EncryptionServiceProvider,
          HttpServiceProvider,
          ServerServiceProvider,
          SessionServiceProvider,
          DatabaseServiceProvider,
          CacheServiceProvider,
          AuthServiceProvider,
        ],
        modules: [
          defineModule({
            name: 'mysql-auth-boot-test',
            routes,
            migrations: new URL('./__fixtures__/migrations/', import.meta.url),
          }),
        ],
      },
      {
        env: {
          NODE_ENV: 'test',
          APP_KEY: generateKey(),
          APP_NAME: 'Acme',
          APP_URL: 'http://localhost:3000',
          SESSION_DRIVER: 'memory',
          SESSION_LOTTERY: '0/1',
          LOG_LEVEL: 'silent',
          DB_DRIVER: 'mysql',
          DB_URL: url,
          CACHE_DRIVER: 'memory',
          HASH_ARGON_MEMORY_KB: '1024',
          HASH_ARGON_TIME: '1',
        },
        override: (scope: Container) => {
          scope.make(CsrfProtection).disable();
          scope.instance(UserProvider, users as UserProvider);
        },
      },
    );

    container = application.container;
    connections = container.make(Connections);
    users.connections = connections;
    users.hash = await container.make(Hasher).make('secret');
    kernel = createHttpKernel(application);
    stop = async () => {
      await application.shutdown();
      await drop();
    };

    await connections.get<any>().insertInto('users').values({ id: ada.id, session_key: null }).execute();
  }, 120_000);
  afterAll(() => stop?.(), 60_000);

  async function send(path: string, json: unknown = {}): Promise<any> {
    const cookie = [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
    const response = await kernel.request(path, {
      method: 'POST',
      headers: { cookie, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(json),
    });

    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(';');
      const [name, ...value] = pair!.split('=');

      cookies.set(name!, value.join('='));
    }

    return response.json();
  }

  it('makes the stores of the provider on MySQL, and binds nothing for them', () => {
    expect(connections.options()).toMatchObject({ driver: 'mysql' });
    expect(container.make(SignInStore)).toBeInstanceOf(DatabaseSignIns);
    expect(container.make(PasswordResetTokenStore)).toBeInstanceOf(DatabasePasswordResetTokens);
    expect(container.make(AccessTokenStore)).toBeInstanceOf(DatabaseAccessTokens);
  });

  it('signs in, stays signed in on the next request, and again with the remember-me token alone', async () => {
    cookies = new Map();
    expect(await send('/who')).toEqual({ id: null });
    expect(await send('/login', { email: ada.email, password: 'wrong' })).toMatchObject({ signedIn: false });
    expect(await send('/login', { email: ada.email, password: 'secret', remember: true })).toEqual({ signedIn: true });
    expect(await send('/who')).toEqual({ id: 1 });
    const rows = await sql<{
      n: number;
      remembered: number;
    }>`select count(*) as n, count(remember_selector) as remembered from sign_ins where user_id = ${ada.id}`.execute(
      connections.get<any>(),
    );

    expect(Number(rows.rows[0]!.n)).toBe(1);
    expect(Number(rows.rows[0]!.remembered)).toBe(1);
    // A returning browser: the session is gone, the remember-me cookie is not.
    const remembered = new Map([...cookies].filter(([name]) => name.includes('remember')));

    expect(remembered.size).toBe(1);
    cookies = remembered;
    expect(await send('/who')).toEqual({ id: 1 });
  });

  it('issues and spends a password reset token once, and finds a personal access token by its plain text', async () => {
    const resets = container.make(PasswordResetTokenStore);
    const issued = await resets.create(ada.email, 0);

    expect(issued.ok).toBe(true);
    const token = issued.ok ? issued.value : '';

    expect((await resets.consume(ada.email, token, 3600)).ok).toBe(true);
    expect(await resets.consume(ada.email, token, 3600)).toEqual({ ok: false, error: { kind: 'invalid-token' } });
    const access = container.make(AccessTokenStore);
    const created = await access.create(ada.id, 'ci', { abilities: ['*'], expiresIn: null });

    expect((await access.find(created.plainText))?.name).toBe('ci');
    expect(await access.revoke(ada.id, created.token.id)).toBe(true);
    expect(await access.find(created.plainText)).toBeUndefined();
  });
});
