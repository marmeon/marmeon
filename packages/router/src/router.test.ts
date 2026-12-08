import { describe, expect, it } from 'vitest';
import {
  defineMiddleware,
  defineRoutes,
  everyone,
  Router,
  type ClassResolver,
  type EmptyObject,
  type HttpContext,
  type LoadOptions,
  type Next,
} from './index.ts';
import { FRAMEWORK_ROUTES } from './internal.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

interface User {
  id: string;
  isAdmin: boolean;
}

const authenticate = defineMiddleware<{ user: User }>('auth', (ctx, next) => {
  const id = ctx.request.headers.get('x-demo-user');

  return id ? next({ user: { id, isAdmin: id === '1' } }) : new Response('Unauthorized', { status: 401 });
});

const requireAdmin = defineMiddleware<EmptyObject, { user: User }>('admin', (ctx, next) =>
  ctx.user.isAdmin ? next() : new Response('Forbidden', { status: 403 }),
);

class ClassAuthenticate {
  handle(ctx: HttpContext, next: Next<{ user: User }>) {
    const id = ctx.request.headers.get('x-demo-user');

    return id ? next({ user: { id, isAdmin: id === '1' } }) : new Response('Unauthorized', { status: 401 });
  }
}

class RequireAdminClass {
  handle(ctx: HttpContext<{ user: User }>, next: Next<EmptyObject>) {
    return ctx.user.isAdmin ? next() : new Response('Forbidden', { status: 403 });
  }
}

class ShowTeamMemberController {
  handle(ctx: HttpContext<{ user: User }, { team: string; id: string }>) {
    return { team: ctx.params.team, member: ctx.params.id, viewer: ctx.user.id };
  }
}

class PingController {
  handle() {
    return 'pong';
  }
}

function request(userId?: string): Request {
  return new Request('http://localhost/', { headers: userId ? { 'x-demo-user': userId } : {} });
}

const routes = openRoutes((Route) => {
  Route.get('/', () => 'home').name('home');
  Route.get('/ping', PingController).name('ping');

  Route.prefix('/teams/:team')
    .middleware(authenticate)
    .name('teams.')
    .group((Route) => {
      Route.get('/members/:id', ShowTeamMemberController).name('members.show');

      Route.middleware(requireAdmin).group((Route) => {
        Route.delete('/', (ctx) => `deleted ${ctx.params.team} by ${ctx.user.id}`).name('destroy');
      });
    });
});

describe('Route registration', () => {
  const router = new Router().load(routes);

  it('applies group prefixes, name prefixes and middleware', () => {
    expect(router.routes.map((r) => [r.methods.join('|'), r.path, r.routeName, r.middleware.map((m) => m.name)])).toEqual([
      ['GET', '/', 'home', []],
      ['GET', '/ping', 'ping', []],
      ['GET', '/teams/:team/members/:id', 'teams.members.show', ['auth']],
      ['DELETE', '/teams/:team', 'teams.destroy', ['auth', 'admin']],
    ]);
  });

  it('generates URLs for named routes', () => {
    expect(router.url('teams.members.show', { team: 'core', id: 7 })).toBe('/teams/core/members/7');
    expect(() => router.url('teams.members.show', { team: 'core' })).toThrow(/Missing required parameter \[id\]/);
    expect(() => router.url('nope')).toThrow(/not defined/);
  });

  it('puts parameters the path does not take, and the query, into the query string — like signed URLs', () => {
    expect(router.url('teams.members.show', { team: 'core', id: 7, tab: 'links' })).toBe('/teams/core/members/7?tab=links');
    expect(router.url('home', {}, { q: 'a b', page: 2, tag: ['x', 'y'], empty: null, gone: undefined, on: true })).toBe(
      '/?q=a+b&page=2&tag=x&tag=y&on=true',
    );
    expect(router.url('teams.members.show', { team: 'a/b', id: 'ü' })).toBe('/teams/a%2Fb/members/%C3%BC');
  });
});

describe('Route checks', () => {
  const files = (names: string[]) =>
    defineRoutes((Route) => names.forEach((name) => Route.authorize(everyone).get(`/${name}`, () => name)));

  it('runs a check once per route, whether it was registered before the load or after it', () => {
    const seen: string[] = [];
    const router = new Router();

    router.checkRoutes((route) => seen.push(`before ${route.path}`));
    router.load(files(['a']));
    router.checkRoutes((route) => seen.push(`after ${route.path}`));
    router.load(files(['b']));
    expect(seen).toEqual(['before /a', 'after /a', 'before /b', 'after /b']);
  });

  it('lets what a check throws come out of load()', () => {
    const router = new Router().checkRoutes((route) => {
      if (route.path === '/bad') throw new Error('refused /bad');
    });

    expect(() => router.load(files(['good', 'bad']))).toThrow('refused /bad');
  });
});

