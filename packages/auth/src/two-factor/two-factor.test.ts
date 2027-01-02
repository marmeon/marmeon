import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { RateLimiter } from '@marmeon/cache';
import { Clock, createApplication, defineModule, listen, Logger, type Container } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { CacheServiceProvider } from '@marmeon/cache';
import { Connections, DatabaseServiceProvider, Migrator, secret } from '@marmeon/database';
import { AesGcmEncrypter, Encrypter, EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider, type HttpContext } from '@marmeon/http';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { CsrfProtection, Session, SessionServiceProvider } from '@marmeon/session';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AccountSessions,
  authenticate,
  Auth,
  AuthServiceProvider,
  Hasher,
  SignedIn,
  PasswordHasher,
  RecoveryCodesGenerated,
  RecoveryCodeUsed,
  SignInStore,
  TwoFactorChallengeFailed,
  TwoFactorDisabled,
  TwoFactorEnabled,
  TwoFactorState,
  TwoFactorStore,
  UserProvider,
  type Credentials,
  type PasswordHash,
} from '../index.ts';
import { authenticatedSession, twoFactorCode } from '../testing.ts';
import { TWO_FACTOR_TABLE, RECOVERY_CODES_TABLE, type RecoveryCodeTable, type TwoFactorTable } from './store.ts';
import { SessionFingerprints } from '../fingerprint.ts';
import { twoFactor } from './middleware.ts';
import { TwoFactor, type ConfirmError } from './two-factor.ts';
import { collectUnhandledRejections, failingLogger, SINK_FAILURES, settle } from '../test-helpers/failing-logger.ts';
import { failingCount } from '../test-helpers/failing-count.ts';
import { openRoutes } from '../test-helpers/open-routes.ts';
import { twoFactorState } from '../test-helpers/stores.ts';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';

interface TestUser {
  id: number;
  name: string;
  email: string;
}

declare module '../user.ts' {
  interface AuthTypes {
    user: TestUser;
  }
}

/** Accounts in memory that keep the whole `UserProvider` contract; `keys` holds the session keys (an account without one has `null`). */
class MemoryUsers implements UserProvider<TestUser> {
  readonly rows = new Map<number, { user: TestUser; hash: PasswordHash | null }>();
  readonly keys = new Map<number, string>();
  async findById(id: number): Promise<Credentials<TestUser> | undefined> {
    const row = this.rows.get(Number(id));

    return row && { user: row.user, passwordHash: row.hash, sessionKey: this.keys.get(Number(id)) ?? null };
  }

  async findForSignIn(email: string): Promise<Credentials<TestUser> | undefined> {
    for (const row of this.rows.values())
      if (row.user.email === email)
        return { user: row.user, passwordHash: row.hash, sessionKey: this.keys.get(row.user.id) ?? null };

    return undefined;
  }

  async updatePasswordHash(
    id: number,
    hash: PasswordHash,
    options: { readonly expected?: PasswordHash; readonly sessionKey?: string; readonly expectedSessionKey?: string | null } = {},
  ): Promise<boolean> {
    const row = this.rows.get(Number(id));

    if (!row || (options.expected !== undefined && row.hash !== options.expected)) return false;
    if (
      options.sessionKey !== undefined &&
      options.expectedSessionKey !== undefined &&
      (this.keys.get(Number(id)) ?? null) !== options.expectedSessionKey
    )
      return false;
    row.hash = hash;
    if (options.sessionKey !== undefined) this.keys.set(Number(id), options.sessionKey);

    return true;
  }

  async updateSessionKey(id: number, key: string, expected: string | null | undefined): Promise<boolean> {
    if (expected !== undefined && (this.keys.get(Number(id)) ?? null) !== expected) return false;
    this.keys.set(Number(id), key);

    return true;
  }

  async updateEverySessionKey(key: string): Promise<{ accounts: number; sampleId: number }> {
    for (const id of this.rows.keys()) this.keys.set(id, key);

    return { accounts: this.rows.size, sampleId: 1 };
  }
}

const events: object[] = [];

