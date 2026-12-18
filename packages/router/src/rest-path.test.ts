import { describe, expect, it } from 'vitest';
import { defineRoutes, everyone, Router } from './index.ts';
import { holdsDotSegment } from './pattern.ts';
import { claimResponse } from './response.ts';
import { restParam } from './rest-path.ts';

/** Whether `response` belongs to the request that got it from the router: another request is refused (an untracked response goes to both). */
function belongsToOneRequest(response: Response): boolean {
  try {
    claimResponse(response, {});

    return false;
  } catch {
    return true;
  }
}

const value = (text: string) => ({ kind: 'value', value: text });
const refused = { kind: 'refused' };

describe('restParam at the root', () => {
  it.each([
    ['/', ''],
    ['/a/b', 'a/b'],
    ['/caf%C3%A9', 'café'],
    ['/a+b', 'a+b'],
    ['/a%20b/c', 'a b/c'],
  ])('reads %s as %j', (pathname, expected) => {
    expect(restParam('/:path*', pathname, 'GET')).toEqual(value(expected));
  });

  it.each([
    '//evil.com/x',
    '/a//b',
    '/a%2Fb',
    '/a%2fb',
    '/a%5Cb',
    '/a%00b',
    '/a%0D%0Ab',
    '/a%7Fb',
    '/%ZZ',
    '/a/../b',
    '/a/%2e%2E/b',
    '/a/./b',
    '//',
    '/a/%252e%252e/b',
    '/%252E./b',
    '/a/..%20/b',
    '/a/..%3Fx',
    '/a/..%23x',
  ])('refuses %s', (pathname) => {
    expect(restParam('/:path*', pathname, 'GET')).toEqual(refused);
  });
});

describe('restParam after a prefix', () => {
  const read = (pathname: string, method = 'GET', search = '') => restParam('/docs/:page*', pathname, method, search);

  it('takes nothing, one segment or many', () => {
    expect(read('/docs')).toEqual(value(''));
    expect(read('/docs/a')).toEqual(value('a'));
    expect(read('/docs/a/b')).toEqual(value('a/b'));
  });

  it('sends a trailing slash to the path without it, for GET and HEAD, keeping the query', () => {
    expect(read('/docs/')).toEqual({ kind: 'redirect', location: '/docs' });
    expect(read('/docs/a/', 'GET', '?q=1')).toEqual({ kind: 'redirect', location: '/docs/a?q=1' });
    expect(read('/docs/a/', 'HEAD')).toEqual({ kind: 'redirect', location: '/docs/a' });
  });

  it('refuses a trailing slash for any other method, and a doubled one', () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) expect(read('/docs/a/', method)).toEqual(refused);
    expect(read('/docs//a')).toEqual(refused);
    expect(read('/docs/a//')).toEqual(refused);
    expect(read('/docs//')).toEqual(refused);
  });

  it('refuses a trailing slash after a bad segment instead of sending it on', () => {
    expect(read('/docs/a%2Fb/')).toEqual(refused);
    expect(read('/docs/%ZZ/')).toEqual(refused);
  });

  it('refuses the segments the pattern itself spends when they hold a / or cannot be decoded', () => {
    expect(restParam('/:locale/:path*', '/de/a', 'GET', '', { locale: 'de' })).toEqual(value('a'));
    expect(restParam('/:locale/:path*', '/de', 'GET', '', { locale: 'de' })).toEqual(value(''));
    expect(restParam('/:locale/:path*', '/d%2Fe/a', 'GET', '', { locale: 'd/e' })).toEqual(refused);
    expect(restParam('/:locale/:path*', '/%ZZ/a', 'GET')).toEqual(refused);
    expect(restParam('/:locale/:path*', '//a', 'GET')).toEqual(refused);
    expect(restParam('/:locale/:path*', '/', 'GET')).toEqual(refused);
  });
});

