import { CacheServiceProvider, RateLimiter } from '@marmeon/cache';
import { afterCommit, Container, createApplication, defineModule, Logger, type ServiceProvider } from '@marmeon/core';
import { Connections, DatabaseServiceProvider, Migrator } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider, type HttpContext } from '@marmeon/http';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { CsrfProtection, SessionServiceProvider } from '@marmeon/session';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_GUARD_NAMES, guardNames } from './guard-names.ts';
import { guardPasswordCheckScope, takeGuardPasswordCheck, takePasswordCheck } from './password-throttle.ts';
import { confirmKey } from './passkey-counters.ts';
import { codeKey, recoveryKey, TOTP_WINDOWS } from './two-factor/counters.ts';
import { defineGuard, type GuardAuth, type GuardPasskeys, type GuardTwoFactor } from './define-guard.ts';
import {
  AccessTokenStore,
  AccountSessions,
  Auth,
  AuthServiceProvider,
  combineFactors,
  Hasher,
  TwoFactorState,
  TwoFactorStore,
  UserProvider,
  type AuthUser,
} from './index.ts';
import { PasskeyConfig, PasskeyServiceProvider, PasskeyStore } from './passkeys/index.ts';
import { Passkeys } from './passkeys/passkeys.ts';
import type { AuthUserId } from './user.ts';
import { softAuthenticator, twoFactorCode } from './testing.ts';
import { TwoFactor } from './two-factor/two-factor.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import { MemoryUsers } from './test-helpers/users.ts';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';

/**
 * An account that is deleted takes its rows with it: the tables the framework ships have a foreign key on `user_id`. The package tests
 * keep users in memory, so their tables have none: the state of an app whose table lacks the key and that deleted the account. What
 * `AccountSessions.forget()` leaves of such an account must open nothing of a new account that gets the same id.
 */

const ORIGIN = 'http://localhost:3000';
const OLD = { id: 7, name: 'Old', email: 'old@example.com' };
const NEW = { id: 7, name: 'New', email: 'new@example.com' };

const app = new MemoryUsers<AuthUser>();
const office = new MemoryUsers<AuthUser>();

class OfficeUsers extends MemoryUsers<AuthUser> {
  constructor() {
    super();

    return office;
  }
}

const OfficeGuard = defineGuard('office', {
  users: OfficeUsers,
  tablePrefix: 'office_',
  twoFactor: TwoFactor,
  passkeys: Passkeys,
  settings: { loginAttemptsPerMinute: 60, accountSignInsPerDay: 10, twoFactorIssuer: 'Back Office' },
});

type OfficeAuth = GuardAuth<AuthUser>;
const OfficeAuth = OfficeGuard.Auth;

type OfficeTwoFactor = GuardTwoFactor<AuthUser>;
const OfficeTwoFactor = OfficeGuard.TwoFactor;

type OfficePasskeys = GuardPasskeys<AuthUser, Passkeys>;
const OfficePasskeys = OfficeGuard.Passkeys;

class OfficeProvider implements ServiceProvider {
  static config = [PasskeyConfig];
  register(container: Container): void {
    OfficeGuard.register(container);
  }
}

interface Services {
  readonly auth: GuardAuth<AuthUser>;
  readonly factor: GuardTwoFactor<AuthUser>;
  readonly passkeys: GuardPasskeys<AuthUser, Passkeys>;
}

const answer = (done: { ok: boolean; value?: unknown; error?: unknown }): Record<string, unknown> =>
  done.ok ? { ok: true, value: done.value } : { ok: false, ...(done.error as object) };

/** One action of a guard's services, named by the request: both guards run the same ones. */
async function act(services: Services, ctx: HttpContext): Promise<unknown> {
  try {
    return await run(services, ctx);
  } catch (error) {
    return { error: (error as Error).message };
  }
}

async function run({ auth, factor, passkeys }: Services, ctx: HttpContext): Promise<unknown> {
  const body = (await ctx.input()) as Record<string, any>;

  switch (ctx.request.headers.get('x-action')) {
    case 'login': {
      const done = await auth.attempt(body.email, body.password);

      return done.ok ? { ok: true } : { ok: false, ...done.error };
    }

    case 'who':
      return { id: (await auth.user())?.id ?? null };
    case 'begin':
      return { secret: (await factor.begin()).secret };
    case 'setup':
      return { secret: (await factor.setup())?.secret ?? null };
    case 'regenerate': {
      const done = await factor.regenerateRecoveryCodes(body.password);

      return done.ok ? { ok: true, codes: done.value } : { ok: false, ...done.error };
    }

    case 'check': {
      const done = await auth.checkPassword(body.password);

      return done.ok ? { ok: true } : { ok: false, ...done.error };
    }

    case 'confirm-totp': {
      const done = await factor.confirm(body.code, body.password);

      return done.ok ? { ok: true, recoveryCodes: done.value.recoveryCodes } : { ok: false, ...done.error };
    }

    case 'challenge': {
      const done = await factor.challenge(body as never);

      return done.ok ? { ok: true, id: done.value.id } : { ok: false, ...done.error };
    }

    case 'options':
      return passkeys.registrationOptions();
    case 'register':
      return answer(await passkeys.register(body.response, 'Laptop', body.password));
    case 'sign-in-options':
      return passkeys.signInOptions();
    case 'sign-in': {
      const done = await passkeys.signIn(body.response);

      return done.ok ? { ok: true, id: done.value.id } : { ok: false, ...done.error };
    }

    default:
      return { error: 'unknown' };
  }
}