class RecordEvent {
  handle(event: object) {
    events.push(event);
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

class LoginAsController extends Controller {
  readonly #auth: Auth;
  readonly #users: UserProvider;
  constructor(auth: Auth, users: UserProvider) {
    super();
    this.#auth = auth;
    this.#users = users;
  }

  async handle(ctx: HttpContext) {
    const { id } = (await ctx.input()) as { id: number };

    return { result: await this.#auth.signIn((await this.#users.findById(id as never))!.user) };
  }
}

/** One controller for every `TwoFactor` call: `/tf/<method>` with the arguments as JSON. */
class TwoFactorController extends Controller {
  readonly #twoFactor: TwoFactor;
  readonly #auth: Auth;
  constructor(twoFactor: TwoFactor, auth: Auth) {
    super();
    this.#twoFactor = twoFactor;
    this.#auth = auth;
  }

  async handle(ctx: HttpContext) {
    const { method } = ctx.params as { method: string };
    const body = (await ctx.input()) as Record<string, any>;

    try {
      switch (method) {
        case 'challenge': {
          const done = await this.#twoFactor.challenge(body as never);

          return done.ok ? { ok: true, id: done.value.id } : { ok: false, ...done.error };
        }

        case 'confirm': {
          const done = await this.#twoFactor.confirm(body.code, body.password ?? 'secret');

          return done.ok ? { ok: true, ...done.value } : { ok: false, ...done.error };
        }

        case 'begin':
          return await this.#twoFactor.begin();
        case 'setup':
          return (await this.#twoFactor.setup()) ?? null;
        case 'step-up':
          return await this.#twoFactor
            .stepUp(body as never)
            .then((done) => (done.ok ? { ok: true } : { ok: false, ...done.error }));
        case 'status':
          return await this.#twoFactor.status();
        case 'regenerate':
          return await this.#twoFactor
            .regenerateRecoveryCodes(body.password ?? 'secret')
            .then((done) => (done.ok ? { codes: done.value } : { codes: null, ...done.error }));
        case 'disable':
          return { disabled: (await this.#twoFactor.disable(body.password)).ok };
        case 'disable-result': {
          const disabled = await this.#twoFactor.disable(body.password);

          return disabled.ok ? { error: null } : { error: disabled.error };
        }

        case 'recent-proof':
          await this.#twoFactor.requireRecentProof('changeEmail');

          return { ok: true };
        case 'confirm-password':
          return { confirmed: (await this.#auth.checkPassword(body.password)).ok };
        case 'who':
          return { id: (await this.#auth.user())?.id ?? null };
        default:
          return { unknown: method };
      }
    } catch (error) {
      return Response.json({ thrown: (error as Error).message }, { status: 500 });
    }
  }
}

/** Writes whatever the request says into the session's proof of the second factor — to see how the middleware reads bad data. */
class SetProof extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  async handle(ctx: HttpContext) {
    this.#session.put('_auth_two_factor_at', ((await ctx.input()) as { value: unknown }).value as never);

    return { set: true };
  }
}

class Page extends Controller {
  handle() {
    return { page: true };
  }
}

const routes = openRoutes((Route) => {
  Route.post('/login', LoginController).name('auth.login');
  // Pages for the middleware: the one it sends people to, and areas behind it (the second one asks again after a minute).
  Route.post('/set-proof', SetProof);
  Route.get('/account/two-factor', Page).name('test.setup');
  Route.get('/account/verify', Page).name('test.verify');
  const signedIn = Route.middleware(authenticate());

  signedIn.middleware(twoFactor({ setup: 'test.setup', verify: 'test.verify' })).get('/area', Page);
  signedIn.middleware(twoFactor({ setup: 'test.setup', verify: 'test.verify' })).post('/area', Page);
  signedIn.middleware(twoFactor({ setup: 'test.setup', verify: 'test.verify', maxAge: { minutes: 1 } })).get('/area-fresh', Page);
  signedIn.middleware(twoFactor({ setup: 'test.setup', verify: 'test.verify', maxAge: { days: 7 } })).get('/area-week', Page);
  // Without authenticate() before it, which the types ask for: whoever is not signed in must still be refused.
  Route.middleware(twoFactor({ setup: 'test.setup', verify: 'test.verify' }) as never).get('/area-bare', Page);
  Route.post('/login-as', LoginAsController);
  Route.post('/tf/:method', TwoFactorController);
});

const ada: TestUser = { id: 1, name: 'Ada', email: 'ada@example.com' };
const bob: TestUser = { id: 2, name: 'Bob', email: 'bob@example.com' };
const CHEAP = { HASH_ARGON_MEMORY_KB: '1024', HASH_ARGON_TIME: '1' };

async function boot(
  env: Record<string, string> = {},
  options: { state?: 'unbound' | TwoFactorState; users?: MemoryUsers; clock?: TestClock; logger?: Logger } = {},
) {
  const users = options.users ?? new MemoryUsers();
  const appKey = env.APP_KEY ?? generateKey();
  const application = await createApplication(
    {
      root: workspaceTempDir('marmeon-two-factor-'),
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
          name: 'two-factor-test',
          routes,
          migrations: new URL('../__fixtures__/migrations/', import.meta.url),
          listeners: [
            SignedIn,
            TwoFactorEnabled,
            TwoFactorDisabled,
            RecoveryCodesGenerated,
            RecoveryCodeUsed,
            TwoFactorChallengeFailed,
          ].map((event) => listen(event as never, RecordEvent)),
        }),
      ],
    },
    {
      env: {
        NODE_ENV: 'test',
        APP_KEY: appKey,
        APP_NAME: 'Acme',
        SESSION_DRIVER: 'memory',
        SESSION_LOTTERY: '0/1',
        LOG_LEVEL: 'silent',
        DB_DATABASE: ':memory:',
        CACHE_DRIVER: 'memory',
        ...CHEAP,
        ...env,
      },
      override: (container: Container) => {
        container.make(CsrfProtection).disable();
        if (options.clock) container.instance(Clock, options.clock);
        if (options.logger) container.instance(Logger, options.logger);
        container.instance(UserProvider, users as UserProvider);
        if (options.state === undefined) container.bind(TwoFactorState, TwoFactorStore);
        else if (options.state !== 'unbound') container.instance(TwoFactorState, options.state);
        container.scoped(TwoFactor);
      },
    },
  );

  await application.container.make(Migrator).migrate();
  const kernel = createHttpKernel(application);
  const hasher = application.container.make(Hasher);

  for (const user of [ada, bob]) users.rows.set(user.id, { user, hash: await hasher.make('secret') });

  const browser = (jar: Map<string, string> = new Map()) => {
    const send = async (path: string, json: unknown = {}) => {
      const response = await kernel.request(path, {
        method: 'POST',
        headers: {
          cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify(json),
      });

      for (const header of response.headers.getSetCookie()) {
        const [pair, ...attributes] = header.split(';');
        const [name, value] = pair!.split('=') as [string, string];

        if (value === '' || attributes.some((attribute) => /max-age=0\b/i.test(attribute.trim()))) jar.delete(name);
        else jar.set(name, value);
      }

      return (await response.json()) as Record<string, any>;
    };
    /** A GET that is not followed: the status, where it points, and the JSON answer when the client asked for it. */
    const visit = async (
      path: string,
      { json = false, headers = {} }: { json?: boolean; headers?: Record<string, string> } = {},
    ) => {
      const response = await kernel.request(path, {
        headers: {
          cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
          ...(json ? { accept: 'application/json' } : {}),
          ...headers,
        },
      });

      for (const header of response.headers.getSetCookie()) {
        const [pair, ...attributes] = header.split(';');
        const [name, value] = pair!.split('=') as [string, string];

        if (value === '' || attributes.some((attribute) => /max-age=0\b/i.test(attribute.trim()))) jar.delete(name);
        else jar.set(name, value);
      }

      const body =
        json || response.status === 200
          ? ((await response.json().catch(() => undefined)) as Record<string, any> | undefined)
          : undefined;

      return { status: response.status, location: response.headers.get('location'), body };
    };
    const tf = (method: string, json: unknown = {}) => send(`/tf/${method}`, json);
    const login = (email = ada.email, password = 'secret', remember = false) => send('/login', { email, password, remember });

    return { send, tf, login, visit, jar };
  };

  const connections = application.container.make(Connections);
  /** A remember-me token on a new sign-in of Ada, made right now — as another device's sign-in would. */
  const issueToken = async () => {
    const signIns = application.container.make(SignInStore);
    const user = (await users.findById(1))!;

    return signIns.issueToken(1, await signIns.create({ userId: 1, userAgent: 'racer' }), {
      until: new Date(Date.now() + 86_400_000),
      fingerprint: application.container.make(SessionFingerprints).of(user),
    });
  };
  /** The sign-ins that hold a remember-me token. */
  const tokenRows = () =>
    connections.get<any>().selectFrom('sign_ins').select('id').where('remember_selector', 'is not', null).execute();

  return {
    application,
    users,
    browser,
    connections,
    store: application.container.make(TwoFactorStore),
    appKey,
    issueToken,
    tokenRows,
  };
}

type Booted = Awaited<ReturnType<typeof boot>>;
type Browser = ReturnType<Booted['browser']>;
const inSeconds = (seconds: number) => new Date(Date.now() + seconds * 1000);

/** Signs `email` in and turns the authenticator on, as a settings page would. */
async function enable(booted: Booted, email = ada.email, remember = false) {
  const b = booted.browser();

  await b.login(email, 'secret', remember);
  const setup = await b.tf('begin');
  const confirmed = await b.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' });

  expect(confirmed.ok, JSON.stringify(confirmed)).toBe(true);

  return { b, secret: setup.secret as string, recoveryCodes: confirmed.recoveryCodes as string[] };
}

/** A fresh browser that typed the password and now waits for the factor. */
async function waiting(booted: Booted, email = ada.email, password = 'secret'): Promise<Browser> {
  const b = booted.browser();
  const answer = await b.login(email, password);

  expect(answer).toMatchObject({ signedIn: false, error: { kind: 'two-factor-required' } });

  return b;
}

// The clock stands still, five seconds into a 30-second code step: a code made "now" and one made "now + 30 s"
// are always neighbouring steps, however slow the machine is.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Math.floor(Date.now() / 30_000) * 30_000 + 5_000 });
});

afterEach(() => {
  vi.useRealTimers();
  events.length = 0;
});

describe('TwoFactorChallengeFailed', () => {
  it('takes the user, the details and the time, in that order', () => {
    const at = new Date('2030-01-02T03:04:05Z');

    expect(new TwoFactorChallengeFailed(ada, { during: 'step-up', ip: '203.0.113.9' }, at)).toMatchObject({
      during: 'step-up',
      ip: '203.0.113.9',
      at,
    });
    expect(new TwoFactorChallengeFailed(ada)).toMatchObject({ during: 'sign-in', ip: null });
  });
});

describe('TwoFactor: setting up', () => {
  it("begins with a key, an otpauth URI for the app's name and a QR path — nothing is in force yet", async () => {
    const booted = await boot();
    const b = booted.browser();

    await b.login();
    const setup = await b.tf('begin');

    expect(setup.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(setup.uri).toBe(
      `otpauth://totp/Acme:ada%40example.com?secret=${setup.secret}&issuer=Acme&algorithm=SHA1&digits=6&period=30`,
    );
    expect(setup.qr).toMatchObject({ size: expect.any(Number), path: expect.stringMatching(/^M\d/) });
    expect(await b.tf('setup')).toEqual(setup); // a reloaded page shows the same key
    expect(await b.tf('status')).toEqual({ factors: [], settingUpTotp: true, recoveryCodesLeft: 0 });
  });

  it('stores the key encrypted and bound to the account — never in clear', async () => {
    const booted = await boot();
    const b = booted.browser();

    await b.login();
    const { secret: key } = await b.tf('begin');
    const [row] = await booted.connections
      .get<{ [TWO_FACTOR_TABLE]: TwoFactorTable }>()
      .selectFrom(TWO_FACTOR_TABLE)
      .select((eb) => [secret(eb, 'secret')])
      .execute();

    expect(row!.secret).not.toContain(key);
    expect(await booted.application.container.make(Encrypter).decrypt(row!.secret, 'marmeon-auth:two-factor:1')).toBe(key);
  });

  it('asks for the password again to make new recovery codes: a wrong or empty one changes nothing, and tries are counted', async () => {
    const booted = await boot();
    const { b } = await enable(booted);
    const before = await booted.connections.get<any>().selectFrom('two_factor_recovery_codes').selectAll().execute();

    expect(await b.tf('regenerate', { password: '' })).toMatchObject({ codes: null, kind: 'invalid-password' });
    for (let attempt = 0; attempt < 5; attempt++)
      expect(await b.tf('regenerate', { password: 'wrong' })).toMatchObject({ codes: null, kind: 'invalid-password' });
    expect(await booted.connections.get<any>().selectFrom('two_factor_recovery_codes').selectAll().execute()).toEqual(before);
    expect(await b.tf('regenerate', { password: 'secret' })).toMatchObject({
      codes: null,
      kind: 'throttled',
      retryAfterSeconds: expect.any(Number),
    });
    expect(await booted.connections.get<any>().selectFrom('two_factor_recovery_codes').selectAll().execute()).toEqual(before);
  });

  it('needs a recently typed password to begin, to show the key again and to make new recovery codes', async () => {
    const booted = await boot();
    const { b, secret } = await enable(booted);

    vi.useFakeTimers({ toFake: ['Date'], now: inSeconds(901) });
    for (const method of ['begin', 'setup', 'regenerate']) {
      expect(await b.tf(method), method).toMatchObject({ thrown: expect.stringContaining('recent confirmation') });
    }

    expect(await b.tf('confirm-password', { password: 'secret' })).toEqual({ confirmed: true });
    expect(await b.tf('step-up', { code: twoFactorCode(secret) })).toEqual({ ok: true });
    expect(await b.tf('regenerate')).toMatchObject({ codes: expect.any(Array) });
  });

  it('an unconfirmed setup changes nothing about signing in', async () => {
    const booted = await boot();
    const b = booted.browser();

    await b.login();
    await b.tf('begin');
    const other = booted.browser();

    expect(await other.login()).toEqual({ signedIn: true });
  });

  it('confirms with the first code: the factor is on, ten recovery codes are shown once, this session counts as having proven it', async () => {
    const booted = await boot();
    const { b, recoveryCodes } = await enable(booted);

    expect(recoveryCodes).toHaveLength(10);
    expect(recoveryCodes[0]).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/);
    expect(await b.tf('status')).toEqual({ factors: ['totp'], settingUpTotp: false, recoveryCodesLeft: 10 });
    expect(events.some((event) => event instanceof TwoFactorEnabled && event.factor === 'totp')).toBe(true);
    expect(events.some((event) => event instanceof RecoveryCodesGenerated)).toBe(true);
    expect(await booted.store.remainingRecoveryCodes(1)).toBe(10);
  });

  it('refuses a wrong code and a confirmation nobody began; the factor stays off', async () => {
    const booted = await boot();
    const b = booted.browser();

    await b.login();
    expect(await b.tf('confirm', { code: '123456', password: 'secret' })).toEqual({ ok: false, kind: 'not-started' });
    const { secret: key } = await b.tf('begin');
    const wrong = twoFactorCode(key) === '000000' ? '111111' : '000000';

    expect(await b.tf('confirm', { code: wrong, password: 'secret' })).toEqual({ ok: false, kind: 'invalid-code' });
    expect(await b.tf('status')).toMatchObject({ factors: [], settingUpTotp: true });
  });

  it('refuses to begin when an authenticator is already on', async () => {
    const booted = await boot();
    const { b } = await enable(booted);

    expect(await b.tf('begin')).toMatchObject({ thrown: expect.stringContaining('already on') });
  });

  it('new recovery codes replace all the old ones', async () => {
    const booted = await boot();
    const { b, recoveryCodes } = await enable(booted);
    const { codes } = await b.tf('regenerate');

    expect(codes).toHaveLength(10);
    const second = await waiting(booted);

    expect(await second.tf('challenge', { recoveryCode: recoveryCodes[0] })).toMatchObject({ ok: false, kind: 'invalid-code' });
    expect(await second.tf('challenge', { recoveryCode: codes[0] })).toEqual({ ok: true, id: 1 });
  });

  it('a remember-me token another device got before two-factor was turned on no longer signs in', async () => {
    const booted = await boot();
    const otherDevice = booted.browser();

    await otherDevice.login(ada.email, 'secret', true); // made before the factor existed
    const thisDevice = booted.browser();

    await thisDevice.login(ada.email, 'secret', true);
    const setup = await thisDevice.tf('begin');

    await thisDevice.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' });
    const cookie = (b: Browser) => new Map([['marmeon_remember', b.jar.get('marmeon_remember')!]]);

    // The other device comes back with only its remember-me cookie: it signs nobody in.
    expect(await booted.browser(cookie(otherDevice)).tf('who')).toEqual({ id: null });
    // A token made before the factor proved none, this device's own included: signing in again with the code makes a new one.
    expect(await booted.browser(cookie(thisDevice)).tf('who')).toEqual({ id: null });
  });

  it("answers signed-out, not an error, when this device's remember-me cookie turns out to be a copy while the factor is confirmed", async () => {
    const booted = await boot();
    const b = booted.browser();

    await b.login(ada.email, 'secret', true);
    const setup = await b.tf('begin');

    // Somebody else rotated the cookie, and the owner's validator is past the grace window.
    await booted.browser(new Map([['marmeon_remember', b.jar.get('marmeon_remember')!]])).tf('who');
    await booted.connections
      .get<any>()
      .updateTable('sign_ins')
      .set({ remember_rotated_at: new Date(Date.now() - 3_600_000) })
      .execute();
    expect(await b.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' })).toMatchObject({
      ok: false,
      kind: 'signed-out',
    });
    expect(await b.tf('who')).toEqual({ id: null });
    expect(await booted.tokenRows()).toEqual([]);
  });

  it('a remember-me token made between signing out the other devices and switching the factor on is refused by its date', async () => {
    const booted = await boot();
    const { secret: key } = await (async () => {
      const b = booted.browser();

      await b.login();
      const setup = await b.tf('begin');
      // Another device signs in with "remember me" at the worst moment: after the old tokens went, before the factor is on.
      const confirm = booted.store.confirm.bind(booted.store);
      let raced: string | undefined;

      vi.spyOn(booted.store, 'confirm').mockImplementation(async (...args) => {
        raced = await booted.issueToken();
        await new Promise((resolve) => setTimeout(resolve, 10));

        return confirm(...args);
      });
      expect((await b.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' })).ok).toBe(true);
      expect(raced).toBeDefined();
      expect(await booted.browser(new Map([['marmeon_remember', raced!]])).tf('who')).toEqual({ id: null });

      return setup;
    })();

    expect(key).toBeDefined();
  });

  it('a remember-me token made in the very millisecond the factor was confirmed is refused', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const booted = await boot();
    const b = booted.browser();

    await b.login();
    const setup = await b.tf('begin');
    const confirm = booted.store.confirm.bind(booted.store);
    let raced: string | undefined;

    vi.spyOn(booted.store, 'confirm').mockImplementation(async (...args) => {
      raced = await booted.issueToken();

      return confirm(...args); // the clock is frozen: created_at and confirmed_at are the same instant
    });
    expect((await b.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' })).ok).toBe(true);
    const since = await booted.store.enabledSince(1);

    expect(since!.getTime()).toBe(Date.now());
    expect(await booted.browser(new Map([['marmeon_remember', raced!]])).tf('who')).toEqual({ id: null });
  });

  it('turning it on signs out the other sessions of the account and keeps this one', async () => {
    const booted = await boot();
    const other = booted.browser();

    await other.login();
    expect(await other.tf('who')).toEqual({ id: 1 });
    const thisDevice = booted.browser();

    await thisDevice.login();
    const setup = await thisDevice.tf('begin');

    expect((await thisDevice.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' })).ok).toBe(true);
    expect(await other.tf('who')).toEqual({ id: null });
    expect(await thisDevice.tf('who')).toEqual({ id: 1 });
  });

  it('takes the remember-me token of this device off its sign-in, and keeps the sign-in', async () => {
    const booted = await boot();
    const thisDevice = booted.browser();

    await thisDevice.login(ada.email, 'secret', true);
    expect(await booted.tokenRows()).toHaveLength(1);
    const setup = await thisDevice.tf('begin');

    expect((await thisDevice.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' })).ok).toBe(true);
    expect(await booted.tokenRows(), 'no token: it was made before the factor').toEqual([]);
    expect(
      await booted.connections.get<any>().selectFrom('sign_ins').select('id').execute(),
      'the sign-in of this device stays',
    ).toHaveLength(1);
    expect(await thisDevice.tf('who')).toEqual({ id: 1 });
  });

  it('a wrong password with the right code changes nothing and does not use the code up', async () => {
    const booted = await boot();
    const b = booted.browser();

    await b.login();
    const other = booted.browser();

    await other.login();
    const setup = await b.tf('begin');
    const code = twoFactorCode(setup.secret);

    expect(await b.tf('confirm', { code, password: 'wrong' })).toEqual({ ok: false, kind: 'invalid-password' });
    expect(await b.tf('status')).toMatchObject({ factors: [], settingUpTotp: true });
    expect(await other.tf('who')).toEqual({ id: 1 }); // not signed out
    expect((await booted.store.find(1))?.lastUsedStep).toBeNull();
    expect((await b.tf('confirm', { code, password: 'secret' })).ok).toBe(true); // the same code still works
  });

  it('begin() throws for an account without a password', async () => {
    const booted = await boot();

    booted.users.rows.set(1, { user: ada, hash: null });
    const b = booted.browser();

    expect(await b.send('/login-as', { id: 1 })).toEqual({ result: 'signed-in' }); // signed in by the app, as such accounts are
    expect(await b.tf('begin')).toMatchObject({ thrown: expect.stringContaining('with a password') });
  });

  it('begin() throws where no source of factors is bound, and confirm() rolls back a state that does not report the factor', async () => {
    const unbound = await boot({}, { state: 'unbound' });
    const a = unbound.browser();

    await a.login();
    expect(await a.tf('begin')).toMatchObject({ thrown: expect.stringContaining('source of factors') });

    const deaf = await boot({}, { state: twoFactorState() });
    const b = deaf.browser();

    await b.login();
    const setup = await b.tf('begin');

    expect(await b.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' })).toMatchObject({
      thrown: expect.stringContaining('rolled back'),
    });
    expect(await deaf.store.find(1)).toBeUndefined();
    expect(await deaf.store.remainingRecoveryCodes(1)).toBe(0);
  });
});

describe('TwoFactor: setting up, when it goes wrong', () => {
  it('a sign-in with the password between signing out and the commit is signed out again after it', async () => {
    const booted = await boot();
    const b = booted.browser();

    await b.login();
    const setup = await b.tf('begin');
    const racer = booted.browser();
    const confirm = booted.store.confirm.bind(booted.store);

    vi.spyOn(booted.store, 'confirm').mockImplementation(async (...args) => {
      // The factor is not committed yet: this sign-in, with "remember me", reads "no factor" and is signed in.
      expect(await racer.login(ada.email, 'secret', true)).toEqual({ signedIn: true });
      expect(await racer.tf('who')).toEqual({ id: 1 });

      return confirm(...args);
    });
    expect((await b.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' })).ok).toBe(true);
    expect(await racer.tf('who')).toEqual({ id: null }); // the session
    expect(await booted.browser(new Map([['marmeon_remember', racer.jar.get('marmeon_remember')!]])).tf('who')).toEqual({
      id: null,
    }); // and the token
  });

  it('a sign-in that read "no factor" but finishes after the commit is taken back, token and cookie included', async () => {
    let reads = 0;
    const state = twoFactorState({
      removeAll: async () => {},
      factors: async () => (reads++ === 0 ? [] : ['totp']),
      enabledSince: async () => undefined,
    });
    const booted = await boot({}, { state });
    const b = booted.browser();

    events.length = 0;
    expect(await b.login(ada.email, 'secret', true)).toMatchObject({
      signedIn: false,
      error: { kind: 'two-factor-required', factors: ['totp'] },
    });
    expect(events.filter((event) => event instanceof SignedIn)).toEqual([]); // no listener sees a sign-in that is taken back
    expect(await b.tf('who')).toEqual({ id: null });
    expect(b.jar.has('marmeon_remember')).toBe(false);
    expect(await booted.tokenRows()).toEqual([]);
    expect(
      await booted.connections.get<any>().selectFrom('sign_ins').select('id').execute(),
      'and the sign-in is taken back with it',
    ).toEqual([]);
  });

  it('fails closed when the second read of the factors throws: nobody stays signed in, no cookie, no token', async () => {
    let reads = 0;
    const state = twoFactorState({
      factors: async () => {
        if (reads++ === 0) return [];
        throw new Error('the database went away');
      },
    });
    const booted = await boot({}, { state });
    const b = booted.browser();

    await b.login(ada.email, 'secret', true); // answers 500
    expect(b.jar.has('marmeon_remember')).toBe(false);
    expect(await b.tf('who')).toEqual({ id: null });
    expect(await booted.tokenRows()).toEqual([]);
  });

  it('fails closed when forgetting the token throws: nobody stays signed in, and the token signs nobody in', async () => {
    let reads = 0;
    const factorSince = new Date(Date.now() + 60_000); // the commit that the second read saw, later than the token
    const state = twoFactorState({
      removeAll: async () => {},
      factors: async () => (reads++ === 0 ? [] : ['totp']),
      enabledSince: async () => (reads > 1 ? factorSince : undefined),
    });
    const booted = await boot({}, { state });
    const signIns = booted.application.container.make(SignInStore);
    let token: string | undefined;
    const issue = signIns.issueToken.bind(signIns);

    vi.spyOn(signIns, 'issueToken').mockImplementation(async (...args) => (token = await issue(...args)));
    vi.spyOn(signIns, 'forgetToken').mockRejectedValue(new Error('the database went away'));
    const b = booted.browser();

    await b.login(ada.email, 'secret', true); // answers 500
    expect(b.jar.has('marmeon_remember')).toBe(false);
    expect(await b.tf('who')).toEqual({ id: null });
    expect(token).toBeDefined();
    expect(await booted.browser(new Map([['marmeon_remember', token!]])).tf('who')).toEqual({ id: null }); // its row was ended first
  });

  it('a remember-me token whose time cannot be read is refused, not taken as a proof', async () => {
    let on = false;
    const state = twoFactorState({
      removeAll: async () => {},
      factors: async () => (on ? ['totp'] : []),
      enabledSince: async () => (on ? new Date(Date.now() - 60_000) : undefined),
    });
    const booted = await boot({}, { state });
    const first = booted.browser();

    await first.login(ada.email, 'secret', true);
    const cookie = first.jar.get('marmeon_remember')!;

    on = true;
    const signIns = booted.application.container.make(SignInStore);
    const consume = signIns.consume.bind(signIns);

    vi.spyOn(signIns, 'consume').mockImplementation(async (value) => {
      const result = await consume(value);

      return result.ok ? { ok: true, value: { ...result.value, createdAt: new Date(Number.NaN) } } : result;
    });
    const forget = vi.spyOn(signIns, 'forgetToken');
    const b = booted.browser(new Map([['marmeon_remember', cookie]]));

    expect(await b.tf('who')).toEqual({ id: null });
    expect(forget).toHaveBeenCalled();
    expect(b.jar.has('marmeon_remember')).toBe(false);
  });

  it("a remember-me token is refused when the factor's start time cannot be read", async () => {
    let on = false;
    const state = twoFactorState({
      removeAll: async () => {},
      factors: async () => (on ? ['totp'] : []),
      enabledSince: async () => (on ? new Date(Number.NaN) : undefined),
    });
    const booted = await boot({}, { state });
    const first = booted.browser();

    await first.login(ada.email, 'secret', true);
    on = true;
    const b = booted.browser(new Map([['marmeon_remember', first.jar.get('marmeon_remember')!]]));

    expect(await b.tf('who')).toEqual({ id: null });
    expect(b.jar.has('marmeon_remember')).toBe(false);
  });

  it('a remember-me token with an unreadable time is refused when the account has a factor but no start time', async () => {
    let on = false;
    const state = twoFactorState({
      removeAll: async () => {},
      factors: async () => (on ? ['totp'] : []),
      enabledSince: async () => undefined,
    });
    const booted = await boot({}, { state });
    const first = booted.browser();

    await first.login(ada.email, 'secret', true);
    on = true;
    const signIns = booted.application.container.make(SignInStore);
    const consume = signIns.consume.bind(signIns);

    vi.spyOn(signIns, 'consume').mockImplementation(async (value) => {
      const result = await consume(value);

      return result.ok ? { ok: true, value: { ...result.value, createdAt: new Date(Number.NaN) } } : result;
    });
    const b = booted.browser(new Map([['marmeon_remember', first.jar.get('marmeon_remember')!]]));

    expect(await b.tf('who')).toEqual({ id: null });
    expect(b.jar.has('marmeon_remember')).toBe(false);
  });

  it('logs and rethrows when the second sign-out after the commit fails — the factor stays on', async () => {
    const booted = await boot();
    const b = booted.browser();

    await b.login();
    const setup = await b.tf('begin');
    const signIns = booted.application.container.make(SignInStore);
    const endAll = signIns.endAll.bind(signIns);
    let calls = 0;

    vi.spyOn(signIns, 'endAll').mockImplementation(async (...args) => {
      // The first sign-out ends the other sign-ins before and after its key; the second one, after the commit, before its key.
      if (++calls === 3) throw new Error('the database went away');

      return endAll(...args);
    });
    expect(await b.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' })).toMatchObject({
      thrown: 'the database went away',
    });
    expect(await booted.store.factors(1)).toEqual(['totp']);
  });

  it('signIn() takes a sign-in back the same way', async () => {
    let reads = 0;
    const state = twoFactorState({
      removeAll: async () => {},
      factors: async () => (reads++ === 0 ? [] : ['totp']),
      enabledSince: async () => undefined,
    });
    const booted = await boot({}, { state });
    const b = booted.browser();

    events.length = 0;
    expect(await b.send('/login-as', { id: 1 })).toEqual({ result: 'two-factor-required' });
    expect(events.filter((event) => event instanceof SignedIn)).toEqual([]);
    expect(await b.tf('who')).toEqual({ id: null });
  });

  it("ends the other devices' remember-me tokens even when storing the confirmation fails afterwards", async () => {
    const booted = await boot();
    const otherDevice = booted.browser();

    await otherDevice.login(ada.email, 'secret', true);
    const thisDevice = booted.browser();

    await thisDevice.login();
    const setup = await thisDevice.tf('begin');

    vi.spyOn(booted.store, 'confirm').mockRejectedValue(new Error('the database went away'));
    expect(await thisDevice.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' })).toMatchObject({
      thrown: 'the database went away',
    });
    expect(await booted.browser(new Map([['marmeon_remember', otherDevice.jar.get('marmeon_remember')!]])).tf('who')).toEqual({
      id: null,
    });
  });

  it('checks the app name before storing anything', async () => {
    const booted = await boot({ APP_NAME: '' });
    const b = booted.browser();

    await b.login();
    expect(await b.tf('begin')).toMatchObject({ thrown: expect.stringContaining('APP_NAME') });
    expect(await b.tf('status')).toMatchObject({ settingUpTotp: false });
  });
});

describe('TwoFactor: the errors of confirm()', () => {
  it('names every kind', async () => {
    const booted = await boot();
    const b = booted.browser();

    await b.login();
    const kinds = new Set<ConfirmError['kind']>(['not-started', 'invalid-password', 'invalid-code', 'throttled', 'signed-out']);
    const kindOf = (error: ConfirmError): string => {
      switch (error.kind) {
        case 'not-started':
        case 'invalid-password':
        case 'invalid-code':
        case 'throttled':
        case 'signed-out':
          return error.kind;
        default:
          return error satisfies never;
      }
    };

    expect([...kinds].map((kind) => kindOf({ kind, retryAfterSeconds: 1 } as ConfirmError))).toEqual([...kinds]);
    expect(await b.tf('confirm', { code: '123456', password: 'secret' })).toMatchObject({ kind: 'not-started' });
  });
});

describe('TwoFactor: signing in', () => {
  it('a correct password then a code signs in, in a new session, with one SignedIn event', async () => {
    const booted = await boot();
    const { secret: key } = await enable(booted);
    const b = await waiting(booted);

    events.length = 0;
    expect(await b.tf('who')).toEqual({ id: null });
    expect(await b.tf('challenge', { code: twoFactorCode(key, inSeconds(30)) })).toEqual({ ok: true, id: 1 });
    expect(await b.tf('who')).toEqual({ id: 1 });
    expect(events.filter((event) => event instanceof SignedIn)).toHaveLength(1);
  });

  it('answers no-challenge without a waiting sign-in', async () => {
    const booted = await boot();
    const { secret: key } = await enable(booted);

    expect(await booted.browser().tf('challenge', { code: twoFactorCode(key) })).toEqual({ ok: false, kind: 'no-challenge' });
  });

  it('a wrong code counts down, tells the owner (event), and signs nobody in', async () => {
    const booted = await boot();

    await enable(booted);
    const b = await waiting(booted);

    events.length = 0;
    expect(await b.tf('challenge', { code: 'abcdef' })).toEqual({ ok: false, kind: 'invalid-code', attemptsLeft: 4 });
    expect(await b.tf('challenge', { code: '' })).toEqual({ ok: false, kind: 'invalid-code', attemptsLeft: 3 });
    expect(events.filter((event) => event instanceof TwoFactorChallengeFailed)).toHaveLength(2);
    expect(await b.tf('who')).toEqual({ id: null });
  });

  it('five wrong codes end the waiting sign-in: even the right code then finds nothing', async () => {
    const booted = await boot();
    const { secret: key } = await enable(booted);
    const b = await waiting(booted);
    const results = [];

    for (let i = 0; i < 5; i++) results.push(await b.tf('challenge', { code: '000000' }));
    expect(results.map((r) => r.attemptsLeft)).toEqual([4, 3, 2, 1, 0]);
    expect(await b.tf('challenge', { code: twoFactorCode(key, inSeconds(30)) })).toEqual({ ok: false, kind: 'no-challenge' });
  });

  it('throttles per account: the sixth try within a minute is refused before the code is looked at', async () => {
    const booted = await boot();
    const { secret: key } = await enable(booted);

    for (let round = 0; round < 1; round++) {
      const b = await waiting(booted);

      for (let i = 0; i < 5; i++) await b.tf('challenge', { code: '000000' });
    }

    // The enabling confirm() counted too and was cleared with its success; five wrong codes used this minute's five.
    const again = await waiting(booted);
    const refused = await again.tf('challenge', { code: twoFactorCode(key, inSeconds(30)) });

    expect(refused).toMatchObject({ ok: false, kind: 'throttled', retryAfterSeconds: expect.any(Number) });
    expect(refused.retryAfterSeconds).toBeGreaterThan(0);
    expect(await again.tf('who')).toEqual({ id: null });
  });

  it('throttles per account: the 21st try within an hour is refused, however spread out', async () => {
    const booted = await boot();
    const { secret: key } = await enable(booted);
    const start = Date.now();

    for (let round = 0; round < 4; round++) {
      vi.useFakeTimers({ toFake: ['Date'], now: start + round * 61_000 });
      const b = await waiting(booted);

      // The confirmation that turned the factor on counted as the first try of the hour.
      for (let i = 0; i < (round === 3 ? 4 : 5); i++)
        expect(await b.tf('challenge', { code: '000000' })).toMatchObject({ kind: 'invalid-code' });
    }

    vi.useFakeTimers({ toFake: ['Date'], now: start + 4 * 61_000 });
    const b = await waiting(booted);

    expect(await b.tf('challenge', { code: twoFactorCode(key, new Date(start + 4 * 61_000 + 30_000)) })).toMatchObject({
      ok: false,
      kind: 'throttled',
    });
  });

  it('a code works once — also for sign-ins waiting at the same moment', async () => {
    const booted = await boot();
    const { secret: key } = await enable(booted);
    const browsers = await Promise.all([1, 2, 3, 4].map(() => waiting(booted)));
    const code = twoFactorCode(key, inSeconds(30));
    const results = await Promise.all(browsers.map((b) => b.tf('challenge', { code })));

    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).every((r) => r.kind === 'invalid-code')).toBe(true);
  });

  it('the code that confirmed the setup does not sign in afterwards, and no older code after a newer one', async () => {
    const booted = await boot();
    const b0 = booted.browser();

    await b0.login();
    const { secret: key } = await b0.tf('begin');

    await b0.tf('confirm', { code: twoFactorCode(key), password: 'secret' });
    const first = await waiting(booted);

    expect(await first.tf('challenge', { code: twoFactorCode(key) })).toMatchObject({ ok: false, kind: 'invalid-code' });
    expect(await first.tf('challenge', { code: twoFactorCode(key, inSeconds(30)) })).toEqual({ ok: true, id: 1 });
    const second = await waiting(booted);

    expect(await second.tf('challenge', { code: twoFactorCode(key, inSeconds(-30)) })).toMatchObject({
      ok: false,
      kind: 'invalid-code',
    });
  });

  it('a recovery code signs in once and tells how many are left; the second use is refused', async () => {
    const booted = await boot();
    const { recoveryCodes } = await enable(booted);
    const first = await waiting(booted);

    events.length = 0;
    expect(await first.tf('challenge', { recoveryCode: recoveryCodes[3]!.toLowerCase().replaceAll('-', ' ') })).toEqual({
      ok: true,
      id: 1,
    });
    expect(events.find((event) => event instanceof RecoveryCodeUsed)).toMatchObject({ remaining: 9 });
    const second = await waiting(booted);

    expect(await second.tf('challenge', { recoveryCode: recoveryCodes[3] })).toMatchObject({ ok: false, kind: 'invalid-code' });
    expect(await second.tf('challenge', { recoveryCode: recoveryCodes[4] })).toEqual({ ok: true, id: 1 });
  });

  it('a recovery code whose count fails is not used up: the sign-in keeps waiting and the same code completes it', async () => {
    const booted = await boot();
    const { recoveryCodes } = await enable(booted);
    const b = await waiting(booted);
    const failure = new Error('The connection was lost.');
    const { proxied, state } = failingCount(booted.connections, RECOVERY_CODES_TABLE, failure);
    const failing = new TwoFactorStore(proxied, booted.application.container.make(Clock));
    const consume = TwoFactorStore.prototype.consumeRecoveryCode;
    const challenge = TwoFactor.prototype.challenge;
    const rejected: unknown[] = [];

    vi.spyOn(TwoFactorStore.prototype, 'consumeRecoveryCode').mockImplementationOnce((...args) => consume.apply(failing, args));
    vi.spyOn(TwoFactor.prototype, 'challenge').mockImplementationOnce(async function (this: TwoFactor, ...args) {
      return challenge.apply(this, args).catch((error: unknown) => {
        rejected.push(error);
        throw error;
      });
    });
    events.length = 0;

    expect(await b.tf('challenge', { recoveryCode: recoveryCodes[0] })).toEqual({ thrown: failure.message });
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toBe(failure);
    expect(state.thrown).toBe(1);
    expect(events.filter((event) => event instanceof RecoveryCodeUsed || event instanceof SignedIn)).toEqual([]);
    expect(await b.tf('who')).toEqual({ id: null });

    expect(await b.tf('challenge', { recoveryCode: recoveryCodes[0] })).toEqual({ ok: true, id: 1 });
    expect(events.find((event) => event instanceof RecoveryCodeUsed)).toMatchObject({ remaining: 9 });
  });

  it('a password changed between password and factor ends the waiting sign-in — whatever is sent, nothing is used up', async () => {
    const booted = await boot();
    const { secret: key, recoveryCodes } = await enable(booted);
    const b = await waiting(booted);
    const change = async (password: string, key: string) => {
      booted.users.rows.get(1)!.hash = await booted.application.container.make(Hasher).make(password);
      booted.users.keys.set(1, key); // a new password writes a new key with it
    };

    await change('another', 'key-of-another');
    const stepAfterEnable = (await booted.store.find(1))?.lastUsedStep;

    events.length = 0;
    expect(await b.tf('challenge', { code: twoFactorCode(key, inSeconds(30)) })).toEqual({ ok: false, kind: 'expired' });
    expect(await b.tf('who')).toEqual({ id: null });
    const second = await waiting(booted, ada.email, 'another');

    await change('a third', 'key-of-a-third');
    expect(await second.tf('challenge', { code: '000000' })).toEqual({ ok: false, kind: 'expired' }); // a wrong code too, and it is not counted as a failure
    const third = await waiting(booted, ada.email, 'a third');

    await change('a fourth', 'key-of-a-fourth');
    expect(await third.tf('challenge', { recoveryCode: recoveryCodes[0] })).toEqual({ ok: false, kind: 'expired' });
    expect(await booted.store.remainingRecoveryCodes(1)).toBe(10); // the recovery code is still good
    expect(events.filter((event) => event instanceof TwoFactorChallengeFailed || event instanceof RecoveryCodeUsed)).toEqual([]);
    expect((await booted.store.find(1))?.lastUsedStep).toBe(stepAfterEnable); // the code sent above was not used
  });

  it('AccountSessions.endEveryone() ends a waiting sign-in: the code is expired and nothing is used up', async () => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users });
    const { secret: key, recoveryCodes } = await enable(booted);
    const b = await waiting(booted);

    await booted.application.container.make(AccountSessions).endEveryone();
    expect(await b.tf('challenge', { code: twoFactorCode(key, inSeconds(30)) })).toEqual({ ok: false, kind: 'expired' });
    expect(await b.tf('who')).toEqual({ id: null });
    expect(await booted.store.remainingRecoveryCodes(1)).toBe(recoveryCodes.length);
  });

  it('a factor turned off on another device while a sign-in waits: neither the code nor a recovery code from before works, and nobody is signed in', async () => {
    const booted = await boot();
    const { b: device, secret: key, recoveryCodes } = await enable(booted);
    const waitingDevice = await waiting(booted);

    expect(await device.tf('disable', { password: 'secret' })).toEqual({ disabled: true });
    expect(await waitingDevice.tf('challenge', { code: twoFactorCode(key, inSeconds(30)) })).toMatchObject({
      ok: false,
      kind: 'invalid-code',
    });
    expect(await waitingDevice.tf('challenge', { recoveryCode: recoveryCodes[0] })).toMatchObject({
      ok: false,
      kind: 'invalid-code',
    });
    expect(await waitingDevice.tf('who')).toEqual({ id: null });
  });

  it('a factor of one account never finishes the waiting sign-in of another', async () => {
    const booted = await boot();
    const ada2 = await enable(booted, ada.email);

    await enable(booted, bob.email);
    const b = await waiting(booted, bob.email);

    // Ada's code against Bob's waiting sign-in: it is checked against Bob's own secret and fails.
    expect(await b.tf('challenge', { code: twoFactorCode(ada2.secret, inSeconds(30)) })).toMatchObject({
      ok: false,
      kind: 'invalid-code',
    });
  });

  it('a secret row copied to another account (another AAD) does not decrypt there', async () => {
    const booted = await boot();
    const { secret: key } = await enable(booted);
    const db = booted.connections.get<{ [TWO_FACTOR_TABLE]: TwoFactorTable }>();
    const [row] = await db
      .selectFrom(TWO_FACTOR_TABLE)
      .select((eb) => [secret(eb, 'secret')])
      .execute();

    await db
      .insertInto(TWO_FACTOR_TABLE)
      .values({
        user_id: 2,
        secret: row!.secret,
        confirmed_at: new Date(),
        last_used_step: null,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute();
    const b = await waiting(booted, bob.email);

    expect(await b.tf('challenge', { code: twoFactorCode(key, inSeconds(30)) })).toMatchObject({
      ok: false,
      kind: 'invalid-code',
    });
  });

  it('recovery codes work when the secret cannot be decrypted', async () => {
    const booted = await boot();
    const { recoveryCodes } = await enable(booted);

    await booted.connections.get<any>().updateTable(TWO_FACTOR_TABLE).set({ secret: 'garbage' }).execute();
    const b = await waiting(booted);

    expect(await b.tf('challenge', { code: '123456' })).toMatchObject({ ok: false, kind: 'invalid-code' });
    expect(await b.tf('challenge', { recoveryCode: recoveryCodes[0] })).toEqual({ ok: true, id: 1 });
  });

  it('warns, naming the user and no secret, when the secret sits under a key that was removed', async () => {
    const booted = await boot();
    const { secret: key } = await enable(booted);
    const warn = vi.spyOn(booted.application.container.make(Logger), 'warn');
    const removed = new AesGcmEncrypter(Buffer.from(generateKey().replace('base64:', ''), 'base64'));

    await booted.connections
      .get<any>()
      .updateTable(TWO_FACTOR_TABLE)
      .set({ secret: await removed.encrypt(key, 'marmeon-auth:two-factor:1'), last_used_step: null })
      .execute();
    const b = await waiting(booted);

    expect(await b.tf('challenge', { code: twoFactorCode(key, inSeconds(30)) })).toMatchObject({
      ok: false,
      kind: 'invalid-code',
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('APP_PREVIOUS_KEYS'), { user: 1 });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(key);
  });

  it('a secret made with an earlier key still works and is encrypted with the current one afterwards', async () => {
    const oldKey = generateKey();
    const newKey = generateKey();
    const booted = await boot({ APP_KEY: newKey, APP_PREVIOUS_KEYS: oldKey });
    const { secret: key } = await enable(booted);
    const decode = (k: string) => Buffer.from(k.replace('base64:', ''), 'base64');
    const old = new AesGcmEncrypter(decode(oldKey));
    const db = booted.connections.get<{ [TWO_FACTOR_TABLE]: TwoFactorTable }>();

    await db
      .updateTable(TWO_FACTOR_TABLE)
      .set({ secret: await old.encrypt(key, 'marmeon-auth:two-factor:1'), last_used_step: null })
      .execute();
    const b = await waiting(booted);

    expect(await b.tf('challenge', { code: twoFactorCode(key, inSeconds(30)) })).toEqual({ ok: true, id: 1 });
    const [row] = await db
      .selectFrom(TWO_FACTOR_TABLE)
      .select((eb) => [secret(eb, 'secret')])
      .execute();

    expect(await new AesGcmEncrypter(decode(newKey)).decrypt(row!.secret, 'marmeon-auth:two-factor:1')).toBe(key);
    await expect(old.decrypt(row!.secret, 'marmeon-auth:two-factor:1')).rejects.toThrow();
  });

  it('a sign-in held for the factor makes no remember-me token', async () => {
    const booted = await boot();

    await enable(booted);
    const b = booted.browser();

    await b.login(ada.email, 'secret', true);
    expect(b.jar.has('marmeon_remember')).toBe(false);
  });
});

/** The cache key a counter of the package uses: the counter's name and the account. */
function counterKey(_booted: Booted, name: string, userId = 1) {
  return `${name}:${userId}`;
}

describe('TwoFactor: the budget of code attempts', () => {
  it('counts per account in three windows and clears only the minute counter on a success', async () => {
    const booted = await boot();
    const { secret: key } = await enable(booted);
    const limiter = booted.application.container.make(RateLimiter);
    const b = await waiting(booted);

    await b.tf('challenge', { code: '000000' });
    expect(await limiter.attempts(await counterKey(booted, 'two-factor-day'))).toBe(2); // the confirmation counted too
    const c = await waiting(booted);

    expect(await c.tf('challenge', { code: twoFactorCode(key, inSeconds(30)) })).toEqual({ ok: true, id: 1 });
    expect(await limiter.attempts(await counterKey(booted, 'two-factor-minute'))).toBe(0);
    expect(await limiter.attempts(await counterKey(booted, 'two-factor-hour'))).toBeGreaterThan(0);
    expect(await limiter.attempts(await counterKey(booted, 'two-factor-day'))).toBeGreaterThan(0);
  });

  it("refuses a code once the day's fifty are used, while a recovery code still works", async () => {
    const booted = await boot();
    const { secret: key, recoveryCodes } = await enable(booted);
    const limiter = booted.application.container.make(RateLimiter);

    for (let i = 0; i < 50; i++) await limiter.hit(await counterKey(booted, 'two-factor-day'), 86_400);
    const b = await waiting(booted);

    expect(await b.tf('challenge', { code: twoFactorCode(key, inSeconds(30)) })).toMatchObject({ ok: false, kind: 'throttled' });
    const c = await waiting(booted);

    expect(await c.tf('challenge', { recoveryCode: recoveryCodes[0] })).toEqual({ ok: true, id: 1 });
  });

  it('a password reset gives no fresh code attempts', async () => {
    const booted = await boot();
    const { secret: key } = await enable(booted);
    const limiter = booted.application.container.make(RateLimiter);

    for (let i = 0; i < 60; i++) await limiter.hit(await counterKey(booted, 'two-factor-day'), 86_400);
    booted.users.rows.get(1)!.hash = await booted.application.container.make(Hasher).make('another'); // whoever took the mailbox resets the password
    const b = await waiting(booted, ada.email, 'another');

    expect(await b.tf('challenge', { code: twoFactorCode(key, inSeconds(30)) })).toMatchObject({ ok: false, kind: 'throttled' });
  });

  it('limits recovery code attempts to ten a minute, on a counter of their own', async () => {
    const booted = await boot();

    await enable(booted);
    const limiter = booted.application.container.make(RateLimiter);

    for (let i = 0; i < 10; i++) await limiter.hit(await counterKey(booted, 'two-factor-recovery'), 60);
    const b = await waiting(booted);

    expect(await b.tf('challenge', { recoveryCode: 'AAAA-AAAA-AAAA-AAAA' })).toMatchObject({ ok: false, kind: 'throttled' });
    expect(await b.tf('challenge', { code: '000000' })).toMatchObject({ ok: false, kind: 'invalid-code' }); // the code counter is separate
  });
});

describe('TwoFactor: changing the factors of an account that has one', () => {
  const needsProof = { thrown: expect.stringContaining('second factor proven within 15 minutes') };
  const setProof = (b: Browser, value: unknown) => b.send('/set-proof', { value });
  const secondsAgo = (seconds: number) => Math.floor(Date.now() / 1000) - seconds;

  /** An account whose only factor is a passkey (a state that reports one beside the store), signed in with a session that proved nothing lately. */
  async function withPasskey() {
    let store: TwoFactorStore | undefined;
    let passkey = false;
    const state = twoFactorState({
      factors: async (id) => [...(passkey ? (['passkey'] as const) : []), ...(await store!.factors(id))],
      enabledSince: async (id) => store!.enabledSince(id),
    });
    const booted = await boot({}, { state });

    store = booted.store;
    const b = booted.browser();

    await b.login();

    return { booted, b, addPasskey: () => void (passkey = true) };
  }

  it('refuses begin() on an account with a passkey when the session has only the password (a remember-me session older than a day)', async () => {
    const { b, addPasskey } = await withPasskey();

    addPasskey();
    await setProof(b, secondsAgo(25 * 3600));
    expect(await b.tf('confirm-password', { password: 'secret' })).toEqual({ confirmed: true });
    expect(await b.tf('begin')).toMatchObject(needsProof);
    await setProof(b, 'not a time');
    expect(await b.tf('begin')).toMatchObject(needsProof);
    expect(await b.tf('status')).toMatchObject({ settingUpTotp: false });
  });

  it('names the missing confirmedPassword() and the route when the confirmation ran out', async () => {
    const clock = new TestClock();

    clock.freeze();
    const booted = await boot({}, { clock });
    const b = booted.browser();

    await b.login();
    clock.travel({ seconds: 901 });
    expect(await b.tf('begin')).toEqual({
      thrown:
        '[marmeon:A13] twoFactor.begin() needs a recent confirmation (a password or a passkey) — put the route POST /tf/:method behind confirmedPassword().',
    });
    expect(await b.tf('status')).toMatchObject({ settingUpTotp: false });
  });

  it('refuses to show a setup again, to make recovery codes and to turn the authenticator off', async () => {
    const booted = await boot();
    const { b } = await enable(booted);

    await setProof(b, secondsAgo(25 * 3600));
    await b.tf('confirm-password', { password: 'secret' });
    expect(await b.tf('setup')).toMatchObject(needsProof);
    expect(await b.tf('regenerate')).toMatchObject(needsProof);
    expect(await b.tf('disable', { password: 'secret' })).toMatchObject(needsProof);
    expect(await b.tf('status')).toEqual({ factors: ['totp'], settingUpTotp: false, recoveryCodesLeft: 10 });
  });

  it('does not let new recovery codes turn into a fresh proof: the old codes still stand and stepUp() with them is not possible', async () => {
    const booted = await boot();
    const { b, recoveryCodes } = await enable(booted);

    await setProof(b, secondsAgo(25 * 3600));
    await b.tf('confirm-password', { password: 'secret' });
    expect(await b.tf('regenerate')).toMatchObject(needsProof);
    expect(await booted.store.remainingRecoveryCodes(1)).toBe(10);
    expect(await b.visit('/area-fresh', { json: true })).toMatchObject({ status: 403, body: { error: 'two_factor_unverified' } });
    expect(recoveryCodes).toHaveLength(10);
  });

  it('requireRecentProof() throws for a stale proof, passes for a fresh one and for an account without a factor', async () => {
    const booted = await boot();
    const plain = booted.browser();

    await plain.login();
    expect(await plain.tf('recent-proof')).toEqual({ ok: true });
    const { b } = await enable(booted);

    await setProof(b, secondsAgo(25 * 3600));
    expect(await b.tf('recent-proof')).toMatchObject({
      thrown:
        "[marmeon:A13] twoFactor.requireRecentProof('changeEmail') needs a second factor proven within 15 minutes on an account that has one — put the route POST /tf/:method behind confirmedSecondFactor().",
    });
    await setProof(b, secondsAgo(60));
    expect(await b.tf('recent-proof')).toEqual({ ok: true });
    expect(await booted.browser().tf('recent-proof')).toMatchObject({ thrown: expect.stringContaining('signed-in user') });
  });

  it('allows them after stepUp(), and only for fifteen minutes', async () => {
    const booted = await boot();
    const { b, secret } = await enable(booted);

    await setProof(b, 'not a time');
    await b.tf('confirm-password', { password: 'secret' });
    expect(await b.tf('regenerate')).toMatchObject(needsProof);
    vi.setSystemTime(inSeconds(60)); // the code of the setup is used up; the next step's is not
    expect(await b.tf('step-up', { code: twoFactorCode(secret) })).toEqual({ ok: true });
    expect(await b.tf('regenerate')).toMatchObject({ codes: expect.any(Array) });
    expect(await b.tf('status')).toMatchObject({ settingUpTotp: false });
    await setProof(b, secondsAgo(900));
    expect(await b.tf('regenerate')).toMatchObject({ codes: expect.any(Array) });
    await setProof(b, secondsAgo(901));
    expect(await b.tf('regenerate')).toMatchObject(needsProof);
  });

  it('confirm() of a further factor does not write the proof: a stale session stays stale', async () => {
    const { booted, b, addPasskey } = await withPasskey();

    addPasskey();
    await setProof(b, secondsAgo(60)); // proven lately, so that begin() is allowed
    const setup = await b.tf('begin');

    await setProof(b, secondsAgo(25 * 3600));
    const confirmed = await b.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' });

    expect(confirmed, JSON.stringify(confirmed)).toMatchObject({ ok: true, recoveryCodes: null });
    expect(await booted.store.factors(1)).toEqual(['totp']);
    expect(await b.visit('/area-fresh', { json: true })).toMatchObject({ status: 403, body: { error: 'two_factor_unverified' } });
  });

  it('confirm() of the first factor still proves the session', async () => {
    const booted = await boot();
    const b = booted.browser();

    await b.login();
    const setup = await b.tf('begin');

    expect(await b.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' })).toMatchObject({ ok: true });
    expect(await b.visit('/area-fresh', { json: true })).toMatchObject({ status: 200 });
  });

  it('an account without a factor sets one up with the password alone, and an unfinished setup is removed freely', async () => {
    const booted = await boot();
    const b = booted.browser();

    await b.login();
    await setProof(b, secondsAgo(25 * 3600));
    expect(await b.tf('begin')).toMatchObject({ secret: expect.any(String) });
    expect(await b.tf('setup')).toMatchObject({ secret: expect.any(String) });
    expect(await b.tf('disable', { password: 'secret' })).toEqual({ disabled: true });
  });
});

describe('TwoFactor: turning off', () => {
  it('a wrong password changes nothing; the right one turns the factor and the recovery codes off', async () => {
    const booted = await boot();
    const { b } = await enable(booted);

    events.length = 0;
    expect(await b.tf('disable', { password: 'wrong' })).toEqual({ disabled: false });
    expect(await b.tf('status')).toEqual({ factors: ['totp'], settingUpTotp: false, recoveryCodesLeft: 10 });
    expect(await b.tf('disable', { password: 'secret' })).toEqual({ disabled: true });
    expect(await b.tf('status')).toEqual({ factors: [], settingUpTotp: false, recoveryCodesLeft: 0 });
    expect(events.find((event) => event instanceof TwoFactorDisabled)).toMatchObject({ via: 'user' });
    expect(await booted.browser().login()).toEqual({ signedIn: true });
  });

  it('counts the password like every check: a held-up disable keeps the factor, also for the right password', async () => {
    const booted = await boot();
    const { b } = await enable(booted);

    for (let i = 0; i < 5; i++)
      expect(await b.tf('disable-result', { password: 'wrong' })).toEqual({ error: { kind: 'invalid-password' } });
    expect(await b.tf('disable-result', { password: 'secret' })).toMatchObject({ error: { kind: 'throttled' } });
    expect(await b.tf('status')).toMatchObject({ factors: ['totp'] });
  });

  it('keeps the authenticator when the session ends while disable() checks the password', async () => {
    const booted = await boot();
    const { b } = await enable(booted);
    const hasher = booted.application.container.make(Hasher);
    const verify = hasher.verify.bind(hasher);
    const spy = vi.spyOn(hasher, 'verify').mockImplementation(async (password, hash) => {
      const right = await verify(password, hash);

      booted.users.keys.set(1, 'ended-meanwhile');

      return right;
    });

    try {
      expect(await b.tf('disable-result', { password: 'secret' })).toEqual({ error: { kind: 'invalid-password' } });
    } finally {
      spy.mockRestore();
    }

    expect(await booted.store.factors(1)).toEqual(['totp']);
    expect(await b.tf('who')).toEqual({ id: null });
  });

  it('with the right password it removes an unfinished setup and answers ok', async () => {
    const booted = await boot();
    const b = booted.browser();

    await b.login();
    await b.tf('begin');
    events.length = 0;
    expect(await b.tf('disable', { password: 'wrong' })).toEqual({ disabled: false });
    expect(await b.tf('status')).toMatchObject({ settingUpTotp: true });
    expect(await b.tf('disable', { password: 'secret' })).toEqual({ disabled: true });
    expect(await b.tf('status')).toEqual({ factors: [], settingUpTotp: false, recoveryCodesLeft: 0 });
    expect(events.some((event) => event instanceof TwoFactorDisabled)).toBe(false); // nothing was in force
  });

  it('needs a signed-in user', async () => {
    const booted = await boot();

    expect(await booted.browser().tf('disable', { password: 'secret' })).toEqual({
      thrown: '[marmeon:A13] twoFactor.disable() needs a signed-in user — put the route POST /tf/:method behind authenticate().',
    });
  });
});

describe('TwoFactor: rows', () => {
  it('keeps recovery codes only as hashes', async () => {
    const booted = await boot();
    const { recoveryCodes } = await enable(booted);
    const rows = await booted.connections
      .get<{ [RECOVERY_CODES_TABLE]: RecoveryCodeTable }>()
      .selectFrom(RECOVERY_CODES_TABLE)
      .select((eb) => [secret(eb, 'code_hash')])
      .execute();

    expect(rows).toHaveLength(10);
    for (const code of recoveryCodes) expect(JSON.stringify(rows)).not.toContain(code.replaceAll('-', ''));
  });
});

describe('twoFactor() middleware', () => {
  const KEY = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

  /** Gives the account a confirmed authenticator behind the back of its open sessions, so that they hold a factor they never proved. */
  async function addFactorQuietly(booted: Booted, id = 1) {
    const encrypted = await booted.application.container.make(Encrypter).encrypt(KEY, `marmeon-auth:two-factor:${id}`);

    await booted.store.startSetup(id, encrypted);
    expect(await booted.store.confirm(id, 0, encrypted, null)).toBe(true);
  }

  it('sends a user without a factor to set one up; JSON gets 403 two_factor_required', async () => {
    const booted = await boot();
    const b = booted.browser();

    await b.login();
    expect(await b.visit('/area')).toMatchObject({ status: 302, location: '/account/two-factor' });
    expect(await b.visit('/area', { json: true })).toMatchObject({ status: 403, body: { error: 'two_factor_required' } });
    expect(await b.send('/area')).toEqual({ error: 'two_factor_required' }); // a POST is refused the same way
  });

  it('sends a session that has not proven the factor to verify; JSON gets 403 two_factor_unverified', async () => {
    const booted = await boot();
    const b = booted.browser();

    await b.login();
    await addFactorQuietly(booted);
    expect(await b.visit('/area')).toMatchObject({ status: 302, location: '/account/verify' });
    expect(await b.visit('/area', { json: true })).toMatchObject({ status: 403, body: { error: 'two_factor_unverified' } });
    expect(await b.send('/area')).toEqual({ error: 'two_factor_unverified' });
    // Typing the password again (sudo mode) proves nothing about the second factor.
    expect(await b.tf('confirm-password', { password: 'secret' })).toEqual({ confirmed: true });
    expect(await b.visit('/area')).toMatchObject({ status: 302, location: '/account/verify' });
  });

  it('lets a session through once stepUp() accepts a code — in a new session id — and refuses a wrong one meanwhile', async () => {
    const booted = await boot();
    const b = booted.browser();

    await b.login();
    const again = booted.browser();

    await again.login();
    await addFactorQuietly(booted);
    const before = b.jar.get('marmeon_session');

    expect(await b.tf('step-up', { code: '000000' })).toEqual({ ok: false, kind: 'invalid-code', attemptsLeft: 4 });
    expect(events.find((event) => event instanceof TwoFactorChallengeFailed)).toMatchObject({ during: 'step-up' });
    expect(await b.visit('/area')).toMatchObject({ status: 302, location: '/account/verify' }); // a wrong code proves nothing, and the session survives it
    expect(await b.tf('step-up', { code: twoFactorCode(KEY) })).toEqual({ ok: true });
    expect(b.jar.get('marmeon_session')).not.toBe(before);
    expect(await b.visit('/area')).toMatchObject({ status: 200, body: { page: true } });
    // The code was used up: it proves nothing again, in another session either.
    expect(await again.tf('step-up', { code: twoFactorCode(KEY) })).toMatchObject({ ok: false, kind: 'invalid-code' });
    expect(await again.visit('/area')).toMatchObject({ status: 302, location: '/account/verify' });
  });

  it('stepUp() takes a recovery code, throttles like a challenge, and has nothing to prove without a factor', async () => {
    const booted = await boot();
    const { b, recoveryCodes } = await enable(booted);
    const fresh = booted.browser();

    await fresh.login(); // only a waiting sign-in: nobody is signed in, so there is no one to step up
    expect(await fresh.tf('step-up', { code: '123456' })).toMatchObject({ thrown: expect.stringContaining('signed-in user') });
    for (let i = 0; i < 5; i++) await b.tf('step-up', { code: '000000' });
    expect(await b.tf('step-up', { code: '000000' })).toMatchObject({ ok: false, kind: 'throttled' });
    expect(await b.tf('step-up', { recoveryCode: recoveryCodes[0] })).toEqual({ ok: true });
    expect(await b.tf('step-up', { recoveryCode: recoveryCodes[0] })).toMatchObject({ ok: false, kind: 'invalid-code' }); // spent

    const plain = booted.browser();

    await plain.login(bob.email);
    expect(await plain.tf('step-up', { code: '123456' })).toEqual({ ok: false, kind: 'no-challenge' });
  });

  it('asks again after maxAge', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const booted = await boot();
    const { b, secret: key } = await enable(booted);

    expect(await b.visit('/area-fresh')).toMatchObject({ status: 200 }); // enabling counts as a proof
    vi.setSystemTime(inSeconds(59));
    expect(await b.visit('/area-fresh')).toMatchObject({ status: 200 });
    vi.setSystemTime(inSeconds(61));
    expect(await b.visit('/area-fresh')).toMatchObject({ status: 302, location: '/account/verify' });
    expect(await b.visit('/area')).toMatchObject({ status: 200 }); // an area without maxAge keeps the proof for 24 hours
    expect(await b.tf('step-up', { code: twoFactorCode(key, new Date(Date.now() + 30_000)) })).toEqual({ ok: true });
    expect(await b.visit('/area-fresh')).toMatchObject({ status: 200 });
  });

  it('writes the proof of a step-up on the app clock, so that travelling ages it', async () => {
    const clock = new TestClock();

    clock.freeze(); // the proof ages across a 60 s boundary: a running clock would move it between two steps
    const booted = await boot({}, { clock });
    const { b, secret: key } = await enable(booted);

    clock.travel({ seconds: 61 });
    expect(await b.visit('/area-fresh')).toMatchObject({ status: 302, location: '/account/verify' });
    expect(await b.tf('step-up', { code: twoFactorCode(key, new Date(clock.now())) })).toEqual({ ok: true });
    expect(await b.visit('/area-fresh')).toMatchObject({ status: 200 });
    clock.travel({ seconds: 55 });
    expect(await b.visit('/area-fresh')).toMatchObject({ status: 200 });
    clock.travel({ seconds: 10 });
    expect(await b.visit('/area-fresh')).toMatchObject({ status: 302, location: '/account/verify' });
  });

  it('an area without maxAge keeps the proof for 24 hours, then asks again', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const booted = await boot({ SESSION_LIFETIME_MINUTES: '20160', AUTH_SESSION_MAX_HOURS: '720' });
    const { b, secret: key } = await enable(booted);

    vi.setSystemTime(inSeconds(86_400 - 1));
    expect(await b.visit('/area')).toMatchObject({ status: 200 });
    vi.setSystemTime(inSeconds(86_400 + 1));
    expect(await b.visit('/area')).toMatchObject({ status: 302, location: '/account/verify' });
    expect(await b.visit('/area', { json: true })).toMatchObject({ status: 403, body: { error: 'two_factor_unverified' } });
    expect(await b.tf('step-up', { code: twoFactorCode(key, new Date(Date.now() + 30_000)) })).toEqual({ ok: true });
    expect(await b.visit('/area')).toMatchObject({ status: 200 });
  });

  it('takes a maxAge longer than the default', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const booted = await boot({ SESSION_LIFETIME_MINUTES: '20160', AUTH_SESSION_MAX_HOURS: '720' });
    const { b } = await enable(booted);

    vi.setSystemTime(inSeconds(3 * 86_400));
    expect(await b.visit('/area-week')).toMatchObject({ status: 200 });
    vi.setSystemTime(inSeconds(8 * 86_400));
    expect(await b.visit('/area-week')).toMatchObject({ status: 302, location: '/account/verify' });
  });

  it('lets a sign-in with the factor through, also one made with a remember-me cookie', async () => {
    const booted = await boot();
    const { secret: key } = await enable(booted);

    vi.setSystemTime(inSeconds(1)); // the clock stands still: a token made in the very instant the factor was confirmed is refused
    const login = booted.browser();

    expect(await login.login(ada.email, 'secret', true)).toMatchObject({ signedIn: false });
    expect(await login.visit('/area', { json: true })).toMatchObject({ status: 401 }); // waiting for the factor is no sign-in
    expect(await login.tf('challenge', { code: twoFactorCode(key, inSeconds(30)) })).toMatchObject({ ok: true });
    expect(await login.visit('/area')).toMatchObject({ status: 200 });
    const returning = booted.browser(new Map([['marmeon_remember', login.jar.get('marmeon_remember')!]]));

    expect(await returning.visit('/area')).toMatchObject({ status: 200 });
  });

  it('a remember-me sign-in does not satisfy maxAge: the proof is as old as the token', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const booted = await boot();
    const { secret: key } = await enable(booted);

    vi.setSystemTime(inSeconds(1)); // the clock is frozen: a token made in the very instant the factor was confirmed is refused
    const login = booted.browser();

    await login.login(ada.email, 'secret', true);
    await login.tf('challenge', { code: twoFactorCode(key, inSeconds(30)) });
    vi.setSystemTime(inSeconds(61));
    const stolen = booted.browser(new Map([['marmeon_remember', login.jar.get('marmeon_remember')!]]));

    expect(await stolen.visit('/area-fresh')).toMatchObject({ status: 302, location: '/account/verify' });
    expect(await stolen.visit('/area')).toMatchObject({ status: 200 }); // a token under 24 hours old goes through without maxAge
    // Rotation of the cookie keeps the age of the proof.
    const again = booted.browser(
      new Map([['marmeon_remember', stolen.jar.get('marmeon_remember') ?? login.jar.get('marmeon_remember')!]]),
    );

    expect(await again.visit('/area-fresh')).toMatchObject({ status: 302, location: '/account/verify' });
  });

  it('a remember-me token older than 24 hours is sent to verify without maxAge', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const booted = await boot();
    const { secret: key } = await enable(booted);

    vi.setSystemTime(inSeconds(1));
    const login = booted.browser();

    await login.login(ada.email, 'secret', true);
    await login.tf('challenge', { code: twoFactorCode(key, inSeconds(30)) });
    vi.setSystemTime(inSeconds(25 * 3600));
    const old = booted.browser(new Map([['marmeon_remember', login.jar.get('marmeon_remember')!]]));

    expect(await old.visit('/area')).toMatchObject({ status: 302, location: '/account/verify' });
  });

  it.each([
    ['a string', '1700000000'],
    ['null', null],
    ['a time in the future', Math.floor(Date.now() / 1000) + 120],
  ])('refuses a proof that is %s', async (_name, value) => {
    const booted = await boot();
    const b = booted.browser();

    await b.login();
    await addFactorQuietly(booted);
    await b.send('/set-proof', { value });
    expect(await b.visit('/area')).toMatchObject({ status: 302, location: '/account/verify' });
    expect(await b.visit('/area', { json: true })).toMatchObject({ status: 403, body: { error: 'two_factor_unverified' } });
  });

  it('answers a request without a user with 401 or the login page, never a pass — a bearer token included', async () => {
    const booted = await boot();
    const guest = booted.browser();

    expect(await guest.visit('/area-bare', { json: true })).toMatchObject({ status: 401 });
    expect(await guest.visit('/area-bare')).toMatchObject({ status: 302, location: '/login' });
    expect(await guest.visit('/area-bare', { json: true, headers: { authorization: 'Bearer not-a-session' } })).toMatchObject({
      status: 401,
    });
    const b = booted.browser();

    await b.login();
    await addFactorQuietly(booted);
    expect(await b.visit('/area-bare', { json: true })).toMatchObject({ status: 403, body: { error: 'two_factor_unverified' } });
  });

  it('actingAs() sessions carry the proof only for an account that has a factor', async () => {
    const booted = await boot();

    expect(await authenticatedSession(booted.application.container, ada)).not.toHaveProperty('_auth_two_factor_at');
    await addFactorQuietly(booted);
    expect(await authenticatedSession(booted.application.container, ada)).toHaveProperty('_auth_two_factor_at');
    expect(await authenticatedSession(booted.application.container, bob)).not.toHaveProperty('_auth_two_factor_at');
  });

  it('dates the proof of actingAs() on the app clock', async () => {
    const clock = new TestClock();

    clock.freeze(Date.parse('2020-01-01T00:00:00Z'));
    const booted = await boot({}, { clock });

    await addFactorQuietly(booted);
    expect(await authenticatedSession(booted.application.container, ada)).toHaveProperty(
      '_auth_two_factor_at',
      Date.parse('2020-01-01T00:00:00Z') / 1000,
    );
  });

  const oldCosts = () =>
    new PasswordHasher({
      driver: 'scrypt',
      argon2: { memory: 1024, time: 1, parallelism: 1 },
      scrypt: { cost: 10, blockSize: 8, parallelism: 1 },
    });

  it('a rehash of the password on another device does not end a waiting sign-in', async () => {
    const booted = await boot();
    const { secret: key } = await enable(booted);
    const waitingDevice = await waiting(booted);

    booted.users.rows.get(1)!.hash = await oldCosts().make('secret');
    const stale = booted.users.rows.get(1)!.hash;

    await waiting(booted); // the password is checked on another device: the stored hash has old costs and is written anew
    expect(booted.users.rows.get(1)!.hash, 'rehashed').not.toBe(stale);
    expect(await waitingDevice.tf('challenge', { code: twoFactorCode(key, inSeconds(30)) })).toEqual({ ok: true, id: 1 });
  });

  it('a rehash of the password on another device does not end a setup in progress', async () => {
    const booted = await boot();
    const b = booted.browser();

    await b.login();
    const setup = await b.tf('begin');

    booted.users.rows.get(1)!.hash = await oldCosts().make('secret');
    const stale = booted.users.rows.get(1)!.hash;

    await booted.browser().login(); // the password is checked on another device: the stored hash has old costs and is written anew
    expect(booted.users.rows.get(1)!.hash, 'rehashed').not.toBe(stale);
    expect(await b.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' })).toMatchObject({ ok: true });
    expect(await booted.store.factors(1)).toEqual(['totp']);
  });

  it('takes only a positive maxAge', () => {
    for (const maxAge of [0, -1, { minutes: 0 }])
      expect(() => twoFactor({ setup: 'a', verify: 'b', maxAge })).toThrow('Duration above zero');
    for (const maxAge of [Number.NaN, Number.POSITIVE_INFINITY])
      expect(() => twoFactor({ setup: 'a', verify: 'b', maxAge })).toThrow(TypeError);
  });

  it('is installed nowhere by the framework: neither the package nor its starter kit mention it outside docs and tests', () => {
    const root = new URL('../../', import.meta.url).pathname;
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);

        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx)$/.test(name) && !/\.test\.|\.type-test\./.test(name)) files.push(path);
      }
    };

    walk(join(root, 'src'));
    walk(join(root, 'stubs'));
    const users = files.filter((file) => /\btwoFactor\(\s*\{/.test(readFileSync(file, 'utf8')));

    expect(users.map((file) => file.slice(root.length))).toEqual(['src/two-factor/middleware.ts']);
  });
});

describe('TwoFactor: the session must still fit the account when the factor is stored', () => {
  /** Runs `change` right after the new session key is written to sign the other devices out — the moment another device could act. */
  function interleave(users: MemoryUsers, change: () => void | Promise<void>) {
    const write = users.updateSessionKey.bind(users);
    let done = false;

    users.updateSessionKey = async (id, key, expected) => {
      const wrote = await write(id, key, expected);

      if (!done && wrote) {
        done = true;
        await change();
      }

      return wrote;
    };
  }

  it('stores nothing and signs the session out when the password was changed by another device meanwhile', async () => {
    const booted = await boot();
    const other = await booted.application.container.make(Hasher).make('changed elsewhere');
    const b = booted.browser();

    await b.login();
    const setup = await b.tf('begin');

    interleave(booted.users, () => {
      booted.users.rows.get(1)!.hash = other;
      booted.users.keys.set(1, 'changed-elsewhere'); // a new password writes a new key with it
    });
    expect(await b.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' })).toEqual({
      ok: false,
      kind: 'signed-out',
    });
    expect(await booted.store.factors(1)).toEqual([]);
    expect(await booted.store.remainingRecoveryCodes(1)).toBe(0);
    expect(await b.tf('who')).toEqual({ id: null });
    expect(events.some((event) => event instanceof TwoFactorEnabled)).toBe(false);
  });

  it("stores nothing when the account's sessions were ended meanwhile, on a provider that keeps a session key", async () => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users });
    const b = booted.browser();

    await b.login();
    const setup = await b.tf('begin');

    interleave(users, () => void users.keys.set(1, 'ended-elsewhere'));
    expect(await b.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' })).toEqual({
      ok: false,
      kind: 'signed-out',
    });
    expect(await booted.store.factors(1)).toEqual([]);
    expect(await b.tf('who')).toEqual({ id: null });
  });

  it('stores nothing when every session was ended meanwhile (AccountSessions.endEveryone())', async () => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users });
    const b = booted.browser();

    await b.login();
    const setup = await b.tf('begin');
    const accounts = booted.application.container.make(AccountSessions);

    interleave(users, async () => void (await accounts.endEveryone()));
    expect(await b.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' })).toEqual({
      ok: false,
      kind: 'signed-out',
    });
    expect(await booted.store.factors(1)).toEqual([]);
    expect(await b.tf('who')).toEqual({ id: null });
  });

  it('refuses a provider that cannot take the lock instead of storing the setup unlocked, at begin()', async () => {
    const users = Object.assign(new MemoryUsers(), { updateSessionKey: undefined }) as unknown as MemoryUsers;

    users.keys.set(1, 'k'.repeat(43));
    const booted = await boot({}, { users });
    const b = booted.browser();

    await b.login();
    expect(await b.tf('begin')).toEqual({
      thrown: expect.stringMatching(/^\[marmeon:A5\] Auth needs UserProvider\.updateSessionKey/),
    });
    expect(await booted.store.find(1)).toBeUndefined();
  });

  it('refuses a provider that cannot take the lock instead of storing the factor unlocked, at confirm()', async () => {
    const users = new MemoryUsers();

    users.keys.set(1, 'k'.repeat(43));
    const booted = await boot({}, { users });
    const b = booted.browser();

    await b.login();
    const setup = await b.tf('begin');

    (users as unknown as { updateSessionKey: undefined }).updateSessionKey = undefined;
    expect(await b.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' })).toEqual({
      thrown: expect.stringMatching(/^\[marmeon:A5\] auth\.updateSessionKey\(\) needs UserProvider\.updateSessionKey/),
    });
    expect(await booted.store.factors(1)).toEqual([]);
  });

  it("locks the account's row when it has a session key: the factor is stored, the key stays, this session stays", async () => {
    const users = new MemoryUsers();

    users.keys.set(1, 'k'.repeat(43));
    const booted = await boot({}, { users });
    const write = vi.spyOn(users, 'updateSessionKey');
    const { b } = await enable(booted);

    expect(users.keys.get(1), 'the sign-out of the other devices wrote a new one').not.toBe('k'.repeat(43));
    const first = write.mock.calls[0]![1]; // the first sign-out; the claim holds that key

    expect(write).toHaveBeenCalledWith(1, first, first); // the same key, compare-and-set
    expect(await booted.store.factors(1)).toEqual(['totp']);
    expect(await b.tf('who')).toEqual({ id: 1 });
  });

  it('stops at the lock when the session key was replaced meanwhile: nothing is stored and nothing had to be taken out again', async () => {
    const users = new MemoryUsers();

    users.keys.set(1, 'k'.repeat(43));
    const booted = await boot({}, { users });
    const b = booted.browser();

    await b.login();
    const setup = await b.tf('begin');
    const removal = vi.spyOn(TwoFactorStore.prototype, 'removeTotp');

    interleave(users, () => void users.keys.set(1, 'e'.repeat(43))); // AccountSessions.end() lands right after the other devices were signed out
    try {
      expect(await b.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' })).toEqual({
        ok: false,
        kind: 'signed-out',
      });
      expect(removal, 'the in-transaction claim caught it, not the check after the commit').not.toHaveBeenCalled();
    } finally {
      removal.mockRestore();
    }

    expect(await booted.store.factors(1)).toEqual([]);
    expect(await booted.store.remainingRecoveryCodes(1)).toBe(0);
    expect(await b.tf('who')).toEqual({ id: null });
  });

  it('throws, and names the rule, when updateSessionKey(id, k, k) says false for the key that is stored', async () => {
    const users = new MemoryUsers();

    users.keys.set(1, 'k'.repeat(43));
    const booted = await boot({}, { users });
    const b = booted.browser();

    await b.login();
    const setup = await b.tf('begin');
    const write = users.updateSessionKey.bind(users);

    users.updateSessionKey = async (id, key, expected) => (key === expected ? false : write(id, key, expected)); // a provider that counts only rows whose value changed
    expect(await b.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' })).toMatchObject({
      thrown: expect.stringContaining('must return true when key equals the stored key'),
    });
    expect(await booted.store.factors(1)).toEqual([]);
  });

  it('answers a provider whose updateSessionKey() does not return a boolean with an error naming the remedy', async () => {
    const users = new MemoryUsers();

    users.keys.set(1, 'k'.repeat(43));
    const booted = await boot({}, { users });
    const b = booted.browser();

    await b.login();
    const setup = await b.tf('begin');

    users.updateSessionKey = (async () => undefined) as never;
    expect(await b.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' })).toMatchObject({
      thrown: expect.stringContaining('must return whether it stored the key'),
    });
    expect(await booted.store.factors(1)).toEqual([]);
  });

  it('takes the factor out again when the sessions were ended after the transaction, on an account without a session key', async () => {
    const users = new MemoryUsers(); // its key is null: nothing to lock, so the check is repeated after the commit
    const booted = await boot({}, { users });
    const b = booted.browser();

    await b.login();
    const setup = await b.tf('begin');
    const confirm = TwoFactorStore.prototype.confirm;
    const spy = vi.spyOn(TwoFactorStore.prototype, 'confirm').mockImplementation(async function (this: TwoFactorStore, ...args) {
      const stored = await confirm.apply(this, args);

      users.keys.set(1, 'ended-elsewhere'); // AccountSessions.end() commits between the check and the end of the confirmation

      return stored;
    });

    try {
      expect(await b.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' })).toEqual({
        ok: false,
        kind: 'signed-out',
      });
    } finally {
      spy.mockRestore();
    }

    expect(await booted.store.factors(1)).toEqual([]);
    expect(await booted.store.remainingRecoveryCodes(1)).toBe(0);
    expect(await b.tf('who')).toEqual({ id: null });
  });

  it('checks a provider without updateSessionKey after the commit too', async () => {
    const booted = await boot();
    const other = await booted.application.container.make(Hasher).make('changed elsewhere');
    const b = booted.browser();

    await b.login();
    const setup = await b.tf('begin');
    const confirm = TwoFactorStore.prototype.confirm;
    const spy = vi.spyOn(TwoFactorStore.prototype, 'confirm').mockImplementation(async function (this: TwoFactorStore, ...args) {
      const stored = await confirm.apply(this, args);

      booted.users.rows.get(1)!.hash = other;
      booted.users.keys.set(1, 'changed-elsewhere');

      return stored;
    });

    try {
      expect(await b.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' })).toEqual({
        ok: false,
        kind: 'signed-out',
      });
    } finally {
      spy.mockRestore();
    }

    expect(await booted.store.factors(1)).toEqual([]);
  });

  it('confirms as before when nothing happened, signing the other devices out and keeping this one', async () => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users });
    const elsewhere = booted.browser();

    await elsewhere.login();
    const { b } = await enable(booted);

    expect(await booted.store.factors(1)).toEqual(['totp']);
    expect(await b.tf('who')).toEqual({ id: 1 });
    expect(await elsewhere.tf('who')).toEqual({ id: null });
  });

  it('adds a kind to ConfirmError that an exhaustive switch has to handle', () => {
    const label = (error: ConfirmError): string => {
      switch (error.kind) {
        case 'not-started':
        case 'invalid-password':
        case 'invalid-code':
        case 'throttled':
          return error.kind;
        default: {
          // @ts-expect-error `signed-out` is not handled above
          const unhandled: never = error;

          return unhandled;
        }
      }
    };

    expect(label({ kind: 'signed-out' })).toEqual({ kind: 'signed-out' });
  });
});

