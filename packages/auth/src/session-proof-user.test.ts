import { CacheServiceProvider } from '@marmeon/cache';
import { createApplication, defineModule, Logger, type ApplicationDefinition, type Container } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider, type HttpContext } from '@marmeon/http';
import { Router, type RouteBinder, type RouteDefinitions } from '@marmeon/router';
import { createHttpKernel } from '@marmeon/server';
import { CsrfProtection, Session, SessionServiceProvider } from '@marmeon/session';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { defineGuard, type Guard } from './define-guard.ts';
import { defineGuardSlot } from './guard-slot.ts';
import { APP_GUARD_NAMES, guardNames } from './guard-names.ts';
import { AUTH_SESSION_KEYS } from './session-keys.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import { accessTokenStore, signInStore, twoFactorState } from './test-helpers/stores.ts';
import { MemoryUsers } from './test-helpers/users.ts';
import { confirmedSecondFactor, twoFactor, TwoFactor } from './two-factor/index.ts';
import {
  AccessTokenStore,
  Auth,
  authenticate,
  AuthServiceProvider,
  confirmedPassword,
  Hasher,
  SignInStore,
  TwoFactorState,
  UserProvider,
  verified,
  type AccessToken,
  type Authenticated,
  type AuthUser,
  type RememberedDevice,
} from './index.ts';

const A = 1;
const B = 2;

const PROOFS = {
  'confirmedPassword()': () => confirmedPassword(),
  'twoFactor()': () => twoFactor({ setup: 'two.setup', verify: 'two.verify' }),
  'confirmedSecondFactor()': () => confirmedSecondFactor({ verify: 'two.verify' }),
} as const;

type Proof = keyof typeof PROOFS;
const ORDERS = ['token first', 'proof first'] as const;

type Order = (typeof ORDERS)[number];
/** Every middleware in both orders. */
const CASES = (Object.keys(PROOFS) as Proof[]).flatMap((proof) => ORDERS.map((order) => ({ proof, order })));

type Register = Parameters<Parameters<typeof openRoutes>[0]>[0];

/** The accounts of the package guard `office`: the same ids as the app's, filled anew by every {@link boot}. */
const officeUsers = new MemoryUsers<AuthUser>();

class OfficeUsers extends MemoryUsers<AuthUser> {
  constructor() {
    super();

    return officeUsers;
  }
}

const OfficeSlot = defineGuardSlot<AuthUser>('office-proofs', { twoFactor: true });

const OfficeGuard = defineGuard('office', {
  users: OfficeUsers,
  tablePrefix: 'office_',
  accessTokens: true,
  twoFactor: TwoFactor,
});

const OFFICE_PROOFS = {
  'confirmedPassword()': () => OfficeGuard.confirmedPassword({ confirmRoute: 'auth.password.confirm' }),
  'twoFactor()': () => OfficeGuard.twoFactor({ setup: 'two.setup', verify: 'two.verify' }),
  'confirmedSecondFactor()': () => OfficeGuard.confirmedSecondFactor({ verify: 'two.verify' }),
} as const;

interface SignInBody {
  readonly confirm?: boolean;
  readonly factor?: boolean;
  readonly remember?: boolean;
  readonly page?: string;
  /** How long ago the sign-in began. */
  readonly signedInHoursAgo?: number;
}

interface Booted {
  readonly routes: (Route: Register) => void;
  readonly middleware?: ApplicationDefinition['middleware'];
  readonly apiRoutes?: (Route: Register) => void;
  /** Runs before the app boots its providers, where a guard slot is bound. */
  readonly bind?: (container: Container) => void;
}

