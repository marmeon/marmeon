import { CacheServiceProvider } from '@marmeon/cache';
import { createApplication, defineModule, Logger, type Container, type ServiceProvider } from '@marmeon/core';
import { DatabaseServiceProvider, Migrator } from '@marmeon/database';
import { Encrypter, EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider, type HttpContext } from '@marmeon/http';
import type { RouteBinder } from '@marmeon/router';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { CsrfProtection, SessionServiceProvider, SessionStore, sessionKey } from '@marmeon/session';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { defineGuard, type GuardAuth } from './define-guard.ts';
import { APP_GUARD_NAMES, guardNames } from './guard-names.ts';
import {
  Auth,
  AuthServiceProvider,
  authenticate,
  can,
  confirmedPassword,
  denyAsNotFound,
  Hasher,
  UserProvider,
  type AuthUser,
} from './index.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import { MemoryUsers } from './test-helpers/users.ts';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';

interface OfficeUser {
  readonly id: number;
  readonly name: string;
  readonly email: string;
}

// Ada (id 1) has the right in both tables, Bob (id 2) has not; only the guard tells the two Adas apart.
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
  settings: { loginAttemptsPerMinute: 60, accountSignInsPerDay: 1000, passwordTimeoutSeconds: 900 },
});

type OfficeAuth = GuardAuth<OfficeUser>;
const OfficeAuth = OfficeGuard.Auth;

class OfficeProvider implements ServiceProvider {
  register(container: Container): void {
    OfficeGuard.register(container);
  }
}

interface Report {
  readonly id: number;
}

class Reports implements RouteBinder<Report> {
  resolveRouteBinding(value: string) {
    bound++;

    return value === '1' ? { id: 1 } : undefined;
  }
}

/** Only account 1 may export; for everybody else the report either is forbidden or does not exist. */
class ReportPolicy {
  export(user: { readonly id: number }, _report: Report) {
    return user.id === 1;
  }

  peek(user: { readonly id: number }, _report: Report) {
    return user.id === 1 ? true : denyAsNotFound();
  }
}

let handled = 0;
let bound = 0;

class ShowReport extends Controller {
  handle() {
    handled++;

    return 'report';
  }
}

class SignInApp extends Controller {
  static readonly inject = [Auth] as const;
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle(ctx: HttpContext) {
    const { email } = (await ctx.input()) as { email: string };

    return (await this.#auth.attempt(email, 'secret')).ok ? this.redirect('/home') : { ok: false };
  }
}

class SignInOffice extends Controller {
  static readonly inject = [OfficeAuth] as const;
  readonly #auth: OfficeAuth;
  constructor(auth: OfficeAuth) {
    super();
    this.#auth = auth;
  }

  async handle(ctx: HttpContext) {
    const { email } = (await ctx.input()) as { email: string };

    return (await this.#auth.attempt(email, 'secret')).ok ? this.redirect('/office-home') : { ok: false };
  }
}

class ConfirmApp extends Controller {
  static readonly inject = [Auth] as const;
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle(ctx: HttpContext) {
    const { password } = (await ctx.input()) as { password: string };

    return (await this.#auth.checkPassword(password)).ok ? this.redirect().intended().route('home') : { ok: false };
  }
}

class ConfirmOffice extends Controller {
  static readonly inject = [OfficeAuth] as const;
  readonly #auth: OfficeAuth;
  constructor(auth: OfficeAuth) {
    super();
    this.#auth = auth;
  }

