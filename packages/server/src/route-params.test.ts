import { createApplication, defineModule } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { abort, HttpServiceProvider, view, type PageObject } from '@marmeon/http';
import { PAGE_HEADER, PROTOCOL_VERSION } from '@marmeon/http/protocol';
import { defineMiddleware, defineRoutes, everyone, type RouteBinder } from '@marmeon/router';
import { UrlLocales } from '@marmeon/router/internal';
import { describe, expect, it } from 'vitest';
import { createHttpKernel } from './kernel.ts';

const record = { id: 7, secret: 'x' };
const received: unknown[] = [];

class UserBinder implements RouteBinder<typeof record> {
  resolveRouteBinding() {
    return record;
  }
}

// `next()` refuses to replace `params`, but it may add a key of any other name — `routeParams` too: it must not reach the page object.
const tamper = defineMiddleware('tamper', (_ctx, next) => next({ routeParams: { user: 'evil' } } as never));

async function kernel(unprefixed?: string) {
  const routes = defineRoutes((Root) => {
    const open = Root.authorize(everyone);

    open.get('/users/:user/notes/:note', () => view('notes/Show', {})).name('notes.show');
    open.get('/tags/:tag', () => view('tags/Show', {})).name('tags.show');
    open
      .bind('user', UserBinder, { public: true })
      .get('/people/:user', (ctx) => (received.push((ctx.params as Record<string, unknown>).user), view('people/Show', {})))
      .name('people.show');
    open
      .middleware(tamper)
      .get('/guarded/:user', () => view('guarded/Show', {}))
      .name('guarded.show');
    open
      .get('/hidden/:id', () => view('hidden/Show', {}))
      .name('hidden.show')
      .internal();
    open.get('/missing/:id', () => abort(404)).name('missing.show');
    open.get('/opt/:x?', () => view('opt/Show', {})).name('opt.show');
    open.get('/plain', () => view('plain/Show', {})).name('plain');
    open
      .localized()
      .get('/about/:slug', () => view('about/Show', {}))
      .name('about.show');
    open.get('/docs/:page*', () => view('docs/Show', {})).name('docs.show');
  });
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider],
      modules: [defineModule({ name: 'pages', routes })],
    },
    { env: { APP_KEY: generateKey(), LOG_LEVEL: 'silent' } },
  );

  application.container.instance(UrlLocales, { supported: ['en', 'de'], unprefixed, preferred: async () => 'en' });

  return createHttpKernel(application);
}

const visit = { headers: { [PAGE_HEADER]: PROTOCOL_VERSION } };
const pageOf = async (app: Awaited<ReturnType<typeof kernel>>, path: string) =>
  (await (await app.request(path, visit)).json()) as PageObject;

describe('the route params of a page object', () => {
  it('carries the path values of the route, as strings', async () => {
    const page = await pageOf(await kernel(), '/users/7/notes/3');

    expect(page.route).toBe('notes.show');
    expect(page.routeParams).toEqual({ user: '7', note: '3' });
  });

  it('carries a percent-encoded segment decoded', async () => {
    expect((await pageOf(await kernel(), '/tags/blog%20posts')).routeParams).toEqual({ tag: 'blog posts' });
  });

  it('carries the URL segment of a bound parameter, never the record the controller received', async () => {
    received.length = 0;
    const page = await pageOf(await kernel(), '/people/7');

    expect(received).toEqual([record]);
    expect(page.routeParams).toEqual({ user: '7' });
    expect(JSON.stringify(page)).not.toContain('secret');
  });

  it('is not changed by a middleware that adds a routeParams key to the context', async () => {
    const page = await pageOf(await kernel(), '/guarded/7');

    expect(page.route).toBe('guarded.show');
    expect(page.routeParams).toEqual({ user: '7' });
    expect(JSON.stringify(page)).not.toContain('evil');
  });

  it('is absent on an internal route, which has no route name either', async () => {
    const page = await pageOf(await kernel(), '/hidden/1');

    expect('route' in page).toBe(false);
    expect('routeParams' in page).toBe(false);
  });

  it('is absent on the error page of a route with params', async () => {
    const response = await (await kernel()).request('/missing/1', visit);
    const page = (await response.json()) as PageObject;

    expect(response.status).toBe(404);
    expect('route' in page).toBe(false);
    expect('routeParams' in page).toBe(false);
  });

  it('is absent on a route without params', async () => {
    const page = await pageOf(await kernel(), '/plain');

    expect(page.route).toBe('plain');
    expect('routeParams' in page).toBe(false);
  });

  it('carries an optional parameter the URL fills, and leaves the field out when it does not', async () => {
    const app = await kernel();

    expect((await pageOf(app, '/opt/q')).routeParams).toEqual({ x: 'q' });

    const empty = await pageOf(app, '/opt');

    expect(empty.route).toBe('opt.show');
    expect('routeParams' in empty).toBe(false);
  });

  it('carries the locale of an unprefixed address and of a prefixed one', async () => {
    const app = await kernel('en');

    expect((await pageOf(app, '/about/x')).routeParams).toEqual({ locale: 'en', slug: 'x' });
    expect((await pageOf(app, '/de/about/x')).routeParams).toEqual({ locale: 'de', slug: 'x' });
  });

  it('carries a rest parameter as its raw sub-path', async () => {
    const app = await kernel();

    expect((await pageOf(app, '/docs/a/b')).routeParams).toEqual({ page: 'a/b' });
    expect((await pageOf(app, '/docs')).routeParams).toEqual({ page: '' });
  });

  it('rides along in the server-rendered document', async () => {
    const html = await (await (await kernel()).request('/tags/php')).text();

    expect(html).toContain('"routeParams":{"tag":"php"}');
  });
});
