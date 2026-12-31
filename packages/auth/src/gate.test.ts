import { CacheServiceProvider } from '@marmeon/cache';
import { withRequestGuard } from './request-guard.ts';
import { createApplication, defineModule, Logger, type ApplicationDefinition, type Container } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { abort, Controller, defineRequest, HttpServiceProvider, type ContextOf, type HttpContext } from '@marmeon/http';
import type { ClassResolver, RouteBinder, RouteDefinitions } from '@marmeon/router';
import { accessLabel } from '@marmeon/router/internal';
import { createHttpKernel } from '@marmeon/server';
import { CsrfProtection, SessionServiceProvider } from '@marmeon/session';
import * as v from 'valibot';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { openRoutes } from './test-helpers/open-routes.ts';
import { accessTokenStore, signInStore } from './test-helpers/stores.ts';
import { MemoryUsers } from './test-helpers/users.ts';
import {
  abilities,
  AccessTokenStore,
  Auth,
  authenticate,
  AuthorizationError,
  AuthServiceProvider,
  can,
  deny,
  denyAsNotFound,
  Gate,
  SignInStore,
  UserProvider,
  type AccessToken,
  type Authenticated,
  type AuthUser,
} from './index.ts';

interface Post {
  id: number;
  authorId: number;
  draft: boolean;
}
const posts = new Map<number, Post>([
  [1, { id: 1, authorId: 1, draft: false }],
  [2, { id: 2, authorId: 2, draft: true }],
  [3, { id: 3, authorId: 2, draft: false }],
]);

/** An injectable dependency of a policy — policies are ordinary classes. */
class Admins {
  has(user: AuthUser): boolean {
    return user.name === 'Root';
  }
}

class PostPolicy {
  readonly #admins: Admins;
  constructor(admins: Admins) {
    this.#admins = admins;
  }

  before(user: AuthUser) {
    if (this.#admins.has(user)) return true; // admins may do anything

    return undefined;
  }

  view(user: AuthUser, post: Post) {
    return !post.draft || post.authorId === user.id ? true : denyAsNotFound(); // others' drafts do not exist
  }

  update(user: AuthUser, post: Post) {
    return post.authorId === user.id || deny('Only the author can edit this post.');
  }

  async create(user: AuthUser) {
    return user.id !== 3; // the banned user
  }
}

class PostBinder implements RouteBinder<Post> {
  resolveRouteBinding(value: string) {
    return posts.get(Number(value));
  }
}

const UpdatePostRequest = defineRequest({
  schema: v.object({ title: v.pipe(v.string(), v.minLength(1)) }),
  authorize: can(PostPolicy, 'update', 'post'),
});

class UpdatePostController extends Controller {
  static request = UpdatePostRequest;
  handle(ctx: ContextOf<typeof UpdatePostRequest>) {
    return { updated: ctx.params.post.id, title: ctx.body.title };
  }
}

const ShowPostRequest = defineRequest({
  authorize: can(PostPolicy, 'view', (ctx: HttpContext<Authenticated, { post: Post }>) => ctx.params.post),
});

class ShowPostController extends Controller {
  static request = ShowPostRequest;
  readonly #gate: Gate;
  constructor(gate: Gate) {
    super();
    this.#gate = gate;
  }