async function boot(options: Booted) {
  const users = new MemoryUsers<AuthUser>();

  users.add({ id: A, name: 'Ada', email: 'ada@example.com', email_verified_at: '2000-01-01' } as AuthUser);
  users.add({ id: B, name: 'Alan', email: 'alan@example.com', email_verified_at: null } as AuthUser);
  officeUsers.rows.clear();
  officeUsers.add({ id: A, name: 'Office Ada', email: 'ada@example.com' } as AuthUser);
  officeUsers.add({ id: B, name: 'Office Alan', email: 'alan@example.com' } as AuthUser);
  /** The office accounts that have a second factor, as {@link factored}. */
  const officeFactored = new Set<number>();
  /** The accounts that have a second factor. Filled after the sign-in, which would otherwise wait for it. */
  const factored = new Set<number>();
  const rows = new Set<string>();
  const remembered = new Map<string, RememberedDevice>();
  let made = 0;
  const signIns = signInStore({
    create: async () => {
      const id = `row-${++made}`.padEnd(22, 'x');

      rows.add(id);

      return id;
    },
    seen: async (_user, id) => rows.has(id),
    end: async (_user, id) => rows.delete(id),
    issueToken: async (userId, id, token) => {
      const cookie = `device-${++made}`;

      remembered.set(cookie, {
        userId,
        signIn: id,
        cookie: undefined,
        expiresAt: token.until,
        createdAt: new Date(),
        fingerprint: token.fingerprint,
      });

      return cookie;
    },
    consume: async (cookie) => {
      const device = remembered.get(cookie);

      return device ? { ok: true, value: device } : { ok: false, error: { kind: 'invalid' } };
    },
    remembered: async (cookie) => remembered.has(cookie),
    forgetToken: async (cookie) => void remembered.delete(cookie),
  });
  let touches = 0;
  const tokens = accessTokenStore({
    find: async (plainText) => {
      const [user] = plainText.split('/');

      if (Number(user) !== A && Number(user) !== B) return undefined;

      return {
        id: Number(user),
        userId: Number(user),
        name: 'test',
        abilities: ['*'],
        lastUsedAt: null,
        expiresAt: null,
        createdAt: '',
      } satisfies AccessToken;
    },
    touch: async () => void touches++,
  });
  const errors: string[] = [];
  const logger = {
    debug() {},
    info() {},
    warn() {},
    error: (message: string) => void errors.push(message),
    child: () => logger,
  } as unknown as Logger;

  class SignInController extends Controller {
    readonly #auth: Auth;
    readonly #session: Session;
    constructor(auth: Auth, session: Session) {
      super();
      this.#auth = auth;
      this.#session = session;
    }

    async handle(ctx: HttpContext<{}, { id: string }>) {
      const body = (await ctx.input()) as SignInBody;
      const now = Math.floor(Date.now() / 1000);

      await this.#auth.signIn((await users.findById(Number(ctx.params.id)))!.user, { remember: body.remember === true });
      if (body.signedInHoursAgo !== undefined)
        this.#session.put(AUTH_SESSION_KEYS.signedInAt, now - body.signedInHoursAgo * 3600);
      if (body.confirm !== false) this.#session.put(AUTH_SESSION_KEYS.confirmedAt, now);
      if (body.factor !== false) this.#session.put(AUTH_SESSION_KEYS.twoFactorAt, now);
      if (body.page !== undefined) this.#session.put(APP_GUARD_NAMES.session.intended, body.page);

      return { ok: true };
    }
  }

  class OfficeSignInController extends Controller {
    static readonly inject = [OfficeGuard.Auth, Session] as const;

    readonly #auth: Auth;
    readonly #session: Session;
    constructor(auth: Auth, session: Session) {
      super();
      this.#auth = auth;
      this.#session = session;
    }

    async handle(ctx: HttpContext<{}, { id: string }>) {
      const body = (await ctx.input()) as SignInBody;
      const now = Math.floor(Date.now() / 1000);
      const names = guardNames('office').session;

      await this.#auth.signIn((await officeUsers.findById(Number(ctx.params.id)))!.user);
      if (body.confirm !== false) this.#session.put(names.confirmedAt, now);
      if (body.factor !== false) this.#session.put(names.twoFactorAt, now);

      return { ok: true };
    }
  }

  class RememberedController extends Controller {
    readonly #session: Session;
    constructor(session: Session) {
      super();
      this.#session = session;
    }

    handle() {
      return { page: this.#session.get(APP_GUARD_NAMES.session.intended) ?? null };
    }
  }

  const routes: RouteDefinitions = openRoutes((Route) => {
    Route.post('/as/:id', SignInController);
    Route.post('/office/as/:id', OfficeSignInController);
    Route.get('/notice', () => 'notice').name('auth.verification.notice');
    Route.get('/remembered', RememberedController);
    Route.get('/login', () => 'login').name('auth.login');
    Route.get('/confirm', () => 'confirm').name('auth.password.confirm');
    Route.get('/setup', () => 'setup').name('two.setup');
    Route.get('/verify', () => 'verify').name('two.verify');
    options.routes(Route);
  });
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [
        EncryptionServiceProvider,
        HttpServiceProvider,
        SessionServiceProvider,
        CacheServiceProvider,
        AuthServiceProvider,
      ],
      modules: [
        defineModule({
          name: 'session-proof-user-test',
          routes,
          ...(options.apiRoutes ? { apiRoutes: openRoutes(options.apiRoutes) } : {}),
        }),
      ],
      ...(options.middleware ? { middleware: options.middleware } : {}),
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
      },
      override: (container: Container) => {
        container.make(CsrfProtection).disable();
        container.instance(Logger, logger);
        container.instance(UserProvider, users);
        container.instance(SignInStore, signIns);
        container.instance(AccessTokenStore, tokens);
        container.instance(
          TwoFactorState,
          twoFactorState({
            factors: async (id) => (factored.has(Number(id)) ? ([{}] as never) : []),
          }),
        );
        const office = OfficeGuard as unknown as Guard;

        OfficeGuard.register(container);
        container.instance(office.tokens.signIns, signIns);
        container.instance(
          office.tokens.totp,
          twoFactorState({ factors: async (id) => (officeFactored.has(Number(id)) ? ([{}] as never) : []) }) as never,
        );
        container.instance(OfficeGuard.AccessTokens, tokens as never);
        options.bind?.(container);
      },
    },
  );
  const kernel = createHttpKernel(application);

  /** A browser: it keeps its cookies. */
  const browser = () => {
    const jar = new Map<string, string>();
    const send = async (path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
      const response = await kernel.request(path, {
        ...init,
        headers: {
          accept: 'application/json',
          ...(jar.size > 0 ? { cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; ') } : {}),
          ...init.headers,
        },
      });

      for (const header of response.headers.getSetCookie()) {
        const [pair] = header.split(';');
        const at = pair!.indexOf('=');
        const name = pair!.slice(0, at);
        const value = pair!.slice(at + 1);

        if (value === '' || /max-age=0/i.test(header)) jar.delete(name);
        else jar.set(name, value);
      }

      return response;
    };

    return {
      send,
      /** Signs `id` in with the proofs `body` names (both without it), then gives the account its factor unless `factor` is `false`. */
      signIn: async (id: number, body: SignInBody = {}, account: { factor?: boolean; headers?: Record<string, string> } = {}) => {
        const response = await send(`/as/${id}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...account.headers },
          body: JSON.stringify(body),
        });

        expect(response.status).toBe(200);
        if (account.factor !== false) factored.add(id);
      },
      /** {@link signIn} for an account of the package guard `office`. */
      officeSignIn: async (id: number, body: SignInBody = {}, account: { factor?: boolean } = {}) => {
        const response = await send(`/office/as/${id}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });

        expect(response.status).toBe(200);
        if (account.factor !== false) officeFactored.add(id);
      },
      page: async (headers: Record<string, string> = {}) =>
        ((await (await send('/remembered', { headers })).json()) as { page: string | null }).page,
    };
  };

  return {
    browser,
    application,
    signIns,
    users,
    factored,
    rows,
    errors,
    touches: () => touches,
  };
}

const bearer = (user: number | string): Record<string, string> => ({ authorization: `Bearer ${user}/*` });

