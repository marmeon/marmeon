import { Clock, createApplication, defineModule, type Container } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { CacheServiceProvider, RateLimiter } from '@marmeon/cache';
import { DatabaseServiceProvider, Migrator } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider, type HttpContext } from '@marmeon/http';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { CsrfProtection, SessionServiceProvider } from '@marmeon/session';
import { describe, expect, it } from 'vitest';
import {
  Auth,
  AuthServiceProvider,
  Hasher,
  PasswordBroker,
  takePasswordCheck,
  UserProvider,
  type AuthUser,
  type PasswordHash,
} from './index.ts';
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
    const { password = 'secret' } = (await ctx.input()) as { password?: string };

    return { ok: (await this.#auth.attempt('ada@example.com', password)).ok }; // a typed password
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
  Route.post('/check-unguarded', UnguardedCheckController);
});

async function boot(clock?: TestClock) {
  const users = new MemoryUsers<AuthUser>();

  users.add(ada);
  const verified: string[] = [];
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
          dummyVerify: hasher.dummyVerify.bind(hasher),
          failureFloorMs: hasher.failureFloorMs.bind(hasher),
          verify: (password: string, hash: PasswordHash) => {
            verified.push(password);

            return hasher.verify(password, hash);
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

    return { check, send };
  };

  return {
    browser,
    verified,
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
