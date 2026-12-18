import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import {
  defineMiddleware,
  defineRequest,
  GLOBAL,
  Router,
  type EmptyObject,
  type HttpContext,
  type ResponseContext,
} from './index.ts';
import { runPipeline } from './middleware.ts';
import { checkedRoutes, openRoutes } from './test-helpers/open-routes.ts';

const request = (path = '/', init?: RequestInit) => new Request(`http://localhost${path}`, init);

/** What `run` throws, or undefined. */
function thrownBy(run: () => unknown): unknown {
  try {
    run();

    return undefined;
  } catch (error) {
    return error;
  }
}

/** Assigns to the object and returns what that threw. */
const writeTo = (target: object, key = 'planted') => thrownBy(() => ((target as Record<string, unknown>)[key] = 'x'));

describe('the context is frozen at every step', () => {
  it('after a binding: the context and the bound params', async () => {
    class Teams {
      resolveRouteBinding(value: string) {
        return { id: value };
      }
    }
    let seen: HttpContext<{}, { team: { id: string } }> | undefined;
    const router = new Router().load(
      checkedRoutes((Route) =>
        Route.bind('team', Teams)
          .get('/teams/:team', (ctx) => {
            seen = ctx as never;

            return 'ok';
          })
          .name('team'),
      ),
    );

    await router.dispatch(router.findByName('team')!, { request: request('/teams/7'), params: { team: '7' } });

    expect(seen!.params.team).toEqual({ id: '7' });
    expect(Object.isFrozen(seen)).toBe(true);
    expect(Object.isFrozen(seen!.params)).toBe(true);
    expect(writeTo(seen!)).toBeInstanceOf(TypeError);
    expect(writeTo(seen!.params)).toBeInstanceOf(TypeError);
  });

  it('for a controller with a request definition: handle() gets a frozen context with body and query', async () => {
    let seen: object | undefined;

    class StoreController {
      static request = defineRequest({
        schema: v.object({ title: v.string() }),
        query: v.object({ page: v.optional(v.string(), '1') }),
      });

      handle(ctx: object) {
        seen = ctx;

        return 'ok';
      }
    }
    const router = new Router().load(openRoutes((Route) => Route.post('/notes', StoreController as never).name('store')));

    await router.dispatch(router.findByName('store')!, {
      request: request('/notes', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'a' }),
      }),
      params: {},
    });

    expect(seen).toMatchObject({ body: { title: 'a' } });
    expect(Object.isFrozen(seen)).toBe(true);
    expect(writeTo(seen!)).toBeInstanceOf(TypeError);
  });

  it('for the response factory, with the page query', async () => {
    class ListController {
      static request = defineRequest({ query: v.object({ page: v.optional(v.pipe(v.string(), v.toNumber()), '1') }) });
      handle() {
        return 'ok';
      }
    }
    const router = new Router().load(openRoutes((Route) => Route.get('/notes', ListController as never).name('list')));
    let seen: ResponseContext | undefined;

    await router.dispatch(
      router.findByName('list')!,
      { request: request('/notes?page=2'), params: {} },
      {
        toResponse: (_result, ctx) => {
          seen = ctx;

          return new Response('ok');
        },
      },
    );

    expect(seen?.pageQuery).toBeDefined();
    expect(Object.isFrozen(seen)).toBe(true);
    expect(writeTo(seen!)).toBeInstanceOf(TypeError);
  });

  it('in the global middleware of a request that matches no route', async () => {
    let thrown: unknown;
    const router = new Router();

    router.middleware.append(
      GLOBAL,
      defineMiddleware<EmptyObject>('writer', (ctx, next) => {
        thrown = writeTo(ctx);

        return next();
      }),
    );

    await router.dispatchNotFound(request('/nope'), { onError: () => new Response('missing', { status: 404 }) });

    expect(thrown).toBeInstanceOf(TypeError);
  });

  it('runPipeline freezes a context it is handed unfrozen', async () => {
    let seen: object | undefined;
    const plain = { request: request() };

    await runPipeline(
      plain,
      [],
      async (ctx) => {
        seen = ctx;

        return new Response('ok');
      },
      { owner: plain.request },
    );

    expect(Object.isFrozen(seen)).toBe(true);
    expect(Object.isFrozen(plain)).toBe(false);
  });
});

