import { CacheServiceProvider } from '@marmeon/cache';
import { createApplication, defineModule, Logger, type Container, type ServiceProvider } from '@marmeon/core';
import { DatabaseServiceProvider, Migrator } from '@marmeon/database';
import { Encrypter, EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider, type HttpContext } from '@marmeon/http';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { CsrfProtection, SessionServiceProvider, SessionStore, sessionKey } from '@marmeon/session';
import { isSessionIdentityKey } from '@marmeon/session/internal';
import { describe, expect, it } from 'vitest';
import { defineGuard, type GuardAuth, type GuardTwoFactor } from './define-guard.ts';
import { APP_GUARD_NAMES, guardNames } from './guard-names.ts';
import {
  Auth,
  AuthServiceProvider,
  authenticate,
  confirmedPassword,
  guest,
  Hasher,
  TwoFactorState,
  TwoFactorStore,
  UserProvider,
  type AuthUser,
} from './index.ts';
import { twoFactorCode } from './testing.ts';
import { confirmedSecondFactor, twoFactor } from './two-factor/index.ts';
import { TwoFactor } from './two-factor/two-factor.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import { MemoryUsers } from './test-helpers/users.ts';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';

interface OfficeUser {
  readonly id: number;
  readonly name: string;
  readonly email: string;
}

// The same id 1 and address in both tables: only the guard tells the accounts apart.
const app = new MemoryUsers<AuthUser>();
const office = new MemoryUsers<OfficeUser>();

class OfficeUsers extends MemoryUsers<OfficeUser> {
  constructor() {
    super();

    return office;
  }
}

const OfficeGuard = defineGuard('office', {
  users: OfficeUsers,
  tablePrefix: 'office_',
  twoFactor: TwoFactor,
  settings: { loginAttemptsPerMinute: 60, accountSignInsPerDay: 1000, twoFactorIssuer: 'Back Office' },
});

type OfficeAuth = GuardAuth<OfficeUser>;
const OfficeAuth = OfficeGuard.Auth;

type OfficeTwoFactor = GuardTwoFactor<OfficeUser>;
const OfficeTwoFactor = OfficeGuard.TwoFactor;

class OfficeProvider implements ServiceProvider {
  register(container: Container): void {
    OfficeGuard.register(container);
  }
}

async function act(
  auth: GuardAuth<{ readonly id: number }>,
  factor: GuardTwoFactor<{ readonly id: number }>,
  ctx: HttpContext,
): Promise<Record<string, unknown>> {
  const body = (await ctx.input()) as Record<string, any>;

  switch (ctx.request.headers.get('x-action')) {
    case 'login':
      return { ok: (await auth.attempt('ada@example.com', 'secret')).ok };
    case 'begin': {
      const setup = await factor.begin();

      return { secret: setup.secret };
    }

    case 'confirm': {
      const done = await factor.confirm(body.code, 'secret');

      return { ok: done.ok };
    }

    default:
      return { error: 'unknown' };
  }
}

class AppAct extends Controller {
  readonly #auth: Auth;
  readonly #factor: TwoFactor;
  constructor(auth: Auth, factor: TwoFactor) {
    super();
    this.#auth = auth;
    this.#factor = factor;
  }

  handle(ctx: HttpContext) {
    return act(this.#auth, this.#factor as never, ctx);
  }
}

class OfficeAct extends Controller {
  readonly #auth: OfficeAuth;
  readonly #factor: OfficeTwoFactor;
  constructor(auth: OfficeAuth, factor: OfficeTwoFactor) {
    super();
    this.#auth = auth;
    this.#factor = factor;
  }

  handle(ctx: HttpContext) {
    return act(this.#auth, this.#factor, ctx);
  }
}

class AppSignIn extends Controller {
  static readonly inject = [Auth] as const;
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle() {
    return (await this.#auth.attempt('ada@example.com', 'secret')).ok ? this.redirect('/app-home').intended() : { ok: false };
  }
}

class OfficeSignIn extends Controller {
  static readonly inject = [OfficeAuth] as const;
  readonly #auth: OfficeAuth;
  constructor(auth: OfficeAuth) {
    super();
    this.#auth = auth;
  }

