/**
 * What each change of a sign-in leaves in the session, for the app guard and a package guard with the same id in both tables. Every
 * case compares the complete set of sign-in fields of both guards, so a field nobody classified shows up.
 */
import { CacheServiceProvider } from '@marmeon/cache';
import { createApplication, defineModule, listen, type Container, type ServiceProvider } from '@marmeon/core';
import { Connections, DatabaseServiceProvider, Migrator } from '@marmeon/database';
import { Encrypter, EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider, type HttpContext } from '@marmeon/http';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { CsrfProtection, SessionServiceProvider, SessionStore, sessionKey } from '@marmeon/session';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMPLETE_PENDING, SIGN_IN_VERIFIED, SIGN_IN_WHILE } from './auth.ts';
import { defineGuard, type GuardAuth } from './define-guard.ts';
import { APP_GUARD_NAMES, guardNames, type GuardNames } from './guard-names.ts';
import {
  Auth,
  AuthServiceProvider,
  Hasher,
  SignedIn,
  TwoFactorState,
  TwoFactorStore,
  UserProvider,
  type AuthUser,
} from './index.ts';
import { SessionFingerprints } from './fingerprint.ts';
import { DatabaseSignIns } from './sign-ins.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import { MemoryUsers } from './test-helpers/users.ts';
import { TwoFactor } from './two-factor/two-factor.ts';
import type { SecondFactor } from './two-factor/state.ts';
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
  settings: { loginAttemptsPerMinute: 60, accountSignInsPerDay: 1000 },
});

type OfficeAuth = GuardAuth<OfficeUser>;
const OfficeAuth = OfficeGuard.Auth;

class OfficeProvider implements ServiceProvider {
  register(container: Container): void {
    OfficeGuard.register(container);
  }
}

type Who = 'app' | 'office';

const NAMES: Record<Who, GuardNames> = { app: APP_GUARD_NAMES, office: guardNames('office') };
const SIGN_INS: Record<Who, string> = { app: 'sign_ins', office: 'office_sign_ins' };
const USERS = { app, office };

/** Actions that ask `user()` before and after one change, in one request; `elsewhere` changes the account's session key. */
async function ask(
  auth: Auth,
  user: AuthUser,
  action: string,
  elsewhere: () => void,
): Promise<Record<string, unknown> | undefined> {
  const id = async () => (await auth.user())?.id ?? null;

  switch (action) {
    case 'held-and-ask': {
      const before = await id();
      const done = await auth.attempt('ada@example.com', 'secret');

      return { before, held: !done.ok && done.error.kind, after: await id() };
    }

    case 'ended-and-ask': {
      const before = await id();

      elsewhere();

      return { before, rotated: await auth.updateSessionKey(), after: await id() };
    }

    case 'sign-in-and-rotate':
      await auth.signIn(user);

      return { rotated: await auth.updateSessionKey() };
    case 'unbound-and-ask': {
      const before = await id();

      vi.spyOn(SessionFingerprints.prototype, 'of').mockImplementation(() => {
        throw new Error('no fingerprint');
      });
      const threw = await auth.signIn(user).then(
        () => undefined,
        (error: Error) => error.message,
      );

      return { before, threw, after: await id() };
    }

    case 'remember-and-ask': {
      const before = await id();
      const threw = await auth.attempt('ada@example.com', 'secret', { remember: true }).then(
        () => undefined,
        (error: Error) => error.message,
      );

      return { before, threw, after: await id() };
    }

    default:
      return undefined;
  }
}