  async handle(ctx: HttpContext) {
    const { password } = (await ctx.input()) as { password: string };

    return (await this.#auth.checkPassword(password)).ok ? this.redirect().intended().route('office.home') : { ok: false };
  }
}

const OFFICE = { loginRoute: 'office.login', homeRoute: 'office.home', confirmRoute: 'office.confirm' } as const;

const routes = openRoutes((Route) => {
  Route.get('/login', () => 'login').name('auth.login');
  Route.get('/home', () => 'home').name('home');
  Route.get('/confirm-password', () => 'confirm').name('auth.password.confirm');
  Route.post('/login', SignInApp);
  Route.middleware(authenticate()).post('/confirm-password', ConfirmApp);
  Route.get('/office-login', () => 'office login').name('office.login');
  Route.get('/office-home', () => 'office home').name('office.home');
  Route.get('/office-confirm', () => 'office confirm').name('office.confirm');
  Route.post('/office-login', SignInOffice);
  Route.middleware(OfficeGuard.authenticate(OFFICE)).post('/office-confirm', ConfirmOffice);

  const signedIn = Route.middleware(authenticate()).bind('report', Reports);
  const after = signedIn.middleware(confirmedPassword({ afterAuthorize: true }));

  after.authorize(can(ReportPolicy, 'export', 'report')).get('/reports/:report', ShowReport);
  after.authorize(can(ReportPolicy, 'export', 'report')).post('/reports/:report', ShowReport);
  after.authorize(can(ReportPolicy, 'peek', 'report')).get('/hidden/:report', ShowReport);
  signedIn
    .middleware(confirmedPassword({ afterAuthorize: true, returnToReferer: true }))
    .authorize(can(ReportPolicy, 'export', 'report'))
    .post('/forms/:report', ShowReport);
  // The control: the same route with the default order.
  signedIn
    .middleware(confirmedPassword())
    .authorize(can(ReportPolicy, 'export', 'report'))
    .get('/plain/:report', ShowReport);
  signedIn
    .middleware(confirmedPassword())
    .authorize(can(ReportPolicy, 'export', 'report'))
    .post('/plain/:report', ShowReport);

  // No authenticate(): the app's confirmedPassword() does not need it, and a guest must be asked before any binder runs.
  Route.bind('report', Reports)
    .middleware(confirmedPassword({ afterAuthorize: true }) as never)
    .authorize(() => true)
    .get('/open/:report', ShowReport);

  // A route of the guard 'office' that carries the app's middleware: A9 judges it before any check.
  Route.middleware(OfficeGuard.authenticate(OFFICE))
    .middleware(confirmedPassword({ afterAuthorize: true }))
    .authorize(() => false)
    .get('/r/office-app-sudo', () => 'x');
  Route.middleware(OfficeGuard.authenticate(OFFICE))
    .bind('report', Reports)
    .middleware(OfficeGuard.confirmedPassword({ ...OFFICE, afterAuthorize: true }))
    // `can()` judges the app's guard; the package guard's route decides on its own user.
    .authorize((ctx) => (ctx as unknown as { user: { id: number } }).user.id === 1)
    .get('/office/reports/:report', ShowReport);
});

const NAMES = { app: APP_GUARD_NAMES, office: guardNames('office') } as const;
const TWENTY_MINUTES = 20 * 60_000;

async function boot() {
  const failures: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn() {},
    error: (message, context) => void failures.push(`${message} ${JSON.stringify(context)}`),
    child: () => logger,
  } as Logger;

  handled = 0;
  bound = 0;
  app.rows.clear();
  office.rows.clear();
  const application = await createApplication(
    {
      root: workspaceTempDir('marmeon-confirmed-after-authorize-'),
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
          name: 'confirmed-after-authorize-test',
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
      },
      override: (container: Container) => {
        container.make(CsrfProtection).disable();
        container.instance(Logger, logger);
        container.instance(UserProvider, app as unknown as UserProvider);
      },
    },
  );

  onTestFinished(() => application.shutdown());
  await application.container.make(Migrator).migrate();
  const hash = await application.container.make(Hasher).make('secret');

  for (const users of [app, office]) {
    users.add({ id: 1, name: 'Ada', email: 'ada@example.com' }, hash);
    users.add({ id: 2, name: 'Bob', email: 'bob@example.com' }, hash);
  }

  const kernel = createHttpKernel(application);