  async handle() {
    return (await this.#auth.attempt('ada@example.com', 'secret')).ok ? this.redirect('/office-home').intended() : { ok: false };
  }
}

/** Signs in at both guards in one request, which no route should: the redirect must then follow neither wish. */
class BothSignIn extends Controller {
  static readonly inject = [Auth, OfficeAuth] as const;
  readonly #auth: Auth;
  readonly #officeAuth: OfficeAuth;
  constructor(auth: Auth, officeAuth: OfficeAuth) {
    super();
    this.#auth = auth;
    this.#officeAuth = officeAuth;
  }

  async handle() {
    const both =
      (await this.#auth.attempt('ada@example.com', 'secret')).ok &&
      (await this.#officeAuth.attempt('ada@example.com', 'secret')).ok;

    return both ? this.redirect('/app-home').intended() : { ok: false };
  }
}

/** Signs the app in and asks for the remember-me cookie. */
class AppRememberSignIn extends Controller {
  static readonly inject = [Auth] as const;
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle() {
    return { ok: (await this.#auth.attempt('ada@example.com', 'secret', { remember: true })).ok };
  }
}

/** The app restores its sign-in from the remember-me cookie, as a shared prop does, before the package guard signs in. */
class RestoreThenOfficeSignIn extends Controller {
  static readonly inject = [Auth, OfficeAuth] as const;
  readonly #auth: Auth;
  readonly #officeAuth: OfficeAuth;
  constructor(auth: Auth, officeAuth: OfficeAuth) {
    super();
    this.#auth = auth;
    this.#officeAuth = officeAuth;
  }

  async handle() {
    const restored = await this.#auth.check();

    return restored && (await this.#officeAuth.attempt('ada@example.com', 'secret')).ok
      ? this.redirect('/office-home').intended()
      : { restored };
  }
}

/** The confirmation page's own submit: a typed password opens the window, then the wish is followed. */
class AppConfirm extends Controller {
  static readonly inject = [Auth] as const;
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle() {
    return (await this.#auth.checkPassword('secret')).ok ? this.redirect('/fallback').intended() : { ok: false };
  }
}

class OfficeConfirm extends Controller {
  static readonly inject = [OfficeAuth] as const;
  readonly #auth: OfficeAuth;
  constructor(auth: OfficeAuth) {
    super();
    this.#auth = auth;
  }

  async handle() {
    return (await this.#auth.checkPassword('secret')).ok ? this.redirect('/fallback').intended() : { ok: false };
  }
}

const OFFICE = { loginRoute: 'office.login', homeRoute: 'office.home', confirmRoute: 'office.confirm' } as const;

const routes = openRoutes((Route) => {
  Route.post('/app', AppAct);
  Route.post('/office', OfficeAct);
  for (const [path, name] of [
    ['/login', 'auth.login'],
    ['/confirm', 'auth.password.confirm'],
    ['/app-home', 'app.home'],
    ['/app-setup', 'app.setup'],
    ['/app-verify', 'app.verify'],
    ['/office-login', 'office.login'],
    ['/office-home', 'office.home'],
    ['/office-confirm', 'office.confirm'],
    ['/office-setup', 'office.setup'],
    ['/office-verify', 'office.verify'],
  ] as const) {
    Route.get(path, () => name).name(name);
  }

  // The app's sign-in carries the app's `guest()`, which names no guard; the package's carries its guard's.
  Route.middleware(guest()).post('/app/sign-in', AppSignIn);
  Route.middleware(OfficeGuard.guest(OFFICE)).post('/office/sign-in', OfficeSignIn);
  // Routes whose middleware does not say whose sign-in this is: the guard that signs in decides.
  Route.post('/office/bare-sign-in', OfficeSignIn);
  Route.middleware(OfficeGuard.throttle('login')).post('/office/throttled-sign-in', OfficeSignIn);
  Route.middleware(OfficeGuard.guest(OFFICE)).post('/app/under-office-guest', AppSignIn);
  Route.post('/both/sign-in', BothSignIn);
  Route.post('/app/remember', AppRememberSignIn);
  Route.post('/office/restore-then-sign-in', RestoreThenOfficeSignIn);
  const appOnly = Route.middleware(authenticate());
  const officeOnly = Route.middleware(OfficeGuard.authenticate(OFFICE));

  appOnly.get('/r/app-page', () => 'app page');
  officeOnly.get('/r/office-page', () => 'office page');
  appOnly.middleware(confirmedPassword()).get('/r/app-sudo', () => 'app sudo');
  officeOnly.middleware(OfficeGuard.confirmedPassword(OFFICE)).get('/r/office-sudo', () => 'office sudo');
  const appBack = confirmedPassword({ returnToReferer: true });
  const officeBack = OfficeGuard.confirmedPassword({ ...OFFICE, returnToReferer: true });

  appOnly.middleware(appBack).post('/r/app-sudo-form', () => 'app form');
  appOnly.middleware(appBack).put('/r/app-sudo-form', () => 'app form');
  appOnly.middleware(appBack).patch('/r/app-sudo-form', () => 'app form');
  appOnly.middleware(appBack).delete('/r/app-sudo-form', () => 'app form');
  appOnly.middleware(appBack).get('/r/app-sudo-back', () => 'app back');
  // Only a DELETE reaches it: a post whose `_method` is not applied is a 404 or 405.
  appOnly.middleware(appBack).delete('/r/app-sudo-delete-only', () => 'app form');
  appOnly.middleware(confirmedPassword()).post('/r/app-sudo-plain', () => 'app plain');
  appOnly.post('/r/app-confirm', AppConfirm);
  officeOnly.middleware(officeBack).post('/r/office-sudo-form', () => 'office form');
  officeOnly.middleware(officeBack).put('/r/office-sudo-form', () => 'office form');
  officeOnly.middleware(officeBack).patch('/r/office-sudo-form', () => 'office form');
  officeOnly.middleware(officeBack).delete('/r/office-sudo-form', () => 'office form');
  officeOnly.middleware(officeBack).get('/r/office-sudo-back', () => 'office back');
  // Only a DELETE reaches it: a post whose `_method` is not applied is a 404 or 405.
  officeOnly.middleware(officeBack).delete('/r/office-sudo-delete-only', () => 'office form');
  officeOnly.middleware(OfficeGuard.confirmedPassword(OFFICE)).post('/r/office-sudo-plain', () => 'office plain');
  officeOnly.post('/r/office-confirm', OfficeConfirm);
  appOnly.middleware(twoFactor({ setup: 'app.setup', verify: 'app.verify' })).get('/r/app-factor', () => 'app factor');
  officeOnly
    .middleware(OfficeGuard.twoFactor({ setup: 'office.setup', verify: 'office.verify' }))
    .get('/r/office-factor', () => 'office factor');
  appOnly.middleware(confirmedSecondFactor({ verify: 'app.verify' })).get('/r/app-confirmed', () => 'app confirmed');
  officeOnly
    .middleware(OfficeGuard.confirmedSecondFactor({ verify: 'office.verify' }))
    .get('/r/office-confirmed', () => 'office confirmed');
});

type Who = 'app' | 'office';

const NAMES = { app: APP_GUARD_NAMES, office: guardNames('office') } as const;
const LOGIN = { app: '/login', office: '/office-login' } as const;

async function boot(env: Record<string, string> = {}) {
  app.rows.clear();
  office.rows.clear();
  const application = await createApplication(
    {
      root: workspaceTempDir('marmeon-intended-per-guard-'),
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
        defineModule({
          name: 'intended-per-guard-test',
          routes,
          migrations: new URL('./__fixtures__/migrations/', import.meta.url),
        }),
        defineModule({ name: 'office-test', migrations: new URL('./__fixtures__/office-migrations/', import.meta.url) }),
      ],
    },
    {
      env: {
        NODE_ENV: 'test',
        APP_KEY: generateKey(),
        APP_NAME: 'Acme',
        SESSION_DRIVER: 'memory',
        SESSION_LOTTERY: '0/1',
        LOG_LEVEL: 'silent',
        CACHE_DRIVER: 'memory',
        DB_DATABASE: ':memory:',
        HASH_ARGON_MEMORY_KB: '1024',
        HASH_ARGON_TIME: '1',
        ...env,
      },
      override: (container: Container) => {
        container.make(CsrfProtection).disable();
        container.instance(Logger, {
          debug() {},
          info() {},
          warn() {},
          error() {},
          child: () => container.make(Logger),
        } as unknown as Logger);
        container.instance(UserProvider, app as unknown as UserProvider);
        container.bind(TwoFactorState, TwoFactorStore);
        container.scoped(TwoFactor);
      },
    },
  );

  await application.container.make(Migrator).migrate();
  const hash = await application.container.make(Hasher).make('secret');

  app.add({ id: 1, name: 'App Ada', email: 'ada@example.com' }, hash);
  office.add({ id: 1, name: 'Office Ada', email: 'ada@example.com' }, hash);
  const kernel = createHttpKernel(application);

  const browser = () => {
    const jar = new Map<string, string>();
    const call = async (
      method: string,
      path: string,
      body: unknown = undefined,
      headers: Record<string, string> = {},
      connection?: { remoteAddress: string },
    ) => {
      const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
      const response = await kernel.request(
        path,
        {
          method,
          headers: { cookie, accept: 'text/html', 'content-type': 'application/json', 'user-agent': 'Test Browser', ...headers },
          redirect: 'manual',
          // A string is a body as the form sent it.
          ...(method === 'GET' || method === 'HEAD'
            ? {}
            : { body: typeof body === 'string' ? body : JSON.stringify(body ?? {}) }),
        },
        connection,
      );

      for (const header of response.headers.getSetCookie()) {
        const [pair, ...attributes] = header.split(';');
        const [name, value] = pair!.split('=') as [string, string];

        if (value === '' || attributes.some((attribute) => /max-age=0\b/i.test(attribute.trim()))) jar.delete(name);
        else jar.set(name, value);
      }

      return response;
    };
    /** Where a response goes: the path of its `Location`, or `undefined` for an answer that is no redirect. */
    const wentTo = (response: Response) =>
      response.status === 302 || response.status === 303 ? response.headers.get('location') : undefined;
    const visit = async (path: string) => wentTo(await call('GET', path));
    const signInTo = async (who: Who, path = `/${who}/sign-in`) => wentTo(await call('POST', path));
    const send = async (who: Who, action: string, body: unknown = {}) =>
      (await (await call('POST', `/${who}`, body, { 'x-action': action, accept: 'application/json' })).json()) as Record<
        string,
        any
      >;
    const storage = async () => {
      const key = sessionKey(
        await application.container
          .make(Encrypter)
          .decrypt(decodeURIComponent(jar.get('marmeon_session')!), 'cookie:marmeon_session'),
      );
      const store = application.container.make(SessionStore);
      const read = (await store.read(key))!;

      return { key, store, read, data: JSON.parse(read.data) as Record<string, unknown> };
    };
    /** What the session keeps under each guard's key for the wished page. */
    const wishes = async () => {
      const { data } = await storage();

      return { app: data[NAMES.app.session.intended], office: data[NAMES.office.session.intended] };
    };
    /** Takes `key` out of the session, as the passing of time would. */
    const forget = async (key: string) => {
      const { key: sessionId, store, read, data } = await storage();

      delete data[key];
      await store.write(sessionId, JSON.stringify(data), { expectedVersion: read.version, lifetimeSeconds: 7200 });
    };
    const post = async (path: string) =>
      (await call('POST', path, {}, { accept: 'application/json' })).json() as Promise<Record<string, unknown>>;

    /** A form's request with `headers` (a `Referer` say), as `wentTo` reads it. */
    const form = async (method: string, path: string, headers: Record<string, string> = {}) =>
      wentTo(await call(method, path, {}, headers));
    const formResponse = (method: string, path: string, headers: Record<string, string> = {}) => call(method, path, {}, headers);

    return { visit, signInTo, post, send, wishes, forget, form, formResponse, call };
  };

  return { browser };
}

describe('the page a guest wanted, kept per guard', () => {
  it("keeps the package guard's wish under its own key and leaves the app's key unset", async () => {
    const { browser } = await boot();
    const b = browser();

    expect(await b.visit('/r/office-page')).toBe(LOGIN.office);
    expect(await b.wishes()).toEqual({ app: undefined, office: '/r/office-page' });
    expect(NAMES.office.session.intended).toBe('_auth:office:intended');
    expect(NAMES.app.session.intended).toBe('_intended_url');
    // The key is no identity key: a sign-out or a fingerprint check never takes it for a user's.
    expect(isSessionIdentityKey(NAMES.office.session.intended)).toBe(false);
  });

  it("does not take the package guard's wish at the app's sign-in: it goes to its fallback and the wish stays", async () => {
    const { browser } = await boot();
    const b = browser();

    expect(await b.visit('/r/office-page')).toBe(LOGIN.office);
    expect(await b.signInTo('app')).toBe('/app-home');
    expect(await b.wishes()).toEqual({ app: undefined, office: '/r/office-page' });
  });

  it("follows the package guard's wish at the package guard's sign-in, once", async () => {
    const { browser } = await boot();
    const b = browser();

    expect(await b.visit('/r/office-page')).toBe(LOGIN.office);
    expect(await b.signInTo('app')).toBe('/app-home');
    expect(await b.signInTo('office')).toBe('/r/office-page');
    expect(await b.wishes()).toEqual({ app: undefined, office: undefined });
  });

  it("does not take the app's wish at the package guard's sign-in, and the app's own sign-in follows it", async () => {
    const { browser } = await boot();
    const b = browser();

    expect(await b.visit('/r/app-page')).toBe(LOGIN.app);
    expect(await b.wishes()).toEqual({ app: '/r/app-page', office: undefined });
    expect(await b.signInTo('office')).toBe('/office-home');
    expect(await b.wishes()).toEqual({ app: '/r/app-page', office: undefined });
    expect(await b.signInTo('app')).toBe('/r/app-page');
  });

  it.each(['/office/bare-sign-in', '/office/throttled-sign-in'])(
    "follows the package guard's wish at its sign-in on %s, whose middleware names no guard, and leaves the app's",
    async (path) => {
      const { browser } = await boot();
      const b = browser();

      expect(await b.visit('/r/app-page')).toBe(LOGIN.app);
      expect(await b.visit('/r/office-page')).toBe(LOGIN.office);
      expect(await b.signInTo('office', path)).toBe('/r/office-page');
      expect(await b.wishes()).toEqual({ app: '/r/app-page', office: undefined });
    },
  );

  it("follows the app's wish at the app's sign-in on a route behind the package's guest(), and leaves the package's", async () => {
    const { browser } = await boot();
    const b = browser();

    expect(await b.visit('/r/app-page')).toBe(LOGIN.app);
    expect(await b.visit('/r/office-page')).toBe(LOGIN.office);
    expect(await b.signInTo('app', '/app/under-office-guest')).toBe('/r/app-page');
    expect(await b.wishes()).toEqual({ app: undefined, office: '/r/office-page' });
  });

  it("does not count the other guard's restore from its remember-me cookie as an act: the sign-in follows its own wish", async () => {
    const { browser } = await boot();
    const b = browser();

    expect(await b.post('/app/remember')).toEqual({ ok: true });
    await b.forget(NAMES.app.session.id);
    expect(await b.visit('/r/office-page')).toBe(LOGIN.office);
    expect(await b.signInTo('office', '/office/restore-then-sign-in')).toBe('/r/office-page');
    expect(await b.wishes()).toEqual({ app: undefined, office: undefined });
  });

  it('follows no wish when two guards sign in on one request, and keeps both', async () => {
    const { browser } = await boot();
    const b = browser();

    expect(await b.visit('/r/app-page')).toBe(LOGIN.app);
    expect(await b.visit('/r/office-page')).toBe(LOGIN.office);
    expect(await b.signInTo('app', '/both/sign-in')).toBe('/app-home');
    expect(await b.wishes()).toEqual({ app: '/r/app-page', office: '/r/office-page' });
  });

  it.each(['app', 'office'] as const)(
    "keeps the wish of confirmedPassword() of the %s guard under that guard's key",
    async (who) => {
      const { browser } = await boot();
      const b = browser();

      expect(await b.send(who, 'login')).toEqual({ ok: true });
      await b.forget(NAMES[who].session.confirmedAt);
      expect(await b.visit(`/r/${who}-sudo`)).toBe(who === 'app' ? '/confirm' : '/office-confirm');
      expect(await b.wishes()).toEqual({ app: undefined, office: undefined, [who]: `/r/${who}-sudo` });
    },
  );

  it.each(['app', 'office'] as const)("keeps the wish of twoFactor() of the %s guard under that guard's key", async (who) => {
    const { browser } = await boot();
    const b = browser();

    expect(await b.send(who, 'login')).toEqual({ ok: true });
    expect(await b.visit(`/r/${who}-factor`)).toBe(`/${who}-setup`);
    expect(await b.wishes()).toEqual({ app: undefined, office: undefined, [who]: `/r/${who}-factor` });
  });

  it.each(['app', 'office'] as const)(
    "keeps the wish of confirmedSecondFactor() of the %s guard under that guard's key",
    async (who) => {
      const { browser } = await boot();
      const b = browser();

      expect(await b.send(who, 'login')).toEqual({ ok: true });
      const setup = await b.send(who, 'begin');

      expect(await b.send(who, 'confirm', { code: twoFactorCode(setup.secret as string) })).toEqual({ ok: true });
      await b.forget(NAMES[who].session.twoFactorAt);
      expect(await b.visit(`/r/${who}-confirmed`)).toBe(`/${who}-verify`);
      expect(await b.wishes()).toEqual({ app: undefined, office: undefined, [who]: `/r/${who}-confirmed` });
    },
  );
});

describe("confirmedPassword({ returnToReferer }): back to the form's page", () => {
  const confirmPage = { app: '/confirm', office: '/office-confirm' } as const;
  const base = 'http://localhost';

  async function signedIn(who: Who) {
    const { browser } = await boot();
    const b = browser();

    expect(await b.send(who, 'login')).toEqual({ ok: true });
    await b.forget(NAMES[who].session.confirmedAt);

    return b;
  }

  it.each(['app', 'office'] as const)("remembers the same-origin page of a POST under the %s guard's key only", async (who) => {
    const b = await signedIn(who);

    expect(await b.form('POST', `/r/${who}-sudo-form`, { referer: `${base}/r/${who}-page?tab=2` })).toBe(confirmPage[who]);
    expect(await b.wishes()).toEqual({ app: undefined, office: undefined, [who]: `/r/${who}-page?tab=2` });
  });

  it.each(['app', 'office'] as const)("comes back to the form's page after the confirmation of the %s guard", async (who) => {
    const b = await signedIn(who);

    expect(await b.form('POST', `/r/${who}-sudo-form`, { referer: `${base}/r/${who}-page?tab=2` })).toBe(confirmPage[who]);
    expect(await b.form('POST', `/r/${who}-confirm`)).toBe(`/r/${who}-page?tab=2`);
  });

  it.each(['app', 'office'] as const)('leaves no wish for the same POST without the option (%s)', async (who) => {
    const b = await signedIn(who);

    expect(await b.form('POST', `/r/${who}-sudo-plain`, { referer: `${base}/r/${who}-page` })).toBe(confirmPage[who]);
    expect(await b.wishes()).toEqual({ app: undefined, office: undefined });
  });

  it.each(['app', 'office'] as const)('treats PUT, PATCH and DELETE like POST (%s)', async (who) => {
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const b = await signedIn(who);

      expect(await b.form(method, `/r/${who}-sudo-form`, { referer: `${base}/r/${who}-page` })).toBe(confirmPage[who]);
      expect(await b.wishes()).toEqual({ app: undefined, office: undefined, [who]: `/r/${who}-page` });
    }
  });

  it.each(['app', 'office'] as const)(
    'remembers nothing from a cross-origin, protocol-relative or cross-site Referer (%s)',
    async (who) => {
      const refusals: Record<string, string>[] = [
        { referer: 'https://evil.example/r/x' },
        { referer: '//evil.example/x' },
        { referer: `${base}/r/${who}-page`, 'sec-fetch-site': 'cross-site' },
        { referer: `${base}/r/${who}-page`, 'sec-fetch-site': 'same-site' },
        {},
      ];

      for (const headers of refusals) {
        const b = await signedIn(who);

        expect(await b.form('POST', `/r/${who}-sudo-form`, headers)).toBe(confirmPage[who]);
        expect(await b.wishes()).toEqual({ app: undefined, office: undefined });
      }
    },
  );

  it.each(['app', 'office'] as const)('drops an older wish when the form has no usable Referer (%s)', async (who) => {
    const b = await signedIn(who);

    expect(await b.visit(`/r/${who}-sudo`)).toBe(confirmPage[who]);
    expect(await b.wishes()).toEqual({ app: undefined, office: undefined, [who]: `/r/${who}-sudo` });
    expect(await b.form('POST', `/r/${who}-sudo-form`, { referer: 'https://evil.example/x' })).toBe(confirmPage[who]);
    expect(await b.wishes()).toEqual({ app: undefined, office: undefined });
  });

  it.each(['app', 'office'] as const)('answers a JSON client 423 and remembers nothing (%s)', async (who) => {
    const b = await signedIn(who);
    const response = await b.formResponse('POST', `/r/${who}-sudo-form`, {
      accept: 'application/json',
      referer: `${base}/r/${who}-page`,
    });

    expect(response.status).toBe(423);
    expect(await b.wishes()).toEqual({ app: undefined, office: undefined });
  });

  it.each(['app', 'office'] as const)("keeps a GET's own URL, not its Referer, and writes nothing for HEAD (%s)", async (who) => {
    const b = await signedIn(who);

    expect(await b.form('GET', `/r/${who}-sudo-back`, { referer: `${base}/r/${who}-page` })).toBe(confirmPage[who]);
    expect(await b.wishes()).toEqual({ app: undefined, office: undefined, [who]: `/r/${who}-sudo-back` });
    const other = await signedIn(who);

    const head = await other.formResponse('HEAD', `/r/${who}-sudo-back`, { referer: `${base}/r/${who}-page` });

    expect(head.status).toBe(302);
    expect(head.headers.get('location')).toBe(confirmPage[who]);
    expect(await other.wishes()).toEqual({ app: undefined, office: undefined });
  });

  it.each(['app', 'office'] as const)('takes a form post with _method=DELETE as the DELETE it stands for (%s)', async (who) => {
    const b = await signedIn(who);
    const response = await b.call('POST', `/r/${who}-sudo-delete-only`, '_method=DELETE', {
      'content-type': 'application/x-www-form-urlencoded',
      referer: `${base}/r/${who}-page`,
    });

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(confirmPage[who]);
    expect(await b.wishes()).toEqual({ app: undefined, office: undefined, [who]: `/r/${who}-page` });
  });

  it.each(['app', 'office'] as const)(
    'does not send the user back to the confirmation page a form was sent from (%s)',
    async (who) => {
      const b = await signedIn(who);

      expect(await b.visit(`/r/${who}-sudo`)).toBe(confirmPage[who]);
      expect(await b.form('POST', `/r/${who}-sudo-form`, { referer: `${base}${confirmPage[who]}?x=1` })).toBe(confirmPage[who]);
      expect(await b.wishes()).toEqual({ app: undefined, office: undefined });
      // The router decodes the path: another spelling of the confirmation page is the same page.
      expect(await b.visit(`/r/${who}-sudo`)).toBe(confirmPage[who]);
      expect(
        await b.form('POST', `/r/${who}-sudo-form`, { referer: `${base}${confirmPage[who].replace('confirm', '%63onfirm')}` }),
      ).toBe(confirmPage[who]);
      expect(await b.wishes()).toEqual({ app: undefined, office: undefined });
      // A path that cannot be decoded cannot be judged: it is not kept.
      expect(await b.visit(`/r/${who}-sudo`)).toBe(confirmPage[who]);
      expect(await b.form('POST', `/r/${who}-sudo-form`, { referer: `${base}/r/${who}-page%E0` })).toBe(confirmPage[who]);
      expect(await b.wishes()).toEqual({ app: undefined, office: undefined });
    },
  );

  describe('behind a proxy', () => {
    const proxied = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'localhost', referer: 'https://localhost/r/app-page' };

    async function throughProxy(remoteAddress: string) {
      const { browser } = await boot({ SERVER_TRUSTED_PROXIES: '127.0.0.1' });
      const b = browser();

      expect(await b.send('app', 'login')).toEqual({ ok: true });
      await b.forget(NAMES.app.session.confirmedAt);
      const response = await b.call('POST', '/r/app-sudo-form', {}, proxied, { remoteAddress });

      expect(response.status).toBe(302);

      return b.wishes();
    }

    it("reads the Referer's origin against the address the trusted proxy forwarded", async () => {
      expect(await throughProxy('127.0.0.1')).toEqual({ app: '/r/app-page', office: undefined });
    });

    it('takes the forwarded address of a client that is no trusted proxy for its own word: no wish', async () => {
      expect(await throughProxy('198.51.100.7')).toEqual({ app: undefined, office: undefined });
    });
  });
});
