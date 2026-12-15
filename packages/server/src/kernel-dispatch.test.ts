import { createApplication, defineModule, Clock, type Container } from '@marmeon/core';
import { channels, type HttpRequestMessage } from '@marmeon/core/diagnostics';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import { ReadOnly } from '@marmeon/http/internal';
import { Router } from '@marmeon/router';
import { describe, expect, it } from 'vitest';
import { createHttpKernel } from './kernel.ts';
import { ServerServiceProvider } from './provider.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

async function build(routes: ReturnType<typeof openRoutes>, clock?: Clock, override?: (container: Container) => void) {
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, ServerServiceProvider],
      modules: [defineModule({ name: 'dispatch', routes })],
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

  it('does not answer HEAD from a route of HEAD alone', async () => {
    const { kernel } = await build(openRoutes((Route) => Route.match(['HEAD'], '/only-head', () => 'x')));

    expect((await kernel.request('/only-head', { method: 'HEAD' })).status).toBe(404);
    expect((await kernel.request('/only-head')).status).toBe(404);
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
