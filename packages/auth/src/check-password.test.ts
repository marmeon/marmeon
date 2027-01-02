import { Clock, createApplication, defineModule, type Container } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { CacheServiceProvider, RateLimiter } from '@marmeon/cache';
import { DatabaseServiceProvider, Migrator } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider, type HttpContext } from '@marmeon/http';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { CsrfProtection, Session, SessionServiceProvider } from '@marmeon/session';
import { describe, expect, it, vi } from 'vitest';
import {
  Auth,
  AuthServiceProvider,
  Hasher,
  PasswordBroker,
  PasswordHasher,
  takePasswordCheck,
  UserProvider,
  type AuthUser,
  type PasswordHash,
} from './index.ts';
import { AUTH_SESSION_KEYS } from './auth.ts';
import { SessionFingerprints } from './fingerprint.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import { MemoryUsers } from './test-helpers/users.ts';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';

const ada: AuthUser = { id: 1, name: 'Ada', email: 'ada@example.com' };

class LoginController extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle() {
    await this.#auth.signIn(ada); // not a typed password: the account's cap applies to this sign-in

    return { ok: true };
  }
}

class AttemptController extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle(ctx: HttpContext) {
    const { password = 'secret', remember = false } = (await ctx.input()) as { password?: string; remember?: boolean };

