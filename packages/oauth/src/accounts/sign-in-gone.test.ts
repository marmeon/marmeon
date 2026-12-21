import {
  Auth,
  AuthServiceProvider,
  Hasher,
  SignedIn,
  SignedOut,
  TwoFactorState,
  UserProvider,
  type PasswordHash,
  type SecondFactor,
} from '@marmeon/auth';
import { Cache, CacheServiceProvider } from '@marmeon/cache';
import { createApplication, defineModule, listen, type Application, type Container, type ServiceProvider } from '@marmeon/core';
import { Connections, DatabaseServiceProvider, Migrator } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { FetchServiceProvider } from '@marmeon/fetch';
import { Controller, defineRoutes, everyone, HttpServiceProvider, type HttpContext } from '@marmeon/http';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { CsrfProtection, Session, SessionServiceProvider } from '@marmeon/session';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { OAuthServiceProvider } from '../provider.ts';
import { definition, providerBringing } from '../test-helpers/app.ts';
import { marked } from '../test-helpers/social-accounts.ts';
import { SocialAccountsServiceProvider } from './provider.ts';
import { SocialAccounts } from './social-accounts.ts';
import { SocialAccountStore } from './store.ts';
import { SocialUserProvider } from './users.ts';

// The whole provider sign-in on a booted app with the real `Auth`: what it leaves behind for a link that stands, and for one that is gone.

const AUTH_TABLES = new URL('../../../auth/src/__fixtures__/migrations/', import.meta.url);
const STUB = new URL('../../stubs/migrations/', import.meta.url);
const EMAIL = 'user1@example.com';
const account = { hash: null as PasswordHash | null, key: null as string | null };
const heard: string[] = [];
/** Runs at the second read of the account's second factors, the one a sign-in makes once the session is written. */
let atSecondRead: (() => Promise<void>) | undefined;
let reads = 0;

class Factors extends TwoFactorState {
  async factors(): Promise<readonly SecondFactor[]> {
    if (++reads === 2) await atSecondRead?.();

    return [];
  }

  async enabledSince(): Promise<Date | undefined> {
    return undefined;
  }

  async removeAll(): Promise<void> {}
}

const credentials = () => ({
  user: { id: 1, email: EMAIL, email_verified_at: new Date() },
  passwordHash: account.hash,
  sessionKey: account.key,
});

class Provides implements ServiceProvider {
  register(container: Container): void {
    container.bind(
      UserProvider,
      () =>
        ({
          findById: async (id: number) => (id === 1 ? credentials() : undefined),
          findForSignIn: async (email: string) => (email === EMAIL ? credentials() : undefined),
          updatePasswordHash: async () => false,
          updateSessionKey: async (_: number, key: string) => {
            account.key = key;

            return true;
          },
          updateEverySessionKey: async () => ({ accounts: 0, sampleId: undefined }),
        }) as never,
    );
    container.bind(SocialUserProvider, () => ({}) as never);
  }
}

class RecordIn {
  handle() {
    heard.push('in');
  }
}

class RecordOut {
  handle() {
    heard.push('out');
  }
}

class Social extends Controller {
  readonly #accounts: SocialAccounts;
  constructor(accounts: SocialAccounts) {
    super();
    this.#accounts = accounts;
  }

  async handle() {
    const result = await this.#accounts.signIn(marked('sign-in', { provider: 'gh', email: EMAIL }));

    return { answer: result.ok ? result.value.kind : result.error.kind };
  }
}

/** Leaves something in the guest's session, so that the browser has one. */
class Visit extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  async handle() {
    const seen = this.#session.has('visited');

    this.#session.put('visited', true);

    return { seen };
  }
}

class Me extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle() {
    return { user: (await this.#auth.id()) ?? null };
  }
}

class Password extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle(ctx: HttpContext) {
    const { password } = (await ctx.input()) as { password: string };
    const result = await this.#auth.attempt(EMAIL, password);

    return { kind: result.ok ? 'ok' : result.error.kind };
  }
}

const routes = defineRoutes((Root) => {
  const Route = Root.authorize(everyone);

  Route.post('/social', Social);
  Route.post('/password', Password);
  Route.post('/visit', Visit);
  Route.post('/me', Me);
});

