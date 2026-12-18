import { Container, createApplication, defineModule, err, listen, type ServiceProvider } from '@marmeon/core';
import { CacheServiceProvider } from '@marmeon/cache';
import { Connections, DatabaseServiceProvider, Migrator } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider, type HttpContext } from '@marmeon/http';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { CsrfProtection, SessionServiceProvider } from '@marmeon/session';
import { afterAll, describe, expect, it } from 'vitest';
import { COMPLETE_PENDING, READ_PENDING, SIGN_IN_VERIFIED } from './auth.ts';
import { defineGuard, type GuardAuth } from './define-guard.ts';
import {
  Auth,
  AuthServiceProvider,
  Hasher,
  PasswordBroker,
  SignInFailed,
  TwoFactorState,
  UserProvider,
  type AuthUser,
} from './index.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import { twoFactorState } from './test-helpers/stores.ts';
import { MemoryUsers } from './test-helpers/users.ts';
import { tempDir, workspaceTempDir } from '../../../scripts/test/temp-dir.js';

/**
 * An account is bound to its session key. Two accounts that got the same id one after the other (an app that chooses its ids, a
 * seeder with explicit ids) must not share a binding: whatever the first one left behind — a session in a store the deletion cannot
 * reach, a remember-me row without a foreign key — opens nothing of the second.
 */

const OLD = { id: 7, name: 'Old', email: 'old@example.com' };
const NEW = { id: 7, name: 'New', email: 'new@example.com' };

/** Accounts of the app guard, with the faults the tests need switched on one by one. */
class AppUsers extends MemoryUsers<AuthUser> {
  /** What `updateSessionKey(…, null)` does: write (the contract), claim to write and not, or lose to a key somebody else wrote first. */
  firstKey: 'writes' | 'forgets' | 'loses' = 'writes';

  /** Runs once before the next `findById()` reads its row: another request landing in the middle of a slow sign-in. */
  beforeRead: (() => void) | undefined;

  override async findById(id: number) {
    const hook = this.beforeRead;

    this.beforeRead = undefined;
    hook?.();
    const found = await super.findById(id);

    return this.#shaped(found, this.omitHash);
  }

  /** Runs once before the next first key write: another request landing between the read of the account and the write. */
  beforeKeyWrite: (() => void) | undefined;

  override async updateSessionKey(id: number, key: string, expected: string | null | undefined): Promise<boolean> {
    if (expected === null) {
      const hook = this.beforeKeyWrite;

      this.beforeKeyWrite = undefined;
      hook?.();
    }

    if (expected === null && this.firstKey === 'forgets') return true;
    if (expected === null && this.firstKey === 'loses') {
      this.firstKey = 'writes';
      this.rows.get(id)!.key = 'x'.repeat(43);

      return false;
    }

    const wrote = await super.updateSessionKey(id, key, expected);

    if (expected === null && wrote) {
      const hook = this.afterKeyWrite;

      this.afterKeyWrite = undefined;
      hook?.();
    }

    return wrote;
  }

  /** Runs once right after the next first key write, before `findById()` reads it back. */
  afterKeyWrite: (() => void) | undefined;

  /** A provider whose `findById()` leaves the password hash out. */
  omitHash = false;

  /** A provider that answers `undefined` for an account without a key, not `null`. */
  undefinedForNoKey = false;

  override async findForSignIn(identifier: string) {
    return this.#shaped(await super.findForSignIn(identifier), false);
  }

  #shaped<C extends { passwordHash: unknown; sessionKey: unknown }>(found: C | undefined, withoutHash: boolean) {
    if (found === undefined) return found;
    const shaped = { ...found, passwordHash: withoutHash ? null : found.passwordHash };

    return this.undefinedForNoKey && shaped.sessionKey === null ? { ...shaped, sessionKey: undefined as never } : shaped;
  }
}

const app = new AppUsers();
const office = new MemoryUsers<AuthUser>();

/** The repository of the package guard: the container builds it per use, so it hands out the one set of rows the test fills. */
class OfficeUsers extends MemoryUsers<AuthUser> {
  constructor() {
    super();

    return office;
  }
}

