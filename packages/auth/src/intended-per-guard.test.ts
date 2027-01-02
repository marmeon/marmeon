import { CacheServiceProvider } from '@marmeon/cache';
import { createApplication, defineModule, Logger, type Container, type ServiceProvider } from '@marmeon/core';
import { DatabaseServiceProvider, Migrator } from '@marmeon/database';
import { Encrypter, EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider, type HttpContext } from '@marmeon/http';
import { PAGE_HEADER, PROTOCOL_VERSION, VALIDATE_HEADER } from '@marmeon/http/protocol';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { CsrfProtection, SessionServiceProvider, SessionStore, sessionKey } from '@marmeon/session';
import { isSessionIdentityKey } from '@marmeon/session/internal';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineGuard, type GuardAuth, type GuardTwoFactor } from './define-guard.ts';
import { SIGN_IN_WHILE } from './auth.ts';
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
import { SignInThrottle } from './sign-in-throttle.ts';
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

    case 'codes': {
      const done = await factor.regenerateRecoveryCodes('secret');

      return { codes: done.ok ? done.value : [] };
    }

    default:
      return { error: 'unknown' };
  }
}

/** What became of each sign-in of `signInEnding`. */
const endings: string[] = [];

/** A sign-in that may be held or taken back, after a password confirmation with `x-confirm`. What became of it. */
async function signInEnding(auth: Auth, user: AuthUser, ctx: HttpContext): Promise<string> {
  const { headers } = ctx.request;

  if (headers.has('x-confirm') && !(await auth.checkPassword('secret')).ok) return 'not confirmed';
  const answers = [true, false];

  try {
    return headers.get('x-sign-in') === 'while'
      ? await auth[SIGN_IN_WHILE](user, async () => answers.shift()!)
      : await auth.signIn(user);
  } catch (error) {
    return (error as Error).message;
  }
}