/**
 * Makes `findById()` fail once for the first call outside a transaction after `arm()`: armed when the store's write is done, that call is the
 * check after the commit, not the claim inside the transaction.
 */
function failingCheck(users: MemoryUsers, connections: Connections, meanwhile?: () => Promise<unknown>) {
  const find = users.findById.bind(users);
  let armed = false;
  const check = { error: new Error('the user store went away'), threw: 0, arm: () => void (armed = true) };

  vi.spyOn(users, 'findById').mockImplementation(async (...args) => {
    if (armed && !connections.inTransaction()) {
      armed = false;
      check.threw++;
      await meanwhile?.();
      throw check.error;
    }

    return find(...args);
  });

  return check;
}

/** The remember-me token cannot be removed once, outside a transaction, after `arm()`. */
function failingForget(signIns: SignInStore, connections: Connections) {
  const forget = signIns.forgetToken.bind(signIns);
  let armed = false;
  const forgetting = { threw: 0, arm: () => void (armed = true) };

  vi.spyOn(signIns, 'forgetToken').mockImplementation(async (cookie) => {
    if (armed && !connections.inTransaction()) {
      armed = false;
      forgetting.threw++;
      throw new Error('the token store went away');
    }

    return forget(cookie);
  });

  return forgetting;
}

/** Runs `after` once the store's `method` has written. */
function afterWrite(method: 'confirm' | 'startSetup' | 'replaceRecoveryCodes', after: () => void) {
  const write = TwoFactorStore.prototype[method] as (...args: unknown[]) => Promise<unknown>;

  vi.spyOn(TwoFactorStore.prototype, method).mockImplementation(async function (this: TwoFactorStore, ...args: unknown[]) {
    const written = await write.apply(this, args);

    after();

    return written as never;
  });
}

