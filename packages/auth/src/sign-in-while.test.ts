import { createApplication, defineModule, listen, type Container } from '@marmeon/core';
import { CacheServiceProvider } from '@marmeon/cache';
import { Connections, DatabaseServiceProvider, Migrator } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider, type HttpContext } from '@marmeon/http';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { CsrfProtection, Session, SessionServiceProvider } from '@marmeon/session';
import { describe, expect, it, vi } from 'vitest';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';
import { COMPLETE_PENDING, SIGN_IN_VERIFIED, SIGN_IN_WHILE } from './auth.ts';
import { NewPassword } from './new-password.ts';
import {
  Auth,
  AuthServiceProvider,
  Hasher,
  SignedIn,
  SignedOut,
  SignInStore,
  TwoFactorState,
  UserProvider,
  type AuthUser,
  type SecondFactor,
} from './index.ts';
import { SIGN_INS_TABLE } from './sign-ins.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import { twoFactorState } from './test-helpers/stores.ts';
import { MemoryUsers } from './test-helpers/users.ts';

const ada: AuthUser = { id: 1, name: 'Ada', email: 'ada@example.com' };
const heard: string[] = [];

class RecordIn {
  handle() {
    heard.push('in');
  }
}

class RecordOut {
  handle() {
    heard.push('out');
  }
}

/** What the check of the request under test does before it answers. */
type Check = () => Promise<boolean>;

let check: Check;

class While extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle() {
    let outcome: string;

    try {
      outcome = await this.#auth[SIGN_IN_WHILE](ada, () => check());
    } catch (error) {
      outcome = `threw: ${(error as Error).message}`;
    }

    return {
      outcome,
      pending: this.#auth.pendingSecondFactor() !== undefined,
      user: (await this.#auth.user())?.id ?? null,
    };
  }
}

/** A caller that hands no check over, as JavaScript or a cast can. */
class Unchecked extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle() {
    const outcome = await this.#auth[SIGN_IN_WHILE](ada, undefined as never).catch(
      (error: unknown) => `threw: ${(error as Error).message}`,
    );

    return { outcome, user: (await this.#auth.user())?.id ?? null };
  }
}

class Login extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle(ctx: HttpContext) {
    const { password } = (await ctx.input()) as { password: string };
    const result = await this.#auth.attempt(ada.email!, password);

    return { kind: result.ok ? 'ok' : result.error.kind };
  }
}

class Cart extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  async handle(ctx: HttpContext) {
    const { put } = (await ctx.input()) as { put?: string };

    if (put !== undefined) this.#session.put('cart', put);

    return { cart: this.#session.get('cart') ?? null };
  }
}

class Plain extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle() {
    return { outcome: await this.#auth.signIn(ada) };
  }
}

class Me extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle() {
    return { user: (await this.#auth.user())?.id ?? null };
  }
}

/** Finishes a waiting sign-in as the second factor does. */
class Complete extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle() {
    return { ok: (await this.#auth[COMPLETE_PENDING](1)).ok };
  }
}

/** A passkey sign-in, as far as `Auth` is concerned: the account is already proven. */
class Passkey extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle() {
    return { ok: (await this.#auth[SIGN_IN_VERIFIED](1)).ok };
  }
}

const routes = openRoutes((Route) => {
  Route.post('/while', While);
  Route.post('/while-unchecked', Unchecked);
  Route.post('/login', Login);
  Route.post('/cart', Cart);
  Route.post('/sign-in', Plain);
  Route.post('/me', Me);
  Route.post('/complete', Complete);
  Route.post('/passkey', Passkey);
});

/** `factors`: what each read of the account's second factors answers, instead of `totp`'s fixed answer. */
async function boot(options: { totp?: boolean; factors?: () => Promise<readonly SecondFactor[]> } = {}) {
  heard.length = 0;
  check = async () => true;
  const users = new MemoryUsers<AuthUser & { id: number }>();
  const application = await createApplication(
    {
      root: workspaceTempDir('marmeon-sign-in-while-'),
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
          name: 'sign-in-while-test',
          routes,
          migrations: new URL('./__fixtures__/migrations/', import.meta.url),
          listeners: [listen(SignedIn, RecordIn), listen(SignedOut, RecordOut)],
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
        CACHE_DRIVER: 'memory',
        DB_DATABASE: ':memory:',
        HASH_ARGON_MEMORY_KB: '1024',
        HASH_ARGON_TIME: '1',
        AUTH_LOGIN_ATTEMPTS_PER_MINUTE: '60',
        AUTH_ACCOUNT_SIGN_INS_PER_DAY: '10',
      },
      override: (container: Container) => {
        container.make(CsrfProtection).disable();
        container.instance(UserProvider, users as never);
        if (options.totp) container.instance(TwoFactorState, twoFactorState({ factors: async () => ['totp'] }));
        if (options.factors) container.instance(TwoFactorState, twoFactorState({ factors: options.factors }));
      },
    },
  );

