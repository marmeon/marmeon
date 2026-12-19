import { createApplication, defineModule, html, Clock, type Container } from '@marmeon/core';
import { channels, type HttpRequestMessage } from '@marmeon/core/diagnostics';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider, json, view } from '@marmeon/http';
import { ReadOnly } from '@marmeon/http/internal';
import { ACTION_HEADER, PAGE_HEADER, PROTOCOL_VERSION } from '@marmeon/http/protocol';
import { defineMiddleware, editableResponse, Router, type RouteBinder } from '@marmeon/router';
import { describe, expect, it } from 'vitest';
import { createHttpKernel } from './kernel.ts';
import { ServerServiceProvider } from './provider.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

async function build(
  routes: ReturnType<typeof openRoutes>,
  clock?: Clock,
  override?: (container: Container) => void,
  global: ReturnType<typeof defineMiddleware>[] = [],
) {
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, ServerServiceProvider],
      modules: [defineModule({ name: 'dispatch', routes })],
      middleware: { global },
    },
    {
      env: { APP_KEY: generateKey(), LOG_LEVEL: 'silent' },
      override: (container) => {
        if (clock) container.instance(Clock, clock);
        override?.(container);
      },
    },
  );

  return { application, kernel: createHttpKernel(application), router: application.container.make(Router) };
}

type Params = { params: object };

const params = (ctx: Params) => ctx.params;

/** Status and, for a 200, the JSON body. */
async function read(response: Response): Promise<[number, unknown]> {
  return [response.status, response.status === 200 ? await response.json() : null];
}

describe('createHttpKernel — a pattern reads the same as its text says', () => {
  it('reads a brace in fixed text as text', async () => {
    const { kernel } = await build(openRoutes((Route) => Route.get('/a{/:role{guest|admin}', params)));

    expect(await read(await kernel.request('/a%7B/guest'))).toEqual([200, { role: 'guest' }]);
    expect((await kernel.request('/a@%5C0')).status).toBe(404);
  });

  it('keeps a constraint with a brace and a slash in it whole, beside two constraints at one position', async () => {
    const { kernel, router } = await build(
      openRoutes((Route) => {
        Route.get('/b/:id{new|edit}', params);
        Route.get('/b/:id{[0-9]+}', params);
        Route.get('/c/:x{[a-z]{2}/.+}', params);
      }),
    );

    expect(await read(await kernel.request('/c/ab/cd'))).toEqual([200, { x: 'ab/cd' }]);
    expect(await read(await kernel.request('/b/7'))).toEqual([200, { id: '7' }]);
    expect(router.claimedBy('/c/ab/cd')).toMatchObject({ by: 'route', route: { path: '/c/:x{[a-z]{2}/.+}' } });
  });

  it('reads @ and # before a digit in a constraint as text', async () => {
    const { kernel } = await build(
      openRoutes((Route) => {
        Route.get('/x/:v{a@1}', params);
        Route.get('/y/:w{[a-z]+}', params);
      }),
    );

    expect(await read(await kernel.request('/x/a@1'))).toEqual([200, { v: 'a@1' }]);
    expect(await read(await kernel.request('/y/abc'))).toEqual([200, { w: 'abc' }]);
  });

  it('answers a constraint that is only a modifier group', async () => {
    const { kernel } = await build(openRoutes((Route) => Route.get('/:x{(?i:abc)}', params)));

    expect(await read(await kernel.request('/ABC'))).toEqual([200, { x: 'ABC' }]);
    expect((await kernel.request('/abd')).status).toBe(404);
  });

  it('answers a constraint that is only a lookahead', async () => {
    const { kernel } = await build(openRoutes((Route) => Route.get('/:y{(?=a)[a-z]+}', params)));

    expect(await read(await kernel.request('/ab'))).toEqual([200, { y: 'ab' }]);
    expect((await kernel.request('/b')).status).toBe(404);
  });

  it('reads an escaped brace in a constraint as a character, not a quantifier', async () => {
    const { kernel } = await build(openRoutes((Route) => Route.get('/shop/:sku{[a-z]+\\{1}/as/:role{guest|admin}', params)));

    expect(await read(await kernel.request('/shop/ab%7B1/as/admin'))).toEqual([200, { sku: 'ab{1', role: 'admin' }]);
    expect((await kernel.request('/shop/admin')).status).toBe(404);
  });
});