const OfficeGuard = defineGuard('office', { users: OfficeUsers, tablePrefix: 'office_' });

class OfficeProvider implements ServiceProvider {
  register(container: Container): void {
    OfficeGuard.register(container);
  }
}

class Failures {
  static seen: string[] = [];
  handle(event: SignInFailed) {
    Failures.seen.push(event.identifier);
  }
}

/** One action of a guard's `Auth`, named by the request. */
async function act(auth: GuardAuth<AuthUser>, ctx: HttpContext): Promise<Record<string, unknown>> {
  const header = (name: string) => ctx.request.headers.get(name) ?? undefined;

  try {
    switch (header('x-action')) {
      case 'login': {
        const result = await auth.attempt(header('x-email')!, header('x-password')!, {
          remember: header('x-remember') === 'yes',
        });

        return result.ok ? { ok: true } : { ok: false, kind: result.error.kind };
      }

      case 'as':
        return { result: await (auth as unknown as Auth).signIn(OLD) };
      case 'who': {
        const user = await auth.user();

        return { check: await auth.check(), id: user?.id ?? null, email: user?.email ?? null };
      }

      case 'pending': {
        const view = await (auth as unknown as Auth)[READ_PENDING]();

        return { pending: view === undefined ? null : view === 'expired' ? 'expired' : 'waiting' };
      }

      case 'complete': {
        const done = await (auth as unknown as Auth)[COMPLETE_PENDING](7);

        return done.ok ? { ok: true } : { ok: false, kind: done.error.kind };
      }

      case 'passkey': {
        const read = await app.findById(7);
        const done = await (auth as unknown as Auth)[SIGN_IN_VERIFIED](7, {}, read);

        return done.ok ? { ok: true } : { ok: false, kind: done.error.kind };
      }

      default:
        return { error: 'unknown' };
    }
  } catch (error) {
    return { error: (error as Error).message };
  }
}

class AppController extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  handle(ctx: HttpContext) {
    return act(this.#auth as never, ctx);
  }
}

// The alias and the constant of the same name: the injection reads the type's name and finds the guard's token.
type OfficeAuth = GuardAuth<AuthUser>;
const OfficeAuth = OfficeGuard.Auth;

class OfficeController extends Controller {
  readonly #auth: OfficeAuth;
  constructor(auth: OfficeAuth) {
    super();
    this.#auth = auth;
  }

