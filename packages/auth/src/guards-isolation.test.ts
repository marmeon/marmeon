import {
  Container,
  createApplication,
  defineModule,
  EventRegistry,
  HealthChecks,
  listen,
  Redactor,
  type ServiceProvider,
} from '@marmeon/core';
import { CacheServiceProvider, RateLimiter } from '@marmeon/cache';
import { Connections, DatabaseServiceProvider, Migrator, type Migration } from '@marmeon/database';
import { runMigration } from '@marmeon/database/internal';
import { Encrypter, EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider, type HttpContext } from '@marmeon/http';
import { PAGE_HEADER, PROTOCOL_VERSION } from '@marmeon/http/protocol';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { CsrfProtection, SessionEndings, SessionServiceProvider, sessionKey, SessionStore } from '@marmeon/session';
import { accountScope } from '@marmeon/session/internal';
import { describe, expect, it, vi } from 'vitest';
import { AUTH_SESSION_KEYS } from './auth.ts';
import { PENDING_ENDS_KEY } from './session-keys.ts';
import * as appEvents from './events.ts';
import { clearPasswordCheck, takePasswordCheck } from './password-throttle.ts';
import { defineGuard, type GuardAccountSessions, type GuardAuth } from './define-guard.ts';
import {
  AccessTokenStore,
  AccountSessions,
  Auth,
  AuthServiceProvider,
  Hasher,
  PasswordBroker,
  SignedIn,
  SignInStore,
  UserProvider,
  type AuthUser,
} from './index.ts';
import { guardNames } from './guard-names.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import { DelegatingSignIns } from './test-helpers/stores.ts';
import { MemoryUsers } from './test-helpers/users.ts';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';

const SESSIONS_MIGRATION = new URL('../../session/stubs/migrations/0001_01_01_000000_create_sessions_table.ts', import.meta.url);

interface OfficeUser {
  readonly id: number;
  readonly name: string;
  readonly email: string;
}

// The same id 1 and the same address in both tables: only the guard tells the accounts apart.
const app = new MemoryUsers<AuthUser>();
const office = new MemoryUsers<OfficeUser>();

/** The repository of the package: the container builds it per use, so it hands out the one set of rows the test fills. */
class OfficeUsers extends MemoryUsers<OfficeUser> {
  constructor() {
    super();

    return office;
  }
}

// A second guard with a limit of two attempts a minute: the account's ceiling of the first is lower than its limit per client.
const DeskGuard = defineGuard('desk', {
  users: OfficeUsers,
  tablePrefix: 'desk_',
  settings: { loginAttemptsPerMinute: 2, accountSignInsPerDay: 1000 },
});

type DeskAuth = GuardAuth<OfficeUser>;
const DeskAuth = DeskGuard.Auth;

const OfficeGuard = defineGuard('office', {
  users: OfficeUsers,
  tablePrefix: 'office_',
  settings: { loginAttemptsPerMinute: 60, accountSignInsPerDay: 10 },
});

type OfficeAuth = GuardAuth<OfficeUser>;
const OfficeAuth = OfficeGuard.Auth;

type OfficeAccounts = GuardAccountSessions<OfficeUser>;
const OfficeAccounts = OfficeGuard.AccountSessions;

/** Registers the guard of the package, as a package's provider does. */
class OfficeProvider implements ServiceProvider {
  register(container: Container): void {
    OfficeGuard.register(container);
  }
}

class DeskProvider implements ServiceProvider {
  register(container: Container): void {
    DeskGuard.register(container);
  }
}

class Who {
  static signedIn: string[] = [];
  handle(event: SignedIn) {
    Who.signedIn.push(`${event.user.id}:${event.user.name}`);
  }
}

/** One action of a guard's `Auth`, named by the request: both guards run the same ones, so a test reads the two side by side. */
async function act(
  auth: GuardAuth<{ readonly id: number }>,
  accounts: { end(id: number): Promise<{ ok: boolean }> },
  ctx: HttpContext,
  limiter: RateLimiter,
): Promise<Record<string, unknown>> {
  const header = (name: string) => ctx.request.headers.get(name) ?? undefined;

  switch (header('x-action')) {
    case 'login':
      return {
        ok: (
          await auth.attempt(header('x-email') ?? 'ada@example.com', header('x-password') ?? 'secret', {
            remember: header('x-remember') === 'yes',
          })
        ).ok,
      };
    case 'who':
      return { id: (await auth.user())?.id ?? null, viaRemember: auth.viaRemember() };
    case 'logout':
      await auth.signOut();

      return { ok: true };
    case 'confirm':
      return { ok: (await auth.checkPassword(header('x-password') ?? 'secret')).ok };
    case 'take-secret':
      return { held: (await takePasswordCheck(limiter, auth.passwordCheckScope(), 1)) ?? null };
    case 'clear-secret':
      await clearPasswordCheck(limiter, auth.passwordCheckScope());

      return { ok: true };
    case 'confirmed':
      return { confirmed: auth.passwordRecentlyConfirmed() };
    case 'sign-ins':
      return { ids: (await auth.signIns()).map((signIn) => signIn.id) };
    case 'end-sign-in': {
      const ended = await auth.endSignIn(header('x-id') ?? '');

      return ended.ok ? { ok: true } : { error: ended.error.kind };
    }

    case 'password':
      await auth.updatePassword('new password');

      return { ok: true };
    case 'end':
      return { ok: (await accounts.end(1)).ok };
    default:
      return { error: 'unknown' };
  }
}

class AppController extends Controller {
  readonly #auth: Auth;
  readonly #accounts: AccountSessions;
  readonly #limiter: RateLimiter;
  constructor(auth: Auth, accounts: AccountSessions, limiter: RateLimiter) {
    super();
    this.#auth = auth;
    this.#accounts = accounts;
    this.#limiter = limiter;
  }

