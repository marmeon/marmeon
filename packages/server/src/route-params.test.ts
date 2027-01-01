import { createApplication, defineModule, type Container } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { abort, HttpServiceProvider, view, type PageObject } from '@marmeon/http';
import { PAGE_HEADER, PARTIAL_COMPONENT_HEADER, PARTIAL_DATA_HEADER, PROTOCOL_VERSION } from '@marmeon/http/protocol';
import { defineMiddleware, defineRoutes, everyone, Router, type RouteBinder, type RouteDefinitions } from '@marmeon/router';
import { UrlLocales } from '@marmeon/router/internal';
import { describe, expect, it } from 'vitest';
import { createHttpKernel } from './kernel.ts';
import { createResponseFactory } from './render.ts';

const record = { id: 7, secret: 'x' };
const received: unknown[] = [];

class UserBinder implements RouteBinder<typeof record> {
  resolveRouteBinding() {
    return record;
  }
}

// `next()` refuses to replace `params`, but it may add a key of any other name — `routeParams` too: it must not reach the page object.
const tamper = defineMiddleware('tamper', (_ctx, next) => next({ routeParams: { user: 'evil' } } as never));

/** One named route in each place a package can load one: the `web` group, `api`, a group of its own and none. */
class GroupsProvider {
  register(container: Container) {
    const page = (path: string, name: string, component: string): RouteDefinitions =>
      defineRoutes(
        (Route) =>
          void Route.authorize(everyone)
            .get(path, () => view(component, {}))
            .name(name),
      );
    const router = container.make(Router);

    router.load({ group: 'web' }, page('/status', 'status.index', 'status/Index'));
    router.load({ group: 'api', prefix: '/api' }, page('/report', 'api.report', 'api/Report'));
    router.load({ group: 'public' }, page('/site', 'site.page', 'site/Page'));
    router.load(page('/bare', 'bare.page', 'bare/Page'));
  }
}

async function kernel(unprefixed?: string, clientRoutes?: { include?: string[]; except?: string[] }) {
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
    open.get('/admin/users/:user', () => view('admin/users/Show', { title: 'User', bio: 'Bio' })).name('admin.users.show');
    open
      .localized()
      .get('/secret/:slug', () => view('secret/Show', {}))
      .name('secret.show');
    open
      .prefix('/help')
      .fallback(() => view('help/Page', {}))
      .name('help.page');
    open
      .get('/admin/note', () => view('admin/Note', {}).layer({ base: 'admin.users.show', params: { user: '1' } }))
      .name('admin.note');
    open.get('/note', () => view('note/Show', {}).layer({ base: 'admin.users.show', params: { user: '1' } })).name('note.show');
  });
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, GroupsProvider],
      ...(clientRoutes ? { clientRoutes } : {}),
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

type App = Awaited<ReturnType<typeof kernel>>;

/** The page object a document carries (`#marmeon-page`). */
const documentPage = (html: string) =>
  JSON.parse(/<script type="application\/json" id="marmeon-page">([\s\S]*?)<\/script>/.exec(html)![1]!) as PageObject;

/** A visit that has to answer `component`, so that an error body cannot pass an assertion on what it leaves out. */
async function shown(app: App, path: string, component: string, headers: Record<string, string> = {}) {
  const response = await app.request(path, { headers: { ...visit.headers, ...headers } });

  expect(response.status).toBe(200);
  const json = await response.text();
  const page = JSON.parse(json) as PageObject;

  expect(page.component).toBe(component);

  return { page, json };
}

function expectUnnamed(page: PageObject) {
  expect(page).not.toHaveProperty('route');
  expect(page).not.toHaveProperty('routeParams');
}