  handle(ctx: HttpContext) {
    return act(this.#auth, ctx);
  }
}

const routes = openRoutes((Route) => {
  Route.post('/app', AppController);
  Route.post('/office', OfficeController);
});

const cleanups: (() => Promise<void>)[] = [];

afterAll(async () => {
  for (const cleanup of cleanups) await cleanup();
});

type Guard = 'app' | 'office';

async function boot(driver: 'memory' | 'file', options: { factor?: boolean } = {}) {
  app.rows.clear();
  app.firstKey = 'writes';
  app.beforeRead = undefined;
  app.beforeKeyWrite = undefined;
  app.afterKeyWrite = undefined;
  app.omitHash = false;
  app.undefinedForNoKey = false;
  office.rows.clear();
  Failures.seen = [];
  const application = await createApplication(
    {
      root: workspaceTempDir('marmeon-reused-id-'),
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
          name: 'reused-id-test',
          routes,
          migrations: new URL('./__fixtures__/migrations/', import.meta.url),
          listeners: [listen(SignInFailed, Failures)],
        }),
        defineModule({ name: 'reused-id-office', migrations: new URL('./__fixtures__/office-migrations/', import.meta.url) }),
      ],
    },
    {
      env: {
        NODE_ENV: 'test',
        APP_KEY: generateKey(),
        SESSION_DRIVER: driver,
        ...(driver === 'file' ? { SESSION_FILES: tempDir('marmeon-reused-id-sessions-') } : {}),
        SESSION_LOTTERY: '0/1',
        LOG_LEVEL: 'silent',
        CACHE_DRIVER: 'memory',
        DB_DATABASE: ':memory:',
        HASH_ARGON_MEMORY_KB: '1024',
        HASH_ARGON_TIME: '1',
      },
      override: (container: Container) => {
        container.make(CsrfProtection).disable();
        container.instance(UserProvider, app as unknown as UserProvider);
        if (options.factor) container.instance(TwoFactorState, twoFactorState({ factors: async () => ['totp'] }));
      },
    },
  );

  cleanups.push(async () => void (await application.shutdown?.()));
  await application.container.make(Migrator).migrate();
  const hasher = application.container.make(Hasher);
  const kernel = createHttpKernel(application);
  const db = application.container.make(Connections).get<any>();
  const signInRows = async (table: string) => (await db.selectFrom(table).selectAll().execute()).length as number;

  const browser = (jar: Map<string, string> = new Map()) => {
    const send = async (guard: Guard, action: string, headers: Record<string, string> = {}) => {
      const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
      const response = await kernel.request(`/${guard}`, {
        method: 'POST',
        headers: { cookie, accept: 'application/json', 'user-agent': 'Test Browser', 'x-action': action, ...headers },
      });
      const setCookies = response.headers.getSetCookie();

      for (const header of setCookies) {
        const [pair, ...attributes] = header.split(';');
        const [name, value] = pair!.split('=') as [string, string];

        if (value === '' || attributes.some((attribute) => /max-age=0\b/i.test(attribute.trim()))) jar.delete(name);
        else jar.set(name, value);
      }

      return { status: response.status, body: (await response.json()) as Record<string, unknown>, setCookies };
    };

    return { send, jar };
  };

  const broker = (guard: Guard) =>
    application.container.make(guard === 'app' ? PasswordBroker : (OfficeGuard.PasswordBroker as never)) as PasswordBroker;

  return { hasher, browser, signInRows, broker };
}

const GUEST = { check: false, id: null, email: null };
const NEW_SIGNED_IN = { check: true, id: 7, email: 'new@example.com' };
const login = (email: string, password: string, extra: Record<string, string> = {}) => ({
  'x-email': email,
  'x-password': password,
  ...extra,
});

/** The users of a guard, and the table its sign-ins live in (no foreign key: the row of a deleted account stays). */
function usersOf(guard: Guard) {
  return guard === 'app'
    ? { users: app as MemoryUsers<AuthUser>, table: 'sign_ins' }
    : { users: office, table: 'office_sign_ins' };
}