class AppAct extends Controller {
  readonly #services: Services;
  constructor(auth: Auth, factor: TwoFactor, passkeys: Passkeys) {
    super();
    this.#services = { auth, factor, passkeys } as never;
  }

  handle(ctx: HttpContext) {
    return act(this.#services, ctx);
  }
}

class OfficeAct extends Controller {
  readonly #services: Services;
  constructor(auth: OfficeAuth, factor: OfficeTwoFactor, passkeys: OfficePasskeys) {
    super();
    this.#services = { auth, factor, passkeys };
  }

  handle(ctx: HttpContext) {
    return act(this.#services, ctx);
  }
}

/**
 * An app's own state that reports every factor, passkeys included, but does not list the passkey store among its sources and does not
 * remove from it — the store has to be reached by its own handle.
 */
class WrappedFactors extends TwoFactorState {
  readonly #all: TwoFactorState;
  readonly #totp: TwoFactorStore;

  constructor(totp: TwoFactorStore, passkeys: PasskeyStore) {
    super();
    this.#totp = totp;
    this.#all = combineFactors(totp, passkeys);
  }

  factors(userId: AuthUserId) {
    return this.#all.factors(userId);
  }

  enabledSince(userId: AuthUserId) {
    return this.#all.enabledSince(userId);
  }

  removeAll(userId: AuthUserId) {
    return this.#totp.removeAll(userId);
  }
}

const routes = openRoutes((Route) => {
  Route.post('/app', AppAct);
  Route.post('/office', OfficeAct);
});

const cleanups: (() => Promise<void>)[] = [];

afterAll(async () => {
  for (const cleanup of cleanups) await cleanup();
});

// The clock stands still five seconds into a 30-second code step: a code made "now" and one made "now + 30 s" are neighbouring steps.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Math.floor(Date.now() / 30_000) * 30_000 + 5_000 });
});

afterEach(() => {
  vi.useRealTimers();
});

type Who = 'app' | 'office';
type Device = ReturnType<typeof softAuthenticator>;
const device = () => softAuthenticator({ origin: ORIGIN, rpId: 'localhost' });

