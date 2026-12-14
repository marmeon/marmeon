import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { everyone } from './access.ts';
import { answerAfterAuthorize } from './after-authorize-answer.ts';
import { HttpError } from './errors.ts';
import { defineMiddleware } from './middleware.ts';
import { GLOBAL } from './middleware-groups.ts';
import { defineRequest } from './request-definition.ts';
import { defineRoutes, Router, type RouteDefinitions } from './router.ts';
import type { HttpContext, RouteBinder } from './types.ts';

const log: string[] = [];

class Teams implements RouteBinder<{ id: number }> {
  resolveRouteBinding(value: string) {
    return value === '1' ? { id: 1 } : undefined;
  }
}

class ShowTeam {
  static request = defineRequest({ authorize: () => true, schema: v.object({ name: v.optional(v.string()) }) });
  handle() {
    log.push('handle');

    return 'handled';
  }
}

class RefusedTeam {
  static request = defineRequest({ authorize: () => false });
  handle() {
    log.push('handle');

    return 'handled';
  }
}

/** Offers a 302 to the router and goes on, as a middleware that wants to answer after the checks does. */
const offering = (name = 'answer') =>
  defineMiddleware(`offering:${name}`, (ctx, next) => {
    answerAfterAuthorize(ctx, () => {
      log.push(name);

      return new Response(null, { status: 302, headers: { location: `/${name}` } });
    });

    return next();
  });

function load(register: RouteDefinitions['register']): Router {
  return new Router().load(defineRoutes(register));
}

async function call(router: Router, path: string, init: RequestInit = {}, params: Record<string, string> = {}) {
  const route = router.routes.find((candidate) => candidate.path === path)!;

  try {
    const response = await router.dispatch(route, { request: new Request(`http://app.test${path}`, init), params });

    return { status: response.status, location: response.headers.get('location') };
  } catch (error) {
    if (error instanceof HttpError) return { status: error.status, location: null };
    throw error;
  }
}