describe('a provider sign-in on a booted app, with a link that stands or is gone', () => {
  let app: Application;
  let store: SocialAccountStore;
  let kernel: ReturnType<typeof createHttpKernel>;

  beforeAll(async () => {
    app = await createApplication(
      {
        root: workspaceTempDir('marmeon-oauth-gone-'),
        discover: false,
        providers: [
          EncryptionServiceProvider,
          HttpServiceProvider,
          ServerServiceProvider,
          SessionServiceProvider,
          DatabaseServiceProvider,
          CacheServiceProvider,
          AuthServiceProvider,
          FetchServiceProvider,
          OAuthServiceProvider,
          providerBringing('Providers', { gh: () => definition() }),
          SocialAccountsServiceProvider,
          Provides,
        ],
        modules: [
          defineModule({
            name: 'auth-gone-test',
            routes,
            migrations: AUTH_TABLES,
            listeners: [listen(SignedIn, RecordIn), listen(SignedOut, RecordOut)],
          }),
        ],
      },
      {
        env: {
          NODE_ENV: 'test',
          APP_KEY: generateKey(),
          APP_URL: 'https://app.example.com',
          OAUTH_GH_CLIENT_ID: 'client',
          OAUTH_GH_CLIENT_SECRET: 'secret',
          SESSION_DRIVER: 'memory',
          SESSION_LOTTERY: '0/1',
          LOG_LEVEL: 'silent',
          CACHE_DRIVER: 'memory',
          DB_DRIVER: 'sqlite',
          DB_DATABASE: ':memory:',
          HASH_ARGON_MEMORY_KB: '1024',
          HASH_ARGON_TIME: '1',
          AUTH_LOGIN_ATTEMPTS_PER_MINUTE: '60',
          AUTH_ACCOUNT_SIGN_INS_PER_DAY: '10',
        },
        override: (container: Container) => {
          container.make(CsrfProtection).disable();
          container.instance(TwoFactorState, new Factors());
        },
      },
    );
    await app.container.make(Migrator).migrate();
    // A second run, as in confirm.test.ts: the stub's name sorts before the tables it points at.
    await new Migrator(
      { modules: [{ name: 'oauth', migrations: STUB }], root: '/' } as unknown as Application,
      app.container.make(Connections),
    ).migrate();
    store = app.container.make(SocialAccountStore);
    kernel = createHttpKernel(app);
    account.hash = await app.container.make(Hasher).make('secret');
    await app.container.make(Connections).get<any>().insertInto('users').values({ id: 1 }).execute();
  });
  afterAll(async () => {
    await app[Symbol.asyncDispose]();
  });

  // One browser with its cookies, as the one that comes back from the provider with the session the flow began in.
  const jar = new Map<string, string>();
  const send = async (path: string, body: unknown = {}) => {
    const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
    const response = await kernel.request(path, {
      method: 'POST',
      headers: { cookie, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(';');
      const [name, value] = pair!.split('=') as [string, string];

      jar.set(name, value);
    }

    return response.json();
  };

  beforeEach(async () => {
    jar.clear();
    heard.length = 0;
    reads = 0;
    atSecondRead = undefined;
    await app.container.make(Cache).flush();
    await store.removeAll(1 as never);
    await send('/visit');
  });

  /** Uses up the account's daily count: the next password sign-in is throttled unless something clears it. */
  const useUpTheCount = async () => {
    for (let i = 0; i < 10; i++) expect(await send('/password', { password: 'wrong' })).toEqual({ kind: 'invalid-credentials' });
  };

  it('signs nobody in, announces nothing and keeps the count of password sign-ins', async () => {
    await store.create(1 as never, marked('sign-in', { provider: 'gh' }));
    await useUpTheCount();
    const touch = store.touch.bind(store);

    // The link is deleted between the note of the sign-in and the check of the link.
    vi.spyOn(store, 'touch').mockImplementationOnce(async (id, user) => {
      const touched = await touch(id, user);

      await store.removeAll(1 as never);

      return touched;
    });

    expect(await send('/social')).toEqual({ answer: 'account-exists' });
    expect(heard).toEqual([]);
    expect(await send('/visit')).toEqual({ seen: true });
    expect(await send('/password', { password: 'secret' })).toEqual({ kind: 'throttled' });
  });

  it('takes the sign-in back when the account is unlinked while it runs', async () => {
    await store.create(1 as never, marked('sign-in', { provider: 'gh' }));
    await useUpTheCount();
    atSecondRead = () => store.removeAll(1 as never).then(() => {});

    expect(await send('/social')).toEqual({ answer: 'account-exists' });
    expect(await send('/me')).toEqual({ user: null });
    expect(heard).toEqual([]);
    expect(await send('/visit')).toEqual({ seen: true });
    expect(await send('/password', { password: 'secret' })).toEqual({ kind: 'throttled' });
  });

  it('announces the sign-in of a link that stands, and clears the count', async () => {
    await store.create(1 as never, marked('sign-in', { provider: 'gh' }));
    await useUpTheCount();

    expect(await send('/social')).toEqual({ answer: 'signed-in' });
    expect(heard).toEqual(['in']);
    expect(await send('/password', { password: 'secret' })).toEqual({ kind: 'ok' });
  });
});