async function boot(options: { wrapped?: boolean } = {}) {
  app.rows.clear();
  office.rows.clear();
  const application = await createApplication(
    {
      root: workspaceTempDir('marmeon-reused-id-rows-'),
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
        PasskeyServiceProvider,
      ],
      modules: [
        defineModule({
          name: 'reused-id-rows-test',
          routes,
          migrations: new URL('./__fixtures__/migrations/', import.meta.url),
        }),
        defineModule({
          name: 'reused-id-rows-office',
          migrations: new URL('./__fixtures__/office-migrations/', import.meta.url),
        }),
      ],
    },
    {
      env: {
        NODE_ENV: 'test',
        APP_KEY: generateKey(),
        APP_NAME: 'Acme',
        APP_URL: ORIGIN,
        SESSION_DRIVER: 'memory',
        SESSION_LOTTERY: '0/1',
        LOG_LEVEL: 'silent',
        CACHE_DRIVER: 'memory',
        DB_DATABASE: ':memory:',
        HASH_ARGON_MEMORY_KB: '1024',
        HASH_ARGON_TIME: '1',
        AUTH_LOGIN_ATTEMPTS_PER_MINUTE: '60',
        AUTH_ACCOUNT_SIGN_INS_PER_DAY: '10',
      },
      override: (container: Container) => {
        container.make(CsrfProtection).disable();
        container.instance(UserProvider, app as unknown as UserProvider);
        container.singleton(TwoFactorState, (c) =>
          options.wrapped
            ? new WrappedFactors(c.make(TwoFactorStore), c.make(PasskeyStore))
            : combineFactors(c.make(TwoFactorStore), c.make(PasskeyStore)),
        );
        container.scoped(TwoFactor);
      },
    },
  );

  cleanups.push(async () => void (await application.shutdown?.()));
  await application.container.make(Migrator).migrate();
  const hasher = application.container.make(Hasher);
  const kernel = createHttpKernel(application);
  const db = application.container.make(Connections).get<any>() as any;
  const count = async (table: string) => (await db.selectFrom(table).selectAll().execute()).length as number;

  const browser = () => {
    const jar = new Map<string, string>();
    const send = async (who: Who, action: string, body: unknown = {}) => {
      const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
      const response = await kernel.request(`/${who}`, {
        method: 'POST',
        headers: {
          cookie,
          accept: 'application/json',
          'content-type': 'application/json',
          'user-agent': 'Test Browser',
          'x-action': action,
        },
        body: JSON.stringify(body),
      });

      for (const header of response.headers.getSetCookie()) {
        const [pair, ...attributes] = header.split(';');
        const [name, value] = pair!.split('=') as [string, string];

        if (value === '' || attributes.some((attribute) => /max-age=0\b/i.test(attribute.trim()))) jar.delete(name);
        else jar.set(name, value);
      }

      return (await response.json()) as Record<string, any>;
    };

    return { send };
  };

  type Browser = ReturnType<typeof browser>;

  /** The old account of the guard exists, with a password. */
  const accountOf = async (who: Who, user: AuthUser, password: string) =>
    (who === 'app' ? app : office).add(user, await hasher.make(password));
  const accounts = (who: Who): AccountSessions =>
    application.container.make(who === 'app' ? AccountSessions : (OfficeGuard.AccountSessions as never));
  const tables = (who: Who) => {
    const prefix = who === 'app' ? '' : 'office_';

    return {
      totp: `${prefix}two_factor_authentications`,
      codes: `${prefix}two_factor_recovery_codes`,
      passkeys: `${prefix}passkeys`,
      signIns: `${prefix}sign_ins`,
    };
  };
  /** Signs the account in and turns an authenticator app on: the confirmed secret and the recovery codes. */
  const enableTotp = async (who: Who, user: AuthUser, password: string) => {
    const b = browser();

    expect(await b.send(who, 'login', { email: user.email, password })).toEqual({ ok: true });
    const setup = await b.send(who, 'begin');
    const confirmed = await b.send(who, 'confirm-totp', { code: twoFactorCode(setup.secret), password });

    expect(confirmed.ok, JSON.stringify(confirmed)).toBe(true);

    return { b, secret: setup.secret as string, recoveryCodes: confirmed.recoveryCodes as string[] };
  };
  const registerPasskey = async (b: Browser, who: Who, authenticator: Device, password: string) => {
    const options = await b.send(who, 'options');
    const done = await b.send(who, 'register', { response: authenticator.register(options as never), password });

    expect(done.ok, JSON.stringify(done)).toBe(true);
  };
  const passkeySignIn = async (who: Who, authenticator: Device) => {
    const b = browser();
    const options = await b.send(who, 'sign-in-options');
    const result = await b.send(who, 'sign-in', { response: authenticator.authenticate(options as never) });

    return { b, result };
  };

  const limiter = application.container.make(RateLimiter);
  const names = (who: Who) => (who === 'app' ? APP_GUARD_NAMES : guardNames('office'));
  /** The guard's own store of authenticators: a test replaces one method to run something while it stores. */
  const totpStore = (who: Who): TwoFactorStore =>
    who === 'app'
      ? application.container.make(TwoFactorStore)
      : application.container.make((OfficeGuard as unknown as { tokens: { totp: never } }).tokens.totp);

  return {
    application,
    browser,
    hasher,
    count,
    accountOf,
    accounts,
    tables,
    enableTotp,
    registerPasskey,
    passkeySignIn,
    limiter,
    names,
    totpStore,
  };
}

const usersOf = (who: Who) => (who === 'app' ? app : office);