/** What the handlers of {@link guarded} ran, per test. */
let runs = 0;
const whoActs = (ctx: HttpContext) => {
  runs++;

  return { user: (ctx as HttpContext<Authenticated>).user.id };
};

beforeEach(() => void (runs = 0));

/** The proof and the token middleware on the route's list: the token middleware first for `token first`, last for `proof first`. */
function ordered(Route: Register, proof: unknown, order: Order, token: unknown = authenticate('api')) {
  const [first, second] = order === 'token first' ? [token, proof] : [proof, token];

  return Route.middleware(first as never).middleware(second as never);
}

/** `GET` and `POST /x`: the proof and the app's token middleware, in `order`. */
const guarded = (proof: Proof, order: Order) => (Route: Register) => {
  const group = ordered(Route, PROOFS[proof](), order);

  group.get('/x', whoActs);
  group.post('/x', whoActs);
};

type App = Awaited<ReturnType<typeof boot>>;

/** A 500 with the A9 in the log, which it empties: the next refusal has to log its own. */
async function refused(app: App, response: Response, message: RegExp = A9) {
  expect(response.status).toBe(500);
  expect(app.errors.join('\n')).toMatch(message);
  expect(runs).toBe(0);
  app.errors.length = 0;
}

async function passed(response: Response, user: number) {
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ user });
}

const A9 = /\[marmeon:A9\].*let the browser session through, but that does not count for the user of the token/s;
const OFFICE_A9 =
  /\[marmeon:A9\].*of the guard 'office' let the browser session through, but that does not count for the user of the token that authenticateToken\(\) read/s;

type Handles = { handle(ctx: HttpContext, next: (extension?: object) => Promise<Response>): Promise<Response> | Response };
type Class = (new (...args: never[]) => Handles) & { inject: readonly never[] };
const ApiToken = authenticate('api') as unknown as Class;
const OfficeToken = OfficeGuard.authenticateToken() as unknown as Class;

/** A middleware that calls one of the framework's inside its own `handle()`: the route's list does not show it. */
const calls = (Inner: Class) =>
  class {
    static readonly inject = Inner.inject;
    readonly #inner: Handles;
    constructor(...args: never[]) {
      this.#inner = new Inner(...args);
    }

    handle(ctx: HttpContext, next: (extension?: object) => Promise<Response>) {
      return this.#inner.handle(ctx, next);
    }
  };

/** As {@link calls} for a token middleware, which passes the token's user on as `apiUser`. */
const renames = (Inner: Class) =>
  class {
    static readonly inject = Inner.inject;
    readonly #inner: Handles;
    constructor(...args: never[]) {
      this.#inner = new Inner(...args);
    }

    handle(ctx: HttpContext, next: (extension?: object) => Promise<Response>) {
      return this.#inner.handle(ctx, (extension) => {
        const { user, token } = extension as { user: unknown; token: unknown };

        return next({ apiUser: user, token });
      });
    }
  };

/** `verified()` built by hand in a middleware of the app's own, as the starter kit's `ConfirmedAddress` is. */
class ConfirmedAddress {
  static readonly inject = [Router] as const;
  readonly #verified: Handles;
  constructor(router: Router) {
    const Verified = verified() as unknown as new (router: Router) => Handles;

    this.#verified = new Verified(router);
  }

  handle(ctx: HttpContext, next: (extension?: object) => Promise<Response>) {
    return this.#verified.handle(ctx, next);
  }
}

/** Both users of a request: `user` of the session, `apiUser` of the token. */
const bothActing = (ctx: HttpContext) => {
  runs++;
  const { user, apiUser } = ctx as unknown as { user: { id: number }; apiUser: { id: number } };

  return { user: user.id, apiUser: apiUser.id };
};

/** `GET /x` behind `list` in this order, the token middleware among them passing its user on as `apiUser`. */
const renamed =
  (...list: unknown[]) =>
  (Route: Register) => {
    const [first, ...rest] = list;
    let group = Route.middleware(first as never);

    for (const middleware of rest) group = group.middleware(middleware as never);
    group.get('/x', bothActing);
  };

/** The list of a route where `proof` follows `session` and the token middleware runs first or last. */
const around = (order: Order, session: unknown, proof: unknown, token: Class) =>
  order === 'token first' ? [renames(token), session, proof] : [session, proof, renames(token)];

const officeSession = () => OfficeGuard.authenticate({ loginRoute: 'auth.login' });

/** An app's own middleware that signs the office session in and asks its password, and passes the user on as `sessionUser`. */
const HiddenOfficeSudo = (() => {
  const Session = officeSession() as unknown as Class;
  const Sudo = OFFICE_PROOFS['confirmedPassword()']() as unknown as Class;

  return class {
    static readonly inject = [...Session.inject, ...Sudo.inject] as never;
    readonly #session: Handles;
    readonly #sudo: Handles;
    constructor(...args: never[]) {
      this.#session = new Session(...(args.slice(0, Session.inject.length) as never[]));
      this.#sudo = new Sudo(...(args.slice(Session.inject.length) as never[]));
    }

    handle(ctx: HttpContext, next: (extension?: object) => Promise<Response>) {
      return this.#session.handle(ctx, async (extension) => {
        const { user } = extension as { user: unknown };

        return this.#sudo.handle(ctx, () => next({ sessionUser: user }));
      });
    }
  };
})();

const sessionAndToken = (ctx: HttpContext) => {
  runs++;
  const { user, sessionUser } = ctx as unknown as { user: { id: number }; sessionUser: { id: number } };

  return { user: sessionUser.id, apiUser: user.id };
};