  async handle(ctx: ContextOf<typeof ShowPostRequest>) {
    // What the UI may offer — explicit props, not a policy dump.
    return { id: ctx.params.post.id, can: { update: await this.#gate.allows(PostPolicy, 'update', ctx.params.post) } };
  }
}

const CreatePostRequest = defineRequest({ authorize: can(PostPolicy, 'create') });

class CreatePostController extends Controller {
  static request = CreatePostRequest;
  handle() {
    return { created: true };
  }
}

class DeletePostController extends Controller {
  readonly #gate: Gate;
  constructor(gate: Gate) {
    super();
    this.#gate = gate;
  }

  async handle(ctx: HttpContext<Authenticated, { post: Post }>) {
    await this.#gate.authorize(PostPolicy, 'update', ctx.params.post); // in code instead of at the request

    return { deleted: ctx.params.post.id };
  }
}

class SignInController extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle(ctx: HttpContext<{}, { id: string }>) {
    await this.#auth.signIn(users.get(Number(ctx.params.id))!);

    return { ok: true };
  }
}

const users = new Map<number, AuthUser>([
  [1, { id: 1, name: 'Ada', email: 'ada@example.com' }],
  [2, { id: 2, name: 'Alan', email: 'alan@example.com' }],
  [3, { id: 3, name: 'Banned', email: 'banned@example.com' }],
  [4, { id: 4, name: 'Root', email: 'root@example.com' }],
]);
const provider: UserProvider = new MemoryUsers<AuthUser>();

for (const user of users.values()) (provider as MemoryUsers<AuthUser>).add(user);

/** API tokens in memory: the plain text is `<user>/<abilities>` — what the token guard needs, nothing more. */
const memoryTokens: AccessTokenStore = accessTokenStore({
  find: async (plainText) => {
    const [user, granted = '*'] = plainText.split('/');

    if (!users.has(Number(user))) return undefined;

    return {
      id: Number(user),
      userId: Number(user),
      name: 'test',
      abilities: granted.split(','),
      lastUsedAt: null,
      expiresAt: null,
      createdAt: '',
    } satisfies AccessToken;
  },
});

/** The handler asks the gate itself, so the registrar has no policy to name; a check of its own keeps the route from counting as open. */
const handlerAsks = () => true;

/** The `api` group: no session — the token guard says who it is, and the token must also grant `posts:write`. */
const apiRoutes = openRoutes((Route) => {
  const api = Route.middleware(authenticate('api'));
  const post = api.bind('post', PostBinder);

  post.get('/posts/:post', ShowPostController);
  // The order the docs show: the ability first, then the binding.
  api.middleware(abilities('posts:write')).bind('post', PostBinder).put('/posts/:post', UpdatePostController);
  post.middleware(abilities('posts:write')).authorize(handlerAsks).delete('/posts/:post', DeletePostController);
});

const routes = openRoutes((Route) => {
  Route.post('/as/:id', SignInController);
  Route.get('/login', () => 'login').name('auth.login');
  Route.get('/missing', () => abort(404));
  const signedIn = Route.middleware(authenticate());

  signedIn.post('/posts', CreatePostController);
  const post = signedIn.bind('post', PostBinder);

  post.get('/posts/:post', ShowPostController);
  post.put('/posts/:post', UpdatePostController);
  post.authorize(handlerAsks).delete('/posts/:post', DeletePostController);
  // The same policy asked once, at the registrar, for every route below it.
  const guarded = signedIn.bind('post', PostBinder).authorize(can(PostPolicy, 'view', 'post'));

  guarded.get('/guarded/:post', () => 'guarded');
  signedIn.authorize(() => deny('Not today.') as never).get('/denied', () => 'denied');
});

interface Booted {
  /** The web routes, in place of the file's own (its api routes go with them). */
  readonly routes?: RouteDefinitions;
  readonly middleware?: ApplicationDefinition['middleware'];
  /** Collects what the app logs as an error. */
  readonly errors?: string[];
}

async function boot(options: Booted = {}) {
  const logger = {
    debug() {},
    info() {},
    warn() {},
    error: (message: string) => void options.errors?.push(message),
    child: () => logger,
  } as unknown as Logger;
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
      modules: [defineModule({ name: 'gate-test', ...(options.routes ? { routes: options.routes } : { routes, apiRoutes }) })],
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
        container.instance(UserProvider, provider);
        container.instance(SignInStore, signInStore());
        container.instance(AccessTokenStore, memoryTokens);
      },
    },
  );
  const kernel = createHttpKernel(application);
  /** The session cookie of a browser signed in as `as`, empty for a guest. */
  const signIn = async (as: number | undefined, headers: Record<string, string> = {}) => {
    if (as === undefined) return '';
    const response = await kernel.request(`/as/${as}`, { method: 'POST', headers: { accept: 'application/json', ...headers } });

    return response.headers
      .getSetCookie()
      .find((header) => header.startsWith('marmeon_session='))!
      .split(';')[0]!;
  };

  return Object.assign(
    async (as: number | undefined) => {
      const cookie = await signIn(as);

      return async (method: string, path: string, json?: unknown) => {
        const response = await kernel.request(path, {
          method,
          headers: { cookie, accept: 'application/json', ...(json ? { 'content-type': 'application/json' } : {}) },
          ...(json ? { body: JSON.stringify(json) } : {}),
        });

        return { status: response.status, body: await response.json().catch(() => null) };
      };
    },
    {
      signIn,
      /** A GET of `path` with the session of `as` and `headers`. */
      get: async (as: number | undefined, path: string, headers: Record<string, string> = {}) =>
        kernel.request(path, { headers: { cookie: await signIn(as), accept: 'application/json', ...headers } }),
      /** The same with a cookie from `signIn`. */
      send: (cookie: string, path: string, headers: Record<string, string> = {}) =>
        kernel.request(path, { headers: { cookie, accept: 'application/json', ...headers } }),
      /** A request of the `api` group with the bearer token `token` (`<user>/<abilities>`). */
      api: async (token: string, method: string, path: string, json?: unknown) => {
        const response = await kernel.request(`/api${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json',
            ...(json ? { 'content-type': 'application/json' } : {}),
          },
          ...(json ? { body: JSON.stringify(json) } : {}),
        });

        return { status: response.status, body: await response.json().catch(() => null) };
      },
    },
  );
}

describe('policies at the request (can) — after route binding', () => {
  it('lets the author update and refuses others with the policy’s reason (403)', async () => {
    const as = await boot();

    expect(await (await as(1))('PUT', '/posts/1', { title: 'New' })).toEqual({ status: 200, body: { updated: 1, title: 'New' } });
    expect(await (await as(2))('PUT', '/posts/1', { title: 'New' })).toEqual({
      status: 403,
      body: { message: 'Only the author can edit this post.' },
    });
  });

  it('authorizes before validating: a stranger learns nothing about the fields', async () => {
    const as = await boot();

    expect((await (await as(2))('PUT', '/posts/1', { title: '' })).status).toBe(403);
    expect((await (await as(1))('PUT', '/posts/1', { title: '' })).status).toBe(422);
  });

  it('denyAsNotFound answers exactly like a record that does not exist', async () => {
    const as = await boot();
    const ada = await as(1);
    const hidden = await ada('GET', '/posts/2'); // Alan's draft
    const missing = await ada('GET', '/posts/999');

    expect(hidden).toEqual(missing);
    expect(hidden).toEqual({ status: 404, body: { message: 'Not Found' } });
    expect(await (await as(2))('GET', '/posts/2')).toMatchObject({ status: 200 }); // the author sees it
  });

  it('asks can() at the registrar, after the binding: 403 for a refusal, 404 through denyAsNotFound(), and the user it is for', async () => {
    const as = await boot();

    expect(await (await as(2))('GET', '/guarded/2')).toMatchObject({ status: 200 }); // the author of the draft
    expect(await (await as(1))('GET', '/guarded/3')).toMatchObject({ status: 200 });
    expect(await (await as(1))('GET', '/guarded/2')).toEqual({ status: 404, body: { message: 'Not Found' } });
    expect((await (await as(1))('GET', '/guarded/999')).status).toBe(404);
    expect(await (await as(undefined))('GET', '/guarded/3')).toMatchObject({ status: 401 }); // authenticate() answers before the check
  });

  it('treats a policy response returned by a registrar check as a refusal, not a pass', async () => {
    const as = await boot();

    expect((await (await as(1))('GET', '/denied')).status).toBe(403);
  });

  it('runs before() first — an admin may do anything', async () => {
    const as = await boot();

    expect((await (await as(4))('PUT', '/posts/1', { title: 'Admin' })).status).toBe(200);
    expect((await (await as(4))('GET', '/posts/2')).status).toBe(200);
  });

  it('abilities without a resource, and guests (401 before any policy)', async () => {
    const as = await boot();

    expect((await (await as(1))('POST', '/posts')).status).toBe(200);
    expect((await (await as(3))('POST', '/posts')).status).toBe(403);
    expect((await (await as(undefined))('POST', '/posts')).status).toBe(401);
  });
});

describe('policies on api routes — the token guard tells the gate who it is', () => {
  it('lets a token user the policy allows through (200) and refuses one it does not (403) — can() at the request and the gate in code', async () => {
    const { api } = await boot();
    const expectAnswer = async (
      label: string,
      answer: Promise<{ status: number; body: unknown }>,
      expected: { status: number; body?: unknown },
    ) => {
      const got = await answer;

      expect(got, `${label}: ${JSON.stringify(got)}`).toMatchObject(expected);
    };
    const update = (token: string) => api(token, 'PUT', '/posts/1', { title: 'By token' });

    await expectAnswer("the author's token", update('1/posts:write'), { status: 200, body: { updated: 1, title: 'By token' } });
    await expectAnswer("another user's token", update('2/posts:write'), {
      status: 403,
      body: { message: 'Only the author can edit this post.' },
    });
    await expectAnswer("an admin's token: before() decides", update('4/posts:write'), { status: 200 });
    await expectAnswer('gate.authorize() in a controller', api('1/posts:write', 'DELETE', '/posts/1'), {
      status: 200,
      body: { deleted: 1 },
    });
    await expectAnswer('gate.authorize() in a controller, another user', api('2/posts:write', 'DELETE', '/posts/1'), {
      status: 403,
    });
    await expectAnswer('gate.allows() in a controller', api('1/posts:read', 'GET', '/posts/1'), {
      status: 200,
      body: { id: 1, can: { update: true } },
    });
    await expectAnswer("another user's draft", api('2/posts:read', 'GET', '/posts/2'), { status: 200 });
    await expectAnswer("someone else's draft", api('1/posts:read', 'GET', '/posts/2'), { status: 404 });
  });

  it("still asks the token's abilities on top: the author's token without posts:write is refused (403) before any policy", async () => {
    const { api } = await boot();

    expect(await api('1/posts:read', 'PUT', '/posts/1', { title: 'By token' })).toEqual({
      status: 403,
      body: { message: 'This token may not: posts:write.' },
    });
    expect((await api('nobody', 'PUT', '/posts/1', { title: 'x' })).status).toBe(401);
  });
});

describe("a policy of the app asked before authenticate('api')", () => {
  /** What `Early` saw, per request. */
  const seen: unknown[] = [];
  let runs = 0;
  /** Called by the handler, and by `Early` once a question it did not await has its answer: what a test holds a lookup on. */
  let onHandler = () => {};
  let onAnswer = () => {};

  beforeEach(() => {
    seen.length = 0;
    runs = 0;
    onHandler = () => {};

    onAnswer = () => {};
  });

  /** A middleware that asks a policy of the app, as `x-early` says. */
  class Early {
    static readonly inject = [Gate, Auth] as const;
    readonly #gate: Gate;
    readonly #auth: Auth;
    constructor(gate: Gate, auth: Auth) {
      this.#gate = gate;
      this.#auth = auth;
    }

    async handle(ctx: HttpContext, next: () => Promise<Response>) {
      const act = ctx.request.headers.get('x-early');

      if (act === 'authorize') await this.#gate.authorize(PostPolicy, 'create');
      if (act === 'session') seen.push((await this.#auth.user())?.id);

      // Asked and not awaited: the answer is still on its way while the rest of the stack runs.
      if (act === 'parallel') {
        const may = this.#gate.allows(PostPolicy, 'create');

        void may.then(() => onAnswer());
        const response = await next();

        seen.push(await may);

        return response;
      }

      if (act === 'ask') {
        seen.push({
          allows: await this.#gate.allows(PostPolicy, 'create'),
          denies: await this.#gate.denies(PostPolicy, 'create'),
          inspect: (await this.#gate.inspect(PostPolicy, 'create')).allowed,
          abilities: await this.#gate.abilities(PostPolicy, ['create']),
          rows: (await this.#gate.withAbilities([posts.get(1)!], PostPolicy, ['update'])).map((row) => row.can),
        });
        seen.push((await this.#auth.user())?.id);
      }

      return next();
    }
  }

  const whoActs = (ctx: HttpContext) => {
    runs++;
    onHandler();

    return { user: (ctx as HttpContext<Authenticated>).user.id };
  };
  const bearer = (token: string, early?: string): Record<string, string> => ({
    authorization: `Bearer ${token}`,
    ...(early ? { 'x-early': early } : {}),
  });

  const ApiToken = authenticate('api') as unknown as (new (...args: never[]) => Handles) & { inject: readonly never[] };

  type Handles = { handle(ctx: HttpContext, next: (extension?: never) => Promise<Response>): Promise<Response> };

  /** Calls the token middleware inside its own `handle()`: the route's list does not show it. */
  class CallsToken {
    static readonly inject = ApiToken.inject;
    readonly #inner: Handles;
    constructor(...args: never[]) {
      this.#inner = new ApiToken(...args);
    }

    handle(ctx: HttpContext, next: (extension?: never) => Promise<Response>) {
      return this.#inner.handle(ctx, next);
    }
  }

  /** Calls the token middleware and, when it throws, goes on with the browser's session and asks what its user may do. */
  class FallsBackOnFailure {
    static readonly inject = [Gate, ...ApiToken.inject] as const;
    readonly #gate: Gate;
    readonly #inner: Handles;
    constructor(gate: Gate, ...args: never[]) {
      this.#gate = gate;
      this.#inner = new ApiToken(...args);
    }

    async handle(ctx: HttpContext, next: (extension?: never) => Promise<Response>) {
      try {
        return await this.#inner.handle(ctx, next);
      } catch {
        seen.push(await this.#gate.allows(PostPolicy, 'create'));

        return Response.json({});
      }
    }
  }

  /** A promise and what resolves it. */
  const gated = () => {
    let open!: () => void;
    const passed = new Promise<void>((resolve) => (open = resolve));

    return { open, passed };
  };
  /** Holds the lookup of user `id` until `passed`; restored when the test ends. */
  const holdLookup = (id: number, passed: Promise<void>) => {
    const findById = provider.findById.bind(provider);
    const lookup = vi.spyOn(provider, 'findById').mockImplementation(async (asked) => {
      if (Number(asked) === id) await passed;

      return findById(asked);
    });

    onTestFinished(() => lookup.mockRestore());

    return lookup;
  };
  const onTouch = (touch: () => Promise<void>) => {
    const spy = vi.spyOn(memoryTokens, 'touch').mockImplementation(touch);

    onTestFinished(() => spy.mockRestore());
  };

  const updatePost = can(PostPolicy, 'update', 'post');
  const routesOf = (register: (Route: Parameters<Parameters<typeof openRoutes>[0]>[0]) => void) =>
    openRoutes((Route) => {
      Route.post('/as/:id', SignInController);
      register(Route);
    });
  /** What `Early` with `x-early: ask` records for a user signed in as 1: every answer no, the session as it is. */
  const allNo = [{ allows: false, denies: true, inspect: false, abilities: { create: false }, rows: [{ update: false }] }, 1];

  const wrongOrder = routesOf((Route) => {
    Route.middleware(Early).middleware(authenticate('api')).get('/early', whoActs);
    Route.middleware(Early)
      .middleware(authenticate('api'))
      .bind('post', PostBinder)
      .authorize(updatePost)
      .get('/early/:post', whoActs);
  });
  const rightOrder = routesOf((Route) => {
    Route.middleware(authenticate('api')).middleware(Early).get('/late', whoActs);
    Route.middleware(authenticate('api')).bind('post', PostBinder).authorize(updatePost).get('/late/:post', whoActs);
  });

  it("refuses (403) what the session's user may do when the token is another user's, before the handler", async () => {
    const { get } = await boot({ routes: wrongOrder });
    const response = await get(1, '/early', bearer('3', 'authorize'));

    expect(response.status).toBe(403);
    expect(runs).toBe(0);
  });

  it.each([
    ['the token of the same user', 1],
    ['a token without a session', undefined],
  ])('refuses (403) before the token is read, also with %s', async (_what, as) => {
    const { get } = await boot({ routes: wrongOrder });
    const response = await get(as, '/early', bearer('1', 'authorize'));

    expect(response.status).toBe(403);
    expect(runs).toBe(0);
  });

  it("answers no to every question, goes on as the token's user, and leaves auth.user() alone", async () => {
    const { get } = await boot({ routes: wrongOrder });
    const asked = await get(1, '/early', bearer('3', 'ask'));

    expect(asked.status).toBe(200);
    expect(await asked.json()).toEqual({ user: 3 });
    expect(seen).toEqual(allNo);

    seen.length = 0;
    expect((await get(1, '/early', bearer('3', 'session'))).status).toBe(200);
    expect(seen).toEqual([1]);
  });

  it('knows the token middleware from a group', async () => {
    const { get } = await boot({
      routes: routesOf(
        (Route) =>
          void Route.middleware(Early)
            .middleware(authenticate('api'))
            .group((Inner) => void Inner.get('/early', whoActs)),
      ),
    });

    expect((await get(1, '/early', bearer('3', 'authorize'))).status).toBe(403);
    expect(runs).toBe(0);
  });

  it("knows the token middleware from the app's web stack", async () => {
    const { signIn, send } = await boot({
      routes: routesOf((Route) => void Route.get('/early', whoActs)),
      middleware: { web: [Early, ApiToken as never] },
    });
    const cookie = await signIn(1, bearer('1'));

    expect((await send(cookie, '/early', bearer('3'))).status, 'the route works without a question').toBe(200);
    runs = 0;
    expect((await send(cookie, '/early', bearer('3', 'authorize'))).status).toBe(403);
    expect(runs).toBe(0);
  });

  it("judges the token's user behind the token middleware, whoever the session is", async () => {
    const { get } = await boot({ routes: rightOrder });
    const allowed = await get(3, '/late', bearer('1', 'authorize'));

    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({ user: 1 });
    expect((await get(1, '/late', bearer('3', 'authorize'))).status).toBe(403);
    expect(runs).toBe(1);
  });

  it.each([
    ['without a token', {}],
    ['with an unknown token', { authorization: 'Bearer nobody' }],
  ])('answers 401, never 403, %s', async (_what, headers) => {
    const right = await boot({ routes: rightOrder });
    const wrong = await boot({ routes: wrongOrder });

    for (const response of [
      await right.get(1, '/late/1', headers),
      await wrong.get(1, '/early/1', { ...headers, 'x-early': 'ask' }),
    ]) {
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer');
    }

    expect(seen, 'the wrong order asked before the 401').toEqual(allNo);
    expect(runs).toBe(0);
  });

  it.each([
    ['behind authenticate()', true],
    ['on a public route', false],
  ])("leaves a route without the token middleware to the session's user, %s", async (_what, signedInOnly) => {
    const { get } = await boot({
      routes: routesOf((Route) => {
        const group = signedInOnly ? Route.middleware(authenticate()) : Route;

        group.middleware(Early).get('/early', () => 'ok');
        Route.get('/login', () => 'login').name('auth.login');
      }),
    });

    expect((await get(1, '/early', bearer('3', 'authorize'))).status).toBe(200);
    expect((await get(3, '/early', bearer('1', 'authorize'))).status).toBe(403);
  });

  describe('when another middleware calls the token middleware', () => {
    const wrapped = routesOf(
      (Route) =>
        void Route.middleware(Early)
          .middleware(CallsToken as never)
          .get('/early', whoActs),
    );

    it('fails with A9 when the policy judged another user than the token’s, without noting a use of the token', async () => {
      const errors: string[] = [];
      const { get } = await boot({ routes: wrapped, errors });
      const touch = vi.spyOn(memoryTokens, 'touch');

      onTestFinished(() => touch.mockRestore());
      const response = await get(1, '/early', bearer('3', 'authorize'));

      expect(response.status).toBe(500);
      expect(errors.join('\n')).toMatch(/\[marmeon:A9\].*token belongs to another user/s);
      expect(runs).toBe(0);
      expect(touch).not.toHaveBeenCalled();
    });

    it('treats a class that extends the token middleware the same way', async () => {
      const errors: string[] = [];
      const { get } = await boot({
        routes: routesOf(
          (Route) =>
            void Route.middleware(Early)
              .middleware(class extends (ApiToken as unknown as new (...args: never[]) => object) {} as never)
              .get('/early', whoActs),
        ),
        errors,
      });

      expect((await get(1, '/early', bearer('3', 'authorize'))).status).toBe(500);
      expect(errors.join('\n')).toMatch(/\[marmeon:A9\].*token belongs to another user/s);
      expect(runs).toBe(0);
    });

    it('fails with A9 after questions that only asked, too', async () => {
      const errors: string[] = [];
      const { get } = await boot({ routes: wrapped, errors });

      expect((await get(1, '/early', bearer('3', 'ask'))).status).toBe(500);
      expect(errors.join('\n')).toMatch(/\[marmeon:A9\].*token belongs to another user/s);
      expect(runs).toBe(0);
    });

    it("answers a question still in flight for the token's user once the token has switched", async () => {
      const { signIn, send } = await boot({ routes: wrapped });
      const cookie = await signIn(1);
      const handler = gated();
      // The session's user is loaded only after the request has moved on to the token's.
      const lookup = holdLookup(1, handler.passed);

      onHandler = handler.open;
      const response = await send(cookie, '/early', bearer('3', 'parallel'));

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ user: 3 });
      expect(lookup).toHaveBeenCalledWith(1);
      expect(seen).toEqual([false]);
    });

    it('fails with A9 when a question is answered while the use of the token is noted', async () => {
      const errors: string[] = [];
      const { signIn, send } = await boot({ routes: wrapped, errors });
      const cookie = await signIn(1);
      const noting = gated();
      const answered = gated();
      const lookup = holdLookup(1, noting.passed);

      onTouch(async () => {
        noting.open();
        await answered.passed;
      });
      onAnswer = answered.open;
      const response = await send(cookie, '/early', bearer('3', 'parallel'));

      expect(response.status).toBe(500);
      expect(errors.join('\n')).toMatch(/\[marmeon:A9\].*token belongs to another user/s);
      expect(lookup).toHaveBeenCalledWith(1);
      expect(runs).toBe(0);
    });

    it("leaves the gate on the session's user when noting the use fails and the wrapper goes on", async () => {
      const { get } = await boot({
        routes: routesOf((Route) => void Route.middleware(FallsBackOnFailure as never).get('/early', whoActs)),
      });

      onTouch(async () => {
        throw new Error('The token store is down.');
      });
      expect((await get(1, '/early', bearer('3'))).status).toBe(200);
      // User 1 may create, user 3 may not.
      expect(seen).toEqual([true]);
      expect(runs).toBe(0);
    });

    it("goes through when the policy judged the token's user or nobody", async () => {
      const { get } = await boot({ routes: wrapped });

      expect((await get(1, '/early', bearer('1', 'authorize'))).status).toBe(200);
      expect((await get(undefined, '/early', bearer('1', 'ask'))).status).toBe(200);
      expect(runs).toBe(2);
    });

    it('answers 401 for an unknown token', async () => {
      const { get } = await boot({ routes: wrapped });

      expect((await get(1, '/early', bearer('nobody', 'authorize'))).status).toBe(401);
      expect(runs).toBe(0);
    });
  });
});

describe('can() labels', () => {
  it('names the policy, the ability and where the resource comes from', () => {
    expect(accessLabel(can(PostPolicy, 'update', 'post'))).toBe('can PostPolicy.update(post)');
    expect(accessLabel(can(PostPolicy, 'view', (ctx: HttpContext<Authenticated, { post: Post }>) => ctx.params.post))).toBe(
      'can PostPolicy.view(…)',
    );
    expect(accessLabel(can(PostPolicy, 'create'))).toBe('can PostPolicy.create');
  });

  it('labels what untyped code passes instead of throwing', () => {
    const untyped = can as (...args: unknown[]) => never;

    expect(accessLabel(untyped(undefined, 'view'))).toBe('can Policy.view');
    expect(accessLabel(untyped(class {}, Symbol('x')))).toBe('can Policy.Symbol(x)');
  });
});

describe('Gate in code', () => {
  it('authorize() in a controller, allows() for what the UI may offer', async () => {
    const as = await boot();

    expect(await (await as(1))('GET', '/posts/1')).toEqual({ status: 200, body: { id: 1, can: { update: true } } });
    expect(await (await as(2))('GET', '/posts/1')).toEqual({ status: 200, body: { id: 1, can: { update: false } } });
    expect((await (await as(2))('DELETE', '/posts/1')).status).toBe(403);
    expect(await (await as(1))('DELETE', '/posts/1')).toEqual({ status: 200, body: { deleted: 1 } });
  });

  it('denies guests without asking the policy; inspect() tells why', async () => {
    let asked = 0;

    class CountingPolicy {
      edit() {
        asked++;

        return true;
      }
    }
    const resolve: ClassResolver = withRequestGuard((Class) =>
      Class === (PostPolicy as unknown) ? (new PostPolicy(new Admins()) as never) : new (Class as new () => never)(),
    );
    const guest = new Gate({ user: async () => undefined } as unknown as Auth, resolve);

    expect(await guest.allows(CountingPolicy, 'edit')).toBe(false);
    expect(asked).toBe(0);
    const alan = new Gate({ user: async () => users.get(2) } as unknown as Auth, resolve);

    expect(await alan.inspect(PostPolicy, 'update', posts.get(1)!)).toMatchObject({
      allowed: false,
      status: 403,
      message: 'Only the author can edit this post.',
    });
    expect(await alan.denies(PostPolicy, 'view', posts.get(2)!)).toBe(false);
    await expect(
      new Gate({ user: async () => users.get(1) } as unknown as Auth, resolve).authorize(PostPolicy, 'view', posts.get(2)!),
    ).rejects.toMatchObject({
      status: 404,
      message: 'Not Found',
    });
    expect(new AuthorizationError()).toMatchObject({ status: 403, message: 'This action is unauthorized.' });
  });
});

// --- Type guarantees (never called) -----------------------------------------------------------

declare const gate: Gate;
declare const post: Post;

export function policyTypes() {
  void gate.allows(PostPolicy, 'update', post);
  void gate.allows(PostPolicy, 'create');
  // @ts-expect-error — not an ability of PostPolicy
  void gate.allows(PostPolicy, 'publish', post);
  // @ts-expect-error — `before` is a hook, not an ability
  void gate.allows(PostPolicy, 'before');
  // @ts-expect-error — the resource has the wrong type
  void gate.allows(PostPolicy, 'update', { id: 1 });
  // @ts-expect-error — the resource is missing
  void gate.allows(PostPolicy, 'update');

  // @ts-expect-error — can() without the resource the ability needs
  can(PostPolicy, 'update');

  openRoutes((Route) => {
    const signedIn = Route.middleware(authenticate());

    signedIn.bind('post', PostBinder).put('/posts/:post', UpdatePostController);
    // @ts-expect-error — `post` is not bound here: a string, not a Post
    signedIn.put('/posts/:post', UpdatePostController);
    // @ts-expect-error — the policy needs a signed-in user: no authenticate()
    Route.bind('post', PostBinder).put('/posts/:post', UpdatePostController);

    signedIn.bind('post', PostBinder).authorize(can(PostPolicy, 'update', 'post'));
    // @ts-expect-error — the registrar binds no `post`
    signedIn.authorize(can(PostPolicy, 'update', 'post'));
  });
}