  /** A browser that keeps its cookies and, signed in at `guard`, can wait out the password window. */
  const browser = () => {
    const jar = new Map<string, string>();
    const call = async (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) => {
      const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
      const response = await kernel.request(path, {
        method,
        headers: { cookie, accept: 'text/html', 'content-type': 'application/json', 'user-agent': 'Test Browser', ...headers },
        redirect: 'manual',
        ...(method === 'GET' || method === 'HEAD' ? {} : { body: JSON.stringify(body ?? {}) }),
      });

      for (const header of response.headers.getSetCookie()) {
        const [pair, ...attributes] = header.split(';');
        const [name, value] = pair!.split('=') as [string, string];

        if (value === '' || attributes.some((attribute) => /max-age=0\b/i.test(attribute.trim()))) jar.delete(name);
        else jar.set(name, value);
      }

      return response;
    };
    const signIn = async (guard: 'app' | 'office', email: string) =>
      call('POST', guard === 'app' ? '/login' : '/office-login', {}, { email });
    const confirm = async (guard: 'app' | 'office') =>
      call('POST', guard === 'app' ? '/confirm-password' : '/office-confirm', {}, { password: 'secret' });
    /** What the session keeps under the guard's key for the page it wants the user back at. */
    const wish = async (guard: 'app' | 'office') => {
      const key = sessionKey(
        await application.container
          .make(Encrypter)
          .decrypt(decodeURIComponent(jar.get('marmeon_session')!), 'cookie:marmeon_session'),
      );
      const read = (await application.container.make(SessionStore).read(key))!;

      return (JSON.parse(read.data) as Record<string, unknown>)[NAMES[guard].session.intended];
    };

    return { call, signIn, confirm, wish };
  };

  /** A session of `email`, whose confirmation window is over by the time the test asks. */
  const lapsed = async (guard: 'app' | 'office', email: string) => {
    const b = browser();

    expect((await b.signIn(guard, email)).status).toBeLessThan(400);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + TWENTY_MINUTES });

    return b;
  };

  return { browser, lapsed, failures };
}

const location = (response: Response) => response.headers.get('location');

afterEach(() => {
  vi.useRealTimers();
});