describe('createHttpKernel — the request path', () => {
  it('hands a parameter value decoded to the route, `%2F` included', async () => {
    const { kernel } = await build(openRoutes((Route) => Route.get('/users/:id', params)));

    expect(await read(await kernel.request('/users/a%2Fb'))).toEqual([200, { id: 'a/b' }]);
    expect(await read(await kernel.request('/users/a%20b'))).toEqual([200, { id: 'a b' }]);
  });

  it.each([
    ['/files/..%2F..%2Fsecret'],
    ['/files/..%2fsecret'],
    ['/files/..%5Csecret'],
    ['/files/.%2Fx'],
    ['/files/a%2F..'],
    ['/files/%2e%2e%2fsecret'],
    ['/files/.%09.%2Fadmin'],
    ['/files/.%0A.%2Fadmin'],
    ['/files/%252e%252e%2Fadmin'],
    ['/files/.%252e%2Fadmin'],
    ['/files/%252E.%2Fadmin'],
    ['/files/..%20'],
    ['/files/..%01'],
    ['/files/%252%09e%252%09e%2F%252%09e%252%09e%2Fsecret'],
    ['/files/..%3Fx'],
    ['/files/..%23x'],
  ])('answers 404, before the controller, to a value that holds a dot segment once decoded: %s', async (path) => {
    let ran = 0;
    const { kernel } = await build(
      openRoutes((Route) =>
        Route.get('/files/:name', () => {
          ran++;

          return 'file';
        }),
      ),
    );
    const response = await kernel.request(path);

    expect(response.status).toBe(404);
    expect(response.headers.get('x-request-id')).toMatch(/\S/);
    expect(ran).toBe(0);
  });

  it('answers 404 to a rest segment that ends at a ? or # once decoded', async () => {
    const { kernel } = await build(openRoutes((Route) => Route.get('/docs/:page*', params)));

    expect((await kernel.request('/docs/a/..%3Fx')).status).toBe(404);
    expect((await kernel.request('/docs/a/..%23x')).status).toBe(404);
  });

  it('answers 404, not a 301 to the path without the slash, when another parameter holds a dot segment', async () => {
    const { kernel } = await build(openRoutes((Route) => Route.get('/files/:dir/:path*', params)));
    const response = await kernel.request('/files/..%5Cx/a/');

    expect(response.status).toBe(404);
    expect(response.headers.get('location')).toBeNull();
    expect((await kernel.request('/files/d/a/')).status).toBe(301);
  });

  it('answers 404 to an optional parameter that holds a dot segment once decoded', async () => {
    const { kernel } = await build(openRoutes((Route) => Route.get('/opt/:a/:b?', params)));

    expect((await kernel.request('/opt/x/..%2Fb')).status).toBe(404);
    expect(await read(await kernel.request('/opt/x/b'))).toEqual([200, { a: 'x', b: 'b' }]);
  });

  it('answers 404 to a rest segment that reads as a dot segment after one more decoding', async () => {
    const { kernel } = await build(openRoutes((Route) => Route.get('/docs/:page*', params)));

    expect((await kernel.request('/docs/a/%252e%252e/secret')).status).toBe(404);
    expect(await read(await kernel.request('/docs/a/b'))).toEqual([200, { page: 'a/b' }]);
  });

  it('runs the global middleware once and neither the web group, the route middleware, the binding nor the controller', async () => {
    const ran = { global: 0, group: 0, route: 0, bind: 0, controller: 0 };
    const count = (key: 'global' | 'group' | 'route') => ({
      handle: (_ctx: unknown, next: () => Promise<Response>) => {
        ran[key]++;

        return next();
      },
    });

    class Binder implements RouteBinder<{ id: number }> {
      resolveRouteBinding() {
        ran.bind++;

        return { id: 1 };
      }
    }
    const application = await createApplication(
      {
        root: import.meta.dirname,
        discover: false,
        providers: [EncryptionServiceProvider, HttpServiceProvider, ServerServiceProvider],
        modules: [
          defineModule({
            name: 'counted',
            routes: openRoutes((Route) =>
              Route.middleware(defineMiddleware('RouteCount', count('route').handle as never))
                .bind('name', Binder, { public: true })
                .get('/files/:name', () => {
                  ran.controller++;

                  return 'file';
                }),
            ),
          }),
        ],
        middleware: {
          global: [defineMiddleware('GlobalCount', count('global').handle as never)],
          web: [defineMiddleware('GroupCount', count('group').handle as never)],
        },
      },
      { env: { APP_KEY: generateKey(), LOG_LEVEL: 'silent' } },
    );
    const kernel = createHttpKernel(application);

    expect((await kernel.request('/files/..%2Fsecret')).status).toBe(404);
    expect(ran).toEqual({ global: 1, group: 0, route: 0, bind: 0, controller: 0 });
  });

  it('answers 404, before the controller, to a constraint that holds a dot segment once decoded', async () => {
    let ran = 0;
    const { kernel } = await build(
      openRoutes((Route) =>
        Route.get('/raw/:p{.+}', (ctx: Params) => {
          ran++;

          return ctx.params;
        }),
      ),
    );

    expect((await kernel.request('/raw/a/..%2Fb')).status).toBe(404);
    expect(ran).toBe(0);
    expect(await read(await kernel.request('/raw/a/b'))).toEqual([200, { p: 'a/b' }]);
  });

  it.each([
    ['/files/a%2Fb', 'a/b'],
    ['/files/..x', '..x'],
    ['/files/...', '...'],
    ['/files/a.b', 'a.b'],
    ['/files/%252e%252e%252f', '%2e%2e%2f'],
  ])('hands %s to the route as %j: no dot segment, so no refusal', async (path, name) => {
    const { kernel } = await build(openRoutes((Route) => Route.get('/files/:name', params)));

    expect(await read(await kernel.request(path))).toEqual([200, { name }]);
  });

  it('leaves a dot segment the URL parser resolves before the router sees it: /a/%2e%2e/b is /b', async () => {
    const { kernel } = await build(openRoutes((Route) => Route.get('/b', () => 'b')));

    expect((await kernel.request('/a/%2e%2e/b')).status).toBe(200);
  });

  it('answers 404 to a rest parameter that holds an encoded slash', async () => {
    const { kernel } = await build(openRoutes((Route) => Route.get('/docs/:page*', params)));

    expect(await read(await kernel.request('/docs/a/b'))).toEqual([200, { page: 'a/b' }]);
    expect((await kernel.request('/docs/a%2Fb')).status).toBe(404);
  });

  it.each(['/%5Fmarmeon/x', '/%5fmarmeon/x', '/_MARMEON/x', '/_marmeon//x'])(
    'keeps %s from a wildcard of the app',
    async (path) => {
      const { kernel } = await build(openRoutes((Route) => Route.get('/:page{.+}', () => 'app')));

      expect((await kernel.request(path)).status).toBe(404);
      expect(await (await kernel.request('/other/page')).text()).toBe('app');
    },
  );
});