describe.each(['app', 'office'] as const)('rows of a deleted account, at the %s guard', (who) => {
  it('does not hold the sign-in of a new account with the same id with the second factor of a deleted account', async () => {
    const booted = await boot();
    const { totp, codes } = booted.tables(who);

    await booted.accountOf(who, OLD, 'old password');
    await booted.enableTotp(who, OLD, 'old password');
    // The danger needs the rows the deletion left behind.
    usersOf(who).rows.delete(7);
    expect(await booted.count(totp), 'the TOTP of the deleted account stays').toBe(1);
    expect(await booted.count(codes), 'its recovery codes stay').toBe(10);

    expect(await booted.accounts(who).forget({ id: 7, email: OLD.email })).toEqual({ ok: true, value: undefined });
    await booted.accountOf(who, NEW, 'new password');

    const fresh = booted.browser();

    expect(await fresh.send(who, 'login', { email: NEW.email, password: 'new password' })).toEqual({ ok: true });
    expect(await fresh.send(who, 'who')).toEqual({ id: 7 });
    expect(await booted.count(totp), 'forget() removed the TOTP').toBe(0);
    expect(await booted.count(codes), 'forget() removed the recovery codes').toBe(0);
  });

  it('leaves no recovery code of the deleted account behind', async () => {
    const booted = await boot();
    const { codes } = booted.tables(who);

    await booted.accountOf(who, OLD, 'old password');
    const { recoveryCodes } = await booted.enableTotp(who, OLD, 'old password');

    usersOf(who).rows.delete(7);
    await booted.accounts(who).forget({ id: 7, email: OLD.email });
    await booted.accountOf(who, NEW, 'new password');
    expect(await booted.count(codes), 'no recovery code is left for id 7').toBe(0);
    // Turning the first factor on replaces whatever codes stand, so the codes are checked above and the challenge below is the end to end case.

    const own = await booted.enableTotp(who, NEW, 'new password');
    const waiting = booted.browser();

    expect(await waiting.send(who, 'login', { email: NEW.email, password: 'new password' })).toMatchObject({
      ok: false,
      kind: 'two-factor-required',
    });
    expect(await waiting.send(who, 'challenge', { recoveryCode: recoveryCodes[0] })).toMatchObject({ ok: false });
    expect(await waiting.send(who, 'who'), 'the old recovery code signs nobody in').toEqual({ id: null });
    expect(await waiting.send(who, 'challenge', { recoveryCode: own.recoveryCodes[0] })).toMatchObject({ ok: true, id: 7 });
  });

  it('does not sign in the new account with a passkey of the deleted account with the same id', async () => {
    const booted = await boot();
    const { passkeys } = booted.tables(who);
    const authenticator = device();

    await booted.accountOf(who, OLD, 'old password');
    const b = booted.browser();

    expect(await b.send(who, 'login', { email: OLD.email, password: 'old password' })).toEqual({ ok: true });
    await booted.registerPasskey(b, who, authenticator, 'old password');
    usersOf(who).rows.delete(7);
    expect(await booted.count(passkeys), 'the passkey of the deleted account stays').toBe(1);

    await booted.accounts(who).forget({ id: 7, email: OLD.email });
    await booted.accountOf(who, NEW, 'new password');
    const attempt = await booted.passkeySignIn(who, authenticator);

    expect(attempt.result).toEqual({ ok: false, kind: 'invalid' });
    expect(await attempt.b.send(who, 'who')).toEqual({ id: null });
    expect(await booted.count(passkeys), 'forget() removed the passkey').toBe(0);
  });

  it('leaves the factors and passkeys of an account that still exists alone when forget() answers exists', async () => {
    const booted = await boot();
    const { totp, codes, passkeys } = booted.tables(who);

    await booted.accountOf(who, OLD, 'old password');
    const { b } = await booted.enableTotp(who, OLD, 'old password');

    await booted.registerPasskey(b, who, device(), 'old password');
    expect(await booted.accounts(who).forget({ id: 7, email: OLD.email })).toEqual({ ok: false, error: { kind: 'exists' } });

    expect([await booted.count(totp), await booted.count(codes), await booted.count(passkeys)]).toEqual([1, 10, 1]);
  });

  it('does not lock the new account with the sign-in counter of the deleted account with the same id', async () => {
    const booted = await boot();

    await booted.accountOf(who, OLD, 'old password');
    for (let attempt = 0; attempt < 10; attempt++) {
      expect(await booted.browser().send(who, 'login', { email: OLD.email, password: 'wrong' })).toMatchObject({
        ok: false,
        kind: 'invalid-credentials',
      });
    }

    // The danger needs a counter that is full for id 7.
    expect(await booted.browser().send(who, 'login', { email: OLD.email, password: 'old password' })).toMatchObject({
      ok: false,
      kind: 'throttled',
      account: true,
    });
    usersOf(who).rows.delete(7);
    await booted.accounts(who).forget({ id: 7, email: OLD.email });
    await booted.accountOf(who, NEW, 'new password');

    expect(await booted.browser().send(who, 'login', { email: NEW.email, password: 'new password' })).toEqual({ ok: true });
  });
});

describe('a delete that rolls back', () => {
  it('keeps the second factor, the recovery codes and the sign-in counter of the account', async () => {
    const booted = await boot();
    const { totp, codes } = booted.tables('app');
    const marker = new Error('delete failed');

    await booted.accountOf('app', OLD, 'old password');
    await booted.enableTotp('app', OLD, 'old password');
    for (let attempt = 0; attempt < 10; attempt++)
      await booted.browser().send('app', 'login', { email: OLD.email, password: 'wrong' });
    const row = app.rows.get(7)!;

    app.rows.delete(7);
    await expect(
      booted.application.container.make(Connections).transaction(async () => {
        expect(await booted.accounts('app').forget({ id: 7, email: OLD.email })).toEqual({ ok: true, value: undefined });
        expect(await booted.count(totp), 'inside the transaction').toBe(0);
        throw marker;
      }),
    ).rejects.toBe(marker);

    expect(await booted.count(totp)).toBe(1);
    expect(await booted.count(codes)).toBe(10);
    app.rows.set(7, row);
    expect(await booted.browser().send('app', 'login', { email: OLD.email, password: 'old password' })).toMatchObject({
      ok: false,
      kind: 'throttled',
      account: true,
    });
  });
});