describe('Dispatching', () => {
  const router = new Router().load(routes);
  const route = (name: string) => router.findByName(name)!;

  it('passes middleware context into controller actions', async () => {
    const response = await router.dispatch(route('teams.members.show'), {
      request: request('42'),
      params: { team: 'core', id: '7' },
    });

    expect(await response.json()).toEqual({ team: 'core', member: '7', viewer: '42' });
  });

  it('invokes controllers without parameters', async () => {
    const response = await router.dispatch(route('ping'), { request: request(), params: {} });

    expect(await response.text()).toBe('pong');
  });

  it('lets middleware short-circuit the pipeline', async () => {
    const params = { team: 'core' };
    const destroy = route('teams.destroy');

    expect((await router.dispatch(destroy, { request: request(), params })).status).toBe(401);
    expect((await router.dispatch(destroy, { request: request('42'), params })).status).toBe(403);
    expect(await (await router.dispatch(destroy, { request: request('1'), params })).text()).toBe('deleted core by 1');
  });

  it('uses the controller resolver hook', async () => {
    const resolved: string[] = [];
    const withContainer = new Router({
      resolve: (Class) => {
        resolved.push(Class.name);

        return new (Class as new () => never)();
      },
    }).load(routes);

    await withContainer.dispatch(withContainer.findByName('teams.members.show')!, {
      request: request('1'),
      params: { team: 'a', id: 'b' },
    });
    expect(resolved).toEqual(['ShowTeamMemberController']);
  });

  it('builds middleware classes through the resolver, once per dispatch', async () => {
    const built: string[] = [];
    const router = new Router().load(
      openRoutes((Route) =>
        Route.middleware(ClassAuthenticate)
          .get('/me', (ctx) => ctx.user.id)
          .name('me'),
      ),
    );
    const resolve: ClassResolver = (Class) => {
      built.push(Class.name);

      return new (Class as new () => never)();
    };

    const first = await router.dispatch(router.findByName('me')!, { request: request('42'), params: {} }, { resolve });

    await router.dispatch(router.findByName('me')!, { request: request('7'), params: {} }, { resolve });

    expect(await first.text()).toBe('42');
    expect(built).toEqual(['ClassAuthenticate', 'ClassAuthenticate']);
  });

  it('rejects when a middleware calls next() twice', async () => {
    const twice = defineMiddleware('twice', async (_ctx, next) => {
      await next();

      return next();
    });
    const router = new Router().load(
      openRoutes((Route) =>
        Route.middleware(twice)
          .get('/', () => 'ok')
          .name('x'),
      ),
    );

    await expect(router.dispatch(router.findByName('x')!, { request: request(), params: {} })).rejects.toThrow(
      /called next\(\) more than once/,
    );
  });
});

// ---------------------------------------------------------------------------
// Type-level guarantees — checked by `tsc`, not at runtime.
// ---------------------------------------------------------------------------

openRoutes((Route) => {
  // @ts-expect-error — requireAdmin needs `user`, but nothing upstream provides it.
  Route.middleware(requireAdmin);

  // @ts-expect-error — `user` is only available after `authenticate`.
  Route.get('/me', (ctx) => ctx.user);

  // Middleware classes add context just like `defineMiddleware` objects:
  Route.middleware(ClassAuthenticate)
    .middleware(RequireAdminClass)
    .get('/admin', (ctx) => ctx.user.isAdmin);

  // @ts-expect-error — the class needs `user`, but nothing upstream provides it.
  Route.middleware(RequireAdminClass);

  // @ts-expect-error — the controller needs `user` and the `team`/`id` params.
  Route.get('/members/:id', ShowTeamMemberController);

  // @ts-expect-error — `user` is there, but the route lacks the `team` param.
  Route.middleware(authenticate).get('/members/:id', ShowTeamMemberController);

  // Provides everything the controller needs:
  Route.prefix('/t/:team').middleware(authenticate).get('/m/:id', ShowTeamMemberController);

  class NotAController {
    show() {}
  }
  // @ts-expect-error — no handle(): not an invokable controller.
  Route.get('/nope', NotAController);

  Route.get('/posts/:slug/:page?', (ctx) => {
    const slug: string = ctx.params.slug;
    const page: string | undefined = ctx.params.page;
    // @ts-expect-error — optional params are not guaranteed.
    const required: string = ctx.params.page;

    return [slug, page, required];
  });
});