  handle(ctx: HttpContext) {
    return act(this.#auth, this.#accounts, ctx, this.#limiter);
  }
}

// The alias and the constant of the same name: the injection reads the type's name and finds the guard's token.
class OfficeController extends Controller {
  readonly #auth: OfficeAuth;
  readonly #accounts: OfficeAccounts;
  readonly #limiter: RateLimiter;
  constructor(auth: OfficeAuth, accounts: OfficeAccounts, limiter: RateLimiter) {
    super();
    this.#auth = auth;
    this.#accounts = accounts;
    this.#limiter = limiter;
  }

  handle(ctx: HttpContext) {
    return act(this.#auth, this.#accounts, ctx, this.#limiter);
  }
}

/** The office signs in with a remember-me token, then the app acts in the same request: `x-action` is `logout` (signs out) or `login`. */
class OfficeThenAppController extends Controller {
  readonly #app: Auth;
  readonly #office: OfficeAuth;
  constructor(app: Auth, office: OfficeAuth) {
    super();
    this.#app = app;
    this.#office = office;
  }

  async handle(ctx: HttpContext) {
    const how = ctx.request.headers.get('x-action');
    const office = await this.#office.attempt('ada@example.com', 'secret', { remember: true });

    if (how === 'logout') await this.#app.signOut();
    if (how === 'login') await this.#app.attempt('ada@example.com', 'secret', { remember: false });

    return { ok: office.ok };
  }
}

class DeskController extends Controller {
  readonly #auth: DeskAuth;
  readonly #accounts: OfficeAccounts;
  readonly #limiter: RateLimiter;
  constructor(auth: DeskAuth, accounts: OfficeAccounts, limiter: RateLimiter) {
    super();
    this.#auth = auth;
    this.#accounts = accounts;
    this.#limiter = limiter;
  }

  handle(ctx: HttpContext) {
    return act(this.#auth, this.#accounts, ctx, this.#limiter);
  }
}

/** Takes a check of an own secret on a read-only request of the office: an island's. */
class OfficeIslandController extends Controller {
  readonly #auth: OfficeAuth;
  readonly #limiter: RateLimiter;
  constructor(auth: OfficeAuth, limiter: RateLimiter) {
    super();
    this.#auth = auth;
    this.#limiter = limiter;
  }