describe.each(['app', 'office'] as const)("the count of an app's own secrets, of a deleted account at the %s guard", (who) => {
  it('does not hold up the new account with the same id', async () => {
    const booted = await boot();
    const take = (session: string) =>
      takePasswordCheck(booted.limiter, guardPasswordCheckScope({ session, typed: true }, booted.names(who)), 7);

    await booted.accountOf(who, OLD, 'old password');
    for (let session = 0; session < 100; session++) await take(`s${session}`);
    expect(await take('probe'), 'the account is held up before').toMatchObject({ kind: 'throttled', account: true });
    usersOf(who).rows.delete(7);
    await booted.accounts(who).forget({ id: 7, email: OLD.email });
    await booted.accountOf(who, NEW, 'new password');

    expect(await take('after')).toBeUndefined();
  });
});

describe.each(['app', 'office'] as const)('a session that ends while the %s guard stores for it', (who) => {
  /** Runs `ended` once, in place of the store call `method`: the account is deleted and forgotten between the checks and the write. */
  const endDuring = (store: object, method: string, run: () => Promise<void>) => {
    const target = store as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const original = target[method]!.bind(store);
    let ended = false;

    target[method] = async (...args) => {
      if (!ended) {
        ended = true;
        await run();
      }

      return original(...args);
    };
  };
  const deleteAndForget = (booted: Awaited<ReturnType<typeof boot>>) => async () => {
    usersOf(who).rows.delete(7);
    expect(await booted.accounts(who).forget({ id: 7, email: OLD.email })).toEqual({ ok: true, value: undefined });
  };

  it('keeps no setup of an authenticator for id 7, and the new account is shown none', async () => {
    const booted = await boot();
    const { totp } = booted.tables(who);

    await booted.accountOf(who, OLD, 'old password');
    const old = booted.browser();

    expect(await old.send(who, 'login', { email: OLD.email, password: 'old password' })).toEqual({ ok: true });
    endDuring(booted.totpStore(who), 'startSetup', deleteAndForget(booted));

    expect(await old.send(who, 'begin')).toEqual({ error: expect.stringContaining('the session ended') });
    expect(await booted.count(totp), 'nothing stays for id 7').toBe(0);
    await booted.accountOf(who, NEW, 'new password');
    const fresh = booted.browser();

    await fresh.send(who, 'login', { email: NEW.email, password: 'new password' });
    expect(await fresh.send(who, 'setup')).toEqual({ secret: null });
  });

  it('keeps no recovery codes for id 7 when new ones are made for a session that ended', async () => {
    const booted = await boot();
    const { totp, codes } = booted.tables(who);

    await booted.accountOf(who, OLD, 'old password');
    const { b } = await booted.enableTotp(who, OLD, 'old password');

    endDuring(booted.totpStore(who), 'replaceRecoveryCodes', deleteAndForget(booted));

    expect(await b.send(who, 'regenerate', { password: 'old password' })).toEqual({
      error: expect.stringContaining('the session ended'),
    });
    expect(await booted.count(codes), 'no code stays for id 7').toBe(0);
    expect(await booted.count(totp)).toBe(0);
  });

  it('does not lock the new account with the password-check counters of the deleted account', async () => {
    const booted = await boot();
    const names = booted.names(who);
    const take = (session: string, typed: boolean) => takeGuardPasswordCheck(booted.limiter, { session, typed }, 7, names);

    await booted.accountOf(who, OLD, 'old password');
    // The day counts every check; the hour counts only those of a session that did not begin with a typed password.
    for (let session = 0; session < 120; session++) await take(`typed${session}`, true);
    for (let session = 0; session < 25; session++) await take(`untyped${session}`, false);
    expect(await take('probe', false), 'the account is held up before').toMatchObject({ kind: 'throttled', account: true });
    usersOf(who).rows.delete(7);
    await booted.accounts(who).forget({ id: 7, email: OLD.email });
    await booted.accountOf(who, NEW, 'new password');

    expect(await take('after-untyped', false), 'neither hour nor day holds the new account up').toBeUndefined();
    const fresh = booted.browser();

    await fresh.send(who, 'login', { email: NEW.email, password: 'new password' });
    expect(await fresh.send(who, 'check', { password: 'new password' })).toEqual({ ok: true });
  });

  it('does not lock the new account with the authenticator code counters of the deleted account', async () => {
    const booted = await boot();
    const names = booted.names(who);

    await booted.accountOf(who, OLD, 'old password');
    for (const window of TOTP_WINDOWS)
      for (let attempt = 0; attempt < window.attempts + 2; attempt++)
        await booted.limiter.attempt(codeKey(window.name, 7, names), { maxAttempts: window.attempts, decay: window.seconds });
    usersOf(who).rows.delete(7);
    await booted.accounts(who).forget({ id: 7, email: OLD.email });
    await booted.accountOf(who, NEW, 'new password');

    // Turning an authenticator on counts one code attempt for id 7.
    await booted.enableTotp(who, NEW, 'new password');
  });

  it('does not lock the new account with the recovery-code counter of the deleted account', async () => {
    const booted = await boot();

    await booted.accountOf(who, OLD, 'old password');
    for (let attempt = 0; attempt < 12; attempt++)
      await booted.limiter.attempt(recoveryKey(7, booted.names(who)), { maxAttempts: 10, decay: 60 });
    usersOf(who).rows.delete(7);
    await booted.accounts(who).forget({ id: 7, email: OLD.email });
    await booted.accountOf(who, NEW, 'new password');
    const own = await booted.enableTotp(who, NEW, 'new password');
    const waiting = booted.browser();

    expect(await waiting.send(who, 'login', { email: NEW.email, password: 'new password' })).toMatchObject({
      kind: 'two-factor-required',
    });
    expect(await waiting.send(who, 'challenge', { recoveryCode: own.recoveryCodes[0] })).toMatchObject({ ok: true, id: 7 });
  });

  it('does not lock the new account with the passkey-confirmation counter of the deleted account', async () => {
    const booted = await boot();
    const key = confirmKey(7, booted.names(who));

    await booted.accountOf(who, OLD, 'old password');
    for (let attempt = 0; attempt < 12; attempt++) await booted.limiter.attempt(key, { maxAttempts: 10, decay: 60 });
    expect(await booted.limiter.attempts(key), 'the counter is full before').toBeGreaterThan(10);
    usersOf(who).rows.delete(7);
    await booted.accounts(who).forget({ id: 7, email: OLD.email });

    expect(await booted.limiter.attempts(key)).toBe(0);
  });

  /** The first call of `updateSessionKey()` (the claim's compare-and-set) of the guard's users, with what `answer` does instead. */
  const interceptClaim = (answer: (original: () => Promise<boolean>) => Promise<boolean>) => {
    const users = usersOf(who) as unknown as { updateSessionKey: (...args: unknown[]) => Promise<boolean> };
    const original = users.updateSessionKey;
    let done = false;

    users.updateSessionKey = function (this: unknown, ...args: unknown[]) {
      if (done) return original.apply(this, args);
      done = true;

      return answer(() => original.apply(this, args));
    };

    return () => void (users.updateSessionKey = original);
  };

  it('stores no setup and throws when the session ended before the claim', async () => {
    const booted = await boot();
    const { totp } = booted.tables(who);

    await booted.accountOf(who, OLD, 'old password');
    const old = booted.browser();

    expect(await old.send(who, 'login', { email: OLD.email, password: 'old password' })).toEqual({ ok: true });
    const restore = interceptClaim(async () => {
      usersOf(who).rows.get(7)!.key = 'r'.repeat(43); // another device signed the others out

      return false;
    });

    try {
      expect(await old.send(who, 'begin')).toEqual({ error: expect.stringMatching(/session ended.*Nothing was changed/) });
    } finally {
      restore();
    }

    expect(await booted.count(totp)).toBe(0);
  });

  it('throws error A5 when the claim answers false for a session that still fits the account', async () => {
    const booted = await boot();
    const { totp } = booted.tables(who);

    await booted.accountOf(who, OLD, 'old password');
    const old = booted.browser();

    expect(await old.send(who, 'login', { email: OLD.email, password: 'old password' })).toEqual({ ok: true });
    const restore = interceptClaim(async () => false);

    try {
      expect(await old.send(who, 'begin')).toEqual({ error: expect.stringContaining('[marmeon:A5]') });
    } finally {
      restore();
    }

    expect(await booted.count(totp)).toBe(0);
  });

  /** Runs `then` once, in the commit of the call to `method` — after the write, before the recheck of the session. */
  const afterWrite = (store: object, method: string, then: () => Promise<void>) => {
    const target = store as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const original = target[method]!.bind(store);
    let done = false;

    target[method] = async (...args) => {
      const result = await original(...args);

      if (!done) {
        done = true;
        afterCommit(then);
      }

      return result;
    };
  };

  it('takes out only its own setup when the session ended after the commit: an authenticator another device confirmed stays', async () => {
    const booted = await boot();
    const { totp } = booted.tables(who);
    const db = booted.application.container.make(Connections).get<any>();

    await booted.accountOf(who, OLD, 'old password');
    const old = booted.browser();

    expect(await old.send(who, 'login', { email: OLD.email, password: 'old password' })).toEqual({ ok: true });
    afterWrite(booted.totpStore(who), 'startSetup', async () => {
      usersOf(who).rows.get(7)!.key = 'r'.repeat(43); // another device signed the others out ...
      await db // ... and confirmed its own authenticator
        .updateTable(totp)
        .set({ secret: 'secret-of-the-other-device', confirmed_at: new Date() })
        .where('user_id', '=', 7)
        .execute();
    });

    expect(await old.send(who, 'begin')).toEqual({ error: expect.stringContaining('the session ended') });
    const rows = await db.selectFrom(totp).select(['user_id', 'confirmed_at']).execute();

    expect(rows, "the other device's authenticator stays").toHaveLength(1);
    expect(rows[0]!.confirmed_at).not.toBeNull();
  });

  it('takes out only its own recovery codes when the session ended after the commit: codes another device made stay, and a warning says what is left', async () => {
    const booted = await boot();
    const { codes } = booted.tables(who);

    await booted.accountOf(who, OLD, 'old password');
    const { b } = await booted.enableTotp(who, OLD, 'old password');
    const warn = vi.spyOn(booted.application.container.make(Logger), 'warn');

    afterWrite(booted.totpStore(who), 'replaceRecoveryCodes', async () => {
      usersOf(who).rows.get(7)!.key = 'r'.repeat(43);
      await booted.totpStore(who).replaceRecoveryCodes(7, ['codes-of-the-other-device']);
    });

    expect(await b.send(who, 'regenerate', { password: 'old password' })).toEqual({
      error: expect.stringContaining('the session ended'),
    });
    expect(await booted.count(codes), "the other device's codes stay").toBe(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('took the new codes out again'), { user: 7 });
  });
});