describe('The framework prefix', () => {
  const reserved = /paths under \/_marmeon\/ belong to the framework/;

  it('refuses a route under /_marmeon/ and names its method and path', () => {
    const load = () => new Router().load(openRoutes((Route) => Route.get('/_marmeon/session', () => 'x')));

    expect(load).toThrow(reserved);
    expect(load).toThrow('GET /_marmeon/session');
  });

  it('refuses the prefix itself', () => {
    expect(() => new Router().load(openRoutes((Route) => Route.get('/_marmeon', () => 'x')))).toThrow(reserved);
  });

  it('refuses it through the prefix option of load()', () => {
    expect(() =>
      new Router().load(
        { prefix: '/_marmeon' },
        openRoutes((Route) => Route.get('/x', () => 'x')),
      ),
    ).toThrow(reserved);
  });

  it('refuses it through a route group', () => {
    expect(() =>
      new Router().load(openRoutes((Route) => Route.prefix('/_marmeon').group((Route) => Route.post('/x', () => 'x')))),
    ).toThrow(/POST \/_marmeon\/x/);
  });

  it('ignores the case of the prefix', () => {
    expect(() => new Router().load(openRoutes((Route) => Route.get('/_MARMEON/x', () => 'x')))).toThrow(reserved);
    expect(() => new Router().load(openRoutes((Route) => Route.get('/_Marmeon', () => 'x')))).toThrow(reserved);
  });

  it('does not accept anything but the marker', () => {
    // @ts-expect-error — only the marker is a valid value.
    const options: LoadOptions = { framework: true };

    expect(() =>
      new Router().load(
        options,
        openRoutes((Route) => Route.get('/_marmeon/x', () => 'x')),
      ),
    ).toThrow(reserved);
  });

  it('lets look-alike paths through', () => {
    const router = new Router().load(
      openRoutes((Route) => {
        Route.get('/_marmeonish', () => 'x');
        Route.get('/x/_marmeon/y', () => 'x');
      }),
    );

    expect(router.routes).toHaveLength(2);
  });

  it('lets the framework load its own routes, and only under /_marmeon/', () => {
    const router = new Router().load(
      { framework: FRAMEWORK_ROUTES },
      defineRoutes((Route) => Route.get('/_marmeon/session', () => 'x')),
    );

    expect(router.routes.map((route) => route.path)).toEqual(['/_marmeon/session']);
    expect(router.isFrameworkRoute(router.routes[0]!)).toBe(true);
  });

  it('refuses the marker for a path outside /_marmeon/, also in a nested load', () => {
    const outside = new Router();

    expect(() =>
      outside.load(
        { framework: FRAMEWORK_ROUTES },
        defineRoutes((Route) => Route.get('/admin/users', () => 'x')),
      ),
    ).toThrow('only routes under /_marmeon/');
    const nested = new Router();

    expect(() =>
      nested.load(
        { framework: FRAMEWORK_ROUTES },
        defineRoutes((Route) => {
          Route.get('/_marmeon/own', () => 'x');
          nested.load(
            { framework: FRAMEWORK_ROUTES },
            defineRoutes((Inner) => Inner.get('/admin', () => 'x')),
          );
        }),
      ),
    ).toThrow('only routes under /_marmeon/');
  });

  it("does not run a route that neither is the framework's nor says who may call it — also when dispatch is called directly", async () => {
    const router = new Router().load(defineRoutes((Route) => Route.get('/x', () => 'ran')));

    await expect(router.dispatch(router.routes[0]!, { request: new Request('http://localhost/x'), params: {} })).rejects.toThrow(
      'does not say who may call',
    );
  });

  it('does not run an open route that binds a record by its key either — dispatch called directly', async () => {
    class NoteBinder {
      resolveRouteBinding() {
        return { id: '1' };
      }
    }
    const router = new Router().load(
      defineRoutes((Root) =>
        Root.authorize(everyone)
          .bind('note', NoteBinder)
          .get('/notes/:note', () => 'ran'),
      ),
    );

    await expect(
      router.dispatch(router.routes[0]!, { request: new Request('http://localhost/notes/1'), params: { note: '1' } }),
    ).rejects.toThrow('binds `note` with NoteBinder');
  });

  it('names no secret of a path in its errors', async () => {
    const secret = 'k3JdP9xQw2LmZ8vTn5RbY7uHc1AeF4sG';
    const router = new Router().load(defineRoutes((Route) => Route.get(`/hooks/${secret}`, () => 'ran')));
    const dispatched = await router
      .dispatch(router.routes[0]!, { request: new Request('http://localhost/x'), params: {} })
      .catch((error: Error) => error.message);

    expect(dispatched).toContain('/hooks/');
    expect(dispatched).not.toContain(secret);
    expect(() =>
      new Router().load(
        { framework: FRAMEWORK_ROUTES },
        defineRoutes((Route) => Route.get(`/hooks/${secret}`, () => 'x')),
      ),
    ).toThrow(/\/hooks\//);
    try {
      new Router().load(
        { framework: FRAMEWORK_ROUTES },
        defineRoutes((Route) => Route.get(`/hooks/${secret}`, () => 'x')),
      );
    } catch (error) {
      expect((error as Error).message).not.toContain(secret);
    }
  });
});
