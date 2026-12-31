import { CacheServiceProvider } from '@marmeon/cache';
import {
  Clock,
  createApplication,
  defineModule,
  EventRegistry,
  HealthChecks,
  Logger,
  type Application,
  type Container,
  type ServiceProvider,
} from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider, Migrator, sql } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider, type HttpContext } from '@marmeon/http';
import { Router, type RouteDefinitions } from '@marmeon/router';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { CsrfProtection, SessionServiceProvider } from '@marmeon/session';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';
import { drivers, freshMysqlDatabase, freshPgsqlDatabase, type AuthDriver } from './__fixtures__/databases.ts';
import { AccountSessions } from './account-sessions.ts';
import { defineGuard, type Guard, type GuardAuth } from './define-guard.ts';
import {
  abilities,
  AccessTokenStore,
  AuthServiceProvider,
  authenticate,
  can,
  confirmedPassword,
  Gate,
  Hasher,
  UserProvider,
  verified,
  type AuthUser,
} from './index.ts';
import { confirmedSecondFactor } from './two-factor/confirmed.ts';
import { twoFactor } from './two-factor/middleware.ts';
import { TwoFactor } from './two-factor/two-factor.ts';
import { defineGuardSlot } from './guard-slot.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import { accessTokenStore } from './test-helpers/stores.ts';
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

type OfficeAuth = GuardAuth<OfficeUser>;
const OfficeAuth = OfficeGuard.Auth;

// A third circle, with its own users and the same id 1: its token must open nothing of the office's.
const desk = new MemoryUsers<OfficeUser>();

class DeskUsers extends MemoryUsers<OfficeUser> {
  constructor() {
    super();

    return desk;
  }
}

const DeskGuard = defineGuard('desk', { users: DeskUsers, tablePrefix: 'desk_', accessTokens: true });
// A guard with a second factor, for the start checks only: no provider registers it.
const StaffGuard = defineGuard('staff', { users: OfficeUsers, tablePrefix: 'staff_', accessTokens: true, twoFactor: TwoFactor });
// Defined with tokens, registered by no provider: a route behind its authenticateToken() must never answer.
const GhostGuard = defineGuard('ghost', { users: OfficeUsers, tablePrefix: 'ghost_', accessTokens: true });

const guard = OfficeGuard as unknown as Guard;

// The same guard without the option, for the test that has the table missing.
const BareGuard = defineGuard('office', { users: OfficeUsers, tablePrefix: 'office_' });
let bare = false;

// A slot bound to the office guard: its session proofs read the office's session, so they cannot share a route with its token.
const ProofSlot = defineGuardSlot<OfficeUser>('proofs');

class OfficeProvider implements ServiceProvider {
  register(container: Container): void {
    (bare ? BareGuard : OfficeGuard).register(container);
    if (!bare) ProofSlot.bind(container, OfficeGuard);
  }
}

class DeskProvider implements ServiceProvider {
  register(container: Container): void {
    DeskGuard.register(container);
  }
}

const options = { abilities: ['*'], expiresIn: null } as const;

/** What a test of the token middleware adds to the app: the routes of both groups, and the guard `desk` with its table. */
interface HttpApp {
  readonly routes: RouteDefinitions;
  readonly apiRoutes: RouteDefinitions;
  /** A store of the app's own in place of the default one. */
  readonly appTokens?: AccessTokenStore;
}

async function boot(
  driver: AuthDriver,
  env: Record<string, string> = {},
  officeTables = true,
  withoutOption = false,
  http?: HttpApp,
) {
  bare = withoutOption;
  app.rows.clear();
  office.rows.clear();
  desk.rows.clear();
  const clock = new TestClock();
  const errors: string[] = [];
  const logger = {
    debug() {},
    info() {},
    warn() {},
    error: (message: string, context?: unknown) =>
      void errors.push(
        `${message} ${JSON.stringify(context, (_key, value) => (value instanceof Error ? value.message : value))}`,
      ),
    child: () => logger,
  } as unknown as Logger;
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
        ...(http ? [DeskProvider] : []),
      ],
      modules: [
        defineModule({ name: 'guard-tokens-test', migrations: new URL('./__fixtures__/migrations/', import.meta.url) }),
        ...(http
          ? [
              defineModule({ name: 'guard-tokens-http', routes: http.routes, apiRoutes: http.apiRoutes }),
              defineModule({
                name: 'guard-tokens-desk',
                migrations: new URL('./__fixtures__/desk-migrations/', import.meta.url),
              }),
            ]
          : []),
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
        SESSION_LOTTERY: '0/1',
        LOG_LEVEL: 'silent',
        CACHE_DRIVER: 'memory',
        HASH_ARGON_MEMORY_KB: '1024',
        HASH_ARGON_TIME: '1',
        ...db,
        ...env,
      },
      override: (container: Container) => {
        container.instance(UserProvider, app as unknown as UserProvider);
        if (!http) return;
        container.make(CsrfProtection).disable();
        container.instance(Clock, clock);
        container.instance(Logger, logger);
        if (http.appTokens) container.instance(AccessTokenStore, http.appTokens);
      },
    },
  );
  const { container } = application;

  await container.make(Migrator).migrate();
  const hash = await container.make(Hasher).make('secret');

  app.add({ id: 1, name: 'App Ada', email: 'ada@example.com' }, hash, 'app-key');
  office.add({ id: 1, name: 'Office Ada', email: 'ada@example.com' }, hash, 'office-key');
  office.add({ id: 2, name: 'Office Bob', email: 'bob@example.com' }, hash, 'office-key-2');
  desk.add({ id: 1, name: 'Desk Ada', email: 'ada@example.com' }, hash, 'desk-key');

  const drop = cleanup;

  // The app's pool closes first: an app left booted keeps its connections until the run ends.
  cleanup = async () => {
    await application.shutdown();
    await drop();
  };

  return { application, container, cleanup, clock, errors };
}