describe('a parameter before the rest that spans a /', () => {
  const router = new Router().load(
    defineRoutes(
      (Route) =>
        void Route.authorize(everyone).get(
          '/plus/:a{.+}/:path*',
          (ctx: { params: { a: string; path: string } }) => `${ctx.params.a}|${ctx.params.path}`,
        ),
    ),
  );
  const route = router.routes[0]!;
  const run = (url: string, params: Record<string, string>) =>
    router.dispatch(route, { request: new Request(`http://localhost${url}`), params });

  it('answers 404 when the server gave it more than one segment, since the rest would overlap it', async () => {
    await expect(run('/plus/x/y/z', { a: 'x/y/z' })).rejects.toMatchObject({ status: 404 });
  });

  it('answers when each parameter holds the segment the count gives it', async () => {
    expect(await (await run('/plus/x/y/z', { a: 'x' })).text()).toBe('x|y/z');
  });
});

describe('Router.dispatch with a rest route', () => {
  const router = new Router().load(
    defineRoutes(
      (Route) =>
        void Route.authorize(everyone).get('/files/:path*', (ctx: { params: { path: string } }) => `path=${ctx.params.path}`),
    ),
  );
  const route = router.routes[0]!;
  const run = (url: string, params: Record<string, string> = {}, method = 'GET') =>
    router.dispatch(route, { request: new Request(`http://localhost${url}`, { method }), params });

  it('gives the controller the value it works out itself, over what the caller passes in', async () => {
    expect(await (await run('/files/a/b', { path: '/evil.com' })).text()).toBe('path=a/b');
    expect(await (await run('/files', { path: '/evil.com' })).text()).toBe('path=');
    expect(await (await run('/files/caf%C3%A9', { path: 'x' })).text()).toBe('path=café');
  });

  it('answers 404 for a path the rule refuses, whatever the caller passes in', async () => {
    for (const url of ['/files//x', '/files/a%2Fb', '/files/a%5Cb', '/files/a%00b', '/files/%ZZ', '/files/a//b']) {
      await expect(run(url, { path: 'fine' }), url).rejects.toMatchObject({ status: 404 });
    }
  });

  it('sends a trailing slash on GET with 301, and refuses it on POST', async () => {
    const response = await run('/files/a/?x=1');

    expect(response.status).toBe(301);
    expect(response.headers.get('location')).toBe('/files/a?x=1');
    await expect(run('/files/a/', {}, 'POST')).rejects.toMatchObject({ status: 404 });
  });
});

describe('the variant without a locale of a localized rest route', () => {
  const router = new Router().load(
    defineRoutes(
      (Route) =>
        void Route.localized()
          .authorize(everyone)
          .get('/:path*', () => 'page'),
    ),
  );
  const variant = router.registrationOrder.find((route) => route.generatedFrom)!;
  const urlLocales = { supported: ['de', 'en'], preferred: async () => 'de' } as never;
  const run = (url: string) =>
    router.dispatch(variant, { request: new Request(`http://app.test${url}`), params: {} }, { urlLocales });

  it('sends to the preferred locale with the path encoded segment by segment', async () => {
    for (const [url, location] of [
      ['/', '/de'],
      ['/leistungen', '/de/leistungen'],
      ['/a%20b/c%3Fd?x=1', '/de/a%20b/c%3Fd?x=1'],
    ] as const) {
      const response = await run(url);

      expect([url, response.status, response.headers.get('location')]).toEqual([url, 302, location]);
    }
  });

  it('answers the redirect to the preferred locale as the response of one request', async () => {
    expect(belongsToOneRequest(await run('/leistungen?token=alice'))).toBe(true);
  });

  it('answers 404 for a path that is none, and 301 for a trailing slash, before any language is chosen', async () => {
    for (const url of ['//evil.com/x', '/a%2Fb', '/a//b', '/%ZZ'])
      await expect(run(url), url).rejects.toMatchObject({ status: 404 });
    const slash = await run('/leistungen/');

    expect([slash.status, slash.headers.get('location')]).toEqual([301, '/leistungen']);
  });
});