describe('the passkeys of an app whose own second-factor state does not list the passkey store', () => {
  it('does not sign in the new account with a passkey of the deleted account with the same id', async () => {
    const booted = await boot({ wrapped: true });
    const authenticator = device();

    await booted.accountOf('app', OLD, 'old password');
    const b = booted.browser();

    expect(await b.send('app', 'login', { email: OLD.email, password: 'old password' })).toEqual({ ok: true });
    await booted.registerPasskey(b, 'app', authenticator, 'old password');
    app.rows.delete(7);
    expect(await booted.count('passkeys'), 'the passkey of the deleted account stays').toBe(1);

    await booted.accounts('app').forget({ id: 7, email: OLD.email });
    await booted.accountOf('app', NEW, 'new password');
    const attempt = await booted.passkeySignIn('app', authenticator);

    expect(attempt.result).toEqual({ ok: false, kind: 'invalid' });
    expect(await attempt.b.send('app', 'who')).toEqual({ id: null });
    expect(await booted.count('passkeys'), 'forget() removed the passkey').toBe(0);
  });

  it('refuses a passkey store without removeAll() with code A6 before it writes anything', async () => {
    const booted = await boot({ wrapped: true });
    const authenticator = device();

    await booted.accountOf('app', OLD, 'old password');
    const b = booted.browser();

    await b.send('app', 'login', { email: OLD.email, password: 'old password' });
    await booted.registerPasskey(b, 'app', authenticator, 'old password');
    app.rows.delete(7);
    const store = booted.application.container.make(PasskeyStore) as unknown as Record<string, unknown>;
    const original = store.removeAll;

    store.removeAll = undefined;
    try {
      await expect(booted.accounts('app').forget({ id: 7, email: OLD.email })).rejects.toThrow(
        /^\[marmeon:A6\] AccountSessions\.forget\(\) needs PasskeyStore\.removeAll\(\)/,
      );
    } finally {
      store.removeAll = original;
    }

    expect(await booted.count('sign_ins'), 'nothing was written: the sign-in row stays').toBe(1);
    expect(await booted.count('passkeys')).toBe(1);
  });
});