describe.each(['memory', 'file'] as const)('an id that a deleted account had, with SESSION_DRIVER=%s', (driver) => {
  describe.each(['app', 'office'] as const)('the %s guard', (guard) => {
    const { users, table } = usersOf(guard);

    /** Account 7 without a session key signs in (cookies kept in `old`), is deleted without `forget()`, and another account takes the id. */
    async function reuse(options: { remember?: boolean; newKey?: string | null; oldKey?: string | null } = {}) {
      const booted = await boot(driver);
      const oldHash = await booted.hasher.make('old password');
      const newHash = await booted.hasher.make('new password');

      users.add(OLD, oldHash, options.oldKey ?? null);
      const old = booted.browser();

      await old.send(guard, 'login', login(OLD.email, 'old password', options.remember ? { 'x-remember': 'yes' } : {}));
      expect((await old.send(guard, 'who')).body, 'the old account signed in').toEqual({ check: true, id: 7, email: OLD.email });
      users.rows.delete(7);
      // The danger needs the row the deletion left behind.
      expect(await booted.signInRows(table), 'the sign-in row of the deleted account stays').toBe(1);
      users.add(NEW, newHash, options.newKey ?? null);

      return { ...booted, old };
    }

    it('does not open the new account with a session of the deleted account with the same id', async () => {
      const { browser, old } = await reuse();

      const refused = await old.send(guard, 'who');

      expect(refused.status).toBe(200);
      expect(refused.body, 'the old session').toEqual(GUEST);
      const fresh = browser();

      await fresh.send(guard, 'login', login(NEW.email, 'new password'));
      expect((await fresh.send(guard, 'who')).body, 'the new account signs in with its own password').toEqual(NEW_SIGNED_IN);
    });

    it('does not open it after the new account signed in itself either', async () => {
      const { browser, old } = await reuse();
      const fresh = browser();

      await fresh.send(guard, 'login', login(NEW.email, 'new password'));
      expect((await fresh.send(guard, 'who')).body).toEqual(NEW_SIGNED_IN);
      const refused = await old.send(guard, 'who');

      expect(refused.status).toBe(200);
      expect(refused.body, 'the old session').toEqual(GUEST);
    });

    it('does not sign the new account in with a remember-me cookie of the deleted account', async () => {
      const { browser, old } = await reuse({ remember: true });
      // The guard's own cookie name: only the remember-me cookie goes to the new device.
      const [name, remember] = [...old.jar].find(([cookie]) => cookie.includes('remember')) ?? [];

      expect(remember, 'the old account has a remember-me cookie').toBeDefined();
      const device = browser(new Map([[name!, remember!]]));
      const answer = await device.send(guard, 'who');

      expect(answer.body).toEqual(GUEST);
      expect(
        answer.setCookies.some(
          (header) => header.startsWith(`${name}=`) && (header.startsWith(`${name}=;`) || /max-age=0\b/i.test(header)),
        ),
        'the response deletes the cookie',
      ).toBe(true);
      expect(device.jar.has(name!), 'the cookie is cleared').toBe(false);
    });

    it('keeps refusing a session made under a key of the old account when the new account has none or another key (the keyed case, as before)', async () => {
      const { old } = await reuse({ oldKey: 'k'.repeat(43) });

      expect(users.rows.get(7)!.key, 'the new account has no key').toBeNull();
      expect((await old.send(guard, 'who')).body).toEqual(GUEST);
      users.rows.get(7)!.key = 'j'.repeat(43);
      expect((await old.send(guard, 'who')).body).toEqual(GUEST);
    });
  });
});

describe('the first sign-in of an account without a session key', () => {
  it('writes a 43-character key, and signs nobody in when the provider does not keep it (A5)', async () => {
    const { hasher, browser } = await boot('memory');

    app.add(OLD, await hasher.make('old password'));
    const first = browser();

    expect((await first.send('app', 'login', login(OLD.email, 'old password'))).body).toEqual({ ok: true });
    expect(app.rows.get(7)!.key).toEqual(expect.stringMatching(/^[\w-]{43}$/));

    app.add(NEW, await hasher.make('new password'));
    app.firstKey = 'forgets';
    const second = browser();
    const answer = await second.send('app', 'login', login(NEW.email, 'new password'));

    expect(answer.body).toEqual({ error: expect.stringContaining('A5') });
    expect((await second.send('app', 'who')).body).toEqual(GUEST);
  });

  it('answers invalid-credentials after a SignInFailed when another request wrote a key first, and signIn() binds to the key that stands', async () => {
    const { hasher, browser } = await boot('memory');

    app.add(OLD, await hasher.make('old password'));
    app.firstKey = 'loses';
    const loser = browser();

    expect((await loser.send('app', 'login', login(OLD.email, 'old password'))).body).toEqual({
      ok: false,
      kind: 'invalid-credentials',
    });
    expect(Failures.seen).toEqual([OLD.email]);
    expect((await loser.send('app', 'who')).body).toEqual(GUEST);
    expect(app.rows.get(7)!.key, 'the key of the other request stands').toBe('x'.repeat(43));

    // The same race for a sign-in the app vouches for: it reads the account anew, once.
    app.rows.get(7)!.key = null;
    app.firstKey = 'loses';
    const vouched = browser();

    expect((await vouched.send('app', 'as')).body).toEqual({ result: 'signed-in' });
    expect(app.rows.get(7)!.key).toBe('x'.repeat(43));
    expect((await vouched.send('app', 'who')).body).toEqual({ check: true, id: 7, email: OLD.email });
  });
});

