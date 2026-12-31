import { CacheServiceProvider } from '@marmeon/cache';
import { defineModule, Logger, type ServiceProviderClass } from '@marmeon/core';
import { Connections, DatabaseServiceProvider, Migrator } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { FetchServiceProvider } from '@marmeon/fetch';
import { Controller, defineRoutes, everyone, HttpServiceProvider, type HttpContext } from '@marmeon/http';
import { SessionServiceProvider, SessionStore, type SessionWrite, type SessionWriteResult } from '@marmeon/session';
import { MemorySessionStore } from '@marmeon/session/internal';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { tempDir, workspaceTempDir } from '../../../scripts/test/temp-dir.js';
import { defineOAuthProvider } from './definition.ts';
import { fakeOAuth } from './fake.ts';
import { OAuth, type OAuthRedirectOptions } from './oauth.ts';
import { OAuthServiceProvider } from './provider.ts';
import { activeEnv, definition, providerBringing } from './test-helpers/app.ts';
import { TOKEN_URL, tokenResponse } from './test-helpers/callback.ts';
import { recordingLogger } from './test-helpers/flow.ts';

/** What a test puts into the callback route. */
let hooks: {
  /** Awaited by the callback route once its session is loaded, before `callback()`. */
  before?: (params: URLSearchParams) => Promise<void>;
  userId?: number;
  /** What `callback()` threw. */
  thrown?: unknown;
};

beforeEach(() => {
  hooks = {};
});

/** The account a confirmation is for, as the fake's Microsoft provider names it: its tenant in front of the `sub`. */
const ACCOUNT = '11111111-2222-3333-4444-555555555555|42';

class StartController extends Controller {
  readonly #oauth: OAuth;
  constructor(oauth: OAuth) {
    super();
    this.#oauth = oauth;
  }

  async handle(ctx: HttpContext<{}, { provider: string }>) {
    const intent = new URL(ctx.request.url).searchParams.get('intent');
    const options = intent === 'confirm' ? { intent, userId: 7, account: ACCOUNT } : {};
    const result = await this.#oauth.redirect(ctx.params.provider, options as OAuthRedirectOptions);

    return result.ok ? this.redirect(result.value.href).status(303) : { error: result.error.kind };
  }
}

/** Answers with what `callback()` said: `ok` or the kind of the refusal. */
async function complete(oauth: OAuth, provider: string, params: URLSearchParams) {
  try {
    const options = hooks.userId === undefined ? {} : { userId: hooks.userId };
    const result = await oauth.callback(provider, params, options);

    return { outcome: result.ok ? 'ok' : result.error.kind };
  } catch (error) {
    hooks.thrown = error;
    throw error;
  }
}

class CallbackController extends Controller {
  readonly #oauth: OAuth;
  constructor(oauth: OAuth) {
    super();
    this.#oauth = oauth;
  }

  async handle(ctx: HttpContext<{}, { provider: string }>) {
    const params = new URL(ctx.request.url).searchParams;

    await hooks.before?.(params);

    return complete(this.#oauth, ctx.params.provider, params);
  }
}

class TransactionCallbackController extends Controller {
  readonly #oauth: OAuth;
  readonly #connections: Connections;
  constructor(oauth: OAuth, connections: Connections) {
    super();
    this.#oauth = oauth;
    this.#connections = connections;
  }