describe('the API tokens of a deleted account', () => {
  it('open nothing once forget() ran (they were revoked before; this keeps it so)', async () => {
    const booted = await boot();
    const tokens = booted.application.container.make(AccessTokenStore);

    await booted.accountOf('app', OLD, 'old password');
    const { plainText } = await tokens.create(7, 'ci', { abilities: ['*'], expiresIn: null } as never);

    expect(await tokens.find(plainText), 'the token works while the account stands').toBeDefined();
    app.rows.delete(7);
    await booted.accounts('app').forget({ id: 7, email: OLD.email });
    await booted.accountOf('app', NEW, 'new password');

    expect(await tokens.find(plainText)).toBeUndefined();
  });
});

/**
 * The way to give a chosen id out again: `forget()` in the transaction that creates the account, before the insert. An account deleted
 * without `forget()` (the row is gone from the users in memory, which join no transaction) has left its rows behind.
 */
describe.each(['app', 'office'] as const)('a chosen id that the %s guard gives out again', (who) => {
  /** Creates `user` as the recipe does: forget() and the insert in one transaction. */
  const createAgain = (booted: Awaited<ReturnType<typeof boot>>, user: AuthUser, password: string) =>
    booted.application.container.make(Connections).transaction(async () => {
      expect(await booted.accounts(who).forget({ id: user.id, email: null })).toEqual({ ok: true, value: undefined });
      await booted.accountOf(who, user, password);
    });

  it('signs the new account in without the second factor of the deleted one', async () => {
    const booted = await boot();
    const { totp, codes } = booted.tables(who);

    await booted.accountOf(who, OLD, 'old password');
    await booted.enableTotp(who, OLD, 'old password');
    usersOf(who).rows.delete(7);
    await booted.accountOf(who, NEW, 'new password');
    expect(
      await booted.browser().send(who, 'login', { email: NEW.email, password: 'new password' }),
      'without the recipe the old factor holds the new account',
    ).toMatchObject({ ok: false, kind: 'two-factor-required' });
    usersOf(who).rows.delete(7);

    await createAgain(booted, NEW, 'new password');

    expect(await booted.browser().send(who, 'login', { email: NEW.email, password: 'new password' })).toEqual({ ok: true });
    expect([await booted.count(totp), await booted.count(codes)]).toEqual([0, 0]);
  });

  it('refuses the passkey of the deleted account to the new one', async () => {
    const booted = await boot();
    const { passkeys } = booted.tables(who);
    const authenticator = device();

    await booted.accountOf(who, OLD, 'old password');
    const b = booted.browser();

    expect(await b.send(who, 'login', { email: OLD.email, password: 'old password' })).toEqual({ ok: true });
    await booted.registerPasskey(b, who, authenticator, 'old password');
    usersOf(who).rows.delete(7);
    await booted.accountOf(who, NEW, 'new password');
    expect((await booted.passkeySignIn(who, authenticator)).result, 'without the recipe the old passkey opens it').toEqual({
      ok: true,
      id: 7,
    });
    usersOf(who).rows.delete(7);

    await createAgain(booted, NEW, 'new password');

    expect((await booted.passkeySignIn(who, authenticator)).result).toEqual({ ok: false, kind: 'invalid' });
    expect(await booted.count(passkeys)).toBe(0);
  });

  it('keeps the factors and tokens of an account the provider hides when the insert is refused', async () => {
    const booted = await boot();
    const { totp, codes, passkeys } = booted.tables(who);
    const tokens = who === 'app' ? booted.application.container.make(AccessTokenStore) : undefined;
    const marker = new Error('the id is taken');

    await booted.accountOf(who, OLD, 'old password');
    const { b } = await booted.enableTotp(who, OLD, 'old password');

    await booted.registerPasskey(b, who, device(), 'old password');
    const token = await tokens?.create(7, 'ci', { abilities: ['*'], expiresIn: null } as never);

    usersOf(who).rows.delete(7); // the account lives, but the provider does not find it (suspended, soft-deleted)
    const counts = async () => [await booted.count(totp), await booted.count(codes), await booted.count(passkeys)];

    await expect(
      booted.application.container.make(Connections).transaction(async () => {
        expect(await booted.accounts(who).forget({ id: 7, email: null })).toEqual({ ok: true, value: undefined });
        expect(await counts(), 'inside the transaction').toEqual([0, 0, 0]);
        if (tokens) expect(await tokens.find(token!.plainText), 'inside the transaction').toBeUndefined();
        throw marker; // the insert fails on the taken id
      }),
    ).rejects.toBe(marker);

    expect(await counts()).toEqual([1, 10, 1]);
    if (tokens) expect(await tokens.find(token!.plainText)).toBeDefined();
  });
});