describe('a route cannot be changed once it is loaded', () => {
  it('answers a middleware that writes to ctx.route with a TypeError, and the next request normally', async () => {
    const attempts: unknown[] = [];
    const tamper = defineMiddleware('tamper', (ctx, next) => {
      const route = ctx.route as unknown as { action: unknown; middleware: unknown[]; methods: string[] };

      attempts.push(writeTo(route, 'action'));
      attempts.push(thrownBy(() => route.middleware.splice(0)));
      attempts.push(thrownBy(() => route.methods.push('DELETE')));

      return next();
    });
    const router = new Router().load(
      openRoutes((Route) =>
        Route.middleware(tamper)
          .get('/', () => 'real')
          .name('home'),
      ),
    );
    const route = router.findByName('home')!;

    const first = await router.dispatch(route, { request: request(), params: {} });
    const second = await router.dispatch(route, { request: request(), params: {} });

    expect(attempts).toHaveLength(6);
    for (const attempt of attempts) expect(attempt).toBeInstanceOf(TypeError);
    expect(await first.text()).toBe('real');
    expect(await second.text()).toBe('real');
    expect(route.methods).toEqual(['GET']);
    expect(route.middleware).toHaveLength(1);
  });

  it('takes the lock and the wait of block() as seconds or as durations', () => {
    const router = new Router().load(
      openRoutes((Route) => {
        Route.get('/a', () => 'ok')
          .name('a')
          .block();
        Route.get('/b', () => 'ok')
          .name('b')
          .block({ lock: { seconds: 5 }, wait: { milliseconds: 500 } });
        Route.get('/c', () => 'ok')
          .name('c')
          .block({ lock: 30 });
        Route.get('/e', () => 'ok')
          .name('e')
          .block({ lock: 5, wait: { seconds: 2 } });
      }),
    );

    expect(router.findByName('a')!.blocking).toEqual({ lockSeconds: 10, waitSeconds: 10 });
    expect(router.findByName('b')!.blocking).toEqual({ lockSeconds: 5, waitSeconds: 0.5 });
    expect(router.findByName('c')!.blocking).toEqual({ lockSeconds: 30, waitSeconds: 30 });
    expect(router.findByName('e')!.blocking).toEqual({ lockSeconds: 5, waitSeconds: 2 });
    const register = (lock: unknown, wait?: unknown) => () =>
      new Router().load(openRoutes((Route) => Route.get('/d', () => 'ok').block({ lock, wait } as never)));

    expect(register(0)).toThrow(TypeError);
    expect(register({ minutes: -1 })).toThrow('positive span of time');
    expect(register(5, { milliseconds: 0 })).toThrow('wait must be');
    expect(register('10s')).toThrow('write `{ seconds: 10 }`');
  });

  it('refuses the two positional spans block() took before', () => {
    const block =
      (...args: unknown[]) =>
      () =>
        new Router().load(openRoutes((Route) => (Route.get('/d', () => 'ok').block as (...args: unknown[]) => unknown)(...args)));

    expect(block(5 as never, 2)).toThrow(TypeError);
    expect(block(5 as never, 2)).toThrow('block() takes { lock, wait } — e.g. block({ lock: 5, wait: 2 })');
    expect(block({ seconds: 5 }, { seconds: 2 })).toThrow('block() takes { lock, wait }');
    expect(block(null)).toThrow(TypeError);
    expect(block(undefined, 2)).toThrow('block() takes { lock, wait }');
    expect(block({ lock: 5 }, 2)).toThrow('block() takes { lock, wait }');
  });

  it('refuses name(), internal() and block() after loading', () => {
    const router = new Router().load(openRoutes((Route) => Route.get('/', () => 'ok').name('home')));
    const route = router.findByName('home')!;

    expect(() => route.name('other')).toThrow(TypeError);
    expect(() => route.internal()).toThrow(TypeError);
    expect(() => route.block()).toThrow(TypeError);
    expect(route.routeName).toBe('home');
  });
});

describe('the path values a response factory gets', () => {
  it('are the pattern’s own string params of the match — no extra key, no non-string value', async () => {
    let seen: ResponseContext | undefined;
    const router = new Router().load(checkedRoutes((Route) => Route.get('/teams/:team/:opt?', () => 'ok').name('team')));

    await router.dispatch(
      router.findByName('team')!,
      { request: request('/teams/7'), params: { team: '7', opt: undefined, extra: 'x', locale: 'en', gone: undefined } as never },
      {
        toResponse: (_result, ctx) => {
          seen = ctx;

          return new Response('ok');
        },
      },
    );

    expect(seen!.routeParams).toStrictEqual({ team: '7' });
  });
});