describe('confirmedPassword({ afterAuthorize: true })', () => {
  it('answers an account without the right with the 403 and no redirect, where the default asks for the password first', async () => {
    const { lapsed } = await boot();
    const bob = await lapsed('app', 'bob@example.com');
    const refused = await bob.call('GET', '/reports/1');

    expect(refused.status).toBe(403);
    expect(location(refused)).toBeNull();
    // The control pins today's order, so this test fails without the option.
    const asked = await bob.call('GET', '/plain/1');

    expect(asked.status).toBe(302);
    expect(location(asked)).toBe('/confirm-password');
    expect(handled).toBe(0);
  });

  it('asks the account with the right for the password, and the confirmation returns to the page it wanted', async () => {
    const { lapsed } = await boot();
    const ada = await lapsed('app', 'ada@example.com');
    const asked = await ada.call('GET', '/reports/1?tab=x');

    expect(asked.status).toBe(302);
    expect(location(asked)).toBe('/confirm-password');
    expect(asked.headers.get('vary')).toBe('Accept, X-Requested-With');
    expect(await ada.wish('app')).toBe('/reports/1?tab=x');
    expect(location(await ada.confirm('app'))).toBe('/reports/1?tab=x');
    expect(handled).toBe(0);
  });

  it("with returnToReferer, keeps the wish of a refused form as it was, and puts the form's page for an account with the right", async () => {
    const { lapsed } = await boot();
    const bob = await lapsed('app', 'bob@example.com');

    // An earlier wish, written by the default order: the refused form must neither replace nor forget it.
    expect((await bob.call('GET', '/plain/1')).status).toBe(302);
    expect(await bob.wish('app')).toBe('/plain/1');
    const refused = await bob.call('POST', '/forms/1', { referer: 'http://localhost/form-page' });

    expect(refused.status).toBe(403);
    expect(await bob.wish('app')).toBe('/plain/1');
    // Without a Referer the answer would forget the wish; a refused form does not answer it.
    expect((await bob.call('POST', '/forms/1')).status).toBe(403);
    expect(await bob.wish('app')).toBe('/plain/1');

    const ada = await lapsed('app', 'ada@example.com');
    const asked = await ada.call('POST', '/forms/1', { referer: 'http://localhost/form-page?tab=2' });

    expect(asked.status).toBe(303);
    expect(location(asked)).toBe('/confirm-password');
    expect(await ada.wish('app')).toBe('/form-page?tab=2');
    expect(handled).toBe(0);
  });

  it('without returnToReferer, keeps the wish of a refused form and drops it for an account with the right', async () => {
    const { lapsed } = await boot();
    const bob = await lapsed('app', 'bob@example.com');

    expect((await bob.call('GET', '/plain/1')).status).toBe(302);
    expect(await bob.wish('app')).toBe('/plain/1');
    expect((await bob.call('POST', '/reports/1')).status).toBe(403);
    expect(await bob.wish('app')).toBe('/plain/1');

    const ada = await lapsed('app', 'ada@example.com');

    expect((await ada.call('GET', '/plain/1')).status).toBe(302);
    expect(await ada.wish('app')).toBe('/plain/1');
    expect(location(await ada.call('POST', '/reports/1'))).toBe('/confirm-password');
    expect(await ada.wish('app')).toBeUndefined();
    expect(location(await ada.confirm('app'))).toBe('/home');
    expect(handled).toBe(0);
  });

  it('keeps the wish of a JSON write that the checks refuse, and drops it for an account with the right', async () => {
    const { lapsed } = await boot();
    const json = { accept: 'application/json' };
    const bob = await lapsed('app', 'bob@example.com');

    expect((await bob.call('GET', '/plain/1')).status).toBe(302);
    expect(await bob.wish('app')).toBe('/plain/1');
    expect((await bob.call('POST', '/reports/1', json)).status).toBe(403);
    expect((await bob.call('POST', '/reports/2', json)).status).toBe(404);
    expect(await bob.wish('app')).toBe('/plain/1');

    const ada = await lapsed('app', 'ada@example.com');

    expect((await ada.call('GET', '/plain/1')).status).toBe(302);
    expect(await ada.wish('app')).toBe('/plain/1');
    expect((await ada.call('GET', '/reports/1', json)).status).toBe(423);
    expect((await ada.call('HEAD', '/reports/1', json)).status).toBe(423);
    expect(await ada.wish('app')).toBe('/plain/1');
    expect((await ada.call('POST', '/reports/1', json)).status).toBe(423);
    expect(await ada.wish('app')).toBeUndefined();
    expect(location(await ada.confirm('app'))).toBe('/home');
    expect(handled).toBe(0);
  });

  it('writes no wish for the page of a refused request: the confirmation afterwards goes to the default target', async () => {
    const { lapsed } = await boot();
    const bob = await lapsed('app', 'bob@example.com');

    expect((await bob.call('GET', '/reports/1')).status).toBe(403);
    expect(await bob.wish('app')).toBeUndefined();
    expect(location(await bob.confirm('app'))).toBe('/home');
    // A binder that finds nothing is no different.
    expect((await bob.call('GET', '/reports/2')).status).toBe(404);
    expect(await bob.wish('app')).toBeUndefined();
    expect(location(await bob.confirm('app'))).toBe('/home');
  });

  it('answers 404 where the route denies as not found, and asks the account with the right', async () => {
    const { lapsed } = await boot();
    const bob = await lapsed('app', 'bob@example.com');

    expect((await bob.call('GET', '/hidden/1')).status).toBe(404);
    expect(location(await (await lapsed('app', 'ada@example.com')).call('GET', '/hidden/1'))).toBe('/confirm-password');
  });

  it('answers a JSON client with the 403, or with the 423 once the right is there', async () => {
    const { lapsed } = await boot();
    const json = { accept: 'application/json' };
    const bob = await lapsed('app', 'bob@example.com');
    const ada = await lapsed('app', 'ada@example.com');

    expect((await bob.call('GET', '/reports/1', json)).status).toBe(403);
    const asked = await ada.call('GET', '/reports/1', json);

    expect(asked.status).toBe(423);
    expect(asked.headers.get('vary')).toBe('Accept, X-Requested-With');
  });

  it('keeps a prefetch and a HEAD request from writing the wish, and refuses the account without the right as it does others', async () => {
    const { lapsed } = await boot();
    const bob = await lapsed('app', 'bob@example.com');
    const ada = await lapsed('app', 'ada@example.com');

    expect((await bob.call('GET', '/reports/1', { 'sec-purpose': 'prefetch' })).status).toBe(403);
    expect((await bob.call('HEAD', '/reports/1')).status).toBe(403);
    const prefetched = await ada.call('GET', '/reports/1', { 'sec-purpose': 'prefetch' });

    expect(location(prefetched)).toBe('/confirm-password');
    expect(location(await ada.call('HEAD', '/reports/1'))).toBe('/confirm-password');
    expect(await ada.wish('app')).toBeUndefined();
    expect(location(await ada.confirm('app'))).toBe('/home');
  });

  it('answers a POST without running the handler: 403 for the account without the right, the confirmation page for the other', async () => {
    const { lapsed } = await boot();
    const bob = await lapsed('app', 'bob@example.com');
    const ada = await lapsed('app', 'ada@example.com');

    expect((await bob.call('POST', '/reports/1')).status).toBe(403);
    expect(location(await ada.call('POST', '/reports/1'))).toBe('/confirm-password');
    expect(handled).toBe(0);
  });

  it('asks a guest at once, whether the record exists or not, before any binder or handler runs', async () => {
    const { browser } = await boot();
    const guest = browser();
    const existing = await guest.call('GET', '/open/1');
    const missing = await guest.call('GET', '/open/2');

    expect([existing.status, location(existing)]).toEqual([302, '/confirm-password']);
    expect([missing.status, location(missing)]).toEqual([302, '/confirm-password']);
    expect(bound).toBe(0);
    expect(handled).toBe(0);
  });

  it('changes nothing inside the confirmation window', async () => {
    const { browser } = await boot();
    const bob = browser();
    const ada = browser();

    await bob.signIn('app', 'bob@example.com');
    await ada.signIn('app', 'ada@example.com');
    expect((await bob.call('GET', '/reports/1')).status).toBe(403);
    expect((await ada.call('GET', '/reports/1')).status).toBe(200);
    expect(handled).toBe(1);
  });

  it('leaves the app middleware of a route of another guard to refuse first (A9), before any check', async () => {
    const { browser, failures } = await boot();
    const b = browser();

    await b.signIn('app', 'ada@example.com');
    await b.signIn('office', 'ada@example.com');
    expect((await b.call('GET', '/r/office-app-sudo', { accept: 'application/json' })).status).toBe(500);
    expect(failures.join('\n')).toContain('A9');
  });

  it("works for a guard's own middleware: 403 without the right, the guard's confirmation page and its own wish with it", async () => {
    const { lapsed } = await boot();
    const bob = await lapsed('office', 'bob@example.com');
    const refused = await bob.call('GET', '/office/reports/1');

    expect(refused.status).toBe(403);
    expect(location(refused)).toBeNull();
    const ada = await lapsed('office', 'ada@example.com');
    const asked = await ada.call('GET', '/office/reports/1?tab=y');

    expect(location(asked)).toBe('/office-confirm');
    expect(await ada.wish('office')).toBe('/office/reports/1?tab=y');
    expect(await ada.wish('app')).toBeUndefined();
    expect(location(await ada.confirm('office'))).toBe('/office/reports/1?tab=y');
  });
});