describe('Router.dispatch with a route that ends in /*', () => {
  const seen: unknown[] = [];
  const router = new Router().load(
    defineRoutes((Route) => {
      Route.authorize(everyone).get('/files/*', (ctx: { params: object }) => {
        seen.push({ ...ctx.params });

        return 'files';
      });
      Route.authorize(everyone).get('/api/:v/*', (ctx: { params: object }) => {
        seen.push({ ...ctx.params });

        return 'api';
      });
    }),
  );
  const [files, api] = router.routes as [(typeof router.routes)[number], (typeof router.routes)[number]];
  const run = (route: typeof files, url: string, params: Record<string, string> = {}) =>
    router.dispatch(route, { request: new Request(`http://localhost${url}`), params });

  it('answers the path and everything below, and hands the controller no value for the star', async () => {
    seen.length = 0;
    expect((await run(files, '/files')).status).toBe(200);
    expect((await run(files, '/files/a/b', { '*': 'evil' })).status).toBe(200);
    expect((await run(api, '/api/v1/x/y', { v: 'v1' })).status).toBe(200);
    expect(seen).toEqual([{}, {}, { v: 'v1' }]);
  });

  it('sends a trailing slash to the path without it and answers 404 for what the rest refuses', async () => {
    const response = await run(files, '/files/');

    expect([response.status, response.headers.get('location')]).toEqual([301, '/files']);
    for (const url of ['/files/a%2Fb', '/files//x']) await expect(run(files, url), url).rejects.toMatchObject({ status: 404 });
  });
});

describe('the variant without a locale of a localized route that ends in /*', () => {
  const router = new Router().load(
    defineRoutes(
      (Route) =>
        void Route.localized()
          .authorize(everyone)
          .get('/files/*', () => 'page'),
    ),
  );
  const variant = router.registrationOrder.find((route) => route.generatedFrom)!;
  const urlLocales = { supported: ['de', 'en'], preferred: async () => 'de' } as never;
  const run = (url: string) =>
    router.dispatch(variant, { request: new Request(`http://app.test${url}`), params: {} }, { urlLocales });

  it('carries the rest into the redirect as a named rest does', async () => {
    for (const [url, location] of [
      ['/files/a/b', '/de/files/a/b'],
      ['/files', '/de/files'],
    ] as const) {
      const response = await run(url);

      expect([url, response.status, response.headers.get('location')]).toEqual([url, 302, location]);
    }
  });
});

describe('Router.dispatch with a parameter value that holds a dot segment', () => {
  const seen: unknown[] = [];
  const router = new Router().load(
    defineRoutes((Route) => {
      Route.authorize(everyone).get('/files/:name', (ctx: { params: object }) => {
        seen.push({ ...ctx.params });

        return 'file';
      });
    }),
  );
  const [route] = router.routes as [(typeof router.routes)[number]];
  const run = (params: Record<string, string>) =>
    router.dispatch(route, { request: new Request('http://localhost/files/x'), params });

  it.each([
    '..',
    '.',
    './x',
    '../../secret',
    'a\\..',
    '..\\x',
    'a/..',
    'a/./b',
    '.\t./admin',
    '.\n./admin',
    '%2e%2e/admin',
    '.%2e/admin',
    '%2E./admin',
    '.. ',
    '..\u0001',
  ])('answers 404 to %j before the controller runs', async (name) => {
    seen.length = 0;
    await expect(run({ name })).rejects.toMatchObject({ status: 404 });
    expect(seen).toEqual([]);
  });

  it.each(['a/b', '..x', '...', 'a.b', '%2e%2e%2f', ''])('hands %j to the controller', async (name) => {
    seen.length = 0;
    expect((await run({ name })).status).toBe(200);
    expect(seen).toEqual([{ name }]);
  });
});

describe('holdsDotSegment', () => {
  it.each(['%2\te%2\te', '%2\ne%2\re', '..?x', '..#x', 'a/..?x', '.%3Fx'.replace('%3F', '?'), 'a/..#x/b'])(
    'reads %j as a dot segment',
    (value) => {
      expect(holdsDotSegment(value)).toBe(true);
    },
  );

  it.each(['a?b', '..x', '...', 'a.b', 'x?..', 'a#b', '%2ex', '', 'a/b'])('does not read %j as a dot segment', (value) => {
    expect(holdsDotSegment(value)).toBe(false);
  });
});