/** One action of a guard's `Auth`, named by the request: both guards run the same ones. A throw is answered, so the session is saved. */
async function act(auth: Auth, user: AuthUser, ctx: HttpContext, elsewhere: () => void): Promise<Record<string, unknown>> {
  const body = (await ctx.input()) as { remember?: boolean; answers?: boolean[] };

  try {
    switch (ctx.request.headers.get('x-action')) {
      case 'attempt': {
        const done = await auth.attempt('ada@example.com', 'secret', { remember: body.remember === true });

        return done.ok ? { ok: true } : { ok: false, kind: done.error.kind };
      }

      case 'sign-in':
        return { done: await auth.signIn(user) };
      case 'while':
        return { done: await auth[SIGN_IN_WHILE](user, async () => body.answers!.shift()!) };
      case 'complete':
        return { ok: (await auth[COMPLETE_PENDING](1)).ok };
      case 'passkey':
        return { ok: (await auth[SIGN_IN_VERIFIED](1)).ok };
      case 'who':
        return { id: (await auth.user())?.id ?? null };
      case 'sign-out':
        await auth.signOut();

        return { ok: true };
      default:
        return (await ask(auth, user, ctx.request.headers.get('x-action')!, elsewhere)) ?? { error: 'unknown' };
    }
  } catch (error) {
    return { threw: (error as Error).message };
  }
}

class AppAct extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  handle(ctx: HttpContext) {
    return act(this.#auth, app.rows.get(1)!.user, ctx, () => void (app.rows.get(1)!.key = 'another-key'));
  }
}

// The alias and the constant of the same name: the injection reads the type's name and finds the guard's token.
class OfficeAct extends Controller {
  readonly #auth: OfficeAuth;
  constructor(auth: OfficeAuth) {
    super();
    this.#auth = auth;
  }