describe("the session's proof next to the token of another user", () => {
  it.each(CASES)('refuses $proof of the session next to the token of another user ($order)', async ({ proof, order }) => {
    const app = await boot({ routes: guarded(proof, order) });
    const browser = app.browser();

    await browser.signIn(A);
    const response = await browser.send('/x', { headers: bearer(B) });

    expect(app.errors.join('\n')).toContain(`${proof} let the browser session through`);
    await refused(app, response);
  });

  it.each(CASES)('lets the same person through $proof ($order)', async ({ proof, order }) => {
    const app = await boot({ routes: guarded(proof, order) });
    const browser = app.browser();

    await browser.signIn(A);

    await passed(await browser.send('/x', { headers: bearer(A) }), A);
    expect(app.touches()).toBe(1);
  });

  it.each(CASES)(
    "refuses a browser's form and a visit as it refuses a JSON client, and keeps the remembered page: $proof ($order)",
    async ({ proof, order }) => {
      const app = await boot({ routes: guarded(proof, order) });
      const browser = app.browser();

      await browser.signIn(A, { page: '/wanted' });
      const html = { ...bearer(B), accept: 'text/html' };

      await refused(app, await browser.send('/x', { headers: html }));
      await refused(
        app,
        await browser.send('/x', {
          method: 'POST',
          headers: { ...html, 'content-type': 'application/x-www-form-urlencoded', referer: 'http://localhost/form' },
          body: 'a=1',
        }),
      );
      expect(await browser.page(bearer(A))).toBe('/wanted');
    },
  );

  const missing = [
    {
      what: 'no password confirmation',
      proof: 'confirmedPassword()',
      body: { confirm: false },
      factor: true,
      status: 423,
      answer: { message: 'Password confirmation required.' },
      to: '/confirm',
    },
    {
      what: 'an unproven factor',
      proof: 'twoFactor()',
      body: { factor: false },
      factor: true,
      status: 403,
      answer: { error: 'two_factor_unverified' },
      to: '/verify',
    },
    {
      what: 'no factor at all',
      proof: 'twoFactor()',
      body: {},
      factor: false,
      status: 403,
      answer: { error: 'two_factor_required' },
      to: '/setup',
    },
    {
      what: 'an unproven factor',
      proof: 'confirmedSecondFactor()',
      body: { factor: false },
      factor: true,
      status: 403,
      answer: { error: 'two_factor_unverified' },
      to: '/verify',
    },
  ] as const;

  it.each(missing.flatMap((entry) => ORDERS.map((order) => ({ ...entry, order }))))(
    'keeps the answer of $proof with $what, next to the token of another user ($order)',
    async ({ proof, order, body, factor, status, answer, to }) => {
      const app = await boot({ routes: guarded(proof, order) });
      const browser = app.browser();

      await browser.signIn(A, { ...body, page: '/wanted' }, { factor });
      const visit = await browser.send('/x', { headers: { ...bearer(B), accept: 'text/html' } });

      expect(visit.status).toBe(302);
      expect(visit.headers.get('location')).toBe(to);
      expect(await browser.page(bearer(A))).toBe('/x');

      const json = await browser.send('/x', { headers: bearer(B) });

      expect(json.status).toBe(status);
      expect(await json.json()).toEqual(answer);

      const write = await browser.send('/x', { method: 'POST', headers: bearer(B) });

      expect(write.status).toBe(status);
      expect(await write.json()).toEqual(answer);
      expect(await browser.page(bearer(A))).toBeNull();
      expect(app.errors.join('\n')).not.toMatch(A9);
      expect(runs).toBe(0);
    },
  );

  it('takes a window that runs out before the token is read for the confirmation it was', async () => {
    /** Dates the confirmation five hours back: past `maxAge`, inside the sign-in. */
    class AgesConfirmation {
      static readonly inject = [Session] as const;
      readonly #session: Session;
      constructor(session: Session) {
        this.#session = session;
      }

      handle(_ctx: HttpContext, next: () => Promise<Response>) {
        this.#session.put(AUTH_SESSION_KEYS.confirmedAt, Math.floor(Date.now() / 1000) - 5 * 3600);

        return next();
      }
    }

    const app = await boot({
      routes: (Route) =>
        void Route.middleware(confirmedPassword() as never)
          .middleware(AgesConfirmation)
          .middleware(authenticate('api') as never)
          .get('/x', whoActs),
    });
    const browser = app.browser();

    await browser.signIn(A, { signedInHoursAgo: 6 });

    await passed(await browser.send('/x', { headers: bearer(A) }), A);
  });

  it.each(ORDERS)('refuses an account without a factor next to the token of one that has it (%s)', async (order) => {
    const app = await boot({ routes: guarded('confirmedSecondFactor()', order) });
    const browser = app.browser();

    await browser.signIn(A, {}, { factor: false });
    app.factored.add(B);

    await refused(app, await browser.send('/x', { headers: bearer(B) }));
    await passed(await browser.send('/x', { headers: bearer(A) }), A);
  });

  describe('a window that is open while its sign-in is over', () => {
    const ended: readonly (readonly [string, (app: App) => void])[] = [
      ['its row ended', (app) => app.rows.clear()],
      ['the session key changed', (app) => void (app.users.rows.get(A)!.key = 'another')],
    ];

    it.each(ended)('is no confirmation, token first: %s', async (_what, end) => {
      const app = await boot({ routes: guarded('confirmedPassword()', 'token first') });
      const browser = app.browser();

      await browser.signIn(A);
      end(app);
      const response = await browser.send('/x', { headers: bearer(A) });

      expect(response.status).toBe(423);
      expect(app.errors.join('\n')).not.toMatch(A9);
      expect(runs).toBe(0);
    });

    it.each(ended)('cannot be judged, proof first, and is gone at the next request: %s', async (_what, end) => {
      const app = await boot({ routes: guarded('confirmedPassword()', 'proof first') });
      const browser = app.browser();

      await browser.signIn(A);
      end(app);
      await refused(app, await browser.send('/x', { headers: bearer(A) }));

      expect((await browser.send('/x', { headers: bearer(A) })).status).toBe(423);
    });

    it('is no confirmation after the remember-me cookie has signed in anew', async () => {
      const app = await boot({ routes: guarded('confirmedPassword()', 'token first') });
      const browser = app.browser();

      await browser.signIn(A, { remember: true, signedInHoursAgo: 25 });
      const consume = vi.spyOn(app.signIns, 'consume');
      const response = await browser.send('/x', { headers: bearer(A) });

      expect(response.status).toBe(423);
      expect(consume).toHaveBeenCalledTimes(1);
      expect(app.errors.join('\n')).not.toMatch(A9);
      expect(runs).toBe(0);
    });

    it.each([A, B])('cannot be judged, proof first, when that cookie has signed in anew: token of %i', async (owner) => {
      const app = await boot({ routes: guarded('confirmedPassword()', 'proof first') });
      const browser = app.browser();

      await browser.signIn(A, { remember: true, signedInHoursAgo: 25 });
      const consume = vi.spyOn(app.signIns, 'consume');

      await refused(app, await browser.send('/x', { headers: bearer(owner) }));
      expect(consume).toHaveBeenCalledTimes(1);
    });

    it.each(CASES.filter(({ proof }) => proof !== 'confirmedPassword()'))(
      'keeps the factor for its own user when that cookie has signed in anew: $proof ($order)',
      async ({ proof, order }) => {
        const app = await boot({ routes: guarded(proof, order) });
        const consume = vi.spyOn(app.signIns, 'consume');
        const other = app.browser();

        await other.signIn(A, { remember: true, signedInHoursAgo: 25 }, { factor: false });
        const same = app.browser();

        await same.signIn(A, { remember: true, signedInHoursAgo: 25 });

        await refused(app, await other.send('/x', { headers: bearer(B) }));
        await passed(await same.send('/x', { headers: bearer(A) }), A);
        expect(consume).toHaveBeenCalledTimes(2);
      },
    );
  });

  it.each(Object.keys(PROOFS) as Proof[])('notes no use of a token it refuses after %s', async (proof) => {
    const app = await boot({ routes: guarded(proof, 'proof first') });
    const browser = app.browser();

    await browser.signIn(A);
    await refused(app, await browser.send('/x', { headers: bearer(B) }));

    expect(app.touches()).toBe(0);
  });

  it('looks nobody up without a token of the app', async () => {
    const app = await boot({
      routes: (Route) => {
        Route.middleware(confirmedPassword() as never).get('/alone', () => 'ok');
        guarded('confirmedPassword()', 'proof first')(Route);
      },
      apiRoutes: (Route) => void ordered(Route, confirmedPassword(), 'token first').get('/x', whoActs),
    });
    const browser = app.browser();

    await browser.signIn(A);
    const findById = vi.spyOn(app.users, 'findById');
    const seen = vi.spyOn(app.signIns, 'seen');

    expect((await browser.send('/alone')).status).toBe(200);
    expect((await browser.send('/x')).status).toBe(401);
    expect((await browser.send('/x', { headers: bearer(9) })).status).toBe(401);
    expect(findById).not.toHaveBeenCalled();
    expect(seen).not.toHaveBeenCalled();

    expect((await browser.send('/api/x', { headers: bearer(A) })).status).toBe(423);
    expect(findById).toHaveBeenCalledTimes(1);
    expect(seen).not.toHaveBeenCalled();
  });

  describe('confirmedPassword({ afterAuthorize: true })', () => {
    let bound = 0;
    let checked = 0;

    beforeEach(() => {
      bound = 0;
      checked = 0;
    });

    class ThingBinder implements RouteBinder<string> {
      resolveRouteBinding(value: string) {
        bound++;

        return value;
      }
    }

    const sudo = (order: Order) => (Route: Register) =>
      void ordered(Route, confirmedPassword({ afterAuthorize: true }), order)
        .bind('thing', ThingBinder)
        .authorize(() => ++checked > 0)
        .get('/x/:thing', whoActs);

    it.each(ORDERS)('refuses an open window at once (%s)', async (order) => {
      const app = await boot({ routes: sudo(order) });
      const browser = app.browser();

      await browser.signIn(A);
      await refused(app, await browser.send('/x/1', { headers: bearer(B) }));

      expect(bound).toBe(0);
      expect(checked).toBe(0);
    });

    it.each(ORDERS)('answers a closed window after the bindings and checks (%s)', async (order) => {
      const app = await boot({ routes: sudo(order) });
      const browser = app.browser();

      await browser.signIn(A, { confirm: false });
      const response = await browser.send('/x/1', { headers: bearer(B) });

      expect(response.status).toBe(423);
      expect(bound).toBe(1);
      expect(checked).toBe(1);
      expect(runs).toBe(0);
    });
  });

  describe("with a slot bound to 'web'", () => {
    const Slot = defineGuardSlot<AuthUser>('proofs', { twoFactor: true });
    const slotProofs = {
      'confirmedPassword()': () => Slot.confirmedPassword({ confirmRoute: 'auth.password.confirm' }),
      'twoFactor()': () => Slot.twoFactor({ setup: 'two.setup', verify: 'two.verify' }),
      'confirmedSecondFactor()': () => Slot.confirmedSecondFactor({ verify: 'two.verify' }),
    } as const;

    it.each(CASES)('refuses another user and lets the same one through: $proof ($order)', async ({ proof, order }) => {
      const app = await boot({
        bind: (container) => Slot.bind(container, 'web'),
        routes: (Route) => void ordered(Route, slotProofs[proof](), order).get('/x', whoActs),
      });
      const browser = app.browser();

      await browser.signIn(A);
      await refused(app, await browser.send('/x', { headers: bearer(B) }));
      await passed(await browser.send('/x', { headers: bearer(A) }), A);
    });
  });

  describe("when the app's own middleware calls it", () => {
    const setups: readonly (readonly [string, Booted, Record<string, string>])[] = [
      [
        'the token middleware',
        { routes: (Route) => void ordered(Route, confirmedPassword(), 'token first', calls(ApiToken)).get('/x', whoActs) },
        {},
      ],
      [
        'confirmedPassword()',
        {
          routes: (Route) =>
            void ordered(Route, calls(confirmedPassword() as unknown as Class), 'proof first').get('/x', whoActs),
        },
        {},
      ],
      [
        "the token middleware of the app's web stack",
        {
          routes: (Route) => void Route.middleware(confirmedPassword() as never).get('/x', whoActs),
          middleware: { web: [ApiToken as never] },
        },
        bearer(A),
      ],
    ];

    it.each(setups)('refuses another user and lets the same one through: %s', async (_what, setup, headers) => {
      const app = await boot(setup);
      const browser = app.browser();

      await browser.signIn(A, {}, { headers });
      await refused(app, await browser.send('/x', { headers: bearer(B) }));
      await passed(await browser.send('/x', { headers: bearer(A) }), A);
    });
  });

  it('goes on with the session after a refused token: its proof counts for its own user', async () => {
    class FallsBackToSession {
      static readonly inject = [Auth, ...ApiToken.inject] as const;
      readonly #auth: Auth;
      readonly #inner: Handles;
      constructor(auth: Auth, ...args: never[]) {
        this.#auth = auth;
        this.#inner = new ApiToken(...args);
      }

      async handle(ctx: HttpContext, next: (extension?: object) => Promise<Response>) {
        const response = await this.#inner.handle(ctx, next);

        return response.status === 401 ? next({ user: await this.#auth.user() }) : response;
      }
    }

    const app = await boot({
      routes: (Route) => void ordered(Route, confirmedPassword(), 'token first', FallsBackToSession).get('/x', whoActs),
    });
    const browser = app.browser();

    await browser.signIn(A);

    await passed(await browser.send('/x', { headers: bearer(9) }), A);
  });

  describe('a sign-in or sign-out between the proof and the token', () => {
    class Switches {
      static readonly inject = [Auth, UserProvider] as const;
      readonly #auth: Auth;
      readonly #users: UserProvider;
      constructor(auth: Auth, users: UserProvider) {
        this.#auth = auth;
        this.#users = users;
      }

      async handle(ctx: HttpContext, next: () => Promise<Response>) {
        const act = ctx.request.headers.get('x-act');

        if (act === 'signIn') await this.#auth.signIn((await this.#users.findById(B as never))!.user);
        if (act === 'attempt') expect((await this.#auth.attempt('alan@example.com', 'secret')).ok).toBe(true);
        if (act === 'signOut') await this.#auth.signOut();

        return next();
      }
    }

    /** `GET /x` behind the proof, the switch and the token middleware, after A has signed in with every proof. */
    async function switching(proof: Proof) {
      const app = await boot({
        routes: (Route) =>
          void Route.middleware(PROOFS[proof]() as never)
            .middleware(Switches)
            .middleware(authenticate('api') as never)
            .get('/x', whoActs),
      });
      const browser = app.browser();

      app.users.rows.get(B)!.hash = await app.application.container.make(Hasher).make('secret');
      await browser.signIn(A);

      return {
        app,
        send: (act: string, token: number) => browser.send('/x', { headers: { ...bearer(token), 'x-act': act } }),
      };
    }

    it.each(Object.keys(PROOFS) as Proof[])('refuses the proof of A after signIn() as B: %s', async (proof) => {
      const { app, send } = await switching(proof);

      await refused(app, await send('signIn', B));
    });

    it('takes the password B has just typed for the confirmation of B', async () => {
      const { send } = await switching('confirmedPassword()');

      await passed(await send('attempt', B), B);
    });

    it.each(['twoFactor()', 'confirmedSecondFactor()'] as const)(
      'keeps %s the proof of A after attempt() as B',
      async (proof) => {
        const { app, send } = await switching(proof);

        await refused(app, await send('attempt', B));
      },
    );

    it('cannot judge the window after signOut(), even next to the token of A', async () => {
      const { app, send } = await switching('confirmedPassword()');

      await refused(app, await send('signOut', A));
    });

    it('knows whose the factor was after signOut()', async () => {
      const { send } = await switching('twoFactor()');

      await passed(await send('signOut', A), A);
    });
  });
});

describe("a package guard's proof and verified() next to the token of another user", () => {
  const proofs = Object.keys(OFFICE_PROOFS) as Proof[];

  it.each(proofs)('refuses %s of a package guard next to the token of another of its users', async (proof) => {
    const app = await boot({ routes: renamed(officeSession(), OFFICE_PROOFS[proof](), renames(OfficeToken)) });
    const browser = app.browser();

    await browser.officeSignIn(A);

    await refused(app, await browser.send('/x', { headers: bearer(B) }), OFFICE_A9);
  });

  it.each(ORDERS)('refuses verified() next to the token of another user (%s)', async (order) => {
    const app = await boot({ routes: renamed(...around(order, authenticate(), verified(), ApiToken)) });
    const browser = app.browser();

    await browser.signIn(A);

    await refused(app, await browser.send('/x', { headers: bearer(B) }));
  });

  it.each(ORDERS)("refuses the starter kit's hand-built verified() next to the token of another user (%s)", async (order) => {
    const app = await boot({ routes: renamed(...around(order, authenticate(), ConfirmedAddress, ApiToken)) });
    const browser = app.browser();

    await browser.signIn(A);

    await refused(app, await browser.send('/x', { headers: bearer(B) }));
  });

  it("refuses a hidden proof of a package guard ahead of authenticateToken() on the route's list", async () => {
    const app = await boot({
      routes: (Route) =>
        void Route.middleware(HiddenOfficeSudo as never)
          .middleware(OfficeGuard.authenticateToken() as never)
          .get('/x', sessionAndToken),
    });
    const browser = app.browser();

    await browser.officeSignIn(A);

    await refused(app, await browser.send('/x', { headers: bearer(B) }), OFFICE_A9);
  });

  /** The routes of the tests above, as what a browser signs in as and what `GET /x` is behind. */
  const everyRoute = [
    ...proofs.map((proof) => ({
      name: `${proof} of a package guard`,
      office: true,
      routes: renamed(officeSession(), OFFICE_PROOFS[proof](), renames(OfficeToken)),
    })),
    ...ORDERS.flatMap((order) => [
      { name: `verified() (${order})`, office: false, routes: renamed(...around(order, authenticate(), verified(), ApiToken)) },
      {
        name: `the hand-built verified() (${order})`,
        office: false,
        routes: renamed(...around(order, authenticate(), ConfirmedAddress, ApiToken)),
      },
    ]),
    {
      name: "a hidden proof ahead of authenticateToken() on the route's list",
      office: true,
      routes: (Route: Register) =>
        void Route.middleware(HiddenOfficeSudo as never)
          .middleware(OfficeGuard.authenticateToken() as never)
          .get('/x', sessionAndToken),
    },
  ];

  it.each(everyRoute)('lets the same person through: $name', async ({ office, routes }) => {
    const app = await boot({ routes });
    const browser = app.browser();

    await (office ? browser.officeSignIn(A) : browser.signIn(A));
    const response = await browser.send('/x', { headers: bearer(A) });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ user: A, apiUser: A });
    expect(app.touches()).toBe(1);
  });

  describe('with a slot bound to the package guard', () => {
    const slotProofs = {
      'confirmedPassword()': () => OfficeSlot.confirmedPassword({ confirmRoute: 'auth.password.confirm' }),
      'twoFactor()': () => OfficeSlot.twoFactor({ setup: 'two.setup', verify: 'two.verify' }),
      'confirmedSecondFactor()': () => OfficeSlot.confirmedSecondFactor({ verify: 'two.verify' }),
    } as const;

    it.each(proofs)('refuses another user and lets the same one through: %s', async (proof) => {
      const app = await boot({
        bind: (container) => OfficeSlot.bind(container, OfficeGuard),
        routes: renamed(officeSession(), slotProofs[proof](), renames(OfficeToken)),
      });
      const browser = app.browser();

      await browser.officeSignIn(A);
      await refused(app, await browser.send('/x', { headers: bearer(B) }), OFFICE_A9);
      const response = await browser.send('/x', { headers: bearer(A) });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ user: A, apiUser: A });
    });
  });

  it.each(proofs)("keeps the A9 of a package guard's proof after its token, for the same person too: %s", async (proof) => {
    const app = await boot({ routes: renamed(renames(OfficeToken), officeSession(), OFFICE_PROOFS[proof]()) });
    const browser = app.browser();

    await browser.officeSignIn(A);

    for (const owner of [B, A]) {
      await refused(app, await browser.send('/x', { headers: bearer(owner) }), /runs after its authenticateToken\(\)/);
    }
  });

  const officeMissing = [
    {
      what: 'no password confirmation',
      proof: 'confirmedPassword()',
      body: { confirm: false },
      factor: true,
      status: 423,
      answer: { message: 'Password confirmation required.' },
    },
    {
      what: 'an unproven factor',
      proof: 'twoFactor()',
      body: { factor: false },
      factor: true,
      status: 403,
      answer: { error: 'two_factor_unverified' },
    },
    {
      what: 'no factor at all',
      proof: 'twoFactor()',
      body: {},
      factor: false,
      status: 403,
      answer: { error: 'two_factor_required' },
    },
    {
      what: 'an unproven factor',
      proof: 'confirmedSecondFactor()',
      body: { factor: false },
      factor: true,
      status: 403,
      answer: { error: 'two_factor_unverified' },
    },
  ] as const;

  it.each(officeMissing)(
    "keeps the answer of a package guard's $proof with $what",
    async ({ proof, body, factor, status, answer }) => {
      const app = await boot({ routes: renamed(officeSession(), OFFICE_PROOFS[proof](), renames(OfficeToken)) });
      const browser = app.browser();

      await browser.officeSignIn(A, body, { factor });
      const response = await browser.send('/x', { headers: bearer(B) });

      expect(response.status).toBe(status);
      expect(await response.json()).toEqual(answer);
      expect(app.errors.join('\n')).not.toMatch(A9);
      expect(runs).toBe(0);
    },
  );

  it("answers a package guard's closed window after the checks, next to the token of another user", async () => {
    let checked = 0;
    const sudo = OfficeGuard.confirmedPassword({ confirmRoute: 'auth.password.confirm', afterAuthorize: true });
    const app = await boot({
      routes: (Route) =>
        void Route.middleware(officeSession() as never)
          .middleware(sudo as never)
          .middleware(renames(OfficeToken) as never)
          .authorize(() => ++checked > 0)
          .get('/x', bothActing),
    });
    const browser = app.browser();

    await browser.officeSignIn(A, { confirm: false });
    const response = await browser.send('/x', { headers: bearer(B) });

    expect(response.status).toBe(423);
    expect(checked).toBe(1);
    expect(app.errors.join('\n')).not.toMatch(A9);
    expect(runs).toBe(0);
  });

  it.each(ORDERS)('keeps the answer of verified() for an address that is not confirmed (%s)', async (order) => {
    const app = await boot({ routes: renamed(...around(order, authenticate(), verified(), ApiToken)) });
    const browser = app.browser();

    await browser.signIn(B);
    const json = await browser.send('/x', { headers: bearer(A) });

    expect(json.status).toBe(403);
    expect(await json.json()).toEqual({ message: 'Your e-mail address is not verified.' });

    const visit = await browser.send('/x', { headers: { ...bearer(A), accept: 'text/html' } });

    expect(visit.status).toBe(302);
    expect(visit.headers.get('location')).toBe('/notice');
    expect(app.errors.join('\n')).not.toMatch(A9);
    expect(runs).toBe(0);
  });

  /** A package guard's proof and `verified()`, each ahead of the token middleware. */
  const proofFirst = [
    {
      name: "a package guard's confirmedPassword()",
      office: true,
      routes: renamed(officeSession(), OFFICE_PROOFS['confirmedPassword()'](), renames(OfficeToken)),
    },
    { name: 'verified()', office: false, routes: renamed(authenticate(), verified(), renames(ApiToken)) },
  ];

  it.each(proofFirst)('answers 401 and looks nobody up for a token it does not know: $name', async ({ office, routes }) => {
    const app = await boot({ routes });
    const browser = app.browser();

    await (office ? browser.officeSignIn(A) : browser.signIn(A));
    const findById = vi.spyOn(office ? officeUsers : app.users, 'findById');

    onTestFinished(() => findById.mockRestore());

    expect((await browser.send('/x', { headers: bearer(9) })).status).toBe(401);
    expect(findById).toHaveBeenCalledTimes(1);
    expect(runs).toBe(0);
  });

  it.each(proofFirst)('notes no use of a token it refuses: $name', async ({ office, routes }) => {
    const app = await boot({ routes });
    const browser = app.browser();

    await (office ? browser.officeSignIn(A) : browser.signIn(A));
    await refused(app, await browser.send('/x', { headers: bearer(B) }), office ? OFFICE_A9 : A9);

    expect(app.touches()).toBe(0);
  });

  describe("judges the user of authenticate('api')", () => {
    const apiRoutes = (Route: Register) =>
      void Route.middleware(authenticate('api') as never)
        .middleware(verified() as never)
        .get('/x', () => 'ok');

    it('lets a confirmed address through and no other, without a session', async () => {
      const app = await boot({ routes: () => {}, apiRoutes });
      const browser = app.browser();

      expect((await browser.send('/api/x', { headers: bearer(A) })).status).toBe(200);
      expect((await browser.send('/api/x', { headers: bearer(B) })).status).toBe(403);
    });

    it('does not read the id of the one user it compares with itself', async () => {
      const app = await boot({ routes: () => {}, apiRoutes });
      const user = { id: 5n, email: 'big@example.com', email_verified_at: '2000-01-01' };

      vi.spyOn(app.users, 'findById').mockResolvedValue({ user, passwordHash: null, sessionKey: null } as never);

      expect((await app.browser().send('/api/x', { headers: bearer(A) })).status).toBe(200);
    });
  });

  describe("a sign-out between a package guard's proof and its token", () => {
    class SignsOutOffice {
      static readonly inject = [OfficeGuard.Auth] as const;
      readonly #auth: Auth;
      constructor(auth: Auth) {
        this.#auth = auth;
      }

      async handle(_ctx: HttpContext, next: () => Promise<Response>) {
        await this.#auth.signOut();

        return next();
      }
    }

    async function signingOut(proof: Proof) {
      const app = await boot({
        routes: renamed(officeSession(), OFFICE_PROOFS[proof](), SignsOutOffice, renames(OfficeToken)),
      });
      const browser = app.browser();

      await browser.officeSignIn(A);

      return { app, response: await browser.send('/x', { headers: bearer(A) }) };
    }

    it('cannot judge the window', async () => {
      const { app, response } = await signingOut('confirmedPassword()');

      await refused(app, response, OFFICE_A9);
    });

    it('knows whose the factor was', async () => {
      const { response } = await signingOut('twoFactor()');

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ user: A, apiUser: A });
    });
  });

  describe("verified() behind a session middleware of the app's own, without authenticate()", () => {
    /** Signs nobody in: it hands the session's user to the route itself. */
    class OwnUser {
      static readonly inject = [Auth] as const;
      readonly #auth: Auth;
      constructor(auth: Auth) {
        this.#auth = auth;
      }

      async handle(_ctx: HttpContext, next: (extension: object) => Promise<Response>) {
        return next({ user: await this.#auth.user() });
      }
    }

    const built = [
      ['built by hand', ConfirmedAddress],
      ['built by the container', verified()],
    ] as const;

    it.each(built.flatMap(([how, middleware]) => ORDERS.map((order) => ({ how, middleware, order }))))(
      'refuses the token of another user and lets the same one through: $how ($order)',
      async ({ middleware, order }) => {
        const app = await boot({ routes: renamed(...around(order, OwnUser, middleware, ApiToken)) });
        const browser = app.browser();

        await browser.signIn(A);
        await refused(app, await browser.send('/x', { headers: bearer(B) }));
        const response = await browser.send('/x', { headers: bearer(A) });

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ user: A, apiUser: A });
      },
    );

    it.each(built)('refuses a route of a package guard: %s', async (_how, middleware) => {
      const app = await boot({
        routes: (Route) =>
          void Route.middleware(OwnUser)
            .middleware(middleware as never)
            .middleware(OfficeGuard.guest({ homeRoute: 'auth.login' }) as never)
            .get('/x', whoActs),
      });
      const browser = app.browser();

      await browser.signIn(A);

      await refused(app, await browser.send('/x'), /\[marmeon:A9\].*verified\(\) asks the app's guard/s);
    });
  });

  it('never takes the user of another request', async () => {
    const gate = () => {
      let open!: () => void;
      const passed = new Promise<void>((resolve) => (open = resolve));

      return { open, passed };
    };
    const first = gate();
    const both = gate();
    let arrived = 0;

    /** Holds each request after `authenticate()` until both have arrived. */
    class Held {
      async handle(_ctx: HttpContext, next: () => Promise<Response>) {
        if (++arrived === 1) first.open();
        else both.open();
        await both.passed;

        return next();
      }
    }

    // MemoryUsers hands the one user object to every request.
    const app = await boot({ routes: renamed(authenticate(), Held, ConfirmedAddress, renames(ApiToken)) });
    const browser = app.browser();

    await browser.signIn(A);
    const other = browser.send('/x', { headers: bearer(B) });

    await first.passed;
    const own = browser.send('/x', { headers: bearer(A) });

    expect((await other).status).toBe(500);
    expect((await own).status).toBe(200);
    expect(app.errors.join('\n')).toMatch(A9);
    expect(runs).toBe(1);
  });
});
