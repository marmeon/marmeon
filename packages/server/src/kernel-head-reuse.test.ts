import { createApplication, defineModule, ErrorReports, Logger } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import {
  DefaultExceptionHandler,
  ExceptionHandler,
  contentSecurityPolicy,
  HttpServiceProvider,
  json,
  RedirectResult,
  securityHeaders,
  type HttpContext,
} from '@marmeon/http';
import { PAGE_HEADER, PROTOCOL_VERSION, REGION_HEADER } from '@marmeon/http/protocol';
import { abort, defineMiddleware, editableResponse, ownResponse } from '@marmeon/router';
import { describe, expect, it } from 'vitest';
import { createHttpKernel } from './kernel.ts';
import { ServerServiceProvider } from './provider.ts';
import { islandRoute } from './test-helpers/island-route.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

const REFUSAL =
  'A response was read, locked or made for another request. Build a Response for each request instead of keeping one in a middleware or a variable.';
const ERROR_BODY = '{"message":"Server Error"}';

/** A page that sets a cookie and says `no-store` already: the kernel has no reason to copy it, so one object can reach both methods. */
const page = () =>
  new Response('alice page', {
    headers: { 'set-cookie': 'session=alice; Path=/', 'cache-control': 'no-store', 'x-first': 'yes' },
  });

/** A promise settled by hand: the tests order two requests with it, never with a timer. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));

  return { opened, open };
}

type Station = ReturnType<typeof defineMiddleware> | ReturnType<typeof securityHeaders>;

/** A middleware that keeps the first answer and hands the same object to every later request. */
function cacheOnce() {
  let cached: Response | undefined;
  const middleware = defineMiddleware(
    'CacheOnce',
    async (_ctx: unknown, next: () => Promise<Response>) => (cached ??= await next()),
  );

  return { middleware, cached: () => cached };
}

/** A middleware around the cache that holds the first request back, after its answer is made, until `release` is called. */
function holdFirst() {
  const reached = gate();
  const released = gate();
  let held = false;
  const middleware = defineMiddleware('HoldFirst', async (_ctx: unknown, next: () => Promise<Response>) => {
    const answer = await next();

    if (!held) {
      held = true;
      reached.open();
      await released.opened;
    }

    return answer;
  });

  return { middleware, reached: reached.opened, release: released.open };
}

/** The kernel with these global middleware (the first is the outermost) and the routes the tests ask for. */
async function boot(
  global: Station[],
  extra?: (Route: Parameters<Parameters<typeof openRoutes>[0]>[0]) => void,
  handler?: typeof DefaultExceptionHandler,
  throwOnRefusal = false,
) {
  const reported: unknown[] = [];
  const info: string[] = [];
  const logger = { debug() {}, info: (message: string) => void info.push(message), warn() {}, error() {}, child: () => logger };
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, ServerServiceProvider],
      middleware: { global },
      modules: [
        defineModule({
          name: 'reuse',
          routes: openRoutes((Route) => {
            Route.get('/page', page);
            Route.get('/owned', (ctx: HttpContext) => {
              ctx.cookies.set('session', 'alice');

              return json({ owner: 'alice' });
            });
            Route.get('/empty', (ctx: HttpContext) => {
              ctx.cookies.set('session', 'alice');

              return json(undefined);
            });
            extra?.(Route);
          }),
        }),
      ],
    },
    {
      env: { APP_KEY: generateKey(), LOG_LEVEL: 'info' },
      override: (container) => {
        container.instance(Logger, logger as unknown as Logger);
        if (handler) container.singleton(ExceptionHandler, handler);
        container.instance(ErrorReports, {
          report: (error: unknown) => {
            reported.push(error);
            if (throwOnRefusal && (error as Error).message === REFUSAL) throw new Error('the sink is down');
          },
          async flush() {},
        } as unknown as ErrorReports);
      },
    },
  );

  return { application, kernel: createHttpKernel(application), reported, info };
}