  await application.container.make(Migrator).migrate();
  users.add(ada as AuthUser & { id: number }, await application.container.make(Hasher).make('secret'));
  const kernel = createHttpKernel(application);
  const jar = new Map<string, string>();
  const send = async <T = Record<string, unknown>>(path: string, body: unknown = {}): Promise<T> => {
    const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
    const response = await kernel.request(path, {
      method: 'POST',
      headers: { cookie, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(';');
      const [name, value] = pair!.split('=') as [string, string];

      jar.set(name, value);
    }

    return (await response.json()) as T;
  };
  const rows = async () =>
    (await application.container.make(Connections).get<any>().selectFrom(SIGN_INS_TABLE).select('id').execute()).length;
  /** Uses up the account's daily count, short of the ceiling by nothing: the next password sign-in is throttled unless something clears it. */
  const useUpTheCount = async () => {
    for (let i = 0; i < 10; i++) expect(await send('/login', { password: 'wrong' })).toEqual({ kind: 'invalid-credentials' });
  };

  return { application, users, send, rows, useUpTheCount };
}

type World = Awaited<ReturnType<typeof boot>>;

/** Answers each call with the next of `answers`: a value, or an error to throw. */
function inTurn<T>(...answers: (T | Error)[]): () => Promise<T> {
  return async () => {
    const answer = answers.shift()!;

    if (answer instanceof Error) throw answer;

    return answer;
  };
}

/** A second factor that is switched on between the first read of a sign-in and the second. */
const switchedOn = () => inTurn<readonly SecondFactor[]>([], ['totp'], ['totp'], ['totp']);

describe('Auth[SIGN_IN_WHILE]', () => {
  it('signs nobody in and leaves no trace when the check refuses', async () => {
    const world = await boot();

    await world.useUpTheCount();
    await world.send('/cart', { put: 'book' });
    check = async () => false;

    expect(await world.send('/while')).toEqual({ outcome: 'refused', pending: false, user: null });
    expect(heard).toEqual([]);
    expect(await world.rows()).toBe(0);
    expect(await world.send('/cart')).toEqual({ cart: 'book' });
    expect(await world.send('/login', { password: 'secret' })).toEqual({ kind: 'throttled' });
  });

  it('keeps no waiting second factor when the check refuses', async () => {
    const world = await boot({ totp: true });

    check = async () => false;

    expect(await world.send('/while')).toEqual({ outcome: 'refused', pending: false, user: null });
    expect(heard).toEqual([]);
    expect(await world.rows()).toBe(0);
  });

  it('refuses an answer that is not exactly true, and a call without a check', async () => {
    const world = await boot();

    check = async () => 'no' as never;
    expect(await world.send('/while')).toEqual({ outcome: 'refused', pending: false, user: null });
    let asked = 0;

    check = async () => (asked++ === 0 ? true : ('no' as never));
    expect(await world.send('/while')).toEqual({ outcome: 'refused', pending: false, user: null });
    expect(asked).toBe(2);
    expect(await world.send('/while-unchecked')).toEqual({
      outcome: 'threw: auth[SIGN_IN_WHILE]() needs a check to ask.',
      user: null,
    });
    expect(heard).toEqual([]);
  });

  it('signs nobody in and leaves no trace when the check throws', async () => {
    const world = await boot();

    await world.useUpTheCount();
    await world.send('/cart', { put: 'book' });
    check = async () => {
      throw new Error('check broke');
    };

    expect(await world.send('/while')).toEqual({ outcome: 'threw: check broke', pending: false, user: null });
    expect(heard).toEqual([]);
    expect(await world.rows()).toBe(0);
    expect(await world.send('/cart')).toEqual({ cart: 'book' });
    expect(await world.send('/login', { password: 'secret' })).toEqual({ kind: 'throttled' });
  });

  it('keeps no waiting second factor when the check throws', async () => {
    const world = await boot({ totp: true });

    check = async () => {
      throw new Error('check broke');
    };

    expect(await world.send('/while')).toEqual({ outcome: 'threw: check broke', pending: false, user: null });
  });

  it('signs in, announces it once and clears the count when the check holds', async () => {
    const world = await boot();

    await world.useUpTheCount();

    expect(await world.send('/while')).toEqual({ outcome: 'signed-in', pending: false, user: 1 });
    expect(heard).toEqual(['in']);
    expect(await world.rows()).toBe(1);
    expect(await world.send('/login', { password: 'secret' })).toEqual({ kind: 'ok' });
  });

  it('answers two-factor-required for an account with a second factor when the check holds', async () => {
    const world = await boot({ totp: true });

    expect(await world.send('/while')).toEqual({ outcome: 'two-factor-required', pending: true, user: null });
  });

  it.each([
    ['session key', async (world: World) => void (await world.users.updateSessionKey(1, 'rotated', undefined))],
    [
      'password',
      async ({ application, users }: World) => {
        const hash = await application.container.make(Hasher).make('reset');

        await application.container.make(NewPassword).store(users, 1, hash, 'reset');
      },
    ],
  ])('binds the credentials read before the check: a %s changed after it ends the session', async (_, change) => {
    const world = await boot();

    check = async () => {
      await change(world);

      return true;
    };

    expect(await world.send('/while')).toMatchObject({ outcome: 'signed-in' });
    check = async () => false;
    expect(await world.send('/while')).toMatchObject({ user: null });
  });

  it.each([
    ['refuses', false, 'refused'],
    ['throws', new Error('check broke'), 'threw: check broke'],
  ] as const)('takes the sign-in back without a trace when the second ask %s', async (_, second, outcome) => {
    const world = await boot();

    await world.useUpTheCount();
    await world.send('/cart', { put: 'book' });
    check = inTurn<boolean>(true, second);

    expect(await world.send('/while')).toEqual({ outcome, pending: false, user: null });
    expect(heard).toEqual([]);
    expect(await world.rows()).toBe(0);
    expect(await world.send('/me')).toEqual({ user: null });
    expect(await world.send('/cart')).toEqual({ cart: 'book' });
    expect(await world.send('/login', { password: 'secret' })).toEqual({ kind: 'throttled' });
  });

  it('holds no waiting second factor when the check refuses and a factor was switched on between the reads', async () => {
    const world = await boot({ factors: switchedOn() });

    check = inTurn<boolean>(true, false);

    expect(await world.send('/while')).toEqual({ outcome: 'refused', pending: false, user: null });
    expect(heard).toEqual([]);
    expect(await world.rows()).toBe(0);
  });

  it('keeps the count when a factor switched on between the reads takes a signIn() back', async () => {
    const world = await boot({ factors: switchedOn() });

    await world.useUpTheCount();

    expect(await world.send('/sign-in')).toEqual({ outcome: 'two-factor-required' });
    expect(heard).toEqual([]);
    expect(await world.send('/login', { password: 'secret' })).toEqual({ kind: 'throttled' });
  });

  it('ends the row on a later request when the store refused to end it as the sign-in was taken back', async () => {
    const world = await boot();
    const end = vi.spyOn(world.application.container.make(SignInStore), 'end').mockRejectedValue(new Error('store down'));

    check = inTurn<boolean>(true, false);

    expect(await world.send('/while')).toEqual({ outcome: 'refused', pending: false, user: null });
    expect(await world.rows()).toBe(1);
    end.mockRestore();
    expect(await world.send('/me')).toEqual({ user: null });
    expect(await world.rows()).toBe(0);
  });

  it('clears the count with a right password of attempt()', async () => {
    const world = await boot();

    for (let i = 0; i < 9; i++)
      expect(await world.send('/login', { password: 'wrong' })).toEqual({ kind: 'invalid-credentials' });
    expect(await world.send('/login', { password: 'secret' })).toEqual({ kind: 'ok' });
    expect(await world.send('/login', { password: 'wrong' })).toEqual({ kind: 'invalid-credentials' });
  });

  it('clears a used-up count when the second factor completes a held sign-in', async () => {
    const world = await boot({ totp: true });

    await world.useUpTheCount();
    expect(await world.send('/while')).toEqual({ outcome: 'two-factor-required', pending: true, user: null });
    expect(await world.send('/complete')).toEqual({ ok: true });
    expect(await world.send('/login', { password: 'wrong' })).toEqual({ kind: 'invalid-credentials' });
  });

  it('clears a used-up count with a passkey sign-in', async () => {
    const world = await boot();

    await world.useUpTheCount();
    expect(await world.send('/passkey')).toEqual({ ok: true });
    expect(await world.send('/login', { password: 'wrong' })).toEqual({ kind: 'invalid-credentials' });
  });
});