  async handle(ctx: HttpContext<{}, { provider: string }>) {
    const params = new URL(ctx.request.url).searchParams;

    return this.#connections.transaction(() => complete(this.#oauth, ctx.params.provider, params));
  }
}

interface Setup {
  readonly blocked?: boolean;
  readonly store?: SessionStore;
  readonly logger?: Logger;
}

const Mine = providerBringing('Mine', { idp: defineOAuthProvider(definition()) });
const BASE_PROVIDERS: readonly ServiceProviderClass[] = [
  EncryptionServiceProvider,
  HttpServiceProvider,
  SessionServiceProvider,
  FetchServiceProvider,
  OAuthServiceProvider,
  Mine,
];
const env = (extra: Record<string, string>) => ({ ...activeEnv('idp'), APP_KEY: generateKey(), LOG_LEVEL: 'silent', ...extra });

/** A browser at an app with sessions in memory and the two routes; without `blocked` there is no cache and no `block()`. */
async function boot({ blocked = false, store, logger }: Setup = {}) {
  const routes = defineRoutes((Route) => {
    Route.authorize(everyone).get('/auth/:provider/start', StartController);
    const callback = Route.authorize(everyone).get('/auth/:provider/callback', CallbackController);

    if (blocked) callback.block();
  });
  const app = await createTestApp(
    {
      root: tempDir('marmeon-oauth-once-'),
      discover: false,
      providers: blocked ? [...BASE_PROVIDERS, CacheServiceProvider] : BASE_PROVIDERS,
      modules: [defineModule({ name: 'social', routes })],
    },
    {
      env: env({ SESSION_DRIVER: 'memory', ...(blocked ? { CACHE_DRIVER: 'memory' } : {}) }),
      override: (container) => {
        if (store) container.instance(SessionStore, store);
        if (logger) container.instance(Logger, logger);
      },
    },
  );
  const tokens = { requests: 0, hold: async (): Promise<void> => {} };

  app.http.respond(TOKEN_URL, async () => {
    tokens.requests++;
    await tokens.hold();

    return tokenResponse();
  });

  return { app, browser: app.keepingCookies(), tokens };
}

/** Starts a flow of `idp` and answers the address the provider would send the browser back to, with its state. */
async function start(browser: TestApp, path = '/auth/idp/start') {
  const response = await browser.get(path).assertStatus(303);
  const state = new URL(response.headers.get('location')!).searchParams.get('state')!;

  return { state, callback: `/auth/idp/callback?${new URLSearchParams({ code: 'the-code', state })}` };
}

const outcomeOf = async (browser: TestApp, path: string): Promise<string> =>
  (await browser.get(path).assertOk()).json<{ outcome: string }>().outcome;

/** Holds every request until `count` of them have arrived, so all have loaded the session before any goes on. */
function meeting(count: number): () => Promise<void> {
  const all = Promise.withResolvers<void>();
  let arrived = 0;

  return () => {
    if (++arrived === count) all.resolve();

    return all.promise;
  };
}

/** A store that stops taking writes when a test says so. */
class ArmedStore extends MemorySessionStore {
  armed: 'reject' | 'foreign' | undefined;
  lastKey: string | undefined;