/** What a refused answer must be: the 500 of the error handler, none of the headers of the first answer, one reported refusal. */
async function expectRefused(answer: Response, reported: unknown[], count = 1, ownCookies = false) {
  expect(answer.status).toBe(500);
  // The error page of a request carries the cookies that request queued, never those of the first answer.
  if (!ownCookies) expect(answer.headers.get('set-cookie')).toBeNull();
  expect(answer.headers.get('cache-control')).not.toBe('no-store');
  expect(answer.headers.get('x-first')).toBeNull();
  expect(reported).toHaveLength(count);
  for (const error of reported) expect((error as Error).message).toBe(REFUSAL);
}

describe('a response that a middleware hands out to a second request', () => {
  it('refuses a HEAD after a GET', async () => {
    const cache = cacheOnce();
    const { application, kernel, reported } = await boot([cache.middleware]);

    try {
      const first = await kernel.request('/page');

      expect(first.status).toBe(200);
      expect(await first.text()).toBe('alice page');
      await expectRefused(await kernel.request('/page', { method: 'HEAD' }), reported);
    } finally {
      await application.shutdown();
    }
  });

  it('refuses a GET after a HEAD with the error body, and the HEAD locks the body it dropped', async () => {
    const cache = cacheOnce();
    const { application, kernel, reported } = await boot([cache.middleware]);

    try {
      expect((await kernel.request('/page', { method: 'HEAD' })).status).toBe(200);
      expect(cache.cached()!.body!.locked).toBe(true);

      const second = await kernel.request('/page');
      const body = await second.text();

      await expectRefused(second, reported);
      expect(body).toBe(ERROR_BODY);
    } finally {
      await application.shutdown();
    }
  });

  it('refuses a HEAD after a HEAD', async () => {
    const cache = cacheOnce();
    const { application, kernel, reported } = await boot([cache.middleware]);

    try {
      expect((await kernel.request('/page', { method: 'HEAD' })).status).toBe(200);
      await expectRefused(await kernel.request('/page', { method: 'HEAD' }), reported);
      await expectRefused(await kernel.request('/page', { method: 'HEAD' }), reported, 2);
    } finally {
      await application.shutdown();
    }
  });

  it('refuses a HEAD after the body was cancelled, which uses it without locking it', async () => {
    const cache = cacheOnce();
    const { application, kernel, reported } = await boot([cache.middleware]);

    try {
      expect((await kernel.request('/page')).status).toBe(200);
      await cache
        .cached()!
        .body?.cancel()
        .catch(() => {});
      expect(cache.cached()!.body?.locked).toBe(false);
      await expectRefused(await kernel.request('/page', { method: 'HEAD' }), reported);
    } finally {
      await application.shutdown();
    }
  });

  it('refuses a GET after a HEAD and a GET after a GET for an answer the framework made', async () => {
    const afterHead = await boot([cacheOnce().middleware]);

    try {
      const first = await afterHead.kernel.request('/owned', { method: 'HEAD' });

      expect(first.status).toBe(200);
      expect(first.headers.get('set-cookie')).toContain('session=');
      await expectRefused(await afterHead.kernel.request('/owned'), afterHead.reported);
    } finally {
      await afterHead.application.shutdown();
    }

    const afterGet = await boot([cacheOnce().middleware]);

    try {
      expect((await afterGet.kernel.request('/owned')).status).toBe(200);
      await expectRefused(await afterGet.kernel.request('/owned'), afterGet.reported);
    } finally {
      await afterGet.application.shutdown();
    }
  });

  it('refuses a second GET of an answer without a body that the framework made, and its cookie stays with the first', async () => {
    const { application, kernel, reported } = await boot([cacheOnce().middleware]);

    try {
      const first = await kernel.request('/empty');

      expect(first.status).toBe(204);
      expect(first.headers.get('set-cookie')).toContain('session=');
      await expectRefused(await kernel.request('/empty'), reported);
    } finally {
      await application.shutdown();
    }
  });

  it('refuses a HEAD that overtakes the first request before that one has read its answer', async () => {
    const hold = holdFirst();
    const { application, kernel, reported } = await boot([hold.middleware, cacheOnce().middleware]);

    try {
      const firstRequest = kernel.request('/page');

      await hold.reached;
      await expectRefused(await kernel.request('/page', { method: 'HEAD' }), reported);
      hold.release();

      const first = await firstRequest;

      expect(first.status).toBe(200);
      expect(first.headers.get('set-cookie')).toBe('session=alice; Path=/');
      expect(await first.text()).toBe('alice page');
    } finally {
      await application.shutdown();
    }
  });

  it.each(['HEAD', 'GET'])(
    'refuses a %s that overtakes a held first request for a Set-Cookie response a middleware built and kept',
    async (method) => {
      const hold = holdFirst();
      let cached: Response | undefined;
      const keeper = defineMiddleware(
        'KeepBuilt',
        async () =>
          (cached ??= new Response('alice built', {
            headers: { 'set-cookie': 'session=alice; Path=/', 'x-first': 'yes' },
          })),
      );
      const { application, kernel, reported } = await boot([hold.middleware, keeper]);

      try {
        const firstRequest = kernel.request('/page');

        await hold.reached;
        await expectRefused(await kernel.request('/page', { method }), reported);
        hold.release();

        const first = await firstRequest;

        expect(first.status).toBe(200);
        expect(first.headers.get('set-cookie')).toBe('session=alice; Path=/');
        expect(await first.text()).toBe('alice built');
      } finally {
        await application.shutdown();
      }
    },
  );

  it("keeps the first page's CSP nonce when a second request overtakes it behind contentSecurityPolicy()", async () => {
    const hold = holdFirst();
    const { application, kernel, reported } = await boot(
      [contentSecurityPolicy(), hold.middleware, cacheOnce().middleware],
      (Route) =>
        Route.get('/document', (ctx: HttpContext) =>
          ownResponse(
            new Response(`<!doctype html><script nonce="${ctx.nonce()}"></script>`, {
              headers: { 'content-type': 'text/html; charset=utf-8' },
            }),
          ),
        ),
    );

    try {
      const firstRequest = kernel.request('/document');

      await hold.reached;

      const second = await kernel.request('/document');

      expect(second.status).toBe(500);
      expect(reported.map((error) => (error as Error).message)).toContain(REFUSAL);
      hold.release();

      const first = await firstRequest;
      const body = await first.text();
      const nonce = /nonce="([^"]+)"/.exec(body)?.[1];

      expect(first.status).toBe(200);
      expect(nonce).toBeTruthy();
      expect(first.headers.get('content-security-policy')).toContain(`'nonce-${nonce}'`);
    } finally {
      await application.shutdown();
    }
  });

  it("refuses a second request for a redirect the router built, so the first visitor's query never reaches it", async () => {
    const { application, kernel, reported } = await boot([cacheOnce().middleware], (Route) =>
      Route.get('/docs/:path*', () => 'docs'),
    );

    try {
      const first = await kernel.request('/docs/a/?token=alice-secret', { redirect: 'manual' });

      expect([first.status, first.headers.get('location')]).toEqual([301, '/docs/a?token=alice-secret']);

      const second = await kernel.request('/docs/a/?token=bob-secret', { redirect: 'manual' });

      expect(second.status).toBe(500);
      expect(second.headers.get('location')).toBeNull();
      expect(reported.map((error) => (error as Error).message)).toEqual([REFUSAL]);
    } finally {
      await application.shutdown();
    }
  });

  it('refuses a HEAD that overtakes a request whose middleware read a clone of its answer', async () => {
    const hold = holdFirst();
    const cloner = defineMiddleware('Cloner', async (_ctx: unknown, next: () => Promise<Response>) => {
      const answer = await next();

      await answer.clone().text();

      return answer;
    });
    const { application, kernel, reported } = await boot([hold.middleware, cacheOnce().middleware, cloner]);

    try {
      const firstRequest = kernel.request('/page');

      await hold.reached;
      await expectRefused(await kernel.request('/page', { method: 'HEAD' }), reported);
      hold.release();
      expect((await firstRequest).headers.get('set-cookie')).toBe('session=alice; Path=/');
    } finally {
      await application.shutdown();
    }
  });

  it('refuses a HEAD that overtakes a request whose middleware kept a copy that shares the body', async () => {
    const hold = holdFirst();
    const copier = defineMiddleware('Copier', async (_ctx: unknown, next: () => Promise<Response>) => {
      const answer = await next();

      return new Response(answer.body, answer);
    });
    const { application, kernel, reported } = await boot([hold.middleware, cacheOnce().middleware, copier]);

    try {
      const firstRequest = kernel.request('/page');

      await hold.reached;
      await expectRefused(await kernel.request('/page', { method: 'HEAD' }), reported);
      hold.release();

      const first = await firstRequest;

      expect(first.status).toBe(200);
      expect(first.headers.get('set-cookie')).toBe('session=alice; Path=/');
      expect(await first.text()).toBe('alice page');
    } finally {
      await application.shutdown();
    }
  });

  it('keeps the cookie a refused request queued out of the first answer', async () => {
    const hold = holdFirst();
    const visitor = defineMiddleware('Visitor', async (ctx: HttpContext, next: () => Promise<Response>) => {
      ctx.cookies.set('visitor', ctx.request.headers.get('x-visitor') ?? 'none');

      return next();
    });
    const { application, kernel, reported } = await boot([visitor, hold.middleware, cacheOnce().middleware]);

    try {
      const firstRequest = kernel.request('/owned', { headers: { 'x-visitor': 'one' } });

      await hold.reached;
      const refused = await kernel.request('/owned', { method: 'HEAD', headers: { 'x-visitor': 'two' } });

      await expectRefused(refused, reported, 1, true);
      const own = refused.headers.getSetCookie().filter((cookie) => cookie.startsWith('visitor='));

      expect(own).toHaveLength(1);
      hold.release();

      const cookies = (await firstRequest).headers.getSetCookie().filter((cookie) => cookie.startsWith('visitor='));

      // Encrypted values: the first answer carries one `visitor` cookie, its own, not the one the refused request queued.
      expect(cookies).toHaveLength(1);
      expect(cookies[0]).not.toBe(own[0]);
    } finally {
      await application.shutdown();
    }
  });

  it('refuses an answer that a middleware read, for GET and HEAD alike', async () => {
    const reader = defineMiddleware('Reader', async (_ctx: unknown, next: () => Promise<Response>) => {
      const answer = await next();

      await answer.text();

      return answer;
    });
    const { application, kernel, reported } = await boot([reader]);

    try {
      for (const [count, method] of [
        [1, 'GET'],
        [2, 'HEAD'],
      ] as const) {
        const answer = await kernel.request('/owned', { method });

        await expectRefused(answer, reported, count, true);
        expect(answer.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
      }
    } finally {
      await application.shutdown();
    }
  });

  it('answers two concurrent requests with their own bodies when a middleware starts one from the other', async () => {
    // A limiter like p-limit: the next request's `next()` is called from the callback of the one that finished.
    const queue: (() => void)[] = [];
    let busy = false;
    const limited = defineMiddleware(
      'OneAtATime',
      (_ctx: unknown, next: () => Promise<Response>) =>
        new Promise<Response>((resolve, reject) => {
          const start = () => {
            busy = true;
            next()
              .then(resolve, reject)
              .finally(() => {
                busy = false;
                queue.shift()?.();
              });
          };

          if (busy) queue.push(start);
          else start();
        }),
    );
    const reached = gate();
    const released = gate();
    let calls = 0;
    const { application, kernel, reported } = await boot([limited], (Route) => {
      Route.get('/slow', async () => {
        const number = ++calls;

        if (number === 1) {
          reached.open();
          await released.opened;
        }

        return new Response(`body ${number}`);
      });
    });

    try {
      const first = kernel.request('/slow');

      await reached.opened;

      const second = kernel.request('/slow');

      released.open();
      expect(
        await Promise.all([first, second].map(async (answer) => [(await answer).status, await (await answer).text()])),
      ).toEqual([
        [200, 'body 1'],
        [200, 'body 2'],
      ]);
      expect(reported).toEqual([]);
    } finally {
      await application.shutdown();
    }
  });

  it('refuses a redirect the exception handler rendered when a middleware keeps it, for GET and HEAD', async () => {
    class Redirecting extends DefaultExceptionHandler {
      override render(...args: Parameters<DefaultExceptionHandler['render']>) {
        // Only the route's failure; the refusal of a reused answer renders as the 500 it is.
        return args[0] instanceof TypeError ? super.render(...args) : new RedirectResult('/login');
      }
    }
    const { application, kernel, reported } = await boot(
      [cacheOnce().middleware],
      (Route) =>
        Route.get('/fails', (ctx: HttpContext) => {
          ctx.cookies.set('session', 'alice');

          throw new Error('the route failed');
        }),
      Redirecting,
    );

    try {
      const first = await kernel.request('/fails');

      expect(first.status).toBe(302);
      expect(first.headers.get('set-cookie')).toContain('session=');
      for (const method of ['GET', 'HEAD']) {
        const answer = await kernel.request('/fails', { method });

        expect(answer.status).toBe(500);
        expect(answer.headers.get('location')).toBeNull();
      }

      // The first request reported its own failure; the others the refusal.
      expect(reported.map((error) => (error as Error).message)).toEqual(['the route failed', REFUSAL, REFUSAL]);
    } finally {
      await application.shutdown();
    }
  });

  describe.each([
    ['', false],
    [' and a reporter that throws', true],
  ])('an exception handler that keeps its answer%s', (_name, throwing) => {
    it('answers a fresh 500 to a second failing request that overtakes the first', async () => {
      let kept: Response | undefined;

      class Keeping extends DefaultExceptionHandler {
        override render() {
          return (kept ??= new Response('alice error', { status: 503, headers: { 'set-cookie': 'e=alice; Path=/' } }));
        }
      }
      const hold = holdFirst();
      let written = 0;
      const outer = defineMiddleware('Outer', async (_ctx: unknown, next: () => Promise<Response>) => {
        const response = editableResponse(await next());

        response.headers.set('x-order', String(++written));

        return response;
      });
      const { application, kernel, reported } = await boot(
        [outer, hold.middleware],
        (Route) =>
          Route.get('/fails', () => {
            throw new Error('the route failed');
          }),
        Keeping,
        throwing,
      );

      try {
        const firstRequest = kernel.request('/fails');

        await hold.reached;

        const second = await kernel.request('/fails');

        hold.release();

        const first = await firstRequest;

        expect(second.status).toBe(500);
        expect(second.headers.get('set-cookie')).toBeNull();
        expect(await second.text()).toBe('Server Error');
        expect(reported.filter((error) => (error as Error).message === REFUSAL)).toHaveLength(1);
        // Each request's own outer middleware wrote once, the second one first: the first answer carries its own write only.
        expect(second.headers.get('x-order')).toBe('1');
        expect(first.status).toBe(503);
        expect(first.headers.get('set-cookie')).toBe('e=alice; Path=/');
        expect(await first.text()).toBe('alice error');
        expect(first.headers.get('x-order')).toBe('2');
      } finally {
        await application.shutdown();
      }
    });
  });

  it('lets a handler hand out a body-less constant to every request while the global Response is a subclass', async () => {
    let Platform: typeof Response = Response;

    while (Object.getPrototypeOf(Platform) !== Function.prototype) Platform = Object.getPrototypeOf(Platform);
    const constant = new Platform(null, { status: 503 });

    class Constant extends DefaultExceptionHandler {
      override render() {
        return constant;
      }
    }
    const { application, kernel, reported } = await boot(
      [],
      (Route) =>
        Route.get('/fails', () => {
          throw new Error('the route failed');
        }),
      Constant,
    );
    const original = globalThis.Response;

    globalThis.Response = class Library extends original {} as typeof Response;

    try {
      for (const method of ['GET', 'GET', 'HEAD']) expect((await kernel.request('/fails', { method })).status).toBe(503);
      expect(reported.map((error) => (error as Error).message)).toEqual(Array(3).fill('the route failed'));
    } finally {
      globalThis.Response = original;
      await application.shutdown();
    }
  });

  it('lets a handler hand out a body-less constant from its second render, after the first one threw', async () => {
    let Platform: typeof Response = Response;

    while (Object.getPrototypeOf(Platform) !== Function.prototype) Platform = Object.getPrototypeOf(Platform);
    const constant = new Platform(null, { status: 503 });
    let renders = 0;

    class Fallback extends DefaultExceptionHandler {
      override render() {
        if (renders++ % 2 === 0) throw new Error('the first render failed');

        return constant;
      }
    }
    const { application, kernel, reported } = await boot(
      [],
      (Route) =>
        Route.get('/fails', () => {
          throw new Error('the route failed');
        }),
      Fallback,
    );

    try {
      for (const method of ['GET', 'GET', 'HEAD']) expect((await kernel.request('/fails', { method })).status).toBe(503);
      expect(reported.map((error) => (error as Error).message)).toEqual(Array(3).fill('the route failed'));
    } finally {
      await application.shutdown();
    }
  });

  it('lets a handler hand out a body-less constant to the failing requests of an island', async () => {
    let Platform: typeof Response = Response;

    while (Object.getPrototypeOf(Platform) !== Function.prototype) Platform = Object.getPrototypeOf(Platform);
    const constant = new Platform(null, { status: 503 });

    class Constant extends DefaultExceptionHandler {
      override render() {
        return constant;
      }
    }
    const { application, kernel, reported } = await boot(
      [],
      (Route) =>
        Route.get(
          '/islands/fails/:token',
          islandRoute(() => {
            throw new Error('the island failed');
          }),
        ),
      Constant,
    );
    const headers = { [PAGE_HEADER]: PROTOCOL_VERSION, [REGION_HEADER]: 'island' };

    try {
      for (const method of ['GET', 'GET', 'HEAD']) {
        expect((await kernel.request('/islands/fails/x', { method, headers })).status).toBe(503);
      }

      expect(reported.map((error) => (error as Error).message)).toEqual(Array(3).fill('the island failed'));
    } finally {
      await application.shutdown();
    }
  });

  describe('an answer the framework owns that a middleware keeps behind securityHeaders() or editableResponse()', () => {
    const cookie = (ctx: HttpContext) => void ctx.cookies.set('session', 'alice');
    const refusals = (reported: unknown[]) => reported.filter((error) => (error as Error).message === REFUSAL);

    /** The second request of the pair: 500, reported as a refusal, and none of the cookies the first one queued. */
    async function expectSecondRefused(
      kernel: Awaited<ReturnType<typeof boot>>['kernel'],
      reported: unknown[],
      methods: string[],
      path: string,
    ) {
      const [firstMethod, secondMethod] = methods as [string, string];
      const first = await kernel.request(path, { method: firstMethod });

      expect(first.headers.get('set-cookie')).toContain('session=');

      const second = await kernel.request(path, { method: secondMethod });

      expect(second.status).toBe(500);
      expect(second.headers.get('set-cookie')).toBeNull();
      expect(refusals(reported)).toHaveLength(1);
    }

    it.each([[['GET', 'GET']], [['GET', 'HEAD']], [['HEAD', 'GET']]])(
      'refuses the second request for a 204 without a body: %s',
      async (methods) => {
        const { application, kernel, reported } = await boot([cacheOnce().middleware, securityHeaders()], (Route) =>
          Route.get('/nobody', (ctx: HttpContext) => {
            cookie(ctx);

            return new Response(null, { status: 204 });
          }),
        );

        try {
          await expectSecondRefused(kernel, reported, methods, '/nobody');
        } finally {
          await application.shutdown();
        }
      },
    );

    it('refuses the second request for a copy a middleware made with editableResponse()', async () => {
      const edit = defineMiddleware('Edit', async (_ctx: unknown, next: () => Promise<Response>) =>
        editableResponse(await next()),
      );
      const { application, kernel, reported } = await boot([cacheOnce().middleware, edit], (Route) =>
        Route.get('/nobody', (ctx: HttpContext) => {
          cookie(ctx);

          return new Response(null, { status: 204 });
        }),
      );

      try {
        await expectSecondRefused(kernel, reported, ['GET', 'GET'], '/nobody');
      } finally {
        await application.shutdown();
      }
    });

    it('refuses the second request for a 303 a middleware builds without a body', async () => {
      const redirecting = defineMiddleware('Redirecting', async (ctx: HttpContext) => {
        cookie(ctx);

        return new Response(null, { status: 303, headers: { location: '/elsewhere' } });
      });
      const { application, kernel, reported } = await boot([cacheOnce().middleware, securityHeaders(), redirecting]);

      try {
        await expectSecondRefused(kernel, reported, ['GET', 'GET'], '/page');
      } finally {
        await application.shutdown();
      }
    });

    it('refuses the second request for a body-less answer the exception handler made fresh', async () => {
      class Fresh extends DefaultExceptionHandler {
        override render(...args: Parameters<DefaultExceptionHandler['render']>) {
          return args[0] instanceof TypeError ? super.render(...args) : new Response(null, { status: 503 });
        }
      }
      const { application, kernel, reported } = await boot(
        [cacheOnce().middleware, securityHeaders()],
        (Route) =>
          Route.get('/fails', (ctx: HttpContext) => {
            cookie(ctx);

            throw new Error('the route failed');
          }),
        Fresh,
      );

      try {
        await expectSecondRefused(kernel, reported, ['GET', 'GET'], '/fails');
      } finally {
        await application.shutdown();
      }
    });
  });

  it('refuses an error page rendered for the first request when a second one overtakes it', async () => {
    const hold = holdFirst();
    const { application, kernel, reported } = await boot([hold.middleware, cacheOnce().middleware], (Route) =>
      Route.get('/forbidden', () => abort(403, 'for alice only')),
    );

    try {
      const firstRequest = kernel.request('/forbidden');

      await hold.reached;

      const second = await kernel.request('/forbidden');

      expect(second.status).toBe(500);
      expect(await second.text()).toBe(ERROR_BODY);
      expect(reported.map((error) => (error as Error).message)).toContain(REFUSAL);
      hold.release();

      const first = await firstRequest;

      expect(first.status).toBe(403);
      expect(await first.text()).toContain('for alice only');
    } finally {
      await application.shutdown();
    }
  });

  it('logs the 500 of a refused HEAD and gives it a request id', async () => {
    const { application, kernel, info } = await boot([cacheOnce().middleware]);

    try {
      await kernel.request('/page');
      info.length = 0;

      const second = await kernel.request('/page', { method: 'HEAD' });

      expect(second.status).toBe(500);
      expect(second.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
      expect(info).toEqual(['HEAD /page 500']);
    } finally {
      await application.shutdown();
    }
  });
});