describe('a second factor that waits for a deleted account', () => {
  it('expires for a new account that got the same id', async () => {
    const { hasher, browser } = await boot('memory', { factor: true });

    app.add(OLD, await hasher.make('old password'));
    const old = browser();

    expect((await old.send('app', 'login', login(OLD.email, 'old password'))).body).toEqual({
      ok: false,
      kind: 'two-factor-required',
    });
    expect((await old.send('app', 'pending')).body, 'it waits while the account stands').toEqual({ pending: 'waiting' });
    app.rows.delete(7);
    app.add(NEW, await hasher.make('new password'));
    expect((await old.send('app', 'pending')).body).toEqual({ pending: 'expired' });
  });

  it('refuses the factor code for a new account that got the same id between the password step and the code', async () => {
    const { hasher, browser } = await boot('memory', { factor: true });

    app.add(OLD, await hasher.make('old password'));
    const waiting = browser();
    const control = browser();

    for (const device of [waiting, control])
      expect((await device.send('app', 'login', login(OLD.email, 'old password'))).body).toEqual({
        ok: false,
        kind: 'two-factor-required',
      });
    expect((await control.send('app', 'complete')).body, 'the factor completes for the account that stands').toEqual({
      ok: true,
    });
    expect((await control.send('app', 'who')).body).toEqual({ check: true, id: 7, email: OLD.email });
    app.rows.delete(7);
    app.add(NEW, await hasher.make('new password'));
    expect((await waiting.send('app', 'complete')).body).toEqual({ ok: false, kind: 'expired' });
    expect((await waiting.send('app', 'who')).body).toEqual(GUEST);
  });
});

describe('a passkey sign-in of an account without a session key', () => {
  it('answers expired, signs nobody in and keeps the key of the request that wrote first', async () => {
    const { hasher, browser } = await boot('memory');

    app.add(OLD, await hasher.make('old password'));
    app.firstKey = 'loses';
    const device = browser();

    expect((await device.send('app', 'passkey')).body).toEqual({ ok: false, kind: 'expired' });
    expect((await device.send('app', 'who')).body).toEqual(GUEST);
    expect(app.rows.get(7)!.key, 'the other writer key stands').toBe('x'.repeat(43));
  });

  it('signs in and writes a key when nobody else did', async () => {
    const { hasher, browser } = await boot('memory');

    app.add(OLD, await hasher.make('old password'));
    const device = browser();

    expect((await device.send('app', 'passkey')).body).toEqual({ ok: true });
    expect((await device.send('app', 'who')).body).toEqual({ check: true, id: 7, email: OLD.email });
    expect(app.rows.get(7)!.key).toEqual(expect.stringMatching(/^[\w-]{43}$/));
  });
});

describe.each(['app', 'office'] as const)('a reset link of a deleted account, the %s guard', (guard) => {
  const { users } = usersOf(guard);

  /** Account 7 asks for a link, its row is deleted (the link row stays), and another account takes the id and the address. */
  async function reuse(newKey: string | null) {
    const booted = await boot('memory');
    const newHash = await booted.hasher.make('new password');

    users.add(OLD, await booted.hasher.make('old password'));
    const issued = await booted.broker(guard).createToken(OLD.email);

    expect(issued.ok, 'the link is made').toBe(true);
    const token = issued.ok ? issued.value.token : '';

    users.rows.delete(7);
    users.add({ ...NEW, email: OLD.email }, newHash, newKey);

    return { ...booted, token, before: users.rows.get(7)!.hash };
  }

  it('does not set the password of the new account with the same id and address', async () => {
    const { broker, token, before } = await reuse(null);

    expect(await broker(guard).reset(OLD.email, token, 'taken over')).toEqual(err({ kind: 'invalid-token' }));
    expect(users.rows.get(7)!.hash, 'the password of the new account').toBe(before);
  });

  it('does not set it when the new account holds a key of its own either', async () => {
    const { broker, token, before } = await reuse('n'.repeat(43));

    expect(await broker(guard).reset(OLD.email, token, 'taken over')).toEqual(err({ kind: 'invalid-token' }));
    expect(users.rows.get(7)!.hash).toBe(before);
    expect(users.rows.get(7)!.key).toBe('n'.repeat(43));
  });
});