/**
 * Lets `TwoFactorStore.factors()` answer as `answer` does from the second sign-out of a first factor on (the third write of the session
 * key: the sign-out before the transaction, the lock inside it, then that one).
 */
function factorsAfterSecondSignOut(users: MemoryUsers, answer: () => Promise<never[]>) {
  const write = users.updateSessionKey.bind(users);
  const read = TwoFactorStore.prototype.factors;
  let writes = 0;

  users.updateSessionKey = async (id, key, expected) => {
    const wrote = await write(id, key, expected);

    writes++;

    return wrote;
  };

  vi.spyOn(TwoFactorStore.prototype, 'factors').mockImplementation(async function (this: TwoFactorStore, ...args) {
    return writes >= 3 ? answer() : read.apply(this, args);
  });
}

/** Runs `meanwhile` right before the second sign-out of a first factor writes the session key: after the check that follows the commit. */
function beforeSecondSignOut(users: MemoryUsers, meanwhile: () => void) {
  const write = users.updateSessionKey.bind(users);
  let writes = 0;

  users.updateSessionKey = async (id, key, expected) => {
    if (++writes === 3) meanwhile(); // the sign-out before the transaction, the lock inside it, then this one

    return write(id, key, expected);
  };
}

describe('TwoFactor: a check after the commit that throws', () => {
  /** A signed-in browser with a setup begun, and the code that confirms it. */
  async function begun(booted: Booted, remember = false) {
    const b = booted.browser();

    await b.login(ada.email, 'secret', remember);
    const { secret } = await b.tf('begin');

    return { b, confirm: () => b.tf('confirm', { code: twoFactorCode(secret), password: 'secret' }) };
  }

  it('takes the factor and its recovery codes out again and hands on the error of the check, at confirm()', async () => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users });
    const { b, confirm } = await begun(booted);
    const check = failingCheck(users, booted.connections);
    const removal = vi.spyOn(TwoFactorStore.prototype, 'removeTotp');

    afterWrite('confirm', check.arm);
    try {
      expect(await confirm()).toEqual({ thrown: check.error.message });
      expect(check.threw).toBe(1);
      expect(removal).toHaveBeenCalledWith(1, { lastFactor: false });
    } finally {
      vi.restoreAllMocks();
    }

    expect(await booted.store.find(1)).toBeUndefined();
    expect(await booted.store.remainingRecoveryCodes(1)).toBe(0);
    expect(events.some((event) => event instanceof TwoFactorEnabled)).toBe(false);
    expect(await b.tf('who')).toEqual({ id: 1 });
    const again = await b.tf('begin');

    expect(await b.tf('confirm', { code: twoFactorCode(again.secret), password: 'secret' })).toMatchObject({ ok: true });
  });

  it('takes the factor out again when the session really ended and dropping its remember-me token throws', async () => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users });
    const { b, confirm } = await begun(booted, true);
    const forgetting = failingForget(booted.application.container.make(SignInStore), booted.connections);

    afterWrite('confirm', () => {
      users.keys.set(1, 'ended-elsewhere'); // AccountSessions.end() commits before the check that follows the transaction
      forgetting.arm();
    });
    try {
      expect(await confirm()).toEqual({ thrown: 'the token store went away' });
      expect(forgetting.threw, 'the remember-me token of this device was reached').toBe(1);
    } finally {
      vi.restoreAllMocks();
    }

    expect(await booted.store.find(1)).toBeUndefined();
    expect(await booted.store.remainingRecoveryCodes(1)).toBe(0);
    expect(await b.tf('who')).toEqual({ id: null });
  });

  it('logs a failing take-out once and hands on the error of the check, at confirm()', async () => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users });
    const { confirm } = await begun(booted);
    const logged = vi.spyOn(booted.application.container.make(Logger), 'error');
    const check = failingCheck(users, booted.connections);
    const failure = new Error('the database went away');

    vi.spyOn(TwoFactorStore.prototype, 'removeTotp').mockRejectedValue(failure);
    afterWrite('confirm', check.arm);
    try {
      expect(await confirm()).toEqual({ thrown: check.error.message });
      expect(logged.mock.calls.filter(([message]) => message.includes('may be on without'))).toEqual([
        [expect.stringContaining('a check after it did not pass'), { user: 1, error: failure }],
      ]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each(SINK_FAILURES)('hands on the error of the check when the take-out fails too, with a logger that %s', async (sink) => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users, logger: failingLogger(sink) });
    const unhandled = collectUnhandledRejections();
    const { confirm } = await begun(booted);
    const check = failingCheck(users, booted.connections);
    const removal = vi.spyOn(TwoFactorStore.prototype, 'removeTotp').mockRejectedValue(new Error('the database went away'));

    afterWrite('confirm', check.arm);
    try {
      expect(await confirm()).toEqual({ thrown: check.error.message });
      expect(removal).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
    }

    await settle();
    expect(unhandled).toEqual([]);
  });

  it('takes the setup out again and hands on the error of the check, at begin()', async () => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users });
    const b = booted.browser();

    await b.login();
    const check = failingCheck(users, booted.connections);
    const removal = vi.spyOn(TwoFactorStore.prototype, 'removeSetup');

    afterWrite('startSetup', check.arm);
    try {
      expect(await b.tf('begin')).toEqual({ thrown: check.error.message });
      expect(check.threw).toBe(1);
      expect(removal).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
    }

    expect(await booted.store.find(1)).toBeUndefined();
    expect(await b.tf('who')).toEqual({ id: 1 });
  });

  it('takes the new recovery codes out again, warns that the old ones are gone and hands on the error of the check', async () => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users });
    const { b } = await enable(booted);
    const warned = vi.spyOn(booted.application.container.make(Logger), 'warn');
    const check = failingCheck(users, booted.connections);

    events.length = 0;
    afterWrite('replaceRecoveryCodes', check.arm);
    try {
      expect(await b.tf('regenerate')).toEqual({ thrown: check.error.message });
      expect(check.threw).toBe(1);
      expect(warned.mock.calls.filter(([message]) => message.includes('new codes out again'))).toEqual([
        [expect.stringContaining('had ended or could not be checked'), { user: 1 }],
      ]);
    } finally {
      vi.restoreAllMocks();
    }

    expect(await booted.store.remainingRecoveryCodes(1)).toBe(0);
    expect(await booted.store.factors(1)).toEqual(['totp']);
    expect(events.some((event) => event instanceof RecoveryCodesGenerated)).toBe(false);
  });

  it.each([
    ['begin', 'startSetup', 'removeSetup'],
    ['regenerate', 'replaceRecoveryCodes', 'removeRecoveryCodes'],
  ] as const)('logs a failing take-out and hands on the error of the check, at %s', async (method, write, undo) => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users });
    let b = booted.browser();

    if (method === 'regenerate') ({ b } = await enable(booted));
    else await b.login();
    const logged = vi.spyOn(booted.application.container.make(Logger), 'error');
    const warned = vi.spyOn(booted.application.container.make(Logger), 'warn');
    const check = failingCheck(users, booted.connections);
    const failure = new Error('the database went away');

    vi.spyOn(TwoFactorStore.prototype, undo).mockRejectedValue(failure);
    afterWrite(write, check.arm);
    try {
      expect(await b.tf(method)).toEqual({ thrown: check.error.message });
      expect(logged.mock.calls.filter(([message]) => message.includes('taking it out again failed'))).toEqual([
        [expect.stringContaining('had ended or could not be checked'), { user: 1, error: failure }],
      ]);
      // Nothing was taken out, so nothing says it was.
      expect(warned.mock.calls.filter(([message]) => message.includes('new codes out again'))).toEqual([]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each([
    ['begin', 'startSetup', 'What was stored was taken out again.'],
    ['regenerate', 'replaceRecoveryCodes', 'The old codes were replaced by the commit and are gone: the owner makes new ones.'],
  ] as const)('takes out what %s stored when the session ended after the commit', async (method, write, tail) => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users });
    let b = booted.browser();

    if (method === 'regenerate') ({ b } = await enable(booted));
    else await b.login();
    afterWrite(write, () => {
      users.keys.set(1, 'ended-elsewhere'); // AccountSessions.end() commits before the check that follows the transaction
    });
    const caller = method === 'begin' ? 'begin' : 'regenerateRecoveryCodes';

    try {
      expect(await b.tf(method)).toEqual({ thrown: `twoFactor.${caller}(): the session ended while this was stored. ${tail}` });
    } finally {
      vi.restoreAllMocks();
    }

    expect((await booted.store.find(1))?.confirmed).toBe(method === 'begin' ? undefined : true);
    expect(await booted.store.remainingRecoveryCodes(1)).toBe(0);
    expect(await b.tf('who')).toEqual({ id: null });
  });

  it('takes the factor out again when the factors cannot be read after the second sign-out, and hands on that error', async () => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users });
    const { confirm } = await begun(booted);

    factorsAfterSecondSignOut(users, async () => {
      throw new Error('the factor store went away');
    });
    try {
      expect(await confirm()).toEqual({ thrown: 'the factor store went away' });
    } finally {
      vi.restoreAllMocks();
    }

    expect(await booted.store.find(1)).toBeUndefined();
    expect(await booted.store.remainingRecoveryCodes(1)).toBe(0);
    expect(events.some((event) => event instanceof TwoFactorEnabled)).toBe(false);
  });

  it.each([
    ['the factors cannot be read', 'the factor store went away'],
    ['the state does not report the authenticator', 'The TwoFactorState does not report the authenticator'],
  ])('logs a failing take-out once when %s after the second sign-out', async (what, message) => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users });
    const { confirm } = await begun(booted);
    const logged = vi.spyOn(booted.application.container.make(Logger), 'error');
    const failure = new Error('the database went away');

    vi.spyOn(TwoFactorStore.prototype, 'removeTotp').mockRejectedValue(failure);
    factorsAfterSecondSignOut(users, async () => {
      if (what === 'the factors cannot be read') throw new Error(message);

      return [];
    });
    try {
      expect(await confirm()).toEqual({ thrown: expect.stringContaining(message) });
      expect(logged.mock.calls.filter(([entry]) => entry.includes('may be on without'))).toEqual([
        [expect.stringContaining('a check after it did not pass'), { user: 1, error: failure }],
      ]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('leaves the recovery codes it did not write alone when it takes the factor out', async () => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users });
    const { confirm } = await begun(booted);
    const codes = async () => {
      const stored = await booted.connections.get<any>().selectFrom(RECOVERY_CODES_TABLE).selectAll().execute();

      return stored.map((row) => Number(row.created_at)); // the other row was made at 0
    };
    // Another request's code, written between the commit and the take-out.
    const check = failingCheck(users, booted.connections, () =>
      booted.connections
        .get<any>()
        .insertInto(RECOVERY_CODES_TABLE)
        .values({ user_id: 1, code_hash: 'another', used_at: null, created_at: 0, updated_at: 0 })
        .execute(),
    );

    afterWrite('confirm', check.arm);
    try {
      expect(await confirm()).toEqual({ thrown: check.error.message });
    } finally {
      vi.restoreAllMocks();
    }

    expect(await booted.store.find(1)).toBeUndefined();
    expect(await codes()).toEqual([0]);
  });

  it('takes the factor out while the factors cannot be read', async () => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users });
    const { confirm } = await begun(booted);
    const check = failingCheck(users, booted.connections, async () => {
      vi.spyOn(TwoFactorStore.prototype, 'factors').mockRejectedValue(new Error('the factor store went away'));
    });

    afterWrite('confirm', check.arm);
    try {
      expect(await confirm()).toEqual({ thrown: check.error.message });
    } finally {
      vi.restoreAllMocks();
    }

    expect(await booted.store.find(1)).toBeUndefined();
    expect(await booted.store.remainingRecoveryCodes(1)).toBe(0);
  });

  it('takes the factor out again and answers signed-out when the session ended before the second sign-out', async () => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users });
    const { b, confirm } = await begun(booted);

    beforeSecondSignOut(users, () => void users.keys.set(1, 'ended-elsewhere'));
    expect(await confirm()).toEqual({ ok: false, kind: 'signed-out' });
    expect(await booted.store.find(1)).toBeUndefined();
    expect(await booted.store.remainingRecoveryCodes(1)).toBe(0);
    expect(events.some((event) => event instanceof TwoFactorEnabled || event instanceof RecoveryCodesGenerated)).toBe(false);
    expect(await b.tf('who')).toEqual({ id: null });
  });

  it('throws and logs once when the take-out after that second sign-out fails', async () => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users });
    const { confirm } = await begun(booted);
    const logged = vi.spyOn(booted.application.container.make(Logger), 'error');
    const failure = new Error('the database went away');

    vi.spyOn(TwoFactorStore.prototype, 'removeTotp').mockRejectedValue(failure);
    beforeSecondSignOut(users, () => void users.keys.set(1, 'ended-elsewhere'));
    try {
      expect(await confirm()).toEqual({ thrown: failure.message });
      expect(logged.mock.calls).toEqual([[expect.stringContaining('may be on without'), { user: 1, error: failure }]]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('takes the factor out again when the second sign-out finds the session ended and then throws', async () => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users });
    const { b, confirm } = await begun(booted, true);
    const logged = vi.spyOn(booted.application.container.make(Logger), 'error');
    const forgetting = failingForget(booted.application.container.make(SignInStore), booted.connections);

    beforeSecondSignOut(users, () => {
      users.keys.set(1, 'ended-elsewhere');
      forgetting.arm();
    });
    let secondTimeLogged: unknown[] = [];

    try {
      expect(await confirm()).toEqual({ thrown: 'the token store went away' });
      expect(forgetting.threw).toBe(1);
      secondTimeLogged = logged.mock.calls.filter(([message]) => message.includes('a second time failed'));
    } finally {
      vi.restoreAllMocks();
    }

    expect(await booted.store.find(1)).toBeUndefined();
    expect(await booted.store.remainingRecoveryCodes(1)).toBe(0);
    expect(events.some((event) => event instanceof TwoFactorEnabled)).toBe(false);
    expect(await b.tf('who')).toEqual({ id: null });
    expect(secondTimeLogged).toEqual([]);
  });

  it('keeps a confirmed factor and hands out its codes when the code attempts cannot be cleared', async () => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users });
    const { confirm } = await begun(booted);
    const warned = vi.spyOn(booted.application.container.make(Logger), 'warn');
    const clear = RateLimiter.prototype.clear;
    const failure = new Error('the cache went away');
    let armed = false;

    vi.spyOn(RateLimiter.prototype, 'clear').mockImplementation(async function (this: RateLimiter, ...args) {
      if (armed) throw failure;

      return clear.apply(this, args);
    });
    afterWrite('confirm', () => void (armed = true));
    try {
      const done = await confirm();

      expect(done).toMatchObject({ ok: true });
      expect(done.recoveryCodes).toHaveLength(10);
      expect(warned.mock.calls).toEqual([[expect.stringContaining('could not be cleared'), { user: 1, error: failure }]]);
    } finally {
      vi.restoreAllMocks();
    }

    expect(await booted.store.factors(1)).toEqual(['totp']);
    expect(events.some((event) => event instanceof TwoFactorEnabled)).toBe(true);
  });

  it('logs when the recovery codes cannot be taken out again', async () => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users });
    const { confirm } = await begun(booted);
    const logged = vi.spyOn(booted.application.container.make(Logger), 'error');
    const check = failingCheck(users, booted.connections);
    const failure = new Error('the database went away');

    vi.spyOn(TwoFactorStore.prototype, 'removeRecoveryCodes').mockRejectedValue(failure);
    afterWrite('confirm', check.arm);
    try {
      expect(await confirm()).toEqual({ thrown: check.error.message });
      expect(logged.mock.calls.filter(([message]) => message.includes('may be on without'))).toEqual([
        [expect.stringContaining('a check after it did not pass'), { user: 1, error: failure }],
      ]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each([
    ['the session was ended elsewhere, so the key write conflicts,', true],
    ['its own key was written', false],
  ])('takes the factor out again when %s and reading the key back throws', async (_, conflicts) => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users });
    const { b, confirm } = await begun(booted);
    const check = failingCheck(users, booted.connections);

    beforeSecondSignOut(users, () => {
      if (conflicts) users.keys.set(1, 'ended-elsewhere');
      check.arm();
    });
    try {
      expect(await confirm()).toEqual({ thrown: check.error.message });
      expect(check.threw).toBe(1);
    } finally {
      vi.restoreAllMocks();
    }

    expect(await booted.store.find(1)).toBeUndefined();
    expect(await booted.store.remainingRecoveryCodes(1)).toBe(0);
    expect(events.some((event) => event instanceof TwoFactorEnabled)).toBe(false);
    expect(await b.tf('who')).toEqual({ id: null });
  });

  it('keeps the factor and logs once when the second key write throws and the session still stands', async () => {
    const users = new MemoryUsers();
    const booted = await boot({}, { users });
    const { b, confirm } = await begun(booted);
    const logged = vi.spyOn(booted.application.container.make(Logger), 'error');
    const failure = new Error('the database went away');

    beforeSecondSignOut(users, () => {
      throw failure;
    });
    try {
      expect(await confirm()).toEqual({ thrown: failure.message });
      expect(logged.mock.calls).toEqual([[expect.stringContaining('a second time failed'), { user: 1, error: failure }]]);
    } finally {
      vi.restoreAllMocks();
    }

    expect(await booted.store.factors(1)).toEqual(['totp']);
    expect(await booted.store.remainingRecoveryCodes(1)).toBe(10);
    expect(await b.tf('who')).toEqual({ id: 1 });
  });
});