  override async write(key: string, data: string, write: SessionWrite): Promise<SessionWriteResult> {
    this.lastKey = key;
    if (this.armed === 'reject') throw new Error('the store is away');
    if (this.armed === 'foreign') {
      // Another process wrote the session in a newer format since this request loaded it.
      this.armed = undefined;
      await super.write(key, JSON.stringify({ _v: 99 }), write);

      return 'conflict';
    }

    return super.write(key, data, write);
  }
}

describe('a flow serves one callback', () => {
  it('two callbacks that both loaded the flow: one signs in, the other finds none, and the code is sent once', async () => {
    const { browser, tokens } = await boot();
    const { callback } = await start(browser);

    hooks.before = meeting(2);
    const outcomes = await Promise.all([outcomeOf(browser, callback), outcomeOf(browser, callback)]);

    expect({ outcomes: outcomes.sort(), tokens: tokens.requests }).toEqual({ outcomes: ['no-flow', 'ok'], tokens: 1 });
  });

  it('a callback that arrives while the provider is still answering the first finds no flow', async () => {
    const { browser, tokens } = await boot();
    const { callback } = await start(browser);
    const sent = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();

    tokens.hold = () => {
      // Only the first answer waits.
      if (tokens.requests > 1) return Promise.resolve();
      sent.resolve();

      return answer.promise;
    };

    const first = outcomeOf(browser, callback);

    await sent.promise;
    const second = await outcomeOf(browser, callback);

    answer.resolve();
    expect({ first: await first, second, tokens: tokens.requests }).toEqual({ first: 'ok', second: 'no-flow', tokens: 1 });
  });

  it('a flow whose check failed is spent for a callback that had loaded it too', async () => {
    const { browser, tokens } = await boot();
    const { callback, state } = await start(browser);
    const loaded = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();

    hooks.before = async (params) => {
      if (params.get('state') !== state) return;
      loaded.resolve();
      await released.promise;
    };

    const right = outcomeOf(browser, callback);

    await loaded.promise;
    const foreign = await outcomeOf(browser, '/auth/idp/callback?code=the-code&state=foreign');

    released.resolve();
    expect({ foreign, right: await right, tokens: tokens.requests }).toEqual({ foreign: 'invalid', right: 'no-flow', tokens: 0 });
  });

  it('sends no code when the session store does not take the write', async () => {
    const store = new ArmedStore();
    const { browser, tokens } = await boot({ store });
    const { callback } = await start(browser);

    store.armed = 'reject';
    await browser.get(callback).assertStatus(500);
    expect(tokens.requests).toBe(0);
    expect((hooks.thrown as Error | undefined)?.message).toBe('the store is away');
  });

  it('answers invalid and sends no code when the session cannot be written', async () => {
    const store = new ArmedStore();
    const logger = recordingLogger();
    const { browser, tokens } = await boot({ store, logger });
    const { callback, state } = await start(browser);

    store.armed = 'foreign';
    expect(await outcomeOf(browser, callback)).toBe('invalid');
    expect(tokens.requests).toBe(0);
    const refusals = logger.entries.filter((entry) => entry.includes('An OAuth callback was refused.'));

    expect(refusals).toEqual(['warn An OAuth callback was refused. {"provider":"idp","reason":"session"}']);
    for (const entry of logger.entries) {
      expect(entry).not.toContain(state);
      expect(entry).not.toContain('the-code');
    }
  });

  it('two confirmations at once: one counts', async () => {
    const { app, browser } = await boot();
    const fake = fakeOAuth(app).user('microsoft', { id: '42' }).reauthenticated('microsoft');
    const redirect = await browser.get('/auth/microsoft/start?intent=confirm').assertStatus(303);
    const callback = fake.callbackUrl(redirect);

    hooks.userId = 7;
    hooks.before = meeting(2);
    const outcomes = await Promise.all([outcomeOf(browser, callback), outcomeOf(browser, callback)]);

    expect(outcomes.sort()).toEqual(['no-flow', 'ok']);
  });

  it('works the same behind block()', async () => {
    const { browser, tokens } = await boot({ blocked: true });
    const { callback } = await start(browser);
    // No gate: block() lets the second request load the session only when the first is done.
    const outcomes = await Promise.all([outcomeOf(browser, callback), outcomeOf(browser, callback)]);

    expect({ outcomes: outcomes.sort(), tokens: tokens.requests }).toEqual({ outcomes: ['no-flow', 'ok'], tokens: 1 });
  });

  it('takes a flow the release before stored', async () => {
    const store = new ArmedStore();
    const { app, browser, tokens } = await boot({ store });

    await start(browser);
    // The record as that release wrote it, over the one of the start above.
    const issuedAt = Math.floor(app.clock.now() / 1000);
    const record =
      `{"_v":1,"_oauth_flow:idp":{"provider":"idp","state":"an-old-state","verifier":"an-old-verifier","intent":"sign-in",` +
      `"scopes":["profile"],"issuedAt":${issuedAt},"until":${issuedAt + 600}}}`;
    const stored = (await store.read(store.lastKey!))!;

    await store.write(store.lastKey!, record, { expectedVersion: stored.version, lifetimeSeconds: 600, userId: null });
    const callback = '/auth/idp/callback?code=the-code&state=an-old-state';

    expect(await outcomeOf(browser, callback)).toBe('ok');
    expect(await outcomeOf(browser, callback)).toBe('no-flow');
    expect(tokens.requests).toBe(1);
  });

  // docs/oauth.md#the-callback: the claim is a write of the session, and the app's own SQLite file has one connection.
  it('throws inside a transaction on the SQLite file that holds the sessions, and sends no code', async () => {
    const routes = defineRoutes((Route) => {
      Route.authorize(everyone).get('/auth/:provider/start', StartController);
      Route.authorize(everyone).get('/auth/:provider/callback', TransactionCallbackController);
    });
    const app = await createTestApp(
      {
        root: workspaceTempDir('marmeon-oauth-once-db-'),
        discover: false,
        providers: [...BASE_PROVIDERS, DatabaseServiceProvider],
        modules: [
          defineModule({ name: 'social', routes, migrations: new URL('../../session/stubs/migrations/', import.meta.url) }),
        ],
      },
      { env: env({ SESSION_DRIVER: 'database', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:' }) },
    );

    await app.application.container.make(Migrator).migrate();
    let requests = 0;

    app.http.respond(TOKEN_URL, () => {
      requests++;

      return tokenResponse();
    });
    const browser = app.keepingCookies();
    const { callback } = await start(browser);

    await browser.get(callback).assertStatus(500);
    expect(requests).toBe(0);
    expect((hooks.thrown as Error | undefined)?.name).toBe('InfrastructureTransactionError');
  });
});