class AppEnding extends Controller {
  static readonly inject = [Auth] as const;
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle(ctx: HttpContext) {
    endings.push(await signInEnding(this.#auth, app.rows.get(1)!.user, ctx));

    return this.redirect('/fallback').intended();
  }
}

class OfficeEnding extends Controller {
  static readonly inject = [OfficeAuth] as const;
  readonly #auth: OfficeAuth;
  constructor(auth: OfficeAuth) {
    super();
    this.#auth = auth;
  }

  async handle(ctx: HttpContext) {
    endings.push(await signInEnding(this.#auth as never as Auth, office.rows.get(1)!.user as never, ctx));

    return this.redirect('/fallback').intended();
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

/** The verify page's own submit with a recovery code: the proof, then the wish. */
class AppStepUp extends Controller {
  static readonly inject = [TwoFactor] as const;
  readonly #factor: TwoFactor;
  constructor(factor: TwoFactor) {
    super();
    this.#factor = factor;
  }

  async handle(ctx: HttpContext) {
    const { recoveryCode } = (await ctx.input()) as { recoveryCode: string };

    return (await this.#factor.stepUp({ recoveryCode })).ok ? this.redirect('/fallback').intended() : { ok: false };
  }
}

/** A setup controller that follows the wish, unlike one that only shows the recovery codes. */
class AppFinishSetup extends Controller {
  static readonly inject = [TwoFactor] as const;
  readonly #factor: TwoFactor;
  constructor(factor: TwoFactor) {
    super();
    this.#factor = factor;
  }

  async handle(ctx: HttpContext) {
    const { code } = (await ctx.input()) as { code: string };

    return (await this.#factor.confirm(code, 'secret')).ok ? this.redirect('/fallback').intended() : { ok: false };
  }
}

/** The verify page's own submit with a recovery code: the proof, then the wish. */
class OfficeStepUp extends Controller {
  static readonly inject = [OfficeTwoFactor] as const;
  readonly #factor: OfficeTwoFactor;
  constructor(factor: OfficeTwoFactor) {
    super();
    this.#factor = factor;
  }

  async handle(ctx: HttpContext) {
    const { recoveryCode } = (await ctx.input()) as { recoveryCode: string };

    return (await this.#factor.stepUp({ recoveryCode })).ok ? this.redirect('/fallback').intended() : { ok: false };
  }
}

/** A setup controller that follows the wish, unlike one that only shows the recovery codes. */
class OfficeFinishSetup extends Controller {
  static readonly inject = [OfficeTwoFactor] as const;
  readonly #factor: OfficeTwoFactor;
  constructor(factor: OfficeTwoFactor) {
    super();
    this.#factor = factor;
  }

  async handle(ctx: HttpContext) {
    const { code } = (await ctx.input()) as { code: string };

    return (await this.#factor.confirm(code, 'secret')).ok ? this.redirect('/fallback').intended() : { ok: false };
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
  // Each stamped for the other guard, so the route's stamp and the guard that signs in disagree.
  Route.middleware(OfficeGuard.guest(OFFICE)).post('/app/ending', AppEnding);
  Route.middleware(guest()).post('/office/ending', OfficeEnding);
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
  appOnly.middleware(twoFactor({ setup: 'app.setup', verify: 'app.verify' })).post('/r/app-factor', () => 'app factor');
  officeOnly
    .middleware(OfficeGuard.twoFactor({ setup: 'office.setup', verify: 'office.verify' }))
    .post('/r/office-factor', () => 'office factor');
  appOnly.middleware(confirmedSecondFactor({ verify: 'app.verify' })).post('/r/app-confirmed', () => 'app confirmed');
  officeOnly
    .middleware(OfficeGuard.confirmedSecondFactor({ verify: 'office.verify' }))
    .post('/r/office-confirmed', () => 'office confirmed');
  // No authenticate(): a guest reaches the middleware itself.
  Route.middleware(twoFactor({ setup: 'app.setup', verify: 'app.verify' }) as never).post('/r/app-factor-open', () => 'open');
  Route.middleware(confirmedSecondFactor({ verify: 'app.verify' }) as never).post('/r/app-confirmed-open', () => 'open');
  Route.middleware(confirmedPassword() as never).post('/r/app-guest-sudo', () => 'open');
  Route.middleware(confirmedPassword({ returnToReferer: true }) as never).post('/r/app-guest-back', () => 'open');
  const appFactorBack = twoFactor({ setup: 'app.setup', verify: 'app.verify', returnToReferer: true });
  const appConfirmedBack = confirmedSecondFactor({ verify: 'app.verify', returnToReferer: true });
  const officeFactorBack = OfficeGuard.twoFactor({ setup: 'office.setup', verify: 'office.verify', returnToReferer: true });
  const officeConfirmedBack = OfficeGuard.confirmedSecondFactor({ verify: 'office.verify', returnToReferer: true });

  appOnly.middleware(appFactorBack).post('/r/app-factor-form', () => 'app form');
  appOnly.middleware(appFactorBack).get('/r/app-factor-back', () => 'app back');
  appOnly.middleware(appConfirmedBack).post('/r/app-confirmed-form', () => 'app form');
  appOnly.post('/r/app-step-up', AppStepUp);
  appOnly.post('/r/app-finish-setup', AppFinishSetup);
  officeOnly.middleware(officeFactorBack).post('/r/office-factor-form', () => 'office form');
  officeOnly.middleware(officeFactorBack).get('/r/office-factor-back', () => 'office back');
  officeOnly.middleware(officeConfirmedBack).post('/r/office-confirmed-form', () => 'office form');
  officeOnly.post('/r/office-step-up', OfficeStepUp);
  officeOnly.post('/r/office-finish-setup', OfficeFinishSetup);
  Route.middleware(appFactorBack as never).post('/r/app-factor-open-back', () => 'open');
  Route.middleware(appConfirmedBack as never).post('/r/app-confirmed-open-back', () => 'open');
  appOnly
    .middleware(appBack)
    .middleware(appConfirmedBack)
    .post('/r/app-stack-form', () => 'stack');
  const appGuestBack = Route.middleware(authenticate({ returnToReferer: true }));
  const officeGuestBack = Route.middleware(OfficeGuard.authenticate({ ...OFFICE, returnToReferer: true }));

  appGuestBack.post('/r/app-guest-form', () => 'app form');
  appGuestBack.get('/r/app-guest-back', () => 'app back');
  officeGuestBack.post('/r/office-guest-form', () => 'office form');
  officeGuestBack.get('/r/office-guest-back', () => 'office back');
  Route.middleware(confirmedPassword({ afterAuthorize: true }) as never)
    .authorize(() => true)
    .post('/r/app-guest-after', () => 'open');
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

    /** The id of the browser's session and what it keeps under `key`. */
    const stored = async (key: string) => {
      const { key: id, data } = await storage();

      return { id, value: data[key] };
    };

    return { visit, signInTo, post, send, wishes, forget, stored, form, formResponse, call };
  };

  return { browser };
}

afterEach(() => {
  vi.restoreAllMocks();
  endings.length = 0;
});

/** The ways a sign-in ends that does not stay: what the second read of the factors does, and how the sign-in is made. */
const UNDONE = [
  {
    sign: 'held by a factor switched on meanwhile',
    second: (spy: FactorsSpy) => spy.mockResolvedValueOnce(['totp']),
    signIn: 'app',
    ending: 'two-factor-required',
  },
  {
    sign: 'taken back by a check that no longer holds',
    second: (spy: FactorsSpy) => spy.mockResolvedValueOnce([]),
    signIn: 'while',
    ending: 'refused',
  },
  {
    sign: 'taken back by a second read that throws',
    second: (spy: FactorsSpy) => spy.mockRejectedValueOnce(new Error('down')),
    signIn: 'app',
    ending: 'down',
  },
  {
    // The real `clearAccount()` never rejects: the stand-in pins that the guard is noted last.
    sign: 'taken back by an error while it is being completed',
    second: (spy: FactorsSpy) => {
      vi.spyOn(SignInThrottle.prototype, 'clearAccount').mockRejectedValueOnce(new Error('down'));

      return spy.mockResolvedValueOnce([]);
    },
    signIn: 'app',
    ending: 'down',
  },
];

type FactorsSpy = ReturnType<typeof spyOnFactors>;

/** The first read of the factors finds none; the caller says what the second one does. */
const spyOnFactors = () => vi.spyOn(TwoFactorStore.prototype, 'factors').mockResolvedValueOnce([]);

const OTHER = { app: 'office', office: 'app' } as const;

describe('a sign-in that is held or taken back', () => {
  describe.each(UNDONE)('$sign', ({ sign, second, signIn, ending }) => {
    it.each(['app', 'office'] as const)(`does not count a sign-in that is ${sign} (%s)`, async (who) => {
      const other = OTHER[who];
      const { browser } = await boot();
      const b = browser();

      await b.visit('/r/app-page');
      await b.visit('/r/office-page');
      const factors = spyOnFactors();

      second(factors);

      expect(await b.form('POST', `/${who}/ending`, { 'x-sign-in': signIn })).toBe(`/r/${other}-page`);
      expect(factors).toHaveBeenCalledTimes(2);
      expect(endings).toEqual([ending]);
      expect(await b.wishes()).toEqual({ [who]: `/r/${who}-page`, [other]: undefined });
    });

    it.each(['app', 'office'] as const)('still counts an earlier confirmation of the same guard (%s)', async (who) => {
      const other = OTHER[who];
      const { browser } = await boot();
      const b = browser();

      expect(await b.send(who, 'login')).toEqual({ ok: true });
      await b.forget(NAMES[who].session.confirmedAt);
      await b.visit(`/r/${who}-sudo`);
      await b.visit(`/r/${other}-page`);
      const factors = spyOnFactors();

      second(factors);

      expect(await b.form('POST', `/${who}/ending`, { 'x-sign-in': signIn, 'x-confirm': '1' })).toBe(`/r/${who}-sudo`);
      expect(factors).toHaveBeenCalledTimes(2);
      expect(endings).toEqual([ending]);
      expect((await b.wishes())[other]).toBe(`/r/${other}-page`);
    });
  });

  it.each(['app', 'office'] as const)('counts a `signIn()` that stands (%s)', async (who) => {
    const other = OTHER[who];
    const { browser } = await boot();
    const b = browser();

    await b.visit('/r/app-page');
    await b.visit('/r/office-page');

    expect(await b.form('POST', `/${who}/ending`, { 'x-sign-in': 'app' })).toBe(`/r/${who}-page`);
    expect(endings).toEqual(['signed-in']);
    expect((await b.wishes())[other]).toBe(`/r/${other}-page`);
  });
});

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

const confirmPage = { app: '/confirm', office: '/office-confirm' } as const;
const base = 'http://localhost';

/** A browser signed in at `who`, whose password window is over. */
async function signedIn(who: Who) {
  const { browser } = await boot();
  const b = browser();

  expect(await b.send(who, 'login')).toEqual({ ok: true });
  await b.forget(NAMES[who].session.confirmedAt);

  return b;
}

describe("confirmedPassword({ returnToReferer }): back to the form's page", () => {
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

    expect(response.status).toBe(303);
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

      expect(response.status).toBe(303);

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

type Browser = Awaited<ReturnType<typeof signedIn>>;

const other = { app: 'office', office: 'app' } as const;

/** Lets the other guard keep a wish first: it must survive, which shows that the session is still there. */
async function otherWish(b: Browser, who: Who) {
  expect(await b.visit(`/r/${other[who]}-page`)).toBe(LOGIN[other[who]]);
}

const wished = (who: Who, page: string | undefined) => ({ [who]: page, [other[who]]: `/r/${other[who]}-page` });

/** Signed in at `who`, with a second factor that this session has not proven for too long, and an unused recovery code. */
async function unprovenWithCode(who: Who) {
  const { browser } = await boot();
  const b = browser();

  expect(await b.send(who, 'login')).toEqual({ ok: true });
  const setup = await b.send(who, 'begin');

  expect(await b.send(who, 'confirm', { code: twoFactorCode(setup.secret as string) })).toEqual({ ok: true });
  const [recoveryCode] = (await b.send(who, 'codes')).codes as string[];

  expect(recoveryCode).toBeDefined();
  await b.forget(NAMES[who].session.twoFactorAt);

  return { b, recoveryCode: recoveryCode! };
}

const unproven = async (who: Who) => (await unprovenWithCode(who)).b;

/** A prefetch and a HEAD request to `path` are turned away to `to` and leave the wishes as `expected`. */
async function lookedAt(b: Browser, path: string, to: string, expected: Record<string, string | undefined>) {
  for (const [method, headers] of [
    ['GET', { 'sec-purpose': 'prefetch' }],
    ['HEAD', {}],
  ] as const) {
    const response = await b.formResponse(method, path, headers);

    expect([response.status, response.headers.get('location')], method).toEqual([302, to]);
    expect(await b.wishes(), `${method} ${path}`).toEqual(expected);
  }
}

/** What a JSON client gets for `method` on `path`. */
async function refused(b: Browser, method: string, path: string, headers: Record<string, string> = {}) {
  const response = await b.formResponse(method, path, { accept: 'application/json', ...headers });

  return { status: response.status, body: await response.json() };
}

const LOCKED = { status: 423, body: { message: 'Password confirmation required.' } };

describe('a write that is turned away, and the page wished for earlier', () => {
  it.each(['app', 'office'] as const)(
    'drops the page of an abandoned GET without returnToReferer, and the confirmation takes its fallback (%s)',
    async (who) => {
      const b = await signedIn(who);

      await otherWish(b, who);
      expect(await b.visit(`/r/${who}-sudo?from=link`)).toBe(confirmPage[who]);
      expect(await b.wishes()).toEqual(wished(who, `/r/${who}-sudo?from=link`));
      expect(await b.form('POST', `/r/${who}-sudo-plain`, { referer: `${base}/r/${who}-page` })).toBe(confirmPage[who]);
      expect(await b.wishes()).toEqual(wished(who, undefined));
      expect(await b.form('POST', `/r/${who}-confirm`)).toBe('/fallback');
    },
  );

  it.each(['app', 'office'] as const)('follows the page of a GET that no form came after (%s)', async (who) => {
    const b = await signedIn(who);

    expect(await b.visit(`/r/${who}-sudo?from=link`)).toBe(confirmPage[who]);
    expect(await b.form('POST', `/r/${who}-confirm`)).toBe(`/r/${who}-sudo?from=link`);
  });

  it.each(['app', 'office'] as const)('drops it for a form whatever the browser says about the fetch (%s)', async (who) => {
    const variants: Record<string, string>[] = [
      {},
      { 'sec-fetch-mode': 'navigate' },
      // The client's own form.
      { accept: '*/*', 'sec-fetch-mode': 'cors', 'sec-fetch-site': 'same-origin', [PAGE_HEADER]: PROTOCOL_VERSION },
      { purpose: 'prefetch' },
    ];

    for (const headers of variants) {
      const b = await signedIn(who);

      await otherWish(b, who);
      expect(await b.visit(`/r/${who}-sudo`)).toBe(confirmPage[who]);
      expect(await b.wishes()).toEqual(wished(who, `/r/${who}-sudo`));
      expect(await b.form('POST', `/r/${who}-sudo-plain`, headers)).toBe(confirmPage[who]);
      expect(await b.wishes(), JSON.stringify(headers)).toEqual(wished(who, undefined));
    }
  });

  it.each(['app', 'office'] as const)(
    'drops the page for a refused JSON write, with returnToReferer and without it, and the confirmation takes its fallback (%s)',
    async (who) => {
      const b = await signedIn(who);
      const writes = [
        ['POST', 'sudo-plain'],
        ['POST', 'sudo-form'],
        ['PUT', 'sudo-form'],
        ['PATCH', 'sudo-form'],
        ['DELETE', 'sudo-form'],
      ] as const;

      await otherWish(b, who);
      for (const [method, path] of writes) {
        expect(await b.visit(`/r/${who}-sudo?from=link`)).toBe(confirmPage[who]);
        expect(await b.wishes()).toEqual(wished(who, `/r/${who}-sudo?from=link`));
        expect(await refused(b, method, `/r/${who}-${path}`, { referer: `${base}/r/${who}-page` })).toEqual(LOCKED);
        expect(await b.wishes(), `${method} ${path}`).toEqual(wished(who, undefined));
      }

      expect(await b.form('POST', `/r/${who}-confirm`)).toBe('/fallback');
    },
  );

  it.each(['app', 'office'] as const)('leaves the page alone for a JSON GET, a HEAD and a live validation (%s)', async (who) => {
    const b = await signedIn(who);

    await otherWish(b, who);
    expect(await b.visit(`/r/${who}-sudo?from=link`)).toBe(confirmPage[who]);
    const expected = wished(who, `/r/${who}-sudo?from=link`);

    expect(await b.wishes()).toEqual(expected);
    expect(await refused(b, 'GET', `/r/${who}-sudo-back`)).toEqual(LOCKED);
    expect(await b.wishes()).toEqual(expected);
    const head = await b.formResponse('HEAD', `/r/${who}-sudo-back`, { accept: 'application/json' });

    expect(head.status).toBe(423);
    expect(await b.wishes()).toEqual(expected);
    // The client's own live validation: without the protocol's version the request is turned away before routing.
    const validation = { [VALIDATE_HEADER]: 'name', [PAGE_HEADER]: PROTOCOL_VERSION };

    expect(await refused(b, 'POST', `/r/${who}-sudo-plain`, validation)).toEqual(LOCKED);
    expect(await b.wishes()).toEqual(expected);
    expect(await b.form('POST', `/r/${who}-confirm`)).toBe(`/r/${who}-sudo?from=link`);
  });

  it.each(['app', 'office'] as const)('follows the page that is loaded again after the refusal (%s)', async (who) => {
    const b = await signedIn(who);

    expect(await b.visit(`/r/${who}-sudo?from=link`)).toBe(confirmPage[who]);
    expect(await refused(b, 'POST', `/r/${who}-sudo-plain`)).toEqual(LOCKED);
    expect(await b.visit(`/r/${who}-sudo?from=reload`)).toBe(confirmPage[who]);
    expect(await b.form('POST', `/r/${who}-confirm`)).toBe(`/r/${who}-sudo?from=reload`);
  });

  it.each(['app', 'office'] as const)('drops the page when twoFactor() sends a form to set up a factor (%s)', async (who) => {
    const b = await signedIn(who);

    await otherWish(b, who);
    expect(await b.visit(`/r/${who}-factor`)).toBe(`/${who}-setup`);
    expect(await b.wishes()).toEqual(wished(who, `/r/${who}-factor`));
    expect(await b.form('POST', `/r/${who}-factor`)).toBe(`/${who}-setup`);
    expect(await b.wishes()).toEqual(wished(who, undefined));
  });

  describe.each([
    ['twoFactor', 'factor'],
    ['confirmedSecondFactor', 'confirmed'],
  ])('%s()', (name, path) => {
    it.each(['app', 'office'] as const)(
      `drops the page when ${name}() of the %s guard sends a form to prove the factor`,
      async (who) => {
        const b = await unproven(who);

        await otherWish(b, who);
        expect(await b.visit(`/r/${who}-${path}`)).toBe(`/${who}-verify`);
        expect(await b.wishes()).toEqual(wished(who, `/r/${who}-${path}`));
        expect(await b.form('POST', `/r/${who}-${path}`)).toBe(`/${who}-verify`);
        expect(await b.wishes()).toEqual(wished(who, undefined));
      },
    );
  });

  it.each(['app', 'office'] as const)(
    'drops the page when twoFactor() refuses a JSON write of an account without a factor (%s)',
    async (who) => {
      const b = await signedIn(who);

      await otherWish(b, who);
      expect(await b.visit(`/r/${who}-factor`)).toBe(`/${who}-setup`);
      expect(await b.wishes()).toEqual(wished(who, `/r/${who}-factor`));
      expect(await refused(b, 'POST', `/r/${who}-factor`)).toEqual({ status: 403, body: { error: 'two_factor_required' } });
      expect(await b.wishes()).toEqual(wished(who, undefined));
    },
  );

  it.each(['app', 'office'] as const)(
    'keeps the page of a guest whose form is turned away, and the sign-in follows it (%s)',
    async (who) => {
      const { browser } = await boot();
      const b = browser();

      expect(await b.visit(`/r/${who}-page`)).toBe(LOGIN[who]);
      expect(await b.form('POST', `/r/${who}-sudo-plain`)).toBe(LOGIN[who]);
      expect((await b.wishes())[who]).toBe(`/r/${who}-page`);
      expect(await b.signInTo(who)).toBe(`/r/${who}-page`);
    },
  );

  it('keeps the page of a guest whose form reaches confirmedPassword() without authenticate(), and the sign-in follows it', async () => {
    const { browser } = await boot();
    const b = browser();

    expect(await b.visit('/r/app-page')).toBe(LOGIN.app);
    expect(await b.form('POST', '/r/app-guest-sudo')).toBe(confirmPage.app);
    expect((await b.wishes()).app).toBe('/r/app-page');
    expect(await b.signInTo('app')).toBe('/r/app-page');
  });

  it("keeps the page of a guest's form behind confirmedPassword({ afterAuthorize: true }) without authenticate()", async () => {
    const { browser } = await boot();
    const b = browser();

    expect(await b.visit('/r/app-page')).toBe(LOGIN.app);
    expect(await b.form('POST', '/r/app-guest-after')).toBe(confirmPage.app);
    expect((await b.wishes()).app).toBe('/r/app-page');
  });

  it("remembers the page of a guest's form with returnToReferer, and drops the earlier one without a Referer", async () => {
    const { browser } = await boot();
    const b = browser();

    expect(await b.visit('/r/app-page')).toBe(LOGIN.app);
    expect(await b.form('POST', '/r/app-guest-back', { referer: `${base}/r/app-form-page` })).toBe(confirmPage.app);
    expect((await b.wishes()).app).toBe('/r/app-form-page');
    expect(await b.form('POST', '/r/app-guest-back')).toBe(confirmPage.app);
    expect((await b.wishes()).app).toBeUndefined();
  });

  it.each(['app', 'office'] as const)(
    'leaves the page alone for a prefetch and a HEAD behind confirmedPassword() (%s)',
    async (who) => {
      const b = await signedIn(who);

      await otherWish(b, who);
      expect(await b.visit(`/r/${who}-sudo?from=link`)).toBe(confirmPage[who]);
      const expected = wished(who, `/r/${who}-sudo?from=link`);

      expect(await b.wishes()).toEqual(expected);
      await lookedAt(b, `/r/${who}-sudo`, confirmPage[who], expected);
      await lookedAt(b, `/r/${who}-sudo-back`, confirmPage[who], expected);
    },
  );

  it.each([
    ['twoFactor', 'confirmed', 'factor'],
    ['confirmedSecondFactor', 'factor', 'confirmed'],
  ])('leaves the page alone for a prefetch and a HEAD behind %s()', async (_name, earlier, gated) => {
    for (const who of ['app', 'office'] as const) {
      const b = await unproven(who);

      await otherWish(b, who);
      expect(await b.visit(`/r/${who}-${earlier}`)).toBe(`/${who}-verify`);
      const expected = wished(who, `/r/${who}-${earlier}`);

      expect(await b.wishes()).toEqual(expected);
      await lookedAt(b, `/r/${who}-${gated}`, `/${who}-verify`, expected);
    }
  });

  it.each(['app', 'office'] as const)('follows a page opened after the form and before the confirmation (%s)', async (who) => {
    const b = await signedIn(who);

    expect(await b.visit(`/r/${who}-sudo?from=earlier`)).toBe(confirmPage[who]);
    expect(await b.form('POST', `/r/${who}-sudo-plain`)).toBe(confirmPage[who]);
    expect(await b.visit(`/r/${who}-sudo?from=later`)).toBe(confirmPage[who]);
    expect(await b.form('POST', `/r/${who}-confirm`)).toBe(`/r/${who}-sudo?from=later`);
  });

  it.each(['/r/app-factor-open', '/r/app-confirmed-open'])(
    'keeps the page of a guest whose form reaches %s itself, and the sign-in follows it',
    async (path) => {
      const { browser } = await boot();
      const b = browser();

      expect(await b.visit('/r/app-page')).toBe(LOGIN.app);
      expect(await b.form('POST', path)).toBe(LOGIN.app);
      expect((await b.wishes()).app).toBe('/r/app-page');
      expect(await b.signInTo('app')).toBe('/r/app-page');
    },
  );

  const UNAUTHENTICATED = { status: 401, body: { message: 'Unauthenticated.' } };

  it.each([
    ['/r/app-guest-sudo', LOCKED],
    ['/r/app-guest-back', LOCKED],
    ['/r/app-guest-after', LOCKED],
    ['/r/app-factor-open', UNAUTHENTICATED],
    ['/r/app-factor-open-back', UNAUTHENTICATED],
    ['/r/app-confirmed-open', UNAUTHENTICATED],
    ['/r/app-confirmed-open-back', UNAUTHENTICATED],
  ])('keeps the page of a guest whose JSON write is refused, and the sign-in follows it (%s)', async (path, answer) => {
    const { browser } = await boot();
    const b = browser();

    expect(await b.visit('/r/app-page')).toBe(LOGIN.app);
    expect(await refused(b, 'POST', path, { referer: `${base}/r/app-form-page` })).toEqual(answer);
    expect((await b.wishes()).app).toBe('/r/app-page');
    expect(await b.signInTo('app')).toBe('/r/app-page');
  });

  it("drops the page for a signed-in account's JSON write behind confirmedPassword() without authenticate()", async () => {
    const b = await signedIn('app');

    await otherWish(b, 'app');
    for (const path of ['/r/app-guest-sudo', '/r/app-guest-back', '/r/app-guest-after']) {
      expect(await b.visit('/r/app-sudo?from=link')).toBe(confirmPage.app);
      expect(await b.wishes()).toEqual(wished('app', '/r/app-sudo?from=link'));
      expect(await refused(b, 'POST', path, { referer: `${base}/r/app-form-page` })).toEqual(LOCKED);
      expect(await b.wishes(), path).toEqual(wished('app', undefined));
    }
  });

  it('drops the page for a JSON write of a browser that only its remember-me cookie signs in, on that request', async () => {
    const { browser } = await boot();
    const b = browser();

    expect(await b.post('/app/remember')).toEqual({ ok: true });
    await b.forget(NAMES.app.session.confirmedAt);
    await otherWish(b, 'app');
    expect(await b.visit('/r/app-sudo?from=link')).toBe(confirmPage.app);
    await b.forget(NAMES.app.session.id);
    const before = await b.stored(NAMES.app.session.id);

    expect(before.value).toBeUndefined();
    expect(await b.wishes()).toEqual(wished('app', '/r/app-sudo?from=link'));
    const response = await b.formResponse('POST', '/r/app-guest-sudo', { accept: 'application/json' });

    expect({ status: response.status, body: await response.json() }).toEqual(LOCKED);
    expect(response.headers.getSetCookie().join()).toContain('marmeon_session=');
    const after = await b.stored(NAMES.app.session.id);

    expect(after.value).toBeDefined();
    expect(after.id).not.toBe(before.id);
    expect(await b.wishes()).toEqual(wished('app', undefined));
    expect(await b.form('POST', '/r/app-confirm')).toBe('/fallback');
  });
});

describe("returnToReferer behind the second factor: back to the form's page", () => {
  const both = ['app', 'office'] as const;
  const guarded = [
    ['twoFactor', 'factor'],
    ['confirmedSecondFactor', 'confirmed'],
  ] as const;
  const cases = guarded.flatMap(([name, path]) => both.map((who) => [name, who, path] as const));

  /** The verify page's submit with `recoveryCode`: where it goes. */
  const stepUp = async (b: Browser, who: Who, recoveryCode: string) =>
    (await b.call('POST', `/r/${who}-step-up`, { recoveryCode })).headers.get('location');

  it.each(cases)("remembers the form's page when %s() asks for the factor (%s)", async (_name, who, path) => {
    const b = await unproven(who);

    await otherWish(b, who);
    expect(await b.form('POST', `/r/${who}-${path}-form`, { referer: `${base}/r/${who}-page?tab=2` })).toBe(`/${who}-verify`);
    expect(await b.wishes()).toEqual(wished(who, `/r/${who}-page?tab=2`));
  });

  it.each(both)("comes back to the form's page after the step-up (%s)", async (who) => {
    const { b, recoveryCode } = await unprovenWithCode(who);

    await otherWish(b, who);
    expect(await b.form('POST', `/r/${who}-confirmed-form`, { referer: `${base}/r/${who}-page?tab=2` })).toBe(`/${who}-verify`);
    expect(await stepUp(b, who, recoveryCode)).toBe(`/r/${who}-page?tab=2`);
    expect(await b.wishes()).toEqual(wished(who, undefined));
    expect((await b.formResponse('POST', `/r/${who}-confirmed-form`)).status).toBe(200);
  });

  it.each(both)("comes back to the form's page after a setup whose controller follows intended() (%s)", async (who) => {
    const { browser } = await boot();
    const b = browser();

    expect(await b.send(who, 'login')).toEqual({ ok: true });
    await otherWish(b, who);
    expect(await b.form('POST', `/r/${who}-factor-form`, { referer: `${base}/r/${who}-page?tab=2` })).toBe(`/${who}-setup`);
    const { secret } = await b.send(who, 'begin');
    const done = await b.call('POST', `/r/${who}-finish-setup`, { code: twoFactorCode(secret as string) });

    expect(done.headers.get('location')).toBe(`/r/${who}-page?tab=2`);
    expect(await b.wishes()).toEqual(wished(who, undefined));
  });

  it.each(both)('never comes back to the page that answers (%s)', async (who) => {
    const b = await unproven(who);

    await otherWish(b, who);
    for (const path of ['factor', 'confirmed'])
      for (const answering of [`/${who}-verify?x=1`, `/${who}-%76erify`]) {
        expect(await b.visit(`/r/${who}-confirmed?from=link`)).toBe(`/${who}-verify`);
        expect(await b.wishes()).toEqual(wished(who, `/r/${who}-confirmed?from=link`));
        expect(await b.form('POST', `/r/${who}-${path}-form`, { referer: `${base}${answering}` })).toBe(`/${who}-verify`);
        expect(await b.wishes(), `${path} ${answering}`).toEqual(wished(who, undefined));
      }

    const without = await signedIn(who);

    await otherWish(without, who);
    expect(await without.visit(`/r/${who}-factor`)).toBe(`/${who}-setup`);
    expect(await without.wishes()).toEqual(wished(who, `/r/${who}-factor`));
    expect(await without.form('POST', `/r/${who}-factor-form`, { referer: `${base}/${who}-setup` })).toBe(`/${who}-setup`);
    expect(await without.wishes()).toEqual(wished(who, undefined));
  });

  it.each(both)('keeps the setup page as the way back when only the proof is missing (%s)', async (who) => {
    const b = await unproven(who);

    await otherWish(b, who);
    expect(await b.form('POST', `/r/${who}-factor-form`, { referer: `${base}/${who}-setup` })).toBe(`/${who}-verify`);
    expect(await b.wishes()).toEqual(wished(who, `/${who}-setup`));
  });

  it.each(both)('drops the older page without a usable Referer (%s)', async (who) => {
    const { b, recoveryCode } = await unprovenWithCode(who);
    const unusable: Record<string, string>[] = [
      { referer: 'https://evil.example/r/x' },
      { referer: `${base}/r/${who}-page`, 'sec-fetch-site': 'cross-site' },
      {},
    ];

    await otherWish(b, who);
    for (const path of ['factor', 'confirmed'])
      for (const headers of unusable) {
        expect(await b.visit(`/r/${who}-confirmed?from=link`)).toBe(`/${who}-verify`);
        expect(await b.wishes()).toEqual(wished(who, `/r/${who}-confirmed?from=link`));
        expect(await b.form('POST', `/r/${who}-${path}-form`, headers)).toBe(`/${who}-verify`);
        expect(await b.wishes(), `${path} ${JSON.stringify(headers)}`).toEqual(wished(who, undefined));
      }

    expect(await stepUp(b, who, recoveryCode)).toBe('/fallback');
  });

  it.each(cases)(
    'drops the older page when %s() refuses a JSON write, with the option and without it (%s)',
    async (_name, who, path) => {
      const b = await unproven(who);
      const answer = { status: 403, body: { error: 'two_factor_unverified' } };

      await otherWish(b, who);
      for (const suffix of ['', '-form']) {
        expect(await b.visit(`/r/${who}-confirmed?from=link`)).toBe(`/${who}-verify`);
        expect(await b.wishes()).toEqual(wished(who, `/r/${who}-confirmed?from=link`));
        expect(await refused(b, 'POST', `/r/${who}-${path}${suffix}`, { referer: `${base}/r/${who}-page` })).toEqual(answer);
        expect(await b.wishes(), `${path}${suffix}`).toEqual(wished(who, undefined));
      }

      expect(await b.visit(`/r/${who}-confirmed?from=link`)).toBe(`/${who}-verify`);
      expect(await refused(b, 'GET', `/r/${who}-${path}`)).toEqual(answer);
      expect(await b.wishes()).toEqual(wished(who, `/r/${who}-confirmed?from=link`));
    },
  );

  it.each(both)('leaves the older page alone for a prefetch and a HEAD (%s)', async (who) => {
    const b = await unproven(who);

    await otherWish(b, who);
    expect(await b.visit(`/r/${who}-confirmed?from=link`)).toBe(`/${who}-verify`);
    const expected = wished(who, `/r/${who}-confirmed?from=link`);

    await lookedAt(b, `/r/${who}-factor-back`, `/${who}-verify`, expected);
    // A visit is remembered as itself, whatever it was sent from.
    expect(await b.form('GET', `/r/${who}-factor-back`, { referer: `${base}/r/${who}-page` })).toBe(`/${who}-verify`);
    expect(await b.wishes()).toEqual(wished(who, `/r/${who}-factor-back`));
  });

  it.each(['/r/app-factor-open-back', '/r/app-confirmed-open-back'])(
    "remembers the page of a guest's form that reaches %s itself, and the sign-in follows it",
    async (path) => {
      const { browser } = await boot();
      const b = browser();

      expect(await b.visit('/r/app-page')).toBe(LOGIN.app);
      expect(await b.form('POST', path, { referer: `${base}${LOGIN.app}` })).toBe(LOGIN.app);
      expect((await b.wishes()).app).toBeUndefined();
      expect(await b.form('POST', path, { referer: `${base}/r/app-form-page` })).toBe(LOGIN.app);
      expect((await b.wishes()).app).toBe('/r/app-form-page');
      expect(await b.signInTo('app')).toBe('/r/app-form-page');
    },
  );

  it('asks twice in a stack and comes back twice', async () => {
    const { b, recoveryCode } = await unprovenWithCode('app');
    const headers = { referer: `${base}/r/app-page` };

    await b.forget(NAMES.app.session.confirmedAt);
    expect(await b.form('POST', '/r/app-stack-form', headers)).toBe(confirmPage.app);
    expect(await b.form('POST', '/r/app-confirm')).toBe('/r/app-page');
    expect(await b.form('POST', '/r/app-stack-form', headers)).toBe('/app-verify');
    expect(await stepUp(b, 'app', recoveryCode)).toBe('/r/app-page');
    expect((await b.formResponse('POST', '/r/app-stack-form', headers)).status).toBe(200);
  });
});

describe("authenticate({ returnToReferer }): back to a guest's form", () => {
  const both = ['app', 'office'] as const;
  const unusable = (who: Who): Record<string, string>[] => [
    { referer: 'https://evil.example/r/x' },
    { referer: `${base}/r/${who}-page`, 'sec-fetch-site': 'cross-site' },
    {},
  ];

  async function guestBrowser() {
    const { browser } = await boot();

    return browser();
  }

  it.each(both)("comes back to the page of a guest's form after the sign-in (%s)", async (who) => {
    const b = await guestBrowser();

    const response = await b.formResponse('POST', `/r/${who}-guest-form`, { referer: `${base}/open?topic=2` });

    expect(response.headers.get('location')).toBe(LOGIN[who]);
    // A browser without a cookie gets a session only when something is written.
    expect(response.headers.getSetCookie().join()).toContain('marmeon_session=');
    expect(await b.wishes()).toEqual({ app: undefined, office: undefined, [who]: '/open?topic=2' });
    expect(await b.signInTo(who)).toBe('/open?topic=2');
  });

  it.each(both)("comes back after a sign-in that ends on the form's own request (%s)", async (who) => {
    const b = await guestBrowser();

    expect(await b.send(who, 'login')).toEqual({ ok: true });
    (who === 'app' ? app : office).rows.get(1)!.key = 'ended-elsewhere';
    expect(await b.form('POST', `/r/${who}-guest-form`, { referer: `${base}/open?topic=2` })).toBe(LOGIN[who]);
    expect(await b.wishes()).toEqual({ app: undefined, office: undefined, [who]: '/open?topic=2' });
    expect(await b.signInTo(who)).toBe('/open?topic=2');
  });

  it.each(both)('lets the form replace the page kept earlier (%s)', async (who) => {
    const b = await guestBrowser();

    await otherWish(b, who);
    expect(await b.visit(`/r/${who}-page`)).toBe(LOGIN[who]);
    expect(await b.wishes()).toEqual(wished(who, `/r/${who}-page`));
    expect(await b.form('POST', `/r/${who}-guest-form`, { referer: `${base}/open?topic=2` })).toBe(LOGIN[who]);
    expect(await b.wishes()).toEqual(wished(who, '/open?topic=2'));
    expect(await b.signInTo(who)).toBe('/open?topic=2');
  });

  it.each(both)('drops it without a usable Referer (%s)', async (who) => {
    for (const headers of unusable(who)) {
      const b = await guestBrowser();

      await otherWish(b, who);
      expect(await b.visit(`/r/${who}-page`)).toBe(LOGIN[who]);
      expect(await b.wishes()).toEqual(wished(who, `/r/${who}-page`));
      expect(await b.form('POST', `/r/${who}-guest-form`, headers)).toBe(LOGIN[who]);
      expect(await b.wishes(), JSON.stringify(headers)).toEqual(wished(who, undefined));
      expect(await b.signInTo(who)).toBe(`/${who}-home`);
    }
  });

  it.each(both)('never comes back to the login page (%s)', async (who) => {
    const b = await guestBrowser();

    await otherWish(b, who);
    for (const login of [`${LOGIN[who]}?x=1`, LOGIN[who].replace('login', '%6Cogin')]) {
      expect(await b.visit(`/r/${who}-page`)).toBe(LOGIN[who]);
      expect(await b.wishes()).toEqual(wished(who, `/r/${who}-page`));
      expect(await b.form('POST', `/r/${who}-guest-form`, { referer: `${base}${login}` })).toBe(LOGIN[who]);
      expect(await b.wishes(), login).toEqual(wished(who, undefined));
    }
  });

  it.each(both)('leaves the page kept earlier alone for a JSON client, a prefetch and a HEAD (%s)', async (who) => {
    const b = await guestBrowser();

    await otherWish(b, who);
    expect(await b.visit(`/r/${who}-page`)).toBe(LOGIN[who]);
    const expected = wished(who, `/r/${who}-page`);
    const response = await b.formResponse('POST', `/r/${who}-guest-form`, {
      accept: 'application/json',
      referer: `${base}/open`,
    });

    expect(response.status).toBe(401);
    expect(await b.wishes()).toEqual(expected);
    await lookedAt(b, `/r/${who}-guest-back`, LOGIN[who], expected);
    // A visit is remembered as itself, whatever it was sent from.
    expect(await b.form('GET', `/r/${who}-guest-back`, { referer: `${base}/open` })).toBe(LOGIN[who]);
    expect(await b.wishes()).toEqual(wished(who, `/r/${who}-guest-back`));
  });

  it.each(both)('remembers nothing for a signed-in user (%s)', async (who) => {
    const b = await guestBrowser();

    expect(await b.send(who, 'login')).toEqual({ ok: true });
    const response = await b.formResponse('POST', `/r/${who}-guest-form`, { referer: `${base}/open` });

    expect(response.status).toBe(200);
    expect(await b.wishes()).toEqual({ app: undefined, office: undefined });
  });
});