  async handle() {
    const held = await takePasswordCheck(this.#limiter, this.#auth.passwordCheckScope(), 1);

    return this.island('office/Secret', { held: held ?? null });
  }
}

const ISLAND = { [PAGE_HEADER]: PROTOCOL_VERSION, 'x-marmeon-region': 'island' };

const routes = openRoutes((Route) => {
  Route.get('/office-island', OfficeIslandController);
  Route.post('/desk', DeskController);
  Route.post('/app', AppController);
  Route.post('/office', OfficeController);
  Route.post('/office-then-app', OfficeThenAppController);
});

interface BootOptions {
  readonly env?: Record<string, string>;
  /** `false` registers the guard's provider after `AuthServiceProvider`'s. */
  readonly officeFirst?: boolean;
  readonly sessions?: 'memory' | 'database';
  /** `false` leaves the guard's tables out: the test makes them. */
  readonly officeTables?: boolean;
  /** Registers a second guard, `desk`, with a limit of two attempts a minute. */
  readonly desk?: boolean;
}

async function boot(options: BootOptions = {}) {
  const { officeFirst = true, sessions = 'memory', officeTables = true } = options;

  Who.signedIn = [];
  app.rows.clear();
  office.rows.clear();
  const application = await createApplication(
    {
      root: workspaceTempDir('marmeon-guards-isolation-'),
      discover: false,
      providers: [
        EncryptionServiceProvider,
        HttpServiceProvider,
        ServerServiceProvider,
        SessionServiceProvider,
        DatabaseServiceProvider,
        CacheServiceProvider,
        ...(officeFirst ? [OfficeProvider, AuthServiceProvider] : [AuthServiceProvider, OfficeProvider]),
        ...(options.desk ? [DeskProvider] : []),
      ],
      modules: [
        defineModule({
          name: 'guards-test',
          routes,
          migrations: new URL('./__fixtures__/migrations/', import.meta.url),
          listeners: [listen(SignedIn, Who)],
        }),
        ...(officeTables
          ? [defineModule({ name: 'office-test', migrations: new URL('./__fixtures__/office-migrations/', import.meta.url) })]
          : []),
      ],
    },
    {
      env: {
        NODE_ENV: 'test',
        APP_KEY: generateKey(),
        SESSION_DRIVER: sessions,
        SESSION_LOTTERY: '0/1',
        LOG_LEVEL: 'silent',
        CACHE_DRIVER: 'memory',
        DB_DATABASE: ':memory:',
        HASH_ARGON_MEMORY_KB: '1024',
        HASH_ARGON_TIME: '1',
        ...options.env,
      },
      override: (container: Container) => {
        container.make(CsrfProtection).disable();
        container.instance(UserProvider, app as unknown as UserProvider);
      },
    },
  );

  await application.container.make(Migrator).migrate();
  const connections = application.container.make(Connections);

  if (sessions === 'database') {
    const migration = ((await import(SESSIONS_MIGRATION.href)) as { default: Migration }).default;

    await runMigration(connections, migration);
  }

  const hash = await application.container.make(Hasher).make('secret');

  app.add({ id: 1, name: 'App Ada', email: 'ada@example.com' }, hash);
  office.add({ id: 1, name: 'Office Ada', email: 'ada@example.com' }, hash);
  const kernel = createHttpKernel(application);
  const store = application.container.make(SessionStore);
  const db = connections.get<any>();
  const rows = async (table: string) => (await db.selectFrom(table).selectAll().execute()) as { id: string; user_id: number }[];

  const browser = (jar: Map<string, string> = new Map()) => {
    const send = async (
      guard: 'app' | 'office' | 'desk' | 'office-then-app',
      action: string,
      headers: Record<string, string> = {},
    ) => {
      const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
      const response = await kernel.request(`/${guard}`, {
        method: 'POST',
        headers: { cookie, accept: 'application/json', 'user-agent': 'Test Browser', 'x-action': action, ...headers },
      });

      for (const header of response.headers.getSetCookie()) {
        const [pair, ...attributes] = header.split(';');
        const [name, value] = pair!.split('=') as [string, string];

        if (value === '' || attributes.some((attribute) => /max-age=0\b/i.test(attribute.trim()))) jar.delete(name);
        else jar.set(name, value);
      }

      return (await response.json()) as Record<string, any>;
    };
    const sessionKeyOf = async () =>
      sessionKey(
        await application.container
          .make(Encrypter)
          .decrypt(decodeURIComponent(jar.get('marmeon_session')!), 'cookie:marmeon_session'),
      );
    const stored = async () => JSON.parse((await store.read(await sessionKeyOf()))!.data) as Record<string, unknown>;
    const edit = async (change: (data: Record<string, unknown>) => void) => {
      const key = await sessionKeyOf();
      const read = (await store.read(key))!;
      const data = JSON.parse(read.data) as Record<string, unknown>;

      change(data);
      await store.write(key, JSON.stringify(data), { expectedVersion: read.version, lifetimeSeconds: 7200 });
    };

    return { send, jar, stored, edit };
  };

  return { application, container: application.container, browser, rows, db, connections, kernel };
}

const names = guardNames('office');

describe('a package guard next to the app guard, with the same id in both tables', () => {
  it('signs in to one guard only, and the other does not see it', async () => {
    const { browser } = await boot();
    const a = browser();

    await a.send('app', 'login');
    expect(await a.send('app', 'who')).toMatchObject({ id: 1 });
    expect(await a.send('office', 'who')).toMatchObject({ id: null });

    const b = browser();

    await b.send('office', 'login');
    expect(await b.send('office', 'who')).toMatchObject({ id: 1 });
    expect(await b.send('app', 'who'), 'the id 1 of office_users is nobody of the app').toMatchObject({ id: null });
  });

  it("refuses the app guard's keys copied under the package guard's names, with the app fingerprint and a row the package guard made", async () => {
    const { browser } = await boot();
    const row = browser();

    await row.send('office', 'login');
    const [officeRow] = (await row.send('office', 'sign-ins')).ids as string[];
    const a = browser();

    await a.send('app', 'login');
    await a.edit((data) => {
      for (const field of ['id', 'password', 'signedInAt'] as const) data[names.session[field]] = data[AUTH_SESSION_KEYS[field]];
      data[names.session.signIn] = officeRow;
    });
    expect(await a.send('office', 'who'), "under the office context the app fingerprint is nobody's").toMatchObject({ id: null });
    expect(Object.keys(await a.stored())).not.toContain(names.session.id);
  });

  it("counts the two guards' passwords apart: a locked office account does not lock the app, and the app's success frees nothing", async () => {
    const { browser } = await boot();

    for (let attempt = 0; attempt < 10; attempt++)
      expect((await browser().send('office', 'login', { 'x-password': 'wrong' })).ok).toBe(false);
    expect(
      (await browser().send('office', 'login')).ok,
      'the account is shut at its daily ceiling, the right password included',
    ).toBe(false);
    const a = browser();

    expect((await a.send('app', 'login')).ok, 'app account 1 signs in').toBe(true);
    expect((await browser().send('office', 'login')).ok, 'a success of the app does not free office account 1').toBe(false);
  });

  it("does not let a shut app account lock the office's account with the same id", async () => {
    const { browser } = await boot({ env: { AUTH_ACCOUNT_SIGN_INS_PER_DAY: '10', AUTH_LOGIN_ATTEMPTS_PER_MINUTE: '60' } });

    for (let attempt = 0; attempt < 10; attempt++)
      expect((await browser().send('app', 'login', { 'x-password': 'wrong' })).ok).toBe(false);
    expect((await browser().send('app', 'login')).ok, 'the app account is shut').toBe(false);
    expect((await browser().send('office', 'login')).ok, 'office account 1 signs in').toBe(true);
  });

  it("starts the office's count of password checks over with an office reset, and leaves the app's", async () => {
    const { container } = await boot();
    const limiter = container.make(RateLimiter);
    const appKey = 'password-check-day:account:1';
    const officeKey = names.limiterKey(appKey);

    for (let i = 0; i < 100; i++) {
      await limiter.hit(appKey, 86_400);
      await limiter.hit(officeKey, 86_400);
    }

    const broker = container.make(OfficeGuard.PasswordBroker);
    const created = await broker.createToken('ada@example.com');

    expect((await broker.reset('ada@example.com', created.ok ? created.value.token : '', 'new password')).ok).toBe(true);
    expect(await limiter.attempts(officeKey)).toBe(0);
    expect(await limiter.attempts(appKey)).toBe(100);
  });

  it("does not hold up the app's user with the checks of an own secret of the office's user with the same id", async () => {
    const { browser } = await boot();

    for (let session = 0; session < 20; session++) {
      const b = browser();

      expect(await b.send('office', 'login')).toEqual({ ok: true });
      for (let take = 0; take < 5; take++) expect(await b.send('office', 'take-secret')).toEqual({ held: null });
    }

    const a = browser();

    expect(await a.send('app', 'login')).toEqual({ ok: true });
    expect(await a.send('app', 'take-secret'), "the app's own secret is not held up").toEqual({ held: null });
    expect(await a.send('app', 'confirm'), "nor is the app's password check").toEqual({ ok: true });
    const held = browser();

    expect(await held.send('office', 'login')).toEqual({ ok: true });
    expect(await held.send('office', 'take-secret')).toMatchObject({ held: { kind: 'throttled', account: true } });
    expect(await held.send('office', 'confirm'), "the office's password check shares the account's day").toEqual({ ok: false });
  });

  it("clears the minute of the office's sign-in with the office's scope", async () => {
    const { browser } = await boot();
    const b = browser();

    await b.send('office', 'login');
    for (let attempt = 0; attempt < 5; attempt++)
      expect(await b.send('office', 'confirm', { 'x-password': 'wrong' })).toEqual({ ok: false });
    expect(await b.send('office', 'confirm'), 'the minute is used up').toEqual({ ok: false });
    expect(await b.send('office', 'clear-secret')).toEqual({ ok: true });
    expect(await b.send('office', 'confirm')).toEqual({ ok: true });
  });

  it("counts a read-only request of the office under the office's names", async () => {
    const { browser, container, kernel } = await boot();
    const b = browser();
    const limiter = container.make(RateLimiter);
    const appKey = 'own-secret-check-day:account:1';

    await b.send('office', 'login');
    await b.edit((data) => void delete data[names.session.throttleKey]); // a session from before the key existed
    const cookie = [...b.jar].map(([name, value]) => `${name}=${value}`).join('; ');
    const response = await kernel.request('/office-island', { headers: { cookie, ...ISLAND } });

    expect(response.status).toBe(200);
    expect(await limiter.attempts(appKey)).toBe(0);
    expect(await limiter.attempts(names.limiterKey(appKey))).toBe(1);
  });

  it("keeps a reset link of the app apart from the package guard's: the app's link sets no password of the office", async () => {
    const { container } = await boot();
    const appBroker = container.make(PasswordBroker);
    const officeBroker = container.make(OfficeGuard.PasswordBroker);
    const created = await appBroker.createToken('ada@example.com');

    expect(created.ok).toBe(true);
    const token = created.ok ? created.value.token : '';
    const hashBefore = office.rows.get(1)!.hash;
    const reset = await officeBroker.reset('ada@example.com', token, 'new password');

    expect(reset.ok).toBe(false);
    expect(office.rows.get(1)!.hash).toBe(hashBefore);
    // the token still stands for the app
    expect((await appBroker.reset('ada@example.com', token, 'new password')).ok).toBe(true);
  });

  it("ends only its own sessions: the app's user 1 keeps the session, the sign-in row and the remember-me token", async () => {
    const { browser, container, rows } = await boot({ sessions: 'database' });
    const heard: string[] = [];

    container.make(SessionEndings).listenAccounts((scope) => void heard.push(scope));
    const a = browser();

    await a.send('app', 'login', { 'x-remember': 'yes' });
    const b = browser();

    await b.send('office', 'login', { 'x-remember': 'yes' });
    const sessionRows = async () =>
      (await container.make(Connections).get<any>().selectFrom('sessions').select('user_id').execute())
        .map((row: { user_id: unknown }) => String(row.user_id))
        .sort();
    const before = await sessionRows();

    expect(before, "the app's session is filed under user 1; the office's names nobody in this table").toContain('1');

    expect(await browser(b.jar).send('office', 'end')).toEqual({ ok: true });
    expect(await sessionRows(), "the sessions table is the app's: nothing of it is deleted").toEqual(before);
    expect(await a.send('app', 'who')).toMatchObject({ id: 1 });
    expect(await rows('sign_ins')).toHaveLength(1);
    expect(a.jar.has('marmeon_remember')).toBe(true);
    expect(await rows('office_sign_ins'), "the package guard's own rows are gone").toHaveLength(0);
    expect(heard).toEqual([accountScope(1, 'office')]);
    expect(heard).not.toContain(accountScope(1));
    expect(await b.send('office', 'who')).toMatchObject({ id: null });
  });

  it("shuts the live streams of its own account only: the sessions ending announces the guard's scope", async () => {
    const { container } = await boot();
    const endings = container.make(SessionEndings);
    const heard: string[] = [];

    endings.listenAccounts((scope) => void heard.push(scope));
    await container.make(OfficeAccounts).end(1);
    expect(heard).toEqual([accountScope(1, 'office')]);
  });

  it("leaves the API tokens of the app's user 1 when the office user 1 gets a new password", async () => {
    const { browser, container } = await boot({ env: { AUTH_REVOKE_TOKENS_ON_PASSWORD_CHANGE: 'true' } });
    const tokens = container.make(AccessTokenStore);

    await tokens.create(1, 'cli', { abilities: ['*'], expiresIn: null });
    const b = browser();

    await b.send('office', 'login');
    await b.send('office', 'confirm');
    expect(await b.send('office', 'password')).toEqual({ ok: true });
    expect(await container.make(Connections).get<any>().selectFrom('personal_access_tokens').selectAll().execute()).toHaveLength(
      1,
    );
    expect(await tokens.revokeAll(1), "the app's token is still there to revoke").toBe(1);
  });

  it("signs the app out with the office's sign-out and the office out with the app's, the remember-me cookies staying each its own", async () => {
    const { browser } = await boot();
    const b = browser();

    await b.send('app', 'login');
    await b.send('office', 'login', { 'x-remember': 'yes' });
    expect(b.jar.has('marmeon_remember.office')).toBe(true);
    expect(b.jar.has('marmeon_remember')).toBe(false);
    await b.send('app', 'logout');
    expect(await b.send('app', 'who')).toMatchObject({ id: null });
    expect(await b.send('office', 'who'), 'the remember-me cookie of the office signs it in again').toMatchObject({
      id: 1,
      viaRemember: true,
    });
    await b.send('office', 'logout');
    expect(await b.send('app', 'who')).toMatchObject({ id: null });
    expect(b.jar.has('marmeon_remember.office')).toBe(false);
  });

  it("keeps the app's sign-in rows still to end over the office's sign-out, and only the app ends them", async () => {
    const { browser, rows } = await boot();
    const b = browser();

    await b.send('app', 'login', { 'x-remember': 'yes' });
    await b.send('office', 'login');
    const row = (await rows('sign_ins'))[0]!.id;

    // As a sign-out of the app whose sign-in store refused to delete the row leaves it.
    await b.edit((data) => void (data[PENDING_ENDS_KEY] = [{ guard: 'web', userId: 1, id: row }]));
    await b.send('office', 'logout');
    expect((await b.stored())[PENDING_ENDS_KEY], "the office's sign-out empties the session, not the app's rows to end").toEqual([
      { guard: 'web', userId: 1, id: row },
    ]);
    expect(await rows('sign_ins'), 'the office does not touch them').toHaveLength(1);
    await b.send('app', 'who');
    expect(await rows('sign_ins')).toHaveLength(0);
    expect((await b.stored())[PENDING_ENDS_KEY]).toBeUndefined();
  });

  it("leaves an entry of the office to the office: the app's lookup does not end a row the entry names", async () => {
    const { browser, rows } = await boot();
    const other = browser();

    await other.send('app', 'login');
    const row = (await rows('sign_ins'))[0]!.id;
    const b = browser();

    await b.send('app', 'login');
    const entry = { guard: 'office', userId: 1, id: row };

    await b.edit((data) => void (data[PENDING_ENDS_KEY] = [entry]));
    expect(await b.send('app', 'who')).toMatchObject({ id: 1 });
    expect(await rows('sign_ins'), "the app's row of the other browser stays").toHaveLength(2);
    expect((await b.stored())[PENDING_ENDS_KEY]).toEqual([entry]);
    expect(await other.send('app', 'who')).toMatchObject({ id: 1 });
  });

  it.each([
    [
      'entries of the wrong shape',
      (row: string) => [null, 'x', [], { guard: 'web', userId: {}, id: row }, { guard: 'web', userId: 1, id: row }],
    ],
    ['a value that is no list', () => ({ guard: 'web', userId: 1 })],
  ])('reads only well-formed rows to end, and a lookup with %s answers', async (_, value) => {
    const { browser, rows } = await boot();
    const other = browser();

    await other.send('app', 'login');
    const row = (await rows('sign_ins'))[0]!.id;
    const b = browser();
    const stored = value(row);

    await b.send('app', 'login');
    await b.edit((data) => void (data[PENDING_ENDS_KEY] = stored));
    expect(await b.send('app', 'who')).toMatchObject({ id: 1 });
    expect(await rows('sign_ins'), 'only a well-formed entry ends a row').toHaveLength(Array.isArray(stored) ? 1 : 2);
  });

  /** The rows of 8 sign-ins of the app in other browsers, noted as a browser's rows to end: the store still has them. */
  const eightRows = async (booted: Awaited<ReturnType<typeof boot>>) => {
    for (let i = 0; i < 8; i++) await booted.browser().send('app', 'login');

    return (await booted.rows('sign_ins')).map((row) => ({ guard: 'web', userId: 1, id: row.id }));
  };

  it('pushes no row to end out for a delete that then succeeds', async () => {
    const booted = await boot();
    const { browser, rows, container } = booted;
    const old = await eightRows(booted);
    const failing = new Set(old.map((end) => end.id));
    const b = browser();

    await b.send('app', 'login');
    await b.edit((data) => void (data[PENDING_ENDS_KEY] = old));
    container.instance(
      SignInStore,
      new (class extends DelegatingSignIns {
        override async end(userId: number, id: string): Promise<boolean> {
          if (failing.has(id)) throw new Error('these rows still fail');

          return super.end(userId as never, id);
        }
      })(container.make(SignInStore)),
    );
    expect(await b.send('app', 'logout')).toEqual({ ok: true });
    expect(await rows('sign_ins'), "b's row is gone, the 8 others stay").toHaveLength(8);
    expect((await b.stored())[PENDING_ENDS_KEY]).toEqual(old);
  });

  it('keeps at most 8 rows to end per guard, the newest, while the store refuses them', async () => {
    const booted = await boot();
    const { browser, rows, container } = booted;
    const old = await eightRows(booted);
    const b = browser();

    await b.send('app', 'login');
    const row = (await rows('sign_ins')).find((found) => !old.some((end) => end.id === found.id))!.id;
    const office = { guard: 'office', userId: 1, id: 'y'.repeat(22) };

    await b.edit((data) => void (data[PENDING_ENDS_KEY] = [office, ...old]));
    container.instance(
      SignInStore,
      new (class extends DelegatingSignIns {
        override async end(): Promise<boolean> {
          throw new Error('sign-in store down');
        }
      })(container.make(SignInStore)),
    );
    expect(await b.send('app', 'logout')).toEqual({ ok: true }); // a row that cannot be ended is logged, the sign-out stands
    expect((await b.stored())[PENDING_ENDS_KEY]).toEqual([office, ...old.slice(1), { guard: 'web', userId: 1, id: row }]);
  });

  it("ends the office's sign-in of the same request when the app signs out after it, its remember-me token included", async () => {
    const { browser, rows, db } = await boot();
    const b = browser();

    await b.send('app', 'login'); // a stored session
    expect(await b.send('office-then-app', 'logout')).toEqual({ ok: true });
    expect(await rows('office_sign_ins')).toHaveLength(0);
    expect(await db.selectFrom('office_sign_ins').select('id').where('remember_selector', 'is not', null).execute()).toHaveLength(
      0,
    );
    expect(await rows('sign_ins')).toHaveLength(0);
    expect(b.jar.has('marmeon_remember.office'), 'the cookie reached the browser').toBe(true);
    expect(await b.send('office', 'who')).toMatchObject({ id: null });
  });

  it("keeps the office's sign-in of the same request when the app signs in after it", async () => {
    const { browser, rows } = await boot();
    const b = browser();

    await b.send('app', 'login'); // a stored session
    expect(await b.send('office-then-app', 'login')).toEqual({ ok: true });
    expect(await rows('office_sign_ins')).toHaveLength(1);
    expect(await rows('sign_ins'), 'the new app sign-in replaced the stored one').toHaveLength(1);
    expect(await b.send('office', 'who')).toMatchObject({ id: 1 });
    expect(await b.send('app', 'who')).toMatchObject({ id: 1 });
  });

  it('keeps the password confirmation of each guard apart', async () => {
    const { browser } = await boot();
    const b = browser();

    await b.send('app', 'login');
    await b.send('office', 'login');
    expect(await b.send('app', 'confirmed'), 'a password sign-in confirms').toEqual({ confirmed: true });
    expect(await b.send('office', 'confirmed')).toEqual({ confirmed: true });
    await b.edit((data) => void delete data[AUTH_SESSION_KEYS.confirmedAt]);
    expect(await b.send('app', 'confirmed'), "the app's confirmation is gone").toEqual({ confirmed: false });
    expect(await b.send('office', 'confirmed'), "the office's stands: it never read the app's key").toEqual({ confirmed: true });
    await b.edit((data) => void delete data[names.session.confirmedAt]);
    await b.send('app', 'confirm');
    expect(await b.send('app', 'confirmed')).toEqual({ confirmed: true });
    expect(await b.send('office', 'confirmed'), "the app's confirmation opens no office route").toEqual({ confirmed: false });
    await b.send('office', 'confirm');
    expect(await b.send('office', 'confirmed')).toEqual({ confirmed: true });
  });

  it("lists the sign-ins of its own table, and a row id of the app's is missing", async () => {
    const { browser } = await boot();
    const a = browser();

    await a.send('app', 'login');
    const [appRow] = (await a.send('app', 'sign-ins')).ids as string[];
    const b = browser();

    await b.send('office', 'login');
    const listed = (await b.send('office', 'sign-ins')).ids as string[];

    expect(listed).toHaveLength(1);
    expect(listed).not.toContain(appRow);
    expect(await b.send('office', 'end-sign-in', { 'x-id': appRow! })).toEqual({ error: 'missing' });
    expect(await a.send('app', 'who')).toMatchObject({ id: 1 });
  });

  it("raises no event of the app's classes: a listener of the app hears the app's sign-in only", async () => {
    const { browser } = await boot();

    await browser().send('office', 'login');
    expect(Who.signedIn).toEqual([]);
    await browser().send('app', 'login');
    expect(Who.signedIn).toEqual(['1:App Ada']);
  });

  it("hands a controller the package guard's Auth by the alias and constant of the same name", async () => {
    const { browser, container } = await boot();
    const b = browser();

    await b.send('office', 'login');
    expect(await b.send('office', 'who')).toMatchObject({ id: 1 });
    expect(container.has(OfficeAuth)).toBe(true);
    expect(container.has(Auth)).toBe(true);
    expect(OfficeAuth).not.toBe(Auth);
  });
});

describe('registering a guard', () => {
  it('boots in either order of the providers, and answers each guard its own users', async () => {
    for (const officeFirst of [true, false]) {
      const { browser } = await boot({ officeFirst });
      const b = browser();

      await b.send('office', 'login');
      expect(await b.send('office', 'who')).toMatchObject({ id: 1 });
      expect(await b.send('app', 'who')).toMatchObject({ id: null });
    }
  });

  it("remembers the guard's remember-me cookie as a key for the log, with the __Host- form over HTTPS", async () => {
    const plain = await boot();

    expect(plain.container.make(Redactor).isAddedKey('marmeon_remember.office')).toBe(true);
    const secure = await boot({ env: { SESSION_SECURE_COOKIE: 'true' } });

    expect(secure.container.make(Redactor).isAddedKey('__Host-marmeon_remember.office')).toBe(true);
  });

  it('has no endEveryone() for a guard: the type leaves it out and a cast finds it throwing, before any live stream is told', async () => {
    const { container } = await boot();
    const heard: string[] = [];

    container.make(SessionEndings).listenAccounts((scope) => void heard.push(scope));
    const accounts = container.make(OfficeAccounts) as unknown as AccountSessions;

    await expect(accounts.endEveryone({ accessTokens: false })).rejects.toThrow(/not available to the guard 'office'/);
    expect(heard).toEqual([]);
    // @ts-expect-error the guard's service does not have it
    void container.make(OfficeAccounts).endEveryone;
  });

  it('refuses a name, a prefix or a user class that is not valid, with error A8', () => {
    const users = OfficeUsers;

    for (const name of [
      '',
      'Office',
      'web',
      'api',
      'app',
      'auth',
      'marmeon',
      'a'.repeat(33),
      'office_x',
      '-office',
      'office-',
      'office--x',
      1 as never,
    ]) {
      expect(() => defineGuard(name, { users, tablePrefix: 'x_' }), String(name)).toThrow(/\[marmeon:A8\]/);
    }

    for (const tablePrefix of ['', 'office', '_', 'Office_', 'a'.repeat(32) + '_', 'office-', 7 as never]) {
      expect(() => defineGuard('office', { users, tablePrefix }), String(tablePrefix)).toThrow(/\[marmeon:A8\]/);
    }

    for (const bad of [undefined, null, {}, new OfficeUsers(), () => new OfficeUsers(), 'OfficeUsers'] as never[]) {
      expect(() => defineGuard('office', { users: bad, tablePrefix: 'office_' })).toThrow(/\[marmeon:A8\]/);
    }

    expect(() => defineGuard('office', { users, tablePrefix: 'office_', settings: { rememberDay: 3 } as never })).toThrow(
      /\[marmeon:A8\].*settings\.rememberDay/,
    );
    expect(() => defineGuard('office', { users, tablePrefix: 'office_', settings: { constructor: 3 } as never })).toThrow(
      /\[marmeon:A8\].*settings\.constructor/,
    );
    expect(() => defineGuard('office', { users, tablePrefix: 'office_', settings: { rememberDays: 31 } })).toThrow(
      /\[marmeon:A8\].*rememberDays/,
    );
    expect(() => defineGuard('office', { users, tablePrefix: 'office_', settings: { loginAttemptsPerMinute: 1.5 } })).toThrow(
      /\[marmeon:A8\]/,
    );
  });

  it('refuses a second guard of the same name or the same prefix when it is registered, and takes the same guard twice', () => {
    const first = defineGuard('first', { users: OfficeUsers, tablePrefix: 'first_' });
    const sameName = defineGuard('first', { users: OfficeUsers, tablePrefix: 'other_' });
    const samePrefix = defineGuard('second', { users: OfficeUsers, tablePrefix: 'first_' });
    const container = new Container();

    first.register(container);
    first.register(container);
    expect(() => sameName.register(container)).toThrow(/\[marmeon:A8\].*'first'/);
    expect(() => samePrefix.register(container)).toThrow(/\[marmeon:A8\].*prefix 'first_'/);
  });

  it("refuses a setting that a function gives outside its limits at boot, and the app's own settings stand for a guard that gives none", async () => {
    const Bad = defineGuard('badsettings', { users: OfficeUsers, tablePrefix: 'bad_', settings: () => ({ sessionMaxHours: 0 }) });

    class BadProvider implements ServiceProvider {
      register(container: Container): void {
        Bad.register(container);
      }
    }
    await expect(
      createApplication(
        {
          root: import.meta.dirname,
          discover: false,
          providers: [
            EncryptionServiceProvider,
            HttpServiceProvider,
            ServerServiceProvider,
            SessionServiceProvider,
            DatabaseServiceProvider,
            CacheServiceProvider,
            AuthServiceProvider,
            BadProvider,
          ],
        },
        {
          env: {
            NODE_ENV: 'test',
            APP_KEY: generateKey(),
            SESSION_DRIVER: 'memory',
            LOG_LEVEL: 'silent',
            CACHE_DRIVER: 'memory',
            DB_DATABASE: ':memory:',
          },
        },
      ),
    ).rejects.toThrow(/\[marmeon:A8\].*sessionMaxHours/);
  });

  it('makes /up/ready red while a table of the guard lacks a column, and green with the migrations', async () => {
    const problems = async (container: Container) => {
      const report = await container.make(HealthChecks).run(container);

      return report.checks.flatMap((check) => (check.error instanceof Error ? [check.error.message] : [])).join('\n');
    };
    const complete = await boot();

    expect(await problems(complete.container)).toBe('');

    const { container, connections } = await boot({ officeTables: false });

    expect(await problems(container)).toMatch(/office_password_reset_tokens is missing; office_sign_ins is missing/);
    await runMigration(connections, {
      up: (schema) => {
        schema.create('office_sign_ins', (table) => {
          table.string('id', 22).primary();
          table.bigInteger('user_id');
        });
      },
    } as Migration);
    const lacking = await problems(container);

    expect(lacking).toContain('office_sign_ins');
    expect(lacking).toContain('remember_fingerprint');
  });

  it('asks for a rate limiter when only a package guard is registered, and for none in an app without one', async () => {
    const env = {
      NODE_ENV: 'test',
      APP_KEY: generateKey(),
      SESSION_DRIVER: 'memory',
      LOG_LEVEL: 'silent',
      DB_DATABASE: ':memory:',
    };
    const without = (providers: unknown[]) =>
      createApplication(
        {
          root: import.meta.dirname,
          discover: false,
          providers: [
            EncryptionServiceProvider,
            HttpServiceProvider,
            ServerServiceProvider,
            SessionServiceProvider,
            DatabaseServiceProvider,
            ...providers,
          ] as never,
        },
        { env },
      );

    await expect(without([OfficeProvider, AuthServiceProvider])).rejects.toThrow(
      "[marmeon:A7] Signing in needs @marmeon/cache in the app: marmeon add cache (or add CacheServiceProvider to the app's providers).",
    );
    await expect(without([AuthServiceProvider])).resolves.toBeDefined();
    const container = (await without([CacheServiceProvider, OfficeProvider, AuthServiceProvider])).container;

    expect(container.has(RateLimiter)).toBe(true);
  });

  it("keeps the app guard's bindings: the app's stores are not the package guard's", async () => {
    const { container, rows } = await boot();
    const a = container.make(SignInStore);

    await a.create({ userId: 1, userAgent: undefined });
    expect(await rows('sign_ins')).toHaveLength(1);
    expect(await rows('office_sign_ins')).toHaveLength(0);
  });
});

/** Listens to the app's class and the guard's for every event a guard raises, and returns what each heard, as `app Name` or `office Name`. */
function listenToBoth(container: Container): string[] {
  const registry = container.make(EventRegistry);
  const heard: string[] = [];

  for (const [name, own] of Object.entries(OfficeGuard.events)) {
    registry.listen((appEvents as unknown as Record<string, never>)[name]!, (() => void heard.push(`app ${name}`)) as never);
    registry.listen(own as never, (() => void heard.push(`office ${name}`)) as never);
  }

  return heard;
}

describe('the events of a package guard, from every place its services raise them', () => {
  it("SignedOut: signing out reaches the guard's listener only", async () => {
    const { browser, container } = await boot();
    const b = browser();

    await b.send('office', 'login');
    const heard = listenToBoth(container);

    expect(await b.send('office', 'logout')).toEqual({ ok: true });
    expect(heard).toEqual(['office SignedOut']);
  });

  it("SignInFailed and SignInLockedOut: a shut account tells the guard's listeners only", async () => {
    const { browser, container } = await boot();
    const heard = listenToBoth(container);

    for (let attempt = 0; attempt < 10; attempt++)
      expect((await browser().send('office', 'login', { 'x-password': 'wrong' })).ok).toBe(false);
    expect(heard).toEqual(Array.from({ length: 10 }, () => 'office SignInFailed'));
    heard.length = 0;
    expect((await browser().send('office', 'login')).ok).toBe(false);
    expect(heard).toEqual(['office SignInLockedOut']);
  });

  it("SignInLockedOut for one client: the attempt past a guard's limit a minute tells that guard's listeners only", async () => {
    const { browser, container } = await boot({ desk: true });
    const registry = container.make(EventRegistry);
    const heard: string[] = [];

    registry.listen(appEvents.SignInLockedOut, () => void heard.push('app SignInLockedOut'));
    registry.listen(DeskGuard.events.SignInLockedOut, () => void heard.push('desk SignInLockedOut'));
    registry.listen(OfficeGuard.events.SignInLockedOut, () => void heard.push('office SignInLockedOut'));
    const b = browser();

    for (let attempt = 0; attempt < 2; attempt++) await b.send('desk', 'login', { 'x-password': 'wrong' });
    expect(heard).toEqual([]);
    expect((await b.send('desk', 'login', { 'x-password': 'wrong' })).ok).toBe(false);
    expect(heard).toEqual(['desk SignInLockedOut']);
  });

  it("SignInFailed for an identifier nobody has, and for an account without a password: the guard's listeners only", async () => {
    const { browser, container } = await boot();
    const heard = listenToBoth(container);

    expect((await browser().send('office', 'login', { 'x-email': 'nobody@example.com' })).ok).toBe(false);
    expect(heard).toEqual(['office SignInFailed']);
    heard.length = 0;
    office.rows.get(1)!.hash = null;
    expect((await browser().send('office', 'login')).ok).toBe(false);
    expect(heard).toEqual(['office SignInFailed']);
  });

  it("PasswordChanged: a new password reaches the guard's listener only", async () => {
    const { browser, container } = await boot();
    const b = browser();

    await b.send('office', 'login');
    await b.send('office', 'confirm');
    const heard = listenToBoth(container);

    expect(await b.send('office', 'password')).toEqual({ ok: true });
    expect(heard).toEqual(['office PasswordChanged']);
  });

  it("PasswordReset: a reset by a link reaches the guard's listener only", async () => {
    const { container } = await boot();
    const broker = container.make(OfficeGuard.PasswordBroker);
    const created = await broker.createToken('ada@example.com');
    const heard = listenToBoth(container);

    expect((await broker.reset('ada@example.com', created.ok ? created.value.token : '', 'new password')).ok).toBe(true);
    expect(heard).toEqual(['office PasswordReset']);
  });

  it("RememberTokenReused: a copied remember-me cookie tells the guard's listener only", async () => {
    const { browser, container, kernel } = await boot();
    const owner = browser();

    await owner.send('office', 'login', { 'x-remember': 'yes' });
    const copied = owner.jar.get('marmeon_remember.office')!;

    expect(copied).toBeDefined();
    expect(await browser(new Map([['marmeon_remember.office', copied]])).send('office', 'who')).toMatchObject({ id: 1 });
    const heard = listenToBoth(container);

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 });
    try {
      await kernel.request('/office', {
        method: 'POST',
        headers: { cookie: `marmeon_remember.office=${copied}`, accept: 'application/json', 'x-action': 'who' },
      });
    } finally {
      vi.useRealTimers();
    }

    expect(heard).toEqual(['office RememberTokenReused']);
  });

  it("PasswordChanged with a listener that throws: the other tabs' streams are told all the same, for the app and for a guard", async () => {
    for (const who of ['app', 'office'] as const) {
      const { browser, container } = await boot();
      const scopes: string[] = [];

      container.make(SessionEndings).listenAccounts((scope) => void scopes.push(scope));
      const registry = container.make(EventRegistry);

      registry.listen(appEvents.PasswordChanged, () => {
        throw new Error('listener failed');
      });
      registry.listen(
        OfficeGuard.events.PasswordChanged as never,
        (() => {
          throw new Error('listener failed');
        }) as never,
      );
      const b = browser();

      await b.send(who, 'login');
      await b.send(who, 'confirm');
      const response = await b.send(who, 'password').catch((error: unknown) => ({ failed: String(error) }));

      expect(JSON.stringify(response), who).not.toContain('"ok":true');
      expect(scopes, who).toEqual([who === 'app' ? accountScope(1) : accountScope(1, 'office')]);
    }
  });
});