    return { ok: (await this.#auth.attempt('ada@example.com', password, { remember })).ok }; // a typed password
  }
}

class CheckController extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle(ctx: HttpContext) {
    if (!(await this.#auth.check())) return { checked: 'guest' };
    const { password } = (await ctx.input()) as { password: string };
    const checked = await this.#auth.checkPassword(password);

    return { checked: checked.ok ? 'ok' : checked.error, confirmed: this.#auth.passwordRecentlyConfirmed({ minutes: 15 }) };
  }
}

interface Gate {
  readonly arrived: PromiseWithResolvers<void>;
  readonly go: PromiseWithResolvers<void>;
}

const gate = (): Gate => ({ arrived: Promise.withResolvers(), go: Promise.withResolvers() });

/** Where `/check-parked` waits after it knew its user: a request whose body comes slowly, for one. Set by the test that uses it. */
let parked: Gate | undefined;
/** Where the next `verify()` waits once it has its answer. Set by the test that uses it. */
let afterVerify: Gate | undefined;

class ParkedCheckController extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle(ctx: HttpContext) {
    const { password } = (await ctx.input()) as { password: string };

    if (!(await this.#auth.check())) return { checked: 'guest' };
    parked?.arrived.resolve();
    await parked?.go.promise;
    const checked = await this.#auth.checkPassword(password);

    return { checked: checked.ok ? 'ok' : checked.error, confirmed: this.#auth.passwordRecentlyConfirmed({ minutes: 15 }) };
  }
}

/** What another tab of the same browser does: it signs out the other devices, or changes the password. */
class ChangeController extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle(ctx: HttpContext) {
    const { how } = (await ctx.input()) as { how: Change };

    await change(this.#auth, how);

    return { ok: true };
  }
}

type Change = 'updateSessionKey()' | 'updatePassword()' | 'signIn()' | 'attempt() that rehashes';

async function change(auth: Auth, how: Change): Promise<void> {
  if (how === 'updateSessionKey()') expect(await auth.updateSessionKey()).toBe(true);
  else if (how === 'updatePassword()') await auth.updatePassword('another password');
  else if (how === 'signIn()') await auth.signIn(ada);
  else expect((await auth.attempt('ada@example.com', 'secret')).ok).toBe(true);
}

/** Changes the account and checks its password in one request. */
class ChangeThenCheckController extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle(ctx: HttpContext) {
    const { how, password } = (await ctx.input()) as { how: Change; password: string };

    if (!(await this.#auth.check())) return { checked: 'guest' };
    await change(this.#auth, how);
    const checked = await this.#auth.checkPassword(password);

    return { checked: checked.ok ? 'ok' : checked.error };
  }
}

/** Gives the session the binding it was given before `APP_KEY` was replaced. */
let underTheOldKey: string | undefined;

class AgeSessionController extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  handle() {
    this.#session.put(AUTH_SESSION_KEYS.password, underTheOldKey as never);

    return { ok: true };
  }
}

/** Checks a password without asking first whether somebody is signed in. */
class UnguardedCheckController extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle() {
    return { checked: (await this.#auth.checkPassword('secret')).ok };
  }
}

const routes = openRoutes((Route) => {
  Route.post('/login', LoginController);
  Route.post('/attempt', AttemptController);
  Route.post('/check', CheckController);
  Route.post('/check-parked', ParkedCheckController);
  Route.post('/check-unguarded', UnguardedCheckController);
  Route.post('/change', ChangeController);
  Route.post('/change-then-check', ChangeThenCheckController);
  Route.post('/age-session', AgeSessionController);
});

async function boot(clock?: TestClock, env: Record<string, string> = {}) {
  const users = new MemoryUsers<AuthUser>();

  users.add(ada);
  const verified: string[] = [];
  const hashes: PasswordHash[] = [];
  const dummied: string[] = [];
  const application = await createApplication(
    {
      root: workspaceTempDir('marmeon-check-password-'),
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
          name: 'auth-check-password-test',
          routes,
          migrations: new URL('./__fixtures__/migrations/', import.meta.url),
        }),
      ],
    },
    {
      env: {
        NODE_ENV: 'test',
        APP_KEY: generateKey(),
        SESSION_DRIVER: 'memory',
        SESSION_LOTTERY: '0/1',
        LOG_LEVEL: 'silent',
        DB_DATABASE: ':memory:',
        HASH_ARGON_MEMORY_KB: '1024',
        HASH_ARGON_TIME: '1',
        CACHE_DRIVER: 'memory',
        ...env,
      },
      override: (container: Container) => {
        if (clock) container.instance(Clock, clock);
        container.make(CsrfProtection).disable();
        container.instance(UserProvider, users as UserProvider);
        // Counts the hash checks: a held-up check must not make one.
        const hasher = container.make(Hasher);

        container.instance(Hasher, {
          make: hasher.make.bind(hasher),
          needsRehash: hasher.needsRehash.bind(hasher),
          dummyVerify: (password: string) => {
            dummied.push(password);

            return hasher.dummyVerify(password);
          },
          failureFloorMs: hasher.failureFloorMs.bind(hasher),
          verify: async (password: string, hash: PasswordHash) => {
            verified.push(password);
            hashes.push(hash);
            const right = await hasher.verify(password, hash);
            const held = afterVerify;

            afterVerify = undefined;
            held?.arrived.resolve();
            await held?.go.promise;

            return right;
          },
        } as Hasher);
      },
    },
  );

  await application.container.make(Migrator).migrate();
  users.rows.get(ada.id)!.hash = await application.container.make(Hasher).make('secret');
  const kernel = createHttpKernel(application);
  /** A browser with its own cookies: signed in by `signIn()` (no typed password), or not at all. */
  const browser = async (signedIn: boolean | 'typed') => {
    const jar = new Map<string, string>();
    const send = async (path: string, body?: unknown) => {
      const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
      const response = await kernel.request(path, {
        method: 'POST',
        headers: { cookie, accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
        redirect: 'manual',
      });

      for (const header of response.headers.getSetCookie()) {
        const [pair] = header.split(';');
        const [name, value] = pair!.split('=') as [string, string];

        jar.set(name, value);
      }

      return response;
    };

    if (signedIn === 'typed') await send('/attempt');
    else if (signedIn) await send('/login');
    const check = async (password: string) =>
      (await (await send('/check', { password })).json()) as { checked: unknown; confirmed: boolean };

    return { check, send, jar };
  };

  return {
    application,
    users,
    browser,
    verified,
    hashes,
    dummied,
    limiter: () => application.container.make(RateLimiter),
    broker: () => application.container.make(PasswordBroker),
  };
}

describe('Auth.checkPassword()', () => {
  it('accepts the right password and notes the confirmation', async () => {
    const { browser } = await boot();
    const { check } = await browser(true);

    expect(await check('secret')).toEqual({ checked: 'ok', confirmed: true });
  });

  it('answers invalid-password for a wrong one, without a confirmation', async () => {
    const { browser } = await boot();
    const { check } = await browser(true);

    expect(await check('wrong')).toEqual({ checked: { kind: 'invalid-password' }, confirmed: false });
  });

  it('holds up the sixth check of a minute without hashing, also with the right password', async () => {
    const { browser, verified } = await boot();
    const { check } = await browser(true);

    for (let i = 0; i < 5; i++) expect(await check('wrong')).toMatchObject({ checked: { kind: 'invalid-password' } });
    expect(verified).toHaveLength(5);
    const held = await check('secret');

    expect(held).toMatchObject({ checked: { kind: 'throttled' }, confirmed: false });
    expect((held.checked as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThan(0);
    expect(verified, 'nothing was hashed for the held-up check').toHaveLength(5);
  });

  it('clears the sign-in minute with a right password', async () => {
    const { browser } = await boot();
    const { check } = await browser(true);

    for (let i = 0; i < 4; i++) await check('wrong');
    expect(await check('secret')).toMatchObject({ checked: 'ok' });
    for (let i = 0; i < 4; i++) expect(await check('wrong')).toMatchObject({ checked: { kind: 'invalid-password' } });
  });

  it('caps the account across sign-ins that did not begin with a typed password', async () => {
    const { browser } = await boot();

    for (let session = 0; session < 4; session++) {
      const { check } = await browser(true);

      for (let i = 0; i < 5; i++) await check('wrong'); // five a minute for each sign-in: twenty in all
    }

    const { check } = await browser(true);

    expect(await check('secret')).toMatchObject({ checked: { kind: 'throttled', account: true } });
  });

  it('caps the account at a hundred checks a day across all its sign-ins, typed password or not', async () => {
    const { browser, limiter } = await boot();

    for (let i = 0; i < 100; i++) await limiter().hit('password-check-day:account:1', 86_400);
    for (const signedIn of [true, 'typed'] as const) {
      const { check } = await browser(signedIn);

      expect(await check('secret')).toMatchObject({ checked: { kind: 'throttled', account: true } });
    }
  });

  /** The account's hour and day, both used up by one stolen passkey-only sign-in: twenty wrong checks an hour, five hours long. */
  async function usedUpByOneSignIn() {
    const clock = new TestClock();
    const booted = await boot(clock);
    const thief = await booted.browser(true);
    const owner = await booted.browser('typed');
    let wrong = 0;

    for (let hour = 0; hour < 5; hour++) {
      // The windows are fixed ones: travel first, so that the fifth hour is still running afterwards.
      if (hour > 0) clock.travel({ seconds: 3600 - 3 * 61 + 1 });

      for (let minute = 0; minute < 4; minute++) {
        if (minute > 0) clock.travel({ seconds: 61 });
        await owner.send('/check', { password: '' }); // keeps the owner's session in use

        for (let i = 0; i < 5; i++) {
          const { checked } = await thief.check('wrong');

          if ((checked as { kind: string }).kind === 'invalid-password') wrong++;
        }
      }
    }

    expect(wrong, 'every guess reached the hash check').toBe(100);

    return { ...booted, thief, owner };
  }

  async function resetPassword(broker: PasswordBroker) {
    const token = await broker.createToken('ada@example.com');

    if (!token.ok) throw new Error('no token');
    expect((await broker.reset('ada@example.com', token.value.token, 'a new password')).ok).toBe(true);
  }

  const heldByTheAccount = { checked: { kind: 'throttled', account: true } };

  it('a completed reset opens the password checks again that one stolen sign-in used up', async () => {
    const { browser, broker, limiter, owner } = await usedUpByOneSignIn();

    expect(await limiter().attempts('password-check-hour:account:1'), 'the hour is used up').toBe(20);
    expect(await owner.check('secret'), "the owner's other sign-in").toMatchObject(heldByTheAccount);
    expect(await (await browser('typed')).check('secret'), 'a new sign-in with the password').toMatchObject(heldByTheAccount);
    expect(await (await browser(true)).check('secret'), 'a new sign-in without it').toMatchObject(heldByTheAccount);

    await resetPassword(broker());

    const typed = await browser(false);

    await typed.send('/attempt', { password: 'a new password' });
    expect(await typed.check('a new password'), 'signed in with the password').toMatchObject({ checked: 'ok' });
    expect(await (await browser(true)).check('a new password'), 'signed in without it').toMatchObject({ checked: 'ok' });
  });

  it('a session from before the reset makes no more checks', async () => {
    const { browser, broker, limiter, verified } = await boot();
    const thief = await browser('typed');

    expect(await thief.check('wrong')).toMatchObject({ checked: { kind: 'invalid-password' } });
    await resetPassword(broker());
    const hashed = [...verified];

    const refused = await thief.send('/check', { password: 'a new password' });

    expect(refused.status).toBe(200);
    expect(await refused.json()).toEqual({ checked: 'guest' });
    expect(verified, 'nothing was hashed for it').toEqual(hashed);
    expect(await limiter().attempts('password-check-day:account:1')).toBe(0);
  });

  /** Runs `meanwhile` while the request `send` starts waits at a gate, then lets it go on and answers with its body. */
  async function whileHeld(where: 'parked' | 'afterVerify', send: () => Promise<Response>, meanwhile: () => Promise<unknown>) {
    const held = gate();

    if (where === 'parked') parked = held;
    else afterVerify = held;

    try {
      const running = send();

      await held.arrived.promise;
      await meanwhile();
      held.go.resolve();

      return (await (await running).json()) as { checked: unknown; confirmed: boolean };
    } finally {
      held.go.resolve();
      parked = undefined;
      afterVerify = undefined;
    }
  }

  const refusedUnconfirmed = { checked: { kind: 'invalid-password' }, confirmed: false };
  const counted = (limiter: RateLimiter) => limiter.attempts('password-check-day:account:1');

  it('a request that ran before the reset makes no check at the new password', async () => {
    const { browser, broker, limiter, verified } = await boot();
    const thief = await browser(true);
    const hashed = [...verified];

    const answer = await whileHeld(
      'parked',
      () => thief.send('/check-parked', { password: 'a new password' }),
      () => resetPassword(broker()),
    );

    expect(answer).toEqual(refusedUnconfirmed);
    expect(verified, 'nothing was hashed for it').toEqual(hashed);
    expect(await limiter().attempts('password-check-hour:account:1'), 'nothing was counted for it').toBe(0);
    expect(await counted(limiter()), 'nothing was counted for it').toBe(0);
    expect(await thief.check('a new password')).toEqual({ checked: 'guest' });
  });

  it('a reset that lands during the check leaves no confirmation', async () => {
    const { browser, broker } = await boot();
    const thief = await browser(true);

    const answer = await whileHeld(
      'afterVerify',
      () => thief.send('/check', { password: 'secret' }),
      () => resetPassword(broker()),
    );

    expect(answer).toEqual(refusedUnconfirmed);
    expect(await thief.check('a new password')).toEqual({ checked: 'guest' });
  });

  it('a reset that lands between the read and the count leaves a guess at the old password', async () => {
    const { browser, broker, limiter, users, verified, hashes } = await boot();
    const thief = await browser(true);
    const oldHash = users.rows.get(1)!.hash;

    const answer = await whileHeld(
      'parked',
      () => thief.send('/check-parked', { password: 'a new password' }),
      async () => {
        users.after = () => resetPassword(broker());
      },
    );

    expect(users.rows.get(1)!.hash, 'the reset ran').not.toBe(oldHash);
    expect(answer).toEqual(refusedUnconfirmed);
    expect(verified).toEqual(['a new password']);
    expect(hashes, 'the hash of the read that was compared').toEqual([oldHash]);
    expect(await counted(limiter())).toBe(1);
  });

  it.each(['updateSessionKey()', 'updatePassword()'] as const)(
    'a request that overlaps %s in another tab is refused and the browser stays signed in',
    async (how) => {
      const { browser, limiter } = await boot();
      const tabs = await browser(false);

      await tabs.send('/attempt', { remember: true });
      const password = how === 'updatePassword()' ? 'another password' : 'secret';
      const answer = await whileHeld(
        'parked',
        () => tabs.send('/check-parked', { password }),
        async () => expect((await tabs.send('/change', { how })).status).toBe(200),
      );

      expect(answer).toMatchObject({ checked: { kind: 'invalid-password' } });
      expect(await counted(limiter())).toBe(0);
      expect(await tabs.check(password)).toMatchObject({ checked: 'ok' });

      if (how === 'updatePassword()') return; // a new password drops the remember-me token

      for (const name of tabs.jar.keys()) if (name !== 'marmeon_remember') tabs.jar.delete(name);
      expect(await tabs.check(password), 'signed in by the remember-me cookie').toMatchObject({ checked: 'ok' });
    },
  );

  it.each(['updateSessionKey()', 'updatePassword()'] as const)(
    'a check that %s in another tab lands during is refused and the browser stays signed in',
    async (how) => {
      const { browser } = await boot();
      const tabs = await browser('typed');

      const answer = await whileHeld(
        'afterVerify',
        () => tabs.send('/check', { password: 'secret' }),
        async () => expect((await tabs.send('/change', { how })).status).toBe(200),
      );

      // Only `checked`: signing in noted a confirmation.
      expect(answer).toMatchObject({ checked: { kind: 'invalid-password' } });
      expect(await tabs.check(how === 'updatePassword()' ? 'another password' : 'secret')).toMatchObject({ checked: 'ok' });
    },
  );

  it('a reset that lands while the minute is cleared leaves no confirmation', async () => {
    const { browser, application, users } = await boot();
    const tab = await browser(true);
    const limiter = application.container.make(RateLimiter);
    const clear = limiter.clear.bind(limiter);
    const spy = vi.spyOn(RateLimiter.prototype, 'clear').mockImplementationOnce(async (key) => {
      await clear(key);
      users.rows.get(1)!.key = 'replaced-meanwhile';
    });

    try {
      expect(await tab.check('secret')).toEqual(refusedUnconfirmed);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it.each(['updateSessionKey()', 'updatePassword()', 'signIn()', 'attempt() that rehashes'] as const)(
    'accepts the password after %s in the same request',
    async (how) => {
      const { browser, users } = await boot();
      const tab = await browser('typed');

      if (how === 'attempt() that rehashes') {
        users.rows.get(1)!.hash = await new PasswordHasher({
          driver: 'scrypt',
          argon2: { memory: 1024, time: 1, parallelism: 1 },
          scrypt: { cost: 10, blockSize: 8, parallelism: 1 },
        }).make('secret');
      }

      const before = users.rows.get(1)!.hash;
      const password = how === 'updatePassword()' ? 'another password' : 'secret';
      const answer = await (await tab.send('/change-then-check', { how, password })).json();

      expect(answer).toEqual({ checked: 'ok' });
      if (how === 'attempt() that rehashes') expect(users.rows.get(1)!.hash, 'rehashed').not.toBe(before);
      expect(await tab.check(password), 'the next request').toMatchObject({ checked: 'ok' });
    },
  );

  it('accepts the password when another sign-in rehashed it meanwhile', async () => {
    const { browser, application, users } = await boot();
    const tab = await browser(true);
    const other = await application.container.make(Hasher).make('secret');

    const answer = await whileHeld(
      'parked',
      () => tab.send('/check-parked', { password: 'secret' }),
      async () => {
        users.rows.get(1)!.hash = other;
      },
    );

    expect(answer).toEqual({ checked: 'ok', confirmed: true });
  });

  it('accepts the password in a session from before a new APP_KEY', async () => {
    const previous = generateKey();
    const { browser, users } = await boot(undefined, { APP_PREVIOUS_KEYS: previous });
    const tab = await browser(true);
    const key = Uint8Array.fromBase64(previous.replace(/^base64:/, ''));

    underTheOldKey = new SessionFingerprints({ key, previousKeys: [] }).of((await users.findById(1))!);
    await tab.send('/age-session');

    expect(await tab.check('secret')).toEqual({ checked: 'ok', confirmed: true });
  });

  it('accepts the password right after a remember-me sign-in', async () => {
    const { browser } = await boot();
    const tab = await browser(false);

    await tab.send('/attempt', { remember: true });
    for (const name of tab.jar.keys()) if (name !== 'marmeon_remember') tab.jar.delete(name);

    expect(await tab.check('secret')).toEqual({ checked: 'ok', confirmed: true });
  });

  it('counts a check for an account without a password and answers invalid-password', async () => {
    const { browser, limiter, users, dummied } = await boot();
    const tab = await browser(true);

    users.rows.get(1)!.hash = null;

    expect(await tab.check('secret')).toEqual(refusedUnconfirmed);
    expect(dummied, 'it takes as long as a check of a hash').toEqual(['secret']);
    expect(await counted(limiter())).toBe(1);
  });

  it('an account deleted meanwhile is not counted', async () => {
    const { browser, limiter, users } = await boot();
    const tab = await browser(true);

    const answer = await whileHeld(
      'parked',
      () => tab.send('/check-parked', { password: 'secret' }),
      async () => users.rows.delete(1),
    );

    expect(answer).toEqual(refusedUnconfirmed);
    expect(await counted(limiter())).toBe(0);
  });

  it("holds up an app's own secret with the limits of the password checks", async () => {
    const { limiter } = await boot();
    const take = () => takePasswordCheck(limiter(), { session: 'one', typed: true }, 1);

    for (let i = 0; i < 5; i++) expect(await take()).toBeUndefined();
    expect(await take()).toMatchObject({ kind: 'throttled' });
  });

  it("lets one of several parallel checks have the last try of the day at an app's own secret", async () => {
    const { limiter } = await boot();

    for (let i = 0; i < 99; i++) await limiter().hit('own-secret-check-day:account:1', 86_400);
    const taken = await Promise.all(
      Array.from({ length: 5 }, (_, i) => takePasswordCheck(limiter(), { session: `parallel-${i}`, typed: true }, 1)),
    );

    expect(taken.filter((held) => held === undefined)).toHaveLength(1);
    expect(taken.filter((held) => held?.kind === 'throttled' && held.account)).toHaveLength(4);
  });

  it("a reset gives no fresh tries at an app's own secret", async () => {
    const clock = new TestClock();

    clock.freeze();
    const { browser, broker, limiter } = await boot(clock);
    const take = (session: string, userId = 1) => takePasswordCheck(limiter(), { session, typed: true }, userId);

    for (let i = 0; i < 100; i++) expect(await take(`s${i}`)).toBeUndefined();
    await resetPassword(broker());
    expect(await take('after')).toEqual({ kind: 'throttled', retryAfterSeconds: 86_400, account: true });
    expect(await limiter().attempts('password-check-day:account:1'), 'a refused take counts no password check').toBe(0);
    expect(await take('other', 2), 'the cap is the account’s own').toBeUndefined();
    const fresh = await browser(false);

    await fresh.send('/attempt', { password: 'a new password' });
    expect(await fresh.check('a new password'), 'the password checks are open').toMatchObject({ checked: 'ok' });
    clock.travel({ seconds: 3601 });
    expect(await take('an hour later'), 'the window is a day').toMatchObject({ kind: 'throttled', account: true });
  });

  it('a reset leaves the two-factor and passkey counts', async () => {
    const { broker, limiter } = await boot();

    for (let i = 0; i < 50; i++) await limiter().hit('two-factor-day:1', 86_400);
    for (let i = 0; i < 10; i++) await limiter().hit('passkey-confirm:1', 60);
    for (let i = 0; i < 100; i++) await limiter().hit('password-check-day:account:1', 86_400);
    await resetPassword(broker());
    expect(await limiter().attempts('two-factor-day:1')).toBe(50);
    expect(await limiter().attempts('passkey-confirm:1')).toBe(10);
    expect(await limiter().attempts('password-check-day:account:1')).toBe(0);
  });

  it('counts an empty password as nothing', async () => {
    const { browser, verified } = await boot();
    const { check } = await browser(true);

    for (let i = 0; i < 10; i++) expect(await check('')).toMatchObject({ checked: { kind: 'invalid-password' } });
    expect(await check('secret')).toMatchObject({ checked: 'ok' });
    expect(verified).toEqual(['secret']);
  });

  it('throws on a route without a signed-in user', async () => {
    const { browser } = await boot();
    const { send } = await browser(false);

    expect((await send('/check-unguarded')).status).toBe(500);
  });
});

describe('Signing in without a rate limiter', () => {
  const bootWithout = (bindUsers: boolean) =>
    createApplication(
      {
        root: import.meta.dirname,
        discover: false,
        providers: [
          EncryptionServiceProvider,
          HttpServiceProvider,
          SessionServiceProvider,
          DatabaseServiceProvider,
          AuthServiceProvider,
        ],
      },
      {
        env: {
          NODE_ENV: 'test',
          APP_KEY: generateKey(),
          SESSION_DRIVER: 'memory',
          DB_DATABASE: ':memory:',
          LOG_LEVEL: 'silent',
          HASH_ARGON_MEMORY_KB: '1024',
          HASH_ARGON_TIME: '1',
        },
        override: (container: Container) => {
          if (bindUsers) container.instance(UserProvider, new MemoryUsers<AuthUser>() as UserProvider);
        },
      },
    );

  it('stops the boot of an app with a UserProvider and names the missing package', async () => {
    await expect(bootWithout(true)).rejects.toThrow(/A7.*@marmeon\/cache/s);
  });

  it('leaves an app without authentication alone', async () => {
    await expect(bootWithout(false)).resolves.toBeDefined();
  });
});