  handle(ctx: HttpContext) {
    const elsewhere = () => void (office.rows.get(1)!.key = 'another-key');

    return act(this.#auth as never as Auth, office.rows.get(1)!.user as never, ctx, elsewhere);
  }
}

const routes = openRoutes((Route) => {
  Route.post('/app', AppAct);
  Route.post('/office', OfficeAct);
});

/** The `SignedIn` events of the app guard. */
const events: SignedIn[] = [];

class RecordSignedIn {
  handle(event: SignedIn) {
    events.push(event);
  }
}

// What the factor store answers, in turn; then no factor.
let factorAnswers: (readonly SecondFactor[] | Error)[] = [];

const TOTP: readonly SecondFactor[] = ['totp'];
const START = Math.floor(Date.now() / 1000) * 1000;
const REMEMBER_DAYS = 30;

/** Unix seconds now, on the frozen clock. */
const now = () => Math.floor(Date.now() / 1000);
const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: START });
  events.length = 0;
  factorAnswers = [];
  vi.spyOn(TwoFactorStore.prototype, 'factors').mockImplementation(async () => {
    const answer = factorAnswers.shift() ?? [];

    if (answer instanceof Error) throw answer;

    return answer;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function boot() {
  app.rows.clear();
  office.rows.clear();
  const application = await createApplication(
    {
      root: workspaceTempDir('marmeon-guard-state-'),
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
          name: 'guard-state-test',
          routes,
          migrations: new URL('./__fixtures__/migrations/', import.meta.url),
          listeners: [listen(SignedIn, RecordSignedIn)],
        }),
        defineModule({ name: 'office-test', migrations: new URL('./__fixtures__/office-migrations/', import.meta.url) }),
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
        AUTH_REMEMBER_DAYS: String(REMEMBER_DAYS),
      },
      override: (container: Container) => {
        container.make(CsrfProtection).disable();
        container.instance(UserProvider, app as unknown as UserProvider);
        container.bind(TwoFactorState, TwoFactorStore);
      },
    },
  );

  await application.container.make(Migrator).migrate();
  const hash = await application.container.make(Hasher).make('secret');

  app.add({ id: 1, name: 'App Ada', email: 'ada@example.com' }, hash);
  office.add({ id: 1, name: 'Office Ada', email: 'ada@example.com' }, hash);
  const kernel = createHttpKernel(application);
  const store = application.container.make(SessionStore);
  const db = application.container.make(Connections).get<any>() as any;
  const jar = new Map<string, string>();

  const send = async (who: Who, action: string, body: unknown = {}) => {
    const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
    const response = await kernel.request(`/${who}`, {
      method: 'POST',
      headers: { cookie, accept: 'application/json', 'content-type': 'application/json', 'x-action': action },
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
  /** The id of the guard's one sign-in row. */
  const rowId = async (who: Who) => {
    const rows = (await db.selectFrom(SIGN_INS[who]).select('id').execute()) as { id: string }[];

    expect(rows, `${who} has one sign-in row`).toHaveLength(1);

    return rows[0]!.id;
  };

  return { send, jar, stored, edit, rowId, store, db };
}

type Booted = Awaited<ReturnType<typeof boot>>;
type Data = Record<string, unknown>;

/** The sign-in fields of a guard the session holds, by the field's name. */
const stateOf = (data: Data, names: GuardNames): Data =>
  Object.fromEntries(
    Object.entries(names.session)
      .filter(([, key]) => Object.hasOwn(data, key))
      .map(([field, key]) => [field, data[key]]),
  );

/** Puts a stale value under every field of the guard the session does not hold. */
const fill = (data: Data, names: GuardNames): void => {
  const numbers: Record<string, number> = { rememberUntil: now() + 86_400, twoFactorAt: now() - 30, confirmedAt: now() - 30 };

  for (const [field, key] of Object.entries(names.session)) {
    if (!Object.hasOwn(data, key)) data[key] = numbers[field] ?? `stale:${field}`;
  }
};

/** Everything the session holds besides the two guards' fields and the CSRF token, which every new session id replaces. */
const others = (data: Data): Data => {
  const taken = new Set([...Object.values(NAMES.app.session), ...Object.values(NAMES.office.session), '_token']);

  return Object.fromEntries(Object.entries(data).filter(([key]) => !taken.has(key)));
};

/** The fields no change of a sign-in touches, as `fill()` leaves them. */
const W = { webauthn: 'stale:webauthn', intended: 'stale:intended' };

const otherOf = (who: Who): Who => (who === 'app' ? 'office' : 'app');

/** Both guards signed in and every field of both taken, a minute ago; the app's `cart` next to them. */
async function filled(booted: Booted, acting: Who, options: { remember?: boolean } = {}) {
  expect(await booted.send(otherOf(acting), 'attempt')).toEqual({ ok: true });
  expect(await booted.send(acting, 'attempt', options)).toEqual({ ok: true });
  await booted.edit((data) => {
    fill(data, NAMES.app);
    fill(data, NAMES.office);
    data.cart = ['apple'];
  });
  later(60);

  return booted.stored();
}

/** The other guard and every other key are what they were. */
const expectRestUntouched = (after: Data, before: Data, acting: Who) => {
  const other = NAMES[otherOf(acting)];

  expect(stateOf(after, other)).toEqual(stateOf(before, other));
  expect(others(after)).toEqual(others(before));
};

/** What every sign-in writes anew; `previous` is the session before it. */
const base = async (booted: Booted, who: Who, previous: Data, fingerprint: unknown) => ({
  id: 1,
  password: fingerprint,
  signedInAt: now(),
  signIn: await booted.rowId(who),
  // A new random key, never the one before.
  throttleKey: expect.stringMatching(new RegExp(`^(?!${String(stateOf(previous, NAMES[who]).throttleKey)}$)[\\w-]{22}$`)),
});

/** A stale fingerprint, so that a sign-in that leaves the old one is seen; the real one is answered. */
async function staleFingerprint(booted: Booted, who: Who): Promise<unknown> {
  const real = stateOf(await booted.stored(), NAMES[who]).password;

  expect(real).toEqual(expect.any(String));
  await booted.edit((data) => void (data[NAMES[who].session.password] = 'stale:password'));

  return real;
}

const expectNewSignIn = (after: Data, before: Data, who: Who) =>
  expect(stateOf(after, NAMES[who]).signIn).not.toBe(stateOf(before, NAMES[who]).signIn);

describe.each(['app', 'office'] as const)('what a change of the sign-in of the %s guard leaves in the session', (who) => {
  const names = NAMES[who];

  it('attempt() as a guest who has only a challenge and an intended page', async () => {
    const booted = await boot();

    expect(await booted.send(otherOf(who), 'attempt')).toEqual({ ok: true });
    await booted.edit((data) => {
      fill(data, NAMES[otherOf(who)]);
      data[names.session.webauthn] = W.webauthn;
      data[names.session.intended] = W.intended;
      data.cart = ['apple'];
    });
    later(60);
    const before = await booted.stored();

    expect(stateOf(before, names)).toEqual(W);
    expect(await booted.send(who, 'attempt')).toEqual({ ok: true });
    const after = await booted.stored();

    expect(stateOf(after, names)).toEqual({
      ...(await base(booted, who, before, expect.any(String))),
      confirmedAt: now(),
      typedPassword: true,
      ...W,
    });
    expectRestUntouched(after, before, who);
  });

  it('attempt() over a filled sign-in', async () => {
    const booted = await boot();

    await filled(booted, who);
    const fingerprint = await staleFingerprint(booted, who);
    const before = await booted.stored();

    expect(await booted.send(who, 'attempt')).toEqual({ ok: true });
    const after = await booted.stored();

    expect(stateOf(after, names)).toEqual({
      ...(await base(booted, who, before, fingerprint)),
      confirmedAt: now(),
      typedPassword: true,
      ...W,
    });
    expectNewSignIn(after, before, who);
    expectRestUntouched(after, before, who);
  });

  it('signIn() over a filled sign-in', async () => {
    const booted = await boot();

    await filled(booted, who);
    const fingerprint = await staleFingerprint(booted, who);
    const before = await booted.stored();

    expect(await booted.send(who, 'sign-in')).toEqual({ done: 'signed-in' });
    const after = await booted.stored();

    expect(stateOf(after, names)).toEqual({ ...(await base(booted, who, before, fingerprint)), ...W });
    expectNewSignIn(after, before, who);
    expectRestUntouched(after, before, who);
  });

  it('a passkey sign-in over a filled sign-in', async () => {
    const booted = await boot();

    await filled(booted, who);
    const fingerprint = await staleFingerprint(booted, who);
    const before = await booted.stored();

    expect(await booted.send(who, 'passkey')).toEqual({ ok: true });
    const after = await booted.stored();

    expect(stateOf(after, names)).toEqual({
      ...(await base(booted, who, before, fingerprint)),
      confirmedAt: now(),
      twoFactorAt: now(),
      ...W,
    });
    expectNewSignIn(after, before, who);
    expectRestUntouched(after, before, who);
  });

  const waiting = (fingerprint: unknown) => ({
    id: 1,
    fingerprint,
    remember: false,
    via: 'attempt',
    typedAt: now(),
    until: now() + 300,
    failures: 0,
    factors: TOTP,
  });

  it('held over a filled sign-in', async () => {
    const booted = await boot();
    const before = await filled(booted, who);

    factorAnswers = [TOTP];
    expect(await booted.send(who, 'attempt')).toEqual({ ok: false, kind: 'two-factor-required' });
    const after = await booted.stored();

    expect(stateOf(after, names)).toStrictEqual({ pending: waiting(stateOf(before, names).password), ...W });
    expectRestUntouched(after, before, who);
  });

  it('held again while one waits', async () => {
    const booted = await boot();
    const start = await filled(booted, who);

    factorAnswers = [TOTP, TOTP];
    expect(await booted.send(who, 'attempt')).toMatchObject({ kind: 'two-factor-required' });
    later(60);
    const before = await booted.stored();

    expect(await booted.send(who, 'attempt')).toMatchObject({ kind: 'two-factor-required' });
    const after = await booted.stored();

    expect(stateOf(after, names)).toStrictEqual({ pending: waiting(stateOf(start, names).password), ...W });
    expectRestUntouched(after, before, who);
  });

  it('completing an attempt() wait a minute later', async () => {
    const booted = await boot();
    const start = await filled(booted, who);
    const typedAt = now();

    factorAnswers = [TOTP];
    expect(await booted.send(who, 'attempt')).toMatchObject({ kind: 'two-factor-required' });
    later(60);
    const before = await booted.stored();

    expect(await booted.send(who, 'complete')).toEqual({ ok: true });
    const after = await booted.stored();

    expect(stateOf(after, names)).toEqual({
      ...(await base(booted, who, start, stateOf(start, names).password)),
      signedInAt: typedAt,
      confirmedAt: typedAt,
      typedPassword: true,
      twoFactorAt: now(),
      ...W,
    });
    expectNewSignIn(after, start, who);
    expectRestUntouched(after, before, who);
  });

  it('completing a signIn() wait', async () => {
    const booted = await boot();
    const start = await filled(booted, who);

    factorAnswers = [TOTP];
    expect(await booted.send(who, 'sign-in')).toEqual({ done: 'two-factor-required' });
    later(60);
    const before = await booted.stored();

    expect(await booted.send(who, 'complete')).toEqual({ ok: true });
    const after = await booted.stored();

    expect(stateOf(after, names)).toEqual({
      ...(await base(booted, who, start, stateOf(start, names).password)),
      twoFactorAt: now(),
      ...W,
    });
    expectNewSignIn(after, start, who);
    expectRestUntouched(after, before, who);
  });

  it('a factor switched on between the two reads', async () => {
    const booted = await boot();
    const before = await filled(booted, who);

    factorAnswers = [[], TOTP];
    expect(await booted.send(who, 'attempt')).toEqual({ ok: false, kind: 'two-factor-required' });
    const after = await booted.stored();

    expect(stateOf(after, names)).toStrictEqual({ pending: waiting(stateOf(before, names).password), ...W });
    expectRestUntouched(after, before, who);
  });

  it('a check of SIGN_IN_WHILE that no longer holds after the sign-in, over a filled sign-in', async () => {
    const booted = await boot();
    const before = await filled(booted, who);

    expect(await booted.send(who, 'while', { answers: [true, false] })).toEqual({ done: 'refused' });
    const after = await booted.stored();

    expect(stateOf(after, names)).toEqual(W);
    expectRestUntouched(after, before, who);
  });

  it('a second read of the factors that throws, over a filled sign-in', async () => {
    const booted = await boot();
    const before = await filled(booted, who);

    factorAnswers = [[], new Error('factor store down')];
    expect(await booted.send(who, 'attempt')).toEqual({ threw: 'factor store down' });
    const after = await booted.stored();

    expect(stateOf(after, names)).toEqual(W);
    expectRestUntouched(after, before, who);
  });

  it('a factor switched on, then a remember-me token that cannot be removed', async () => {
    const booted = await boot();
    const before = await filled(booted, who);
    const forget = vi.spyOn(DatabaseSignIns.prototype, 'forgetToken').mockImplementation(async () => {
      throw new Error('token store down');
    });

    factorAnswers = [[], TOTP];
    expect(await booted.send(who, 'attempt', { remember: true })).toEqual({ threw: 'token store down' });
    expect(forget).toHaveBeenCalled();
    const after = await booted.stored();

    expect(stateOf(after, names)).toStrictEqual({
      pending: { ...waiting(stateOf(before, names).password), remember: true },
      ...W,
    });
    expectRestUntouched(after, before, who);
  });

  it('user() knows nobody in the request whose sign-in is held', async () => {
    const booted = await boot();

    await filled(booted, who);
    factorAnswers = [TOTP];
    expect(await booted.send(who, 'held-and-ask')).toEqual({ before: 1, held: 'two-factor-required', after: null });
  });

  it('user() knows nobody in the request whose updateSessionKey() finds the session over', async () => {
    const booted = await boot();

    await filled(booted, who);
    expect(await booted.send(who, 'ended-and-ask')).toEqual({ before: 1, rotated: false, after: null });
  });

  it('updateSessionKey() works in the request that signed in', async () => {
    const booted = await boot();

    expect(await booted.send(who, 'sign-in-and-rotate')).toEqual({ rotated: true });
  });

  /** A remember-me token the cookie jar refuses to queue. */
  const refuseToken = () => vi.spyOn(DatabaseSignIns.prototype, 'issueToken').mockResolvedValue(null as never);
  const JAR_REFUSES = expect.stringContaining('the value must be a string');

  it('a remember-me cookie the jar refuses leaves the former sign-in as it was, and no new row', async () => {
    const booted = await boot();
    const before = await filled(booted, who);
    const row = await booted.rowId(who);

    refuseToken();
    expect(await booted.send(who, 'remember-and-ask')).toEqual({ before: 1, threw: JAR_REFUSES, after: 1 });
    const after = await booted.stored();

    expect(stateOf(after, names)).toStrictEqual(stateOf(before, names));
    expect(await booted.rowId(who)).toBe(row);
    expectRestUntouched(after, before, who);
  });

  it('a remember-me cookie the jar refuses ends a former sign-in with remember-me at the next request', async () => {
    const booted = await boot();
    const before = await filled(booted, who, { remember: true });

    refuseToken();
    expect(await booted.send(who, 'remember-and-ask')).toEqual({ before: 1, threw: JAR_REFUSES, after: 1 });
    expect(stateOf(await booted.stored(), names)).toStrictEqual(stateOf(before, names));
    // The token of the device went first, and its row with it.
    expect(await booted.db.selectFrom(SIGN_INS[who]).select('id').execute()).toEqual([]);
    expect(await booted.send(who, 'who')).toEqual({ id: null });
  });

  it('a remember-me cookie the jar refuses leaves a guest without any sign-in field', async () => {
    const booted = await boot();

    expect(await booted.send(otherOf(who), 'attempt')).toEqual({ ok: true });
    const before = await booted.stored();

    refuseToken();
    expect(await booted.send(who, 'attempt', { remember: true })).toEqual({ threw: JAR_REFUSES });
    const after = await booted.stored();

    expect(stateOf(after, names)).toStrictEqual({});
    expect(await booted.db.selectFrom(SIGN_INS[who]).select('id').execute()).toEqual([]);
    expectRestUntouched(after, before, who);
  });

  it.each<[string, readonly SecondFactor[]]>([
    ['a sign-in', []],
    ['a sign-in that a factor holds', TOTP],
  ])('%s whose fingerprint cannot be computed leaves nobody, in the session and in the request', async (_name, factors) => {
    const booted = await boot();
    const before = await filled(booted, who);

    factorAnswers = [factors];
    expect(await booted.send(who, 'unbound-and-ask')).toEqual({ before: 1, threw: 'no fingerprint', after: null });
    const after = await booted.stored();

    expect(stateOf(after, names)).toStrictEqual(W);
    expectRestUntouched(after, before, who);
  });

  describe.each([
    ['without a factor', false],
    ['with a factor on', true],
  ])('a restore by the remember-me cookie, %s', (_name, factor) => {
    it('leaves a new sign-in in the row of the token', async () => {
      const booted = await boot();
      const tokenMadeAt = now();

      await filled(booted, who, { remember: true });
      const fingerprint = await staleFingerprint(booted, who);
      const stale = await booted.stored();

      await booted.edit((data) => void delete data[names.session.id]);
      const before = await booted.stored();

      if (factor) factorAnswers = [TOTP];
      expect(await booted.send(who, 'who')).toEqual({ id: 1 });
      const after = await booted.stored();

      expect(stateOf(after, names)).toEqual({
        ...(await base(booted, who, before, fingerprint)),
        signIn: stateOf(stale, names).signIn,
        viaRemember: true,
        rememberUntil: tokenMadeAt + REMEMBER_DAYS * 86_400,
        ...(factor ? { twoFactorAt: tokenMadeAt } : {}),
        ...W,
      });
      expectRestUntouched(after, before, who);
    });
  });

  it('a session from before the sign-in time was kept gets one', async () => {
    const booted = await boot();

    await filled(booted, who);
    await booted.edit((data) => void delete data[names.session.signedInAt]);
    const before = await booted.stored();

    expect(await booted.send(who, 'who')).toEqual({ id: 1 });
    const after = await booted.stored();
    const { confirmedAt, typedPassword, ...kept } = stateOf(before, names);

    expect([confirmedAt, typedPassword]).toEqual([expect.any(Number), true]);
    expect(stateOf(after, names)).toEqual({ ...kept, signedInAt: now() });
    expectRestUntouched(after, before, who);
  });

  const expectNobody = (after: Data) => {
    expect(stateOf(after, NAMES.app)).toEqual({});
    expect(stateOf(after, NAMES.office)).toEqual({});
    // `_v` is the session's own format version: nothing of the app's is left.
    expect(others(after)).toEqual({ _v: 1 });
  };

  it('sign-out empties both guards and the app’s data', async () => {
    const booted = await boot();

    await filled(booted, who);
    expect(await booted.send(who, 'sign-out')).toEqual({ ok: true });
    expectNobody(await booted.stored());
  });

  it('a changed session key of the account ends both guards, as a sign-out does', async () => {
    const booted = await boot();

    await filled(booted, who);
    USERS[who].rows.get(1)!.key = 'another-key';
    expect(await booted.send(who, 'who')).toEqual({ id: null });
    expectNobody(await booted.stored());
  });
});

describe('SignedIn of the app guard is heard once the store holds the session', () => {
  /** Records each write of the session store with the number of events heard by then. */
  const watchStore = (store: SessionStore) => {
    const heardAtWrite: number[] = [];
    const write = store.write.bind(store);

    vi.spyOn(store, 'write').mockImplementation(async (...args) => {
      heardAtWrite.push(events.length);

      return write(...args);
    });

    return heardAtWrite;
  };

  it('for a completed wait', async () => {
    const booted = await boot();

    factorAnswers = [TOTP];
    expect(await booted.send('app', 'attempt')).toMatchObject({ kind: 'two-factor-required' });
    expect(events).toEqual([]);
    const heardAtWrite = watchStore(booted.store);

    expect(await booted.send('app', 'complete')).toEqual({ ok: true });
    expect(heardAtWrite.at(-1)).toBe(0);
    expect(events).toEqual([expect.any(SignedIn)]);
  });

  it('for a restore by the remember-me cookie', async () => {
    const booted = await boot();

    expect(await booted.send('app', 'attempt', { remember: true })).toEqual({ ok: true });
    await booted.edit((data) => void delete data[NAMES.app.session.id]);
    events.length = 0;
    const heardAtWrite = watchStore(booted.store);

    expect(await booted.send('app', 'who')).toEqual({ id: 1 });
    expect(heardAtWrite.at(-1)).toBe(0);
    expect(events).toEqual([expect.any(SignedIn)]);
  });

  it.each([
    ['held for a factor', [TOTP], 'attempt', {}, { ok: false, kind: 'two-factor-required' }],
    ['held by a factor switched on meanwhile', [[], TOTP], 'attempt', {}, { ok: false, kind: 'two-factor-required' }],
    ['taken back by a check that no longer holds', [], 'while', { answers: [true, false] }, { done: 'refused' }],
    ['taken back by a second read that throws', [[], new Error('down')], 'attempt', {}, { threw: 'down' }],
  ] as const)('not at all for a sign-in that is %s', async (_name, factors, action, body, answer) => {
    const booted = await boot();

    // A session that is written whatever happens, so that a queued event would be heard.
    expect(await booted.send('office', 'attempt')).toEqual({ ok: true });
    const heardAtWrite = watchStore(booted.store);

    factorAnswers = [...factors];
    expect(await booted.send('app', action, body)).toEqual(answer);
    expect(heardAtWrite.length).toBeGreaterThan(0);
    expect(events).toEqual([]);
  });
});
