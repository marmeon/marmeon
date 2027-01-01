import { CacheServiceProvider } from '@marmeon/cache';
import { createApplication, defineModule, Logger, type ApplicationDefinition, type Container } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider, type HttpContext } from '@marmeon/http';
import type { RouteBinder, RouteDefinitions } from '@marmeon/router';
import { createHttpKernel } from '@marmeon/server';
import { CsrfProtection, Session, SessionServiceProvider } from '@marmeon/session';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineGuardSlot } from './guard-slot.ts';
import { APP_GUARD_NAMES } from './guard-names.ts';
import { AUTH_SESSION_KEYS } from './session-keys.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import { accessTokenStore, signInStore, twoFactorState } from './test-helpers/stores.ts';
import { MemoryUsers } from './test-helpers/users.ts';
import { confirmedSecondFactor, twoFactor } from './two-factor/index.ts';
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

  users.add({ id: A, name: 'Ada', email: 'ada@example.com' });
  users.add({ id: B, name: 'Alan', email: 'alan@example.com' });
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
async function refused(app: App, response: Response) {
  expect(response.status).toBe(500);
  expect(app.errors.join('\n')).toMatch(A9);
  expect(runs).toBe(0);
  app.errors.length = 0;
}

async function passed(response: Response, user: number) {
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ user });
}

const A9 = /\[marmeon:A9\].*let the browser session through, but that does not count for the user of the token/s;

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

  type Handles = { handle(ctx: HttpContext, next: (extension?: object) => Promise<Response>): Promise<Response> };
  type Class = (new (...args: never[]) => Handles) & { inject: readonly never[] };
  const ApiToken = authenticate('api') as unknown as Class;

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