describe('TwoFactor: a failing log sink changes no outcome on a failure path', () => {
  it.each(SINK_FAILURES)(
    'rethrows the removal error when taking the factor out of an ended session fails, with a logger that %s',
    async (failure) => {
      const users = new MemoryUsers();
      const booted = await boot({}, { users, logger: failingLogger(failure) });
      const unhandled = collectUnhandledRejections();
      const b = booted.browser();

      await b.login();
      const setup = await b.tf('begin');
      const confirm = TwoFactorStore.prototype.confirm;

      vi.spyOn(TwoFactorStore.prototype, 'confirm').mockImplementation(async function (this: TwoFactorStore, ...args) {
        const stored = await confirm.apply(this, args);

        users.keys.set(1, 'ended-elsewhere'); // AccountSessions.end() commits before the check that follows the transaction

        return stored;
      });
      vi.spyOn(TwoFactorStore.prototype, 'removeTotp').mockRejectedValue(new Error('the database went away'));
      try {
        expect(await b.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' })).toMatchObject({
          thrown: 'the database went away',
        });
      } finally {
        vi.restoreAllMocks();
      }

      await settle();
      expect(unhandled).toEqual([]);
    },
  );

  it.each(SINK_FAILURES)(
    'rethrows the sign-out error when the second sign-out after the commit fails, with a logger that %s',
    async (failure) => {
      const booted = await boot({}, { logger: failingLogger(failure) });
      const unhandled = collectUnhandledRejections();
      const b = booted.browser();

      await b.login();
      const setup = await b.tf('begin');
      const signIns = booted.application.container.make(SignInStore);
      const endAll = signIns.endAll.bind(signIns);
      let calls = 0;

      vi.spyOn(signIns, 'endAll').mockImplementation(async (...args) => {
        if (++calls === 3) throw new Error('the database went away');

        return endAll(...args);
      });
      try {
        expect(await b.tf('confirm', { code: twoFactorCode(setup.secret), password: 'secret' })).toMatchObject({
          thrown: 'the database went away',
        });
      } finally {
        vi.restoreAllMocks();
      }

      expect(await booted.store.factors(1)).toEqual(['totp']);
      await settle();
      expect(unhandled).toEqual([]);
    },
  );

  it.each(SINK_FAILURES)('answers invalid-code for a secret under a removed key, with a logger that %s', async (failure) => {
    const booted = await boot({}, { logger: failingLogger(failure) });
    const unhandled = collectUnhandledRejections();
    const { secret: key } = await enable(booted);
    const removed = new AesGcmEncrypter(Buffer.from(generateKey().replace('base64:', ''), 'base64'));

    await booted.connections
      .get<any>()
      .updateTable(TWO_FACTOR_TABLE)
      .set({ secret: await removed.encrypt(key, 'marmeon-auth:two-factor:1'), last_used_step: null })
      .execute();
    const b = await waiting(booted);

    expect(await b.tf('challenge', { code: twoFactorCode(key, inSeconds(30)) })).toMatchObject({
      ok: false,
      kind: 'invalid-code',
    });
    await settle();
    expect(unhandled).toEqual([]);
  });
});