describe('answerAfterAuthorize()', () => {
  it('answers once every check let the request through, in place of the hook and the handler', async () => {
    log.length = 0;
    const router = load((Route) => {
      Route.bind('team', Teams)
        .authorize(() => true)
        .middleware(offering())
        .afterAuthorize(() => void log.push('hook'))
        .post('/teams/:team', ShowTeam);
    });

    expect(await call(router, '/teams/:team', { method: 'POST' }, { team: '1' })).toEqual({ status: 302, location: '/answer' });
    expect(log).toEqual(['answer']);
  });

  it('runs the route as before without an offer', async () => {
    log.length = 0;
    const router = load((Route) => {
      Route.authorize(everyone)
        .afterAuthorize(() => void log.push('hook'))
        .post('/plain', ShowTeam);
    });

    expect(await call(router, '/plain', { method: 'POST' })).toMatchObject({ status: 200 });
    expect(log).toEqual(['hook', 'handle']);
  });

  it('never answers for a registrar check that refuses, a request authorize that refuses, a binder that misses, or a 404 check', async () => {
    log.length = 0;
    const checked = load(
      (Route) =>
        void Route.authorize(() => false)
          .middleware(offering())
          .get('/check', () => 'x'),
    );
    const request = load((Route) => void Route.authorize(everyone).middleware(offering()).post('/request', RefusedTeam));
    const bound = load(
      (Route) =>
        void Route.bind('team', Teams)
          .authorize(() => true)
          .middleware(offering())
          .get('/teams/:team', () => 'x'),
    );
    const hidden = load(
      (Route) =>
        void Route.authorize(() => {
          throw new HttpError(404);
        })
          .middleware(offering())
          .get('/hidden', () => 'x'),
    );

    expect(await call(checked, '/check')).toMatchObject({ status: 403 });
    expect(await call(request, '/request', { method: 'POST' })).toMatchObject({ status: 403 });
    expect(await call(bound, '/teams/:team', {}, { team: '2' })).toMatchObject({ status: 404 });
    expect(await call(hidden, '/hidden')).toMatchObject({ status: 404 });
    expect(log).toEqual([]);
  });

  it('answers a live validation and an interceptor request with the deferred answer', async () => {
    log.length = 0;
    const router = load((Route) => void Route.authorize(everyone).middleware(offering()).post('/live', ShowTeam));

    router.intercept({
      claims: (request) => request.headers.has('x-intercept'),
      answer: () => {
        log.push('interceptor');

        return new Response('intercepted');
      },
    });
    expect(
      await call(router, '/live', {
        method: 'POST',
        body: JSON.stringify({}),
        headers: { 'content-type': 'application/json', 'x-marmeon-validate': 'name' },
      }),
    ).toEqual({ status: 302, location: '/answer' });
    expect(await call(router, '/live', { method: 'POST', headers: { 'x-intercept': '1' } })).toEqual({
      status: 302,
      location: '/answer',
    });
    expect(log).toEqual(['answer', 'answer']);
  });

  it('keeps the first offer of two middleware', async () => {
    log.length = 0;
    const router = load(
      (Route) =>
        void Route.authorize(everyone)
          .middleware(offering('first'))
          .middleware(offering('second'))
          .get('/two', () => 'x'),
    );

    expect(await call(router, '/two')).toEqual({ status: 302, location: '/first' });
    expect(log).toEqual(['first']);
  });

  it('lets a later middleware that answers itself win', async () => {
    log.length = 0;
    const throttled = defineMiddleware('throttled', () => new Response(null, { status: 429 }));
    const router = load(
      (Route) =>
        void Route.authorize(everyone)
          .middleware(offering())
          .middleware(throttled)
          .get('/later', () => 'x'),
    );

    expect(await call(router, '/later')).toMatchObject({ status: 429 });
    expect(log).toEqual([]);
  });

  it('returns false for a global middleware on a request no route matched', async () => {
    const seen: boolean[] = [];
    const router = new Router();

    router.middleware.append(
      GLOBAL,
      defineMiddleware('probe', (ctx, next) => {
        seen.push(answerAfterAuthorize(ctx, () => new Response(null, { status: 302 })));

        return next();
      }),
    );
    await expect(router.dispatchNotFound(new Request('http://app.test/nowhere'))).rejects.toMatchObject({ status: 404 });
    expect(seen).toEqual([false]);
  });

  it('returns false from inside the handler, after the point where the answer would have gone out', async () => {
    let late: boolean | undefined;
    const router = load((Route) => {
      Route.authorize(everyone).get('/late', (ctx: HttpContext) => {
        late = answerAfterAuthorize(ctx, () => new Response(null, { status: 302 }));

        return 'x';
      });
    });

    expect(await call(router, '/late')).toMatchObject({ status: 200 });
    expect(late).toBe(false);
  });

  it('returns false to a middleware that offers after next() when the route left early: a refusing check, a missing binder', async () => {
    const late: boolean[] = [];
    const afterwards = defineMiddleware('afterwards', async (ctx, next) => {
      try {
        return await next();
      } catch (error) {
        late.push(answerAfterAuthorize(ctx, () => new Response(null, { status: 302 })));
        throw error;
      }
    });
    const refused = load(
      (Route) =>
        void Route.authorize(() => false)
          .middleware(afterwards)
          .get('/refused', () => 'x'),
    );
    const missing = load(
      (Route) =>
        void Route.bind('team', Teams)
          .authorize(() => true)
          .middleware(afterwards)
          .get('/teams/:team', () => 'x'),
    );

    expect(await call(refused, '/refused')).toMatchObject({ status: 403 });
    expect(await call(missing, '/teams/:team', {}, { team: '2' })).toMatchObject({ status: 404 });
    expect(late).toEqual([false, false]);
  });

  it('returns false for a slot of another copy of the package', async () => {
    const lookalike = { offer: () => true, close: () => undefined };
    const ctx = { [Symbol.for('marmeon.router.afterAuthorizeAnswer')]: lookalike };

    expect(answerAfterAuthorize(ctx, () => new Response(null))).toBe(false);
    expect(answerAfterAuthorize({}, () => new Response(null))).toBe(false);
  });
});