describe('a sign-in whose password check spans the deletion of its account', () => {
  it.each([
    ['null', false],
    ['undefined', true],
  ])(
    'does not sign the holder of the old password into a new account that took the id, a provider answering %s for no key, and writes no key for it',
    async (_form, undefinedForNoKey) => {
      const { hasher, browser } = await boot('memory');

      app.undefinedForNoKey = undefinedForNoKey;
      const newHash = await hasher.make('new password');

      app.add(OLD, await hasher.make('old password'));
      // The slow check has verified the old password; the account is deleted and another one, without a key either, takes the id.
      app.beforeRead = () => {
        app.rows.delete(7);
        app.add(NEW, newHash);
      };

      const device = browser();

      expect((await device.send('app', 'login', login(OLD.email, 'old password'))).body).toEqual({
        ok: false,
        kind: 'invalid-credentials',
      });
      expect(Failures.seen).toEqual([OLD.email]);
      expect((await device.send('app', 'who')).body).toEqual(GUEST);
      expect(app.rows.get(7)!.key, 'no key is written for the new account').toBeNull();
    },
  );
});

describe('the first key write of an account that is replaced just before it', () => {
  it('signs nobody in when a new account with another password took the id between the read and the write', async () => {
    const { hasher, browser } = await boot('memory');
    const newHash = await hasher.make('new password');

    app.add(OLD, await hasher.make('old password'));
    app.beforeKeyWrite = () => {
      app.rows.delete(7);
      app.add(NEW, newHash);
    };

    const device = browser();

    expect((await device.send('app', 'login', login(OLD.email, 'old password'))).body).toEqual({
      ok: false,
      kind: 'invalid-credentials',
    });
    expect(Failures.seen).toEqual([OLD.email]);
    expect((await device.send('app', 'who')).body).toEqual(GUEST);
  });

  it('makes no reset link for the account that was read, and consumes its own row', async () => {
    const { hasher, broker } = await boot('memory');

    app.add(OLD, await hasher.make('old password'));
    const newHash = await hasher.make('new password');

    app.beforeKeyWrite = () => {
      app.rows.delete(7);
      app.add({ ...NEW, email: OLD.email }, newHash);
    };

    expect(await broker('app').createTokenForTrustedCaller(OLD.email)).toEqual(err({ kind: 'not-found' }));
    expect(await broker('app').createTokenForTrustedCaller(OLD.email), 'no row throttles the next request').toMatchObject({
      ok: true,
    });
  });
});

describe('the account read back after the first key write', () => {
  it.each([
    ['is gone', (hook: () => void) => (app.afterKeyWrite = hook), () => app.rows.delete(7)],
    [
      'holds another key than the one written',
      (hook: () => void) => (app.afterKeyWrite = hook),
      () => (app.rows.get(7)!.key = 'z'.repeat(43)),
    ],
  ] as const)(
    'signs nobody in and makes no reset link when it %s, and its own row is consumed',
    async (_name, install, change) => {
      const { hasher, browser, broker } = await boot('memory');

      app.add(OLD, await hasher.make('old password'));
      install(() => void change());
      const device = browser();

      expect((await device.send('app', 'login', login(OLD.email, 'old password'))).body).toEqual({
        ok: false,
        kind: 'invalid-credentials',
      });
      expect((await device.send('app', 'who')).body).toEqual(GUEST);

      app.rows.clear();
      app.add(OLD, await hasher.make('old password'));
      install(() => void change());
      expect(await broker('app').createTokenForTrustedCaller(OLD.email)).toEqual(err({ kind: 'not-found' }));
      app.rows.clear();
      app.add(OLD, await hasher.make('old password'));
      expect(await broker('app').createTokenForTrustedCaller(OLD.email), 'no row throttles the next request').toMatchObject({
        ok: true,
      });
    },
  );

  it('still signs a keyed account in when findById() leaves the password hash out', async () => {
    const { hasher, browser } = await boot('memory');

    app.add(OLD, await hasher.make('old password'), 'k'.repeat(43));
    app.omitHash = true;

    expect((await browser().send('app', 'login', login(OLD.email, 'old password'))).body).toEqual({ ok: true });
  });
});