describe.each(drivers)('the personal access tokens of a package guard on %s', (driver) => {
  async function start(env: Record<string, string> = {}) {
    const booted = await boot(driver, env);

    onTestFinished(booted.cleanup);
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

// What the token routes saw: a handler that ran is counted, so "refused" means the count did not move.
const calls = { n: 0 };

function seen(ctx: { readonly user: { readonly id: number; readonly name: string }; readonly token: object }) {
  calls.n++;

  return { id: ctx.user.id, name: ctx.user.name, guard: (ctx.token as { guard?: string }).guard ?? null };
}

/** Allows the office's user 1 only. */
class OfficePolicy {
  static readonly guard = OfficeGuard;
  create(user: OfficeUser) {
    return user.id === 1;
  }
}

/** A policy of the app: no guard named. */
class AppPolicy {
  create(_user: AuthUser) {
    return true;
  }
}

/** What a browser does on the guard's session: sign in, confirm the password, change it. */
class OfficeSession extends Controller {
  readonly #auth: OfficeAuth;
  constructor(auth: OfficeAuth) {
    super();
    this.#auth = auth;
  }

  async handle(ctx: HttpContext) {
    const header = (name: string) => ctx.request.headers.get(name) ?? undefined;

    switch (header('x-action')) {
      case 'login':
        return { ok: (await this.#auth.attempt(header('x-email') ?? 'ada@example.com', 'secret')).ok };
      case 'confirm':
        return { ok: (await this.#auth.checkPassword('secret')).ok };
      case 'password':
        await this.#auth.updatePassword('new password');

        return { ok: true };
      default:
        return { ok: false };
    }
  }
}

const FORBIDDEN = { message: 'This action is unauthorized.' };
const CONFIRM = { confirmRoute: 'office.confirm' } as const;

type Handles = { handle(ctx: HttpContext, next: (extension?: never) => Promise<Response>): Promise<Response> };
const TokenMiddleware = OfficeGuard.authenticateToken() as unknown as (new (...args: never[]) => Handles) & {
  inject: readonly never[];
};

/**
 * Another middleware calls the guard's `authenticateToken()` inside its own `handle()`: the route's list names no guard, so the router
 * stamps nothing and the start check sees no token middleware. What follows must still refuse at run time.
 */
class CallsToken {
  static readonly inject = TokenMiddleware.inject;
  readonly #inner: Handles;
  constructor(...args: never[]) {
    this.#inner = new TokenMiddleware(...args);
  }

  handle(ctx: HttpContext, next: (extension?: never) => Promise<Response>) {
    return this.#inner.handle(ctx, next);
  }
}

/** The same, then an app's `verified()` built by hand (no `RequestGuard`): only the user itself can tell it is the guard's. */
class CallsTokenThenVerified {
  static readonly inject = [...TokenMiddleware.inject, Router] as const;
  readonly #inner: Handles;
  readonly #router: Router;
  constructor(...args: never[]) {
    this.#router = args.pop() as unknown as Router;
    this.#inner = new TokenMiddleware(...args);
  }

  handle(ctx: HttpContext, next: (extension?: never) => Promise<Response>) {
    return this.#inner.handle(ctx, async (extension) => {
      const Verified = verified() as unknown as new (router: Router) => Handles;

      return new Verified(this.#router).handle({ ...ctx, user: (extension as unknown as { user: unknown }).user } as never, () =>
        next(extension),
      );
    });
  }
}

/** The guard's `authenticateToken()` called from another middleware, after that middleware asked the guard's policy: the route's list names no guard. */
class AsksThenCallsToken {
  static readonly inject = [Gate, ...TokenMiddleware.inject] as const;
  readonly #gate: Gate;
  readonly #inner: Handles;
  constructor(gate: Gate, ...args: never[]) {
    this.#gate = gate;
    this.#inner = new TokenMiddleware(...args);
  }

  async handle(ctx: HttpContext, next: (extension?: never) => Promise<Response>) {
    await this.#gate.authorize(OfficePolicy, 'create');

    return this.#inner.handle(ctx, next);
  }
}

/** What `AsksAcrossCallsToken` was answered. */
const answers: boolean[] = [];
/** What it calls when its question has the answer, and when the token middleware goes on. */
const hooks = { answered: () => {}, next: () => {} };

/** A promise and what resolves it. */
function gated() {
  let open!: () => void;
  const passed = new Promise<void>((resolve) => (open = resolve));

  return { open, passed };
}

/** Holds the office's lookup of user `id` until `passed`; restored when the test ends. */
function holdLookup(id: number, passed: Promise<void>) {
  const findById = office.findById.bind(office);
  const lookup = vi.spyOn(office, 'findById').mockImplementation(async (asked) => {
    if (Number(asked) === id) await passed;

    return findById(asked);
  });

  onTestFinished(() => lookup.mockRestore());
  answers.length = 0;
  Object.assign(hooks, { answered: () => {}, next: () => {} });

  return lookup;
}

/** Asks the guard's policy without awaiting it, then calls the guard's `authenticateToken()`: the answer is on its way while the token is read. */
class AsksAcrossCallsToken {
  static readonly inject = [Gate, ...TokenMiddleware.inject] as const;
  readonly #gate: Gate;
  readonly #inner: Handles;
  constructor(gate: Gate, ...args: never[]) {
    this.#gate = gate;
    this.#inner = new TokenMiddleware(...args);
  }

  async handle(ctx: HttpContext, next: (extension?: never) => Promise<Response>) {
    const may = this.#gate.allows(OfficePolicy, 'create');

    void may.then(() => hooks.answered());
    const response = await this.#inner.handle(ctx, async (extension) => {
      hooks.next();

      return next(extension);
    });

    answers.push(await may);

    return response;
  }
}

/** Calls the guard's `authenticateToken()` and, when that answers 401 or fails, goes on with the browser's session. */
class FallsBackToSession {
  static readonly inject = [Gate, ...TokenMiddleware.inject] as const;
  readonly #gate: Gate;
  readonly #inner: Handles;
  constructor(gate: Gate, ...args: never[]) {
    this.#gate = gate;
    this.#inner = new TokenMiddleware(...args);
  }

  async handle(ctx: HttpContext, next: (extension?: never) => Promise<Response>) {
    const response = await this.#inner.handle(ctx, next).catch(() => undefined);

    if (response !== undefined && response.status !== 401) return response;

    return Response.json({ allowed: await this.#gate.allows(OfficePolicy, 'create') });
  }
}

/** Calls the guard's `authenticateToken()` twice at once, the second time without a token, and asks the policy when that one answered 401. */
class CallsTokenTwice {
  static readonly inject = [Gate, ...TokenMiddleware.inject] as const;
  readonly #gate: Gate;
  readonly #inner: Handles;
  constructor(gate: Gate, ...args: never[]) {
    this.#gate = gate;
    this.#inner = new TokenMiddleware(...args);
  }

  async handle(ctx: HttpContext, next: (extension?: never) => Promise<Response>) {
    const reading = this.#inner.handle(ctx, next);
    const refused = await this.#inner.handle({ ...ctx, request: new Request(ctx.request.url) } as HttpContext, next);

    expect(refused.status).toBe(401);
    answers.push(await this.#gate.allows(OfficePolicy, 'create'));
    hooks.answered();

    return reading;
  }
}

/** A middleware ahead of the token middleware that asks the guard's policy, as a global or group middleware may. */
class AsksPolicy {
  static readonly inject = [Gate] as const;
  readonly #gate: Gate;
  constructor(gate: Gate) {
    this.#gate = gate;
  }

  async handle(_ctx: HttpContext, next: () => Promise<Response>) {
    await this.#gate.authorize(OfficePolicy, 'create');

    return next();
  }
}

// The token routes of the `api` group: no session, no CSRF.
const apiRoutes = openRoutes((Route) => {
  const byOffice = Route.middleware(OfficeGuard.authenticateToken());

  byOffice.get('/office/me', seen);
  byOffice.middleware(OfficeGuard.abilities('notes:read')).get('/office/notes', seen);
  byOffice.authorize(can(OfficePolicy, 'create')).get('/office/page', seen);
  byOffice.authorize(can(AppPolicy, 'create') as never).get('/office/app-policy', seen);
  byOffice.middleware(verified() as never).get('/office/verified', seen);
  Route.middleware(DeskGuard.authenticateToken()).get('/desk/me', seen);
  Route.middleware(GhostGuard.authenticateToken()).get('/ghost/me', seen);
  Route.middleware(authenticate('api')).get('/app/me', seen);
  // Wired wrong: the guard's abilities() behind the token middleware of the app, or of another guard.
  Route.middleware(authenticate('api'))
    .middleware(OfficeGuard.abilities('notes:read') as never)
    .get('/app/office-abilities', seen);
  Route.middleware(DeskGuard.authenticateToken())
    .middleware(OfficeGuard.abilities('notes:read') as never)
    .get('/desk/office-abilities', seen);
  // And the other way: the app's abilities() behind a guard's token, the guard's abilities() with no token middleware at all.
  byOffice.middleware(abilities('notes:read') as never).get('/office/app-abilities', seen);
  Route.middleware(OfficeGuard.abilities('notes:read') as never).get('/office/bare-abilities', seen as never);
  // The app's sudo mode behind a guard's token: the app's window is not the guard's token's.
  byOffice.middleware(confirmedPassword() as never).get('/office/app-sudo', seen);
  byOffice
    .middleware(twoFactor({ setup: 'office.confirm', verify: 'office.confirm' } as never) as never)
    .get('/office/app-two-factor', seen);
  byOffice
    .middleware(confirmedSecondFactor({ verify: 'office.confirm' } as never) as never)
    .get('/office/app-second-factor', seen);
  // The app's abilities() on the app's token.
  Route.middleware(authenticate('api')).middleware(abilities('notes:read')).get('/app/abilities', seen);
});

// The `web` group has a session: the token must not borrow its sudo window, nor its user.
const webRoutes = openRoutes((Route) => {
  Route.post('/office/session', OfficeSession);
  Route.get('/office/confirm', () => 'confirm').name('office.confirm');
  const byOffice = Route.middleware(OfficeGuard.authenticateToken());

  Route.middleware(CallsToken as never)
    .middleware(OfficeGuard.confirmedPassword(CONFIRM) as never)
    .get('/office/sudo', seen as never);
  Route.middleware(CallsTokenThenVerified as never).get('/office/hand-verified', seen as never);
  byOffice.authorize(can(OfficePolicy, 'create')).get('/office/session-page', seen);
  // The guard's token middleware called by another one, after a policy of the guard judged the session's user.
  Route.middleware(AsksThenCallsToken as never).get('/office/asked-inside', seen as never);
  Route.middleware(AsksAcrossCallsToken as never).get('/office/asked-across', seen as never);
  Route.middleware(FallsBackToSession as never).get('/office/session-fallback', seen as never);
  Route.middleware(CallsTokenTwice as never).get('/office/twice', seen as never);
  // A policy of the guard asked before the token middleware has no token user yet.
  Route.middleware(AsksPolicy as never)
    .middleware(OfficeGuard.authenticateToken())
    .get('/office/asked-first', seen);
});

/** Signs in to the office as `email` and returns the cookie header of that session. */
async function officeSession(kernel: { request(path: string, init: RequestInit): Promise<Response> }, email: string) {
  const login = await kernel.request('/office/session', {
    method: 'POST',
    headers: { accept: 'application/json', 'x-action': 'login', 'x-email': email },
  });

  expect(await login.json()).toEqual({ ok: true });

  return login.headers
    .getSetCookie()
    .map((header) => header.split(';')[0]!)
    .join('; ');
}

describe.each(drivers)('the token middleware of a package guard on %s', (driver) => {
  async function start(env: Record<string, string> = {}, http: HttpApp = { routes: webRoutes, apiRoutes }) {
    calls.n = 0;
    const booted = await boot(driver, env, true, false, http);

    onTestFinished(booted.cleanup);
    const { container } = booted;
    const kernel = createHttpKernel(booted.application);
    const appTokens = container.make(AccessTokenStore);
    const officeTokens = container.make(OfficeGuard.AccessTokens);
    const deskTokens = container.make(DeskGuard.AccessTokens);
    const forever = (abilities: string[] = ['*']) => ({ abilities, expiresIn: null });
    const call = (path: string, token?: string, headers: Record<string, string> = {}) =>
      kernel.request(path, {
        headers: {
          accept: 'application/json',
          'user-agent': 'Test Client',
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
          ...headers,
        },
      });
    const body = async (response: Response) => (await response.json()) as Record<string, unknown>;

    return {
      ...booted,
      kernel,
      appTokens,
      officeTokens,
      deskTokens,
      forever,
      call,
      body,
      mine: await officeTokens.create(1, 'office', forever()),
      bob: await officeTokens.create(2, 'bob', forever()),
      desk: await deskTokens.create(1, 'desk', forever()),
      theirs: await appTokens.create(1, 'app', forever()),
    };
  }

  const unauthenticated = async (response: Response) => {
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(await response.json()).toEqual({ message: 'Unauthenticated.' });
  };

  it("answers the guard's own token with the guard's user and the guard's token, and notes the use in the guard's store", async () => {
    const { call, body, mine, officeTokens, appTokens, theirs } = await start();

    expect((await officeTokens.find(mine.plainText))?.lastUsedAt, 'never used yet').toBeNull();
    const response = await call('/api/office/me', mine.plainText);

    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({ id: 1, name: 'Office Ada', guard: 'office' });
    expect((await officeTokens.find(mine.plainText))?.lastUsedAt, 'the use is noted').not.toBeNull();
    expect((await appTokens.find(theirs.plainText))?.lastUsedAt, "the app's token is not touched").toBeNull();
    expect(calls.n).toBe(1);
  });

  it("refuses the guard's token on the app's token route, and the app's on the guard's, with a 401 and no handler", async () => {
    const { call, mine, theirs } = await start();

    await unauthenticated(await call('/api/app/me', mine.plainText));
    await unauthenticated(await call('/api/office/me', theirs.plainText));
    expect(calls.n).toBe(0);
    expect((await call('/api/app/me', theirs.plainText)).status, 'the app token opens the app route').toBe(200);
  });

  it('refuses the token of one guard on the route of another, in both directions', async () => {
    const { call, mine, desk: deskToken, body } = await start();

    await unauthenticated(await call('/api/office/me', deskToken.plainText));
    await unauthenticated(await call('/api/desk/me', mine.plainText));
    expect(calls.n).toBe(0);
    expect(await body(await call('/api/desk/me', deskToken.plainText))).toEqual({ id: 1, name: 'Desk Ada', guard: 'desk' });
  });

  it.each([
    ['no Authorization header', undefined],
    ['a Basic header', 'basic'],
    ['a malformed token', 'not-a-token'],
    ['an empty token body', 'marmeon_'],
    ['a token of another shape, the form issued before', '1|abc'],
  ])('answers %s with 401 and runs no handler', async (_what, kind) => {
    const { call, kernel } = await start();
    const response =
      kind === 'basic'
        ? await kernel.request('/api/office/me', {
            headers: { accept: 'application/json', authorization: `Basic ${btoa('ada@example.com:secret')}` },
          })
        : await call('/api/office/me', kind);

    await unauthenticated(response);
    expect(calls.n).toBe(0);
  });

  it.each(['bearer', 'BEARER'])('reads the scheme %s in any case', async (scheme) => {
    const { kernel, mine } = await start();
    const response = await kernel.request('/api/office/me', {
      headers: { accept: 'application/json', authorization: `${scheme} ${mine.plainText}` },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: 1, name: 'Office Ada', guard: 'office' });
  });

  it('answers a token with a wrong checksum with 401', async () => {
    const { call, mine } = await start();
    const last = mine.plainText.at(-1)!;
    const broken = mine.plainText.slice(0, -1) + (last === 'a' ? 'b' : 'a');

    await unauthenticated(await call('/api/office/me', broken));
    expect((await call('/api/office/me', mine.plainText)).status, 'the unchanged token works').toBe(200);
  });

  it('answers an expired and a revoked token with 401', async () => {
    const { call, officeTokens, clock } = await start();
    const expiring = await officeTokens.create(1, 'short', { abilities: ['*'], expiresIn: { minutes: 1 } });
    const revoked = await officeTokens.create(1, 'revoked', { abilities: ['*'], expiresIn: null });

    expect((await call('/api/office/me', expiring.plainText)).status).toBe(200);
    expect(await officeTokens.revoke(1, revoked.token.id)).toBe(true);
    clock.travel({ minutes: 2 });
    await unauthenticated(await call('/api/office/me', expiring.plainText));
    await unauthenticated(await call('/api/office/me', revoked.plainText));
    expect(calls.n).toBe(1);
  });

  it("answers a token whose user is gone from the guard's users with 401, though the app has a user with that id", async () => {
    const { call, mine } = await start();

    office.rows.delete(1);
    expect(app.rows.has(1)).toBe(true);
    await unauthenticated(await call('/api/office/me', mine.plainText));
    expect(calls.n).toBe(0);
  });

  it('never answers 200 for a guard that no provider registered, and runs no handler', async () => {
    const { call, mine, errors } = await start();
    const response = await call('/api/ghost/me', mine.plainText);

    expect(response.status).toBe(500);
    expect(calls.n).toBe(0);
    expect(errors.join('\n')).toContain('K1');
  });

  it("keeps the browser session's sudo window out: confirmedPassword() after authenticateToken() is A9 and the handler does not run", async () => {
    const { kernel, mine, errors } = await start();
    const jar = new Map<string, string>();
    const session = async (action: string, email: string) => {
      const response = await kernel.request('/office/session', {
        method: 'POST',
        headers: {
          cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
          accept: 'application/json',
          'x-action': action,
          'x-email': email,
        },
      });

      for (const header of response.headers.getSetCookie()) {
        const [pair] = header.split(';');
        const [name, value] = pair!.split('=') as [string, string];

        jar.set(name, value);
      }

      return (await response.json()) as { ok: boolean };
    };

    // The state the danger needs: office user 2 signed in with a password confirmed a moment ago, and a token of user 1 on the request.
    expect(await session('login', 'bob@example.com')).toEqual({ ok: true });
    expect(await session('confirm', 'bob@example.com')).toEqual({ ok: true });
    const response = await kernel.request('/office/sudo', {
      headers: {
        cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
        accept: 'application/json',
        authorization: `Bearer ${mine.plainText}`,
      },
    });

    expect(response.status).toBe(500);
    expect(calls.n).toBe(0);
    expect(errors.join('\n')).toMatch(
      /confirmedPassword\(\) of the guard 'office' runs after its authenticateToken\(\): a token proves no password or second factor of a session/,
    );
  });

  it("judges a policy of the guard by the token's user, even when the request carries the session of another user", async () => {
    const { kernel, mine, bob } = await start();
    const jar = new Map<string, string>();
    const login = await kernel.request('/office/session', {
      method: 'POST',
      headers: { accept: 'application/json', 'x-action': 'login', 'x-email': 'ada@example.com' },
    });

    expect(await login.json()).toEqual({ ok: true });
    for (const header of login.headers.getSetCookie()) {
      const [pair] = header.split(';');
      const [name, value] = pair!.split('=') as [string, string];

      jar.set(name, value);
    }

    const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
    const ask = (token: string) =>
      kernel.request('/office/session-page', {
        headers: { cookie, accept: 'application/json', authorization: `Bearer ${token}` },
      });

    // The session is user 1's, who the policy allows: only the token's user can make this a 403.
    const denied = await ask(bob.plainText);

    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual(FORBIDDEN);
    expect((await ask(mine.plainText)).status).toBe(200);
  });

  it("judges a policy of the guard by the token's user: allows user 1, denies user 2, and denies an app policy", async () => {
    const { call, mine, bob } = await start();

    expect((await call('/api/office/page', mine.plainText)).status).toBe(200);
    const denied = await call('/api/office/page', bob.plainText);

    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual(FORBIDDEN);
    expect(calls.n, 'only the allowed user reached the handler').toBe(1);
    const appDenied = await call('/api/office/app-policy', mine.plainText);

    expect(appDenied.status).toBe(403);
    expect(await appDenied.json()).toEqual(FORBIDDEN);
    expect(calls.n, 'the app policy denied before the handler').toBe(1);
  });

  it("checks the token's abilities with the guard's abilities(): 403 without, pass with the ability and with *", async () => {
    const { call, officeTokens, mine, forever } = await start();
    const without = await officeTokens.create(1, 'none', forever(['notes:write']));
    const reader = await officeTokens.create(1, 'reader', forever(['notes:read']));

    const refused = await call('/api/office/notes', without.plainText);

    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ message: 'This token may not: notes:read.' });
    expect(calls.n).toBe(0);
    expect((await call('/api/office/notes', reader.plainText)).status).toBe(200);
    expect((await call('/api/office/notes', mine.plainText)).status).toBe(200);
  });

  it("refuses the guard's abilities() behind the token middleware of the app or of another guard with A9, running no handler", async () => {
    const { call, mine, theirs, desk: deskToken, errors } = await start();

    expect((await call('/api/app/office-abilities', theirs.plainText)).status).toBe(500);
    expect((await call('/api/desk/office-abilities', deskToken.plainText)).status).toBe(500);
    expect(calls.n).toBe(0);
    expect(errors.join('\n')).toContain("needs a token of the guard 'office'");
    expect((await call('/api/office/notes', mine.plainText)).status, 'the guard`s own token is no wiring error').toBe(200);
  });

  it('answers no to a policy of the guard asked before authenticateToken(), whatever session is on the request', async () => {
    const { kernel, mine, bob } = await start();
    const jar = new Map<string, string>();
    const login = await kernel.request('/office/session', {
      method: 'POST',
      headers: { accept: 'application/json', 'x-action': 'login', 'x-email': 'ada@example.com' },
    });

    expect(await login.json()).toEqual({ ok: true });
    for (const header of login.headers.getSetCookie()) {
      const [pair] = header.split(';');
      const [name, value] = pair!.split('=') as [string, string];

      jar.set(name, value);
    }

    const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');

    // The session is user 1's, whom the policy allows, and the token is user 2's: the request acts as user 2, so the policy must not allow it.
    for (const token of [bob.plainText, mine.plainText]) {
      const response = await kernel.request('/office/asked-first', {
        headers: { cookie, accept: 'application/json', authorization: `Bearer ${token}` },
      });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(FORBIDDEN);
    }

    expect(calls.n).toBe(0);
  });

  it("refuses the app's abilities() behind the guard's token with A9, and the guard's abilities() with no token middleware", async () => {
    const { call, mine, errors } = await start();

    expect((await call('/api/office/app-abilities', mine.plainText)).status).toBe(500);
    expect(errors.join('\n')).toContain("is the app's, but the token on this route is of the guard 'office'");
    errors.length = 0;
    expect((await call('/api/office/bare-abilities', mine.plainText)).status).toBe(500);
    expect(errors.join('\n')).toContain("needs a token of the guard 'office'");
    expect(calls.n).toBe(0);
  });

  it("refuses the guard's token middleware called after a policy of the guard judged the session's user, with A9", async () => {
    const { kernel, bob, errors } = await start();
    const cookie = await officeSession(kernel, 'ada@example.com');
    const response = await kernel.request('/office/asked-inside', {
      headers: { cookie, accept: 'application/json', authorization: `Bearer ${bob.plainText}` },
    });

    // The session is user 1's, whom the policy allows; the token is user 2's. Without the refusal the handler would run as user 2.
    expect(response.status).toBe(500);
    expect(errors.join('\n')).toMatch(
      /\[marmeon:A9\].*authenticateToken\(\) of the guard 'office' runs after a policy of 'office' judged the session's user/s,
    );
    expect(calls.n).toBe(0);
  });

  it("answers no to a question of the guard's policy that is answered while the token is being read", async () => {
    const { kernel, bob, officeTokens } = await start();
    const cookie = await officeSession(kernel, 'ada@example.com');
    const reading = gated();
    const answered = gated();
    const lookup = holdLookup(1, reading.passed);
    const tokens = officeTokens as unknown as AccessTokenStore;
    const find = tokens.find.bind(tokens);
    const spy = vi.spyOn(tokens, 'find').mockImplementation(async (plainText) => {
      reading.open();
      await answered.passed;

      return find(plainText);
    });

    onTestFinished(() => spy.mockRestore());
    hooks.answered = answered.open;
    const response = await kernel.request('/office/asked-across', {
      headers: { cookie, accept: 'application/json', authorization: `Bearer ${bob.plainText}` },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 2 });
    expect(lookup).toHaveBeenCalledWith(1);
    // The policy allows user 1, the session's, and refuses user 2, the token's.
    expect(answers).toEqual([false]);
  });

  it("answers a question of the guard's policy still in flight for the token's user once the token has switched", async () => {
    const { kernel, mine } = await start();
    const cookie = await officeSession(kernel, 'bob@example.com');
    const passedOn = gated();
    const lookup = holdLookup(2, passedOn.passed);

    hooks.next = passedOn.open;
    const response = await kernel.request('/office/asked-across', {
      headers: { cookie, accept: 'application/json', authorization: `Bearer ${mine.plainText}` },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 1 });
    expect(lookup).toHaveBeenCalledWith(2);
    // The policy refuses user 2, the session's, and allows user 1, the token's.
    expect(answers).toEqual([true]);
  });

  it("judges the session's user for a wrapper that goes on with the session after the token middleware's 401", async () => {
    const { kernel } = await start();
    const cookie = await officeSession(kernel, 'ada@example.com');
    const response = await kernel.request('/office/session-fallback', { headers: { cookie, accept: 'application/json' } });

    expect(await response.json()).toEqual({ allowed: true });
  });

  it('answers no for a wrapper that goes on with the session after the lookup of the token failed', async () => {
    const { kernel, mine, officeTokens } = await start();
    const cookie = await officeSession(kernel, 'ada@example.com');
    const spy = vi.spyOn(officeTokens as unknown as AccessTokenStore, 'find').mockRejectedValue(new Error('The store is down.'));

    onTestFinished(() => spy.mockRestore());
    const response = await kernel.request('/office/session-fallback', {
      headers: { cookie, accept: 'application/json', authorization: `Bearer ${mine.plainText}` },
    });

    expect(spy).toHaveBeenCalledTimes(1);
    expect(await response.json()).toEqual({ allowed: false });
  });

  it("fails with A9 when a policy judged the session's user while one of two token attempts was still reading", async () => {
    const { kernel, bob, errors, officeTokens } = await start();
    const cookie = await officeSession(kernel, 'ada@example.com');
    const answered = gated();
    const tokens = officeTokens as unknown as AccessTokenStore;
    const find = tokens.find.bind(tokens);
    const spy = vi.spyOn(tokens, 'find').mockImplementation(async (plainText) => {
      await answered.passed;

      return find(plainText);
    });

    onTestFinished(() => spy.mockRestore());
    answers.length = 0;
    hooks.answered = answered.open;
    const response = await kernel.request('/office/twice', {
      headers: { cookie, accept: 'application/json', authorization: `Bearer ${bob.plainText}` },
    });

    expect(answers).toEqual([true]);
    expect(response.status).toBe(500);
    expect(calls.n).toBe(0);
    expect(errors.join('\n')).toMatch(/\[marmeon:A9\].*authenticateToken\(\) of the guard 'office' runs after a policy/s);
  });

  it("takes a token with a guard key of a store of the app's own for the app's: its abilities() work, the guard's refuse it", async () => {
    const lookalike = {
      id: 7,
      userId: 1,
      name: 'lookalike',
      abilities: ['notes:read'],
      lastUsedAt: null,
      expiresAt: null,
      createdAt: '',
      guard: 'office',
    };
    const { call, errors } = await start(
      {},
      {
        routes: webRoutes,
        apiRoutes,
        appTokens: accessTokenStore({
          create: async () => ({ plainText: 'unused', token: lookalike }),
          find: async (plainText) => (plainText === 'lookalike' ? lookalike : undefined),
        }),
      },
    );

    expect((await call('/api/app/abilities', 'lookalike')).status, "the app's abilities() on the app's token").toBe(200);
    expect((await call('/api/app/office-abilities', 'lookalike')).status).toBe(500);
    expect(errors.join('\n')).toContain("needs a token of the guard 'office'");
    expect(calls.n, 'only the app route ran its handler').toBe(1);
  });

  it("refuses the app's twoFactor() and confirmedSecondFactor() behind the guard's authenticateToken() with A9", async () => {
    const { call, mine, errors } = await start();

    for (const path of ['/api/office/app-two-factor', '/api/office/app-second-factor']) {
      errors.length = 0;
      expect((await call(path, mine.plainText)).status, path).toBe(500);
      expect(errors.join('\n'), path).toMatch(/A9.*asks the app's guard.*'office'/s);
    }

    expect(calls.n).toBe(0);
  });

  it("refuses the app's confirmedPassword() behind the guard's authenticateToken() with A9", async () => {
    const { call, mine, errors } = await start();

    expect((await call('/api/office/app-sudo', mine.plainText)).status).toBe(500);
    expect(errors.join('\n')).toMatch(/A9.*asks the app's guard.*'office'/s);
    expect(calls.n).toBe(0);
  });

  it('refuses a user of the guard that a hand-built verified() reads, though no stamp is on the route', async () => {
    const { call, mine, errors } = await start();

    expect((await call('/api/office/me', mine.plainText)).status).toBe(200);
    const response = await call('/office/hand-verified', mine.plainText);

    expect(response.status).toBe(500);
    expect(errors.join('\n')).toMatch(/ctx\.user is a user of the guard 'office'/);
    expect(calls.n, 'only the first request ran its handler').toBe(1);
  });

  it("refuses the app's verified() on a route behind the guard's authenticateToken() with A9", async () => {
    const { call, mine, errors } = await start();

    expect((await call('/api/office/verified', mine.plainText)).status).toBe(500);
    expect(calls.n).toBe(0);
    expect(errors.join('\n')).toContain('A9');
  });

  it("tells PasswordChanged how many of the guard's tokens a new password revoked, and leaves the app's", async () => {
    const { kernel, container, mine, officeTokens, appTokens, theirs } = await start({
      AUTH_REVOKE_TOKENS_ON_PASSWORD_CHANGE: 'true',
    });
    const heard: number[] = [];

    container
      .make(EventRegistry)
      .listen(
        OfficeGuard.events.PasswordChanged as never,
        ((event: { revokedTokens: number }) => void heard.push(event.revokedTokens)) as never,
      );
    const jar = new Map<string, string>();
    const send = async (action: string) => {
      const response = await kernel.request('/office/session', {
        method: 'POST',
        headers: {
          cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
          accept: 'application/json',
          'x-action': action,
        },
      });

      for (const header of response.headers.getSetCookie()) {
        const [pair] = header.split(';');
        const [name, value] = pair!.split('=') as [string, string];

        jar.set(name, value);
      }

      return (await response.json()) as { ok: boolean };
    };

    await send('login');
    await send('confirm');
    expect(await send('password')).toEqual({ ok: true });
    expect(heard).toEqual([1]);
    expect(await officeTokens.find(mine.plainText)).toBeUndefined();
    expect(await appTokens.find(theirs.plainText)).toBeDefined();
  });
});

describe("the start of an app with the guard's token middleware", () => {
  async function started(api: RouteDefinitions) {
    const { application, cleanup } = await boot('sqlite', {}, true, false, { routes: webRoutes, apiRoutes: api });

    return { application, cleanup, start: () => createHttpKernel(application) };
  }

  it("refuses a route behind the app's authenticate('api') and the guard's authenticateToken() with A9", async () => {
    const { start, cleanup } = await started(
      openRoutes(
        (Route) =>
          void Route.middleware(authenticate('api'))
            .middleware(OfficeGuard.authenticateToken())
            .get('/mixed', seen as never),
      ),
    );

    try {
      expect(start).toThrow(/\[marmeon:A9\].*GET \/api\/mixed.*a route belongs to one guard/s);
    } finally {
      await cleanup();
    }
  });

  it("refuses a route behind the guard's authenticate() and its authenticateToken(): both add the user", async () => {
    const { start, cleanup } = await started(
      openRoutes(
        (Route) =>
          void Route.middleware(OfficeGuard.authenticate({ loginRoute: 'office.confirm' }))
            .middleware(OfficeGuard.authenticateToken())
            .get('/mixed', seen as never),
      ),
    );

    try {
      expect(start).toThrow(/\[marmeon:H8\].*authenticate:office.*authenticateToken:office/s);
    } finally {
      await cleanup();
    }
  });

  it("refuses a route behind the guard's authenticateToken() and a slot bound to the guard, with A9", async () => {
    const { start, cleanup } = await started(
      openRoutes(
        (Route) =>
          void Route.middleware(OfficeGuard.authenticateToken())
            .middleware(ProofSlot.confirmedPassword({ confirmRoute: 'office.confirm' }) as never)
            .get('/mixed', seen as never),
      ),
    );

    try {
      expect(start).toThrow(/\[marmeon:A9\].*GET \/api\/mixed.*reads the session of the guard 'office'/s);
    } finally {
      await cleanup();
    }
  });

  it.each([
    ['confirmedPassword()', () => OfficeGuard.confirmedPassword({ confirmRoute: 'office.confirm' })],
    ['twoFactor()', () => StaffGuard.twoFactor({ setup: 'office.confirm', verify: 'office.confirm' })],
    ['confirmedSecondFactor()', () => StaffGuard.confirmedSecondFactor({ verify: 'office.confirm' })],
  ])("refuses a route behind the guard's authenticateToken() and its %s with A9", async (what, proof) => {
    const guardOf = what === 'confirmedPassword()' ? OfficeGuard : StaffGuard;
    const { start, cleanup } = await started(
      openRoutes(
        (Route) =>
          void Route.middleware(guardOf.authenticateToken())
            .middleware(proof() as never)
            .get('/mixed', seen as never),
      ),
    );

    try {
      expect(start).toThrow(
        /\[marmeon:A9\].*GET \/api\/mixed.*reads the session of the guard '(office|staff)'.*a token proves no password or second factor/s,
      );
    } finally {
      await cleanup();
    }
  });

  it('starts with the token routes of the guard in the api group', async () => {
    const { start, cleanup } = await started(apiRoutes);

    try {
      expect(start).not.toThrow();
    } finally {
      await cleanup();
    }
  });
});

describe('a guard without the option', () => {
  it('refuses authenticateToken() and abilities() when called, with A8', () => {
    const bareGuard = BareGuard as unknown as { authenticateToken(): unknown; abilities(first: string): unknown };

    expect(() => bareGuard.authenticateToken()).toThrow(/\[marmeon:A8\].*accessTokens: true/);
    expect(() => bareGuard.abilities('notes:read')).toThrow(/\[marmeon:A8\].*accessTokens: true/);
  });
});