describe('the route name of a page clientRoutes.except lists', () => {
  const except = { except: ['admin.*'] };

  it('names neither the route nor its params on a route clientRoutes.except lists', async () => {
    const { page, json } = await shown(await kernel(undefined, except), '/admin/users/7', 'admin/users/Show');

    expectUnnamed(page);
    expect(json).not.toContain('admin.users.show');
  });

  it('keeps them out of the server-rendered document too', async () => {
    const response = await (await kernel(undefined, except)).request('/admin/users/7');

    expect(response.status).toBe(200);
    // The whole page object of the document, so that no key can name the route.
    expect(documentPage(await response.text())).toStrictEqual({
      component: 'admin/users/Show',
      props: { title: 'User', bio: 'Bio' },
      url: '/admin/users/7',
      version: null,
      epoch: expect.any(String),
    });
  });

  it('keeps an excepted route out when include lists it too', async () => {
    const app = await kernel(undefined, { include: ['admin.*'], except: ['admin.*'] });

    expectUnnamed((await shown(app, '/admin/users/7', 'admin/users/Show')).page);
  });

  it('keeps the name of an API route out once except lists it', async () => {
    const app = await kernel(undefined, { except: ['api.*'] });

    expectUnnamed((await shown(app, '/api/report', 'api/Report')).page);
  });

  it('keeps the excepted route of a package out', async () => {
    const app = await kernel(undefined, { except: ['status.*'] });

    expectUnnamed((await shown(app, '/status', 'status/Index')).page);
  });

  it('keeps an excepted localized route out at both of its addresses', async () => {
    const app = await kernel('en', { except: ['secret.*'] });

    expectUnnamed((await shown(app, '/secret/x', 'secret/Show')).page);
    expectUnnamed((await shown(app, '/de/secret/x', 'secret/Show')).page);
  });

  it('keeps an excepted fallback out', async () => {
    const app = await kernel(undefined, { except: ['help.*'] });

    expectUnnamed((await shown(app, '/help/nothing/here', 'help/Page')).page);
  });

  it('judges a layer and its base apart in a deep link', async () => {
    const app = await kernel(undefined, except);
    const open = async (path: string) => {
      const response = await app.request(path);

      expect(response.status).toBe(200);

      return documentPage(await response.text());
    };
    const page = await open('/note');

    expect(page.component).toBe('admin/users/Show');
    expectUnnamed(page);
    expect(page.layers?.map((layer) => [layer.component, layer.route])).toEqual([['note/Show', 'note.show']]);

    const both = await open('/admin/note');

    expect(both.component).toBe('admin/users/Show');
    expectUnnamed(both);
    expect(both.layers?.map((layer) => layer.component)).toEqual(['admin/Note']);
    expectUnnamed(both.layers![0]!);
  });

  it('does not bring the name back on a partial reload of an excepted page', async () => {
    const partial = await shown(await kernel(undefined, except), '/admin/users/7', 'admin/users/Show', {
      [PARTIAL_COMPONENT_HEADER]: 'admin/users/Show',
      [PARTIAL_DATA_HEADER]: 'title',
    });

    expect(partial.page.props).toStrictEqual({ title: 'User' });
    expectUnnamed(partial.page);
  });

  it('names no route from a response factory without an app, whatever the context holds', async () => {
    const context = {
      request: new Request('http://localhost/users/7', visit),
      route: { routeName: 'users.show', isInternal: false },
      routeParams: { user: '7' },
    };
    const response = await createResponseFactory()(view('users/Show', {}), context as never, undefined);
    const page = (await response.json()) as PageObject;

    expect(response.status).toBe(200);
    expect(page.component).toBe('users/Show');
    expectUnnamed(page);
  });

  it('names the route of every group when clientRoutes is unset', async () => {
    const app = await kernel();

    for (const [path, component, route] of [
      ['/status', 'status/Index', 'status.index'],
      ['/api/report', 'api/Report', 'api.report'],
      ['/site', 'site/Page', 'site.page'],
      ['/bare', 'bare/Page', 'bare.page'],
    ] as const) {
      expect((await shown(app, path, component)).page.route, path).toBe(route);
    }

    expect((await shown(app, '/help/nothing/here', 'help/Page')).page.route).toBe('help.page');

    const { page } = await shown(app, '/admin/users/7', 'admin/users/Show');

    expect(page.route).toBe('admin.users.show');
    expect(page.routeParams).toEqual({ user: '7' });
  });

  it('names a route that is in neither list when except lists others', async () => {
    const app = await kernel(undefined, except);

    expect((await shown(app, '/users/7/notes/3', 'notes/Show')).page.route).toBe('notes.show');
    expect((await shown(app, '/api/report', 'api/Report')).page.route).toBe('api.report');
  });
});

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
    expectUnnamed((await shown(await kernel(), '/hidden/1', 'hidden/Show')).page);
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