describe('an API token and a chosen id that is given out again', () => {
  const boots = async () => {
    const booted = await boot();

    return {
      ...booted,
      tokens: booted.application.container.make(AccessTokenStore),
      connections: booted.application.container.make(Connections),
    };
  };
  const issue = (tokens: AccessTokenStore) => tokens.create(7, 'ci', { abilities: ['*'], expiresIn: null } as never);

  it('does not find the token of the deleted account once the recipe ran', async () => {
    const booted = await boots();

    await booted.accountOf('app', OLD, 'old password');
    const { plainText } = await issue(booted.tokens);

    app.rows.delete(7);
    await booted.accountOf('app', NEW, 'new password');
    expect(await booted.tokens.find(plainText), "without the recipe the old token is the new account's").toMatchObject({
      userId: 7,
    });
    app.rows.delete(7);

    await booted.connections.transaction(async () => {
      expect((await booted.accounts('app').forget({ id: 7, email: null })).ok).toBe(true);
      await booted.accountOf('app', NEW, 'new password');
    });

    expect(await booted.tokens.find(plainText)).toBeUndefined();
  });

  it('takes what the creating transaction stored as well', async () => {
    const booted = await boots();

    const plainText = await booted.connections.transaction(async () => {
      expect((await booted.accounts('app').forget({ id: 7, email: null })).ok).toBe(true);
      await booted.accountOf('app', NEW, 'new password');
      const token = await issue(booted.tokens);

      expect(await booted.tokens.find(token.plainText), 'stored in the transaction').toBeDefined();

      return token.plainText;
    });

    expect(await booted.tokens.find(plainText)).toBeUndefined();
  });
});