describe('createHttpKernel — methods', () => {
  it('answers HEAD of a GET route with its status and headers and no body', async () => {
    const { kernel } = await build(openRoutes((Route) => Route.get('/page', () => 'body')));
    const get = await kernel.request('/page');
    const head = await kernel.request('/page', { method: 'HEAD' });

    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toBe(get.headers.get('content-type'));
    expect(head.headers.get('x-request-id')).toMatch(/\S/);
    expect(await head.text()).toBe('');
  });

  it('HEAD of a GET route carries the length its GET sends', async () => {
    const { kernel } = await build(
      openRoutes((Route) => {
        Route.get('/page', () => 'h\u00e9llo');
        Route.get('/json', () => ({ a: '\u00e9' }));
        Route.get('/html', () => html`<p>\u00e9</p>`);
        Route.get('/go', () => new Response(null, { status: 302, headers: { location: '/page' } }));
        Route.get('/own', () => new Response(null, { headers: { 'content-length': '3' } }));
        Route.get('/none', () => undefined);
        Route.middleware(
          defineMiddleware('Chunked', async (_ctx, next) => {
            const response = editableResponse(await next());

            response.headers.set('transfer-encoding', 'chunked');

            return response;
          }),
        ).get('/chunked', () => 'hello');
        Route.get('/notmodified', () => new Response(null, { status: 304 }));
        Route.get('/te', () => new Response(null, { headers: { 'transfer-encoding': 'chunked' } }));
        // A handler that drops the body on HEAD alone: its GET sends 11 bytes, so 0 would be a lie.
        Route.get('/dropped', (ctx) => (ctx.request.method === 'HEAD' ? new Response(null) : new Response('hello world')));
        Route.middleware(
          defineMiddleware('Rewrap', async (_ctx, next) => {
            const response = await next();

            return new Response(response.body, response);
          }),
        ).get('/rewrapped', () => 'h\u00e9llo');
        Route.middleware(
          defineMiddleware('Replace', async (_ctx, next) => new Response(new Blob(['other']).stream(), await next())),
        ).get('/replaced', () => 'first');
        Route.middleware(
          defineMiddleware('Mark', async (_ctx, next) => {
            const response = editableResponse(await next());

            response.headers.set('x-a', '1');

            return response;
          }),
        ).get('/marked', () => 'h\u00e9llo');
      }),
    );
    const lengthOf = async (path: string, method: string) => {
      const response = await kernel.request(path, { method });
      const bytes = (await response.arrayBuffer()).byteLength;

      return [response.headers.get('content-length'), bytes] as const;
    };

    for (const path of ['/page', '/json', '/html', '/marked']) {
      const [, bytes] = await lengthOf(path, 'GET');

      expect(await lengthOf(path, 'HEAD')).toEqual([String(bytes), 0]);
    }

    expect(await lengthOf('/go', 'HEAD')).toEqual([null, 0]);
    expect(await lengthOf('/dropped', 'HEAD')).toEqual([null, 0]);
    expect(await lengthOf('/notmodified', 'HEAD')).toEqual([null, 0]);
    const chunked = await kernel.request('/chunked', { method: 'HEAD' });

    expect([chunked.headers.get('content-length'), chunked.headers.get('transfer-encoding')]).toEqual([null, 'chunked']);
    expect((await kernel.request('/te', { method: 'HEAD' })).headers.get('content-length')).toBeNull();
    expect((await kernel.request('/te', { method: 'HEAD' })).headers.get('transfer-encoding')).toBe('chunked');
    // The same stream under a new Response: the bytes are the ones GET sends, so the length stays.
    expect(await lengthOf('/rewrapped', 'HEAD')).toEqual([String((await lengthOf('/rewrapped', 'GET'))[1]), 0]);
    expect(await lengthOf('/own', 'HEAD')).toEqual(['3', 0]);
    expect(await lengthOf('/none', 'HEAD')).toEqual([null, 0]);
    expect(await lengthOf('/replaced', 'HEAD')).toEqual([null, 0]);
  });

  it('HEAD of what the renderers make carries the length its GET sends', async () => {
    const { kernel } = await build(
      openRoutes((Route) => {
        Route.get('/page', () => view('users/Show', { name: 'Ad\u00e9' }));
        Route.get('/made', () => json({ a: '\u00e9' }, { status: 201 }));
        Route.get('/saved', () => json({ a: 1 }).flash('success', 'Gespeichert \u00fc'));
        Route.get('/bulk', () => json({ a: 1 }).flash('bulk', 'x'.repeat(4096)));
      }),
    );
    const cases: [string, Record<string, string>][] = [
      ['/page', { [PAGE_HEADER]: PROTOCOL_VERSION }],
      ['/page', { accept: 'text/html' }],
      ['/page', { accept: 'text/html', 'user-agent': 'Googlebot/2.1' }],
      ['/made', {}],
      ['/saved', { [ACTION_HEADER]: '1', [PAGE_HEADER]: PROTOCOL_VERSION }],
      // Too big for the header: the envelope is the body, and HEAD sends its length.
      ['/bulk', { [ACTION_HEADER]: '1', [PAGE_HEADER]: PROTOCOL_VERSION, 'x-marmeon-flash-body': 'true' }],
    ];

    for (const [path, headers] of cases) {
      const get = await kernel.request(path, { headers });
      const head = await kernel.request(path, { method: 'HEAD', headers });
      const bytes = (await get.arrayBuffer()).byteLength;

      expect(bytes).toBeGreaterThan(0);
      expect(head.status).toBe(get.status);
      expect(head.headers.get('content-length'), `${path} ${JSON.stringify(headers)}`).toBe(String(bytes));
    }

    expect(
      (await kernel.request('/saved', { headers: { [ACTION_HEADER]: '1', [PAGE_HEADER]: PROTOCOL_VERSION } })).headers.get(
        'x-marmeon-flash',
      ),
    ).not.toBeNull();
  });

  it('answers HEAD from a route of HEAD alone, without a body, and GET with a 404', async () => {
    const marker = defineMiddleware('Marker', async (_ctx, next) => {
      const response = await next();

      response.headers.set('x-global', 'ran');

      return response;
    });
    const { kernel } = await build(
      openRoutes((Route) => Route.match(['HEAD'], '/only-head', () => 'x')),
      undefined,
      undefined,
      [marker],
    );
    const head = await kernel.request('/only-head', { method: 'HEAD' });

    expect(head.status).toBe(200);
    // The route's own answer (a 404 is JSON), through the global middleware a GET runs through.
    expect(head.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(head.headers.get('x-global')).toBe('ran');
    expect(await head.text()).toBe('');
    expect((await kernel.request('/only-head')).status).toBe(404);
  });

  it('keeps the order for HEAD: a GET route registered first that refuses keeps a later route of HEAD alone from answering', async () => {
    const ran = { get: 0, head: 0 };
    const refuse = defineMiddleware('Refuse', () => {
      ran.get++;

      return new Response(null, { status: 403 });
    });
    const { kernel } = await build(
      openRoutes((Route) => {
        Route.middleware(refuse).get('/x', () => 'get');
        Route.match(['HEAD'], '/x', () => {
          ran.head++;

          return 'head';
        });
      }),
    );

    expect((await kernel.request('/x', { method: 'HEAD' })).status).toBe(403);
    expect(ran).toEqual({ get: 1, head: 0 });
  });

  it('keeps the order for HEAD: a later route of HEAD alone that refuses never runs behind a GET route', async () => {
    const ran = { head: 0 };
    const refuse = defineMiddleware('Refuse', () => {
      ran.head++;

      return new Response(null, { status: 403 });
    });
    const { kernel } = await build(
      openRoutes((Route) => {
        Route.get('/x', () => 'get');
        Route.middleware(refuse).match(['HEAD'], '/x', () => 'head');
      }),
    );

    expect((await kernel.request('/x', { method: 'HEAD' })).status).toBe(200);
    expect(ran.head).toBe(0);
  });

  it('lets a route of HEAD alone that refuses keep the HEAD of a later GET route, never its GET', async () => {
    const ran = { head: 0, get: 0 };
    const refuse = defineMiddleware('Refuse', () => {
      ran.head++;

      return new Response(null, { status: 403 });
    });
    const { kernel } = await build(
      openRoutes((Route) => {
        Route.middleware(refuse).match(['HEAD'], '/x', () => 'head');
        Route.get('/x', () => {
          ran.get++;

          return 'get';
        });
      }),
    );

    expect((await kernel.request('/x', { method: 'HEAD' })).status).toBe(403);
    expect(ran).toEqual({ head: 1, get: 0 });
    expect(await (await kernel.request('/x')).text()).toBe('get');
    expect(ran).toEqual({ head: 1, get: 1 });
  });

  it('keeps a reserved framework path from a wildcard route of HEAD alone', async () => {
    const { kernel } = await build(openRoutes((Route) => Route.match(['HEAD'], '/:page{.+}', () => 'x')));

    expect((await kernel.request('/_marmeon/nothing', { method: 'HEAD' })).status).toBe(404);
    expect((await kernel.request('/other/page', { method: 'HEAD' })).status).toBe(200);
  });

  it('answers only the methods a route names', async () => {
    const { kernel } = await build(
      openRoutes((Route) => {
        Route.get('/same', () => 'get');
        Route.post('/same', () => 'post');
      }),
    );

    expect(await (await kernel.request('/same')).text()).toBe('get');
    expect(await (await kernel.request('/same', { method: 'POST' })).text()).toBe('post');
    expect((await kernel.request('/same', { method: 'DELETE' })).status).toBe(404);
  });
});

describe('createHttpKernel — errors', () => {
  it('answers an error of a route with the request id', async () => {
    const { kernel } = await build(
      openRoutes((Route) =>
        Route.get('/boom', () => {
          throw new Error('boom');
        }),
      ),
    );
    const response = await kernel.request('/boom', { headers: { 'x-request-id': 'req-from-the-caller' } });

    expect(response.status).toBe(500);
    expect(response.headers.get('x-request-id')).toBe('req-from-the-caller');
  });
});

describe('createHttpKernel — what a caller of fetch and request can hand in', () => {
  const whoami = openRoutes((Route) => Route.get('/whoami', (ctx) => ({ ip: ctx.ip ?? null })));
  const headers = { accept: 'application/json' };

  it('takes the socket address from `remoteAddress` alone, and only as a string', async () => {
    const { application, kernel } = await build(whoami);
    const forged = {
      parent: { request: new Request('http://localhost/'), scope: application.container, requestId: 'forged' },
      incoming: { socket: { remoteAddress: '203.0.113.9' } },
    } as never;
    const asNumber = { remoteAddress: 7 } as never;

    expect(await (await kernel.fetch(new Request('http://localhost/whoami', { headers }), forged)).json()).toEqual({ ip: null });
    expect(await (await kernel.request('/whoami', { headers }, forged)).json()).toEqual({ ip: null });
    expect(await (await kernel.request('/whoami', { headers }, asNumber)).json()).toEqual({ ip: null });
    expect(await (await kernel.request('/whoami', { headers }, { remoteAddress: '203.0.113.9' })).json()).toEqual({
      ip: '203.0.113.9',
    });
  });

  it('reads a path, a URL and a request with its own init', async () => {
    const { kernel } = await build(
      openRoutes((Route) => {
        Route.get('/id', () => 'get');
        Route.post('/id', () => 'post');
      }),
    );

    expect(await (await kernel.request('id')).text()).toBe('get');
    expect(await (await kernel.request('/id')).text()).toBe('get');
    expect(await (await kernel.request(new URL('http://localhost/id'))).text()).toBe('get');
    expect(await (await kernel.request('http://localhost/id')).text()).toBe('get');
    expect(await (await kernel.request(new Request('http://localhost/id'), { method: 'POST' })).text()).toBe('post');
  });
});

describe('createHttpKernel — a connection never says a request is in-process', () => {
  it('traces a request with a forged parent as not in-process', async () => {
    const { application, kernel } = await build(openRoutes((Route) => Route.get('/page', () => 'x')));
    const ended: HttpRequestMessage[] = [];
    const off = channels.subscribe(application, 'http.request', { end: (message) => void ended.push(message) });
    const forged = {
      parent: { request: new Request('http://localhost/'), scope: application.container, requestId: 'forged' },
    } as never;

    try {
      await kernel.fetch(new Request('http://localhost/page'), forged);
      await kernel.request('/page', undefined, forged);
    } finally {
      off();
    }

    expect(ended.map((message) => message.inProcess)).toEqual([false, false]);
  });
});

describe('createHttpKernel — an entry that throws', () => {
  // The readiness probe sits ahead of the request wrapper, so these two prove only the 500 and the rethrow; the clock it reads is the app's.
  const failing = (failure: unknown) =>
    ({
      now: () => {
        throw failure;
      },
    }) as unknown as Clock;
  const routes = openRoutes((Route) => Route.get('/page', () => 'x'));

  it('answers an Error with the exception handler, at that entry', async () => {
    const { kernel } = await build(routes, failing(new Error('clock broke')));
    const response = await kernel.request('/up/ready');

    expect(response.status).toBe(500);
    expect(await (await kernel.request('/page')).text()).toBe('x');
  });

  it('answers an Error behind the wrapper with its request id and one trace message', async () => {
    const { application, kernel } = await build(routes, undefined, (container) =>
      container.scoped(ReadOnly, () => {
        throw new Error('scope broke');
      }),
    );
    const ended: HttpRequestMessage[] = [];
    const off = channels.subscribe(application, 'http.request', { end: (message) => void ended.push(message) });
    let response: Response;

    try {
      response = await kernel.request('/page', { headers: { 'x-request-id': 'abc' } });
    } finally {
      off();
    }

    expect([response.status, response.headers.get('x-request-id')]).toEqual([500, 'abc']);
    expect(ended.map((message) => message.status)).toEqual([500]);
  });

  it('lets a value that is no Error leave fetch as a rejection', async () => {
    const { kernel } = await build(routes, failing('not an error'));

    await expect(kernel.request('/up/ready')).rejects.toBe('not an error');
  });
});
