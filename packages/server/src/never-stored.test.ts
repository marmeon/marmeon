import { ConsoleLogger, createApplication, defineModule, Logger } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import {
  abort,
  CloseLayerResult,
  conflict,
  credentialPage,
  DefaultExceptionHandler,
  ExceptionHandler,
  HttpServiceProvider,
  SharedData,
  view,
  type HttpContext,
  type Next,
} from '@marmeon/http';
import { UrlLocales } from '@marmeon/router/internal';
import { PAGE_HEADER, PROTOCOL_VERSION } from '@marmeon/http/protocol';
import { describe, expect, it } from 'vitest';
import { createHttpKernel } from './kernel.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

/** A global middleware that lets the CDN keep every answer of the app, whatever its `Cache-Control` says. */
class KeptAtTheCdn {
  async handle(_ctx: HttpContext, next: Next<{}>) {
    const response = await next();
    const edited = new Response(response.body, response);

    edited.headers.set('CDN-Cache-Control', 'max-age=600');
    edited.headers.set('Surrogate-Control', 'max-age=600');

    return edited;
  }
}

/** A global middleware that answers itself, before any route: a maintenance switch, an address block. */
class RefusesEarly {
  async handle(ctx: HttpContext, next: Next<{}>) {
    if (!ctx.request.headers.has('x-test-refuse')) return next();

    return new Response('refused', { status: 403, headers: cdn });
  }
}

/** A route that belongs to a session, as `StartSession` makes it. */
class BelongsToASession {
  handle(ctx: HttpContext, next: Next<{}>) {
    ctx.cookies.markPrivate();

    return next();
  }
}

const warnings: string[] = [];

class CollectingLogger extends ConsoleLogger {
  override warn(message: string): void {
    warnings.push(message);
  }

  override child(): Logger {
    return this;
  }
}

/** A route middleware that replaces whatever `Cache-Control` was set inside it. */
class MadePublic {
  async handle(_ctx: HttpContext, next: Next<{}>) {
    const response = await next();
    const edited = new Response(response.body, response);

    edited.headers.set('cache-control', 'public, max-age=600');

    return edited;
  }
}

/** Shares the form input on the routes it guards: a layer's deep link reaches it through its base. */
class ShareOld {
  constructor(shared: SharedData) {
    this.#shared = shared;
  }

  readonly #shared: SharedData;
  handle(_ctx: HttpContext, next: Next<{}>) {
    (this.#shared as unknown as { share(key: string, value: unknown): void }).share('_old', { title: 'typed' });

    return next();
  }
}

const cdn = { 'CDN-Cache-Control': 'max-age=600', 'Surrogate-Control': 'max-age=600' };

const kernel = await (async () => {
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider],
      middleware: { global: [KeptAtTheCdn, RefusesEarly] },
      modules: [
        defineModule({
          name: 'never-stored',
          routes: openRoutes((Route) => {
            Route.middleware(credentialPage()).get('/ticket', () => ({ ticket: 1 }));
            Route.middleware(credentialPage()).get('/ticket/own-header', () => new Response('own', { headers: cdn }));
            Route.middleware(MadePublic)
              .middleware(credentialPage())
              .get('/ticket/replaced', () => ({ ticket: 2 }));
            Route.middleware(credentialPage()).get('/ticket/missing', () => abort(404, 'No such ticket.'));
            Route.middleware(credentialPage({ query: ['token'] })).get('/launch', () => ({ launch: true }));
            Route.middleware(BelongsToASession)
              .middleware(credentialPage())
              .get('/ticket/session', () => ({ ticket: 3 }));
            Route.middleware(credentialPage()).get('/ticket/cookie', (ctx: HttpContext) => {
              ctx.cookies.set('seen', 'yes');

              return { ticket: 4 };
            });
            Route.get('/own-no-store', () => new Response('mine', { headers: { 'cache-control': 'no-store' } }));
            Route.post('/save', () => conflict({ title: 'current' }));
            Route.get('/flashed', () => view('pages/Show', {}).flash('toast', 'hi'));
            Route.get('/plain', () => view('pages/Show', {}));
            Route.get('/closing', () => new CloseLayerResult());
            Route.localized().get('/about', () => 'about');
            Route.middleware(credentialPage())
              .get('/secret', () => view('pages/Secret', { code: 'base data' }))
              .name('secret');
            Route.get('/secret/note', () => view('pages/Note', {}).layer({ base: 'secret' }));
            Route.middleware(ShareOld)
              .get('/form', () => view('pages/Form', {}))
              .name('form');
            Route.middleware(MadePublic).get('/form/note', () => view('pages/Note', {}).layer({ base: 'form' }));
          }),
        }),
      ],
    },
    {
      env: { APP_KEY: generateKey() },
      override: (container) => void container.instance(Logger, new CollectingLogger()),
    },
  );

  application.container.instance(UrlLocales, { supported: ['en', 'de'], unprefixed: undefined, preferred: async () => 'de' });

  return createHttpKernel(application);
})();

/** Shares a prop that cannot be computed, as when the database is down: the error page fails too, and is rendered without it. */
class ShareBroken {
  constructor(shared: SharedData) {
    this.#shared = shared;
  }

  readonly #shared: SharedData;
  handle(_ctx: HttpContext, next: Next<{}>) {
    (this.#shared as unknown as { share(key: string, value: unknown): void }).share('broken', () => {
      throw new Error('database down');
    });

    return next();
  }
}

/** The app's own error page, with a flash message when the query asks for one. */
class ErrorPageHandler extends DefaultExceptionHandler {
  override render(_error: unknown, request: Request) {
    const page = view('pages/Broken', {}, { status: 500 });

    return new URL(request.url).searchParams.has('flash') ? page.flash('toast', 'hi') : page;
  }
}

const broken = await (async () => {
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider],
      middleware: { global: [KeptAtTheCdn] },
      modules: [
        defineModule({
          name: 'broken',
          routes: openRoutes((Route) => Route.middleware(ShareBroken).get('/broken', () => view('pages/Show', {}))),
        }),
      ],
    },
    {
      env: { APP_KEY: generateKey(), LOG_LEVEL: 'silent' },
      override: (container) => void container.instance(ExceptionHandler, new ErrorPageHandler()),
    },
  );

  return createHttpKernel(application);
})();

const VISIT = { [PAGE_HEADER]: PROTOCOL_VERSION };
const LAYER = { ...VISIT, 'x-marmeon-region': 'layer' };

/** What a cache reads. */
const caching = (response: Response) => ({
  control: response.headers.get('cache-control'),
  cdn: response.headers.get('cdn-cache-control'),
  surrogate: response.headers.get('surrogate-control'),
});

const only = (control: string | null) => ({ control, cdn: null, surrogate: null });
const kept = (control: string | null) => ({ control, cdn: 'max-age=600', surrogate: 'max-age=600' });

// No session and no cookie anywhere: the kernel's guard over personal answers does not run.
describe('an answer the framework never lets a cache store, in an app whose middleware sets CDN-Cache-Control and Surrogate-Control', () => {
  it.each([
    ['a page', '/ticket', 200, '{"ticket":1}'],
    ["a controller's own CDN headers", '/ticket/own-header', 200, 'own'],
  ])('removes them from a credentialPage() answer: %s', async (_case, path, status, body) => {
    const response = await kernel.request(path);

    expect([response.status, await response.text()]).toEqual([status, body]);
    expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(caching(response)).toEqual(only('no-store, private'));
  });

  it('keeps no-store on a credentialPage() answer whose Cache-Control an outer middleware replaced', async () => {
    const response = await kernel.request('/ticket/replaced');

    expect([response.status, await response.json()]).toEqual([200, { ticket: 2 }]);
    expect(caching(response)).toEqual(only('no-store'));
  });

  it('removes them from a 404 the credentialPage() route answers itself', async () => {
    const response = await kernel.request('/ticket/missing', { headers: { accept: 'application/json' } });

    expect([response.status, response.headers.get('referrer-policy')]).toEqual([404, 'no-referrer']);
    expect(caching(response)).toEqual(only('no-store, private'));
  });

  it('leaves them on a credentialPage({ query }) answer without the parameter, and removes them with it', async () => {
    const without = await kernel.request('/launch');
    const withToken = await kernel.request('/launch?token=abc');

    expect([without.status, await without.json()]).toEqual([200, { launch: true }]);
    expect(caching(without)).toEqual(kept(null));
    expect([withToken.status, await withToken.json()]).toEqual([200, { launch: true }]);
    expect(caching(withToken)).toEqual(only('no-store, private'));
  });

  it("leaves them beside an app's own no-store", async () => {
    const response = await kernel.request('/own-no-store');

    expect([response.status, await response.text()]).toEqual([200, 'mine']);
    expect(caching(response)).toEqual(kept('no-store'));
  });

  it("removes them from the session's epoch", async () => {
    const response = await kernel.request('/_marmeon/session');

    expect([response.status, response.headers.get('content-type')]).toEqual([200, 'application/json']);
    expect(caching(response)).toEqual(only('no-store'));
  });

  it('removes them from the 409 of conflict() to an API client', async () => {
    const response = await kernel.request('/save', { method: 'POST', headers: { accept: 'application/json' } });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ current: { title: 'current' } });
    expect(caching(response)).toEqual(only('no-store'));
  });

  it.each([
    ['a document', {}],
    ['a visit', VISIT],
  ])('removes them from a page with a flash message: %s', async (_case, headers) => {
    const response = await kernel.request('/flashed', { headers });

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"toast"');
    expect(caching(response)).toEqual(only('no-store'));
  });

  it('leaves them on a page without a flash message', async () => {
    const response = await kernel.request('/plain', { headers: VISIT });

    expect([response.status, ((await response.json()) as { component: string }).component]).toEqual([200, 'pages/Show']);
    expect(caching(response)).toEqual(kept(null));
  });

  it("removes them from closeLayer()'s answer to a layer's client, and leaves its redirect alone", async () => {
    const close = await kernel.request('/closing', { headers: LAYER });
    const redirect = await kernel.request('/closing');

    expect([close.status, await close.json()]).toEqual([200, { close: { layers: 1 } }]);
    expect(caching(close)).toEqual(only('no-store'));
    expect([redirect.status, redirect.headers.get('location')]).toEqual([302, '/']);
    expect(caching(redirect)).toEqual(kept(null));
  });

  it('removes them from the redirect of a localized route to the visitor’s locale', async () => {
    const response = await kernel.request('/about');

    expect([response.status, response.headers.get('location')]).toEqual([302, '/de/about']);
    expect(caching(response)).toEqual(only('private, no-store'));
  });

  it('never stores the document of a layer whose base is a credentialPage() route', async () => {
    const response = await kernel.request('/secret/note');

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('base data');
    expect(caching(response)).toEqual(only('private, no-store'));
  });

  it("never stores the document of a layer whose base carries a form's input", async () => {
    const response = await kernel.request('/form/note');

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"typed"');
    expect(caching(response)).toEqual(only('private, no-store'));
  });

  it("removes them from a global middleware's own answer on the path of the session's epoch", async () => {
    const response = await kernel.request('/_marmeon/session', { headers: { 'x-test-refuse': '1' } });

    expect([response.status, await response.text()]).toEqual([403, 'refused']);
    expect(caching(response)).toEqual(only('no-store'));
  });

  it('removes them from an error page with a flash message that is rendered without the shared props', async () => {
    const response = await broken.request('/broken?flash=1', { headers: VISIT });
    const page = (await response.json()) as { component: string; flash?: unknown; broken?: unknown };

    expect([response.status, page.component]).toEqual([500, 'pages/Broken']);
    expect(page.flash).toEqual([expect.objectContaining({ key: 'toast' })]);
    expect(caching(response)).toEqual(only('no-store'));
  });

  it('leaves them on such an error page without a flash message', async () => {
    const response = await broken.request('/broken', { headers: VISIT });

    expect([response.status, ((await response.json()) as { component: string }).component]).toEqual([500, 'pages/Broken']);
    expect(caching(response)).toEqual(kept(null));
  });

  it.each([
    ['belongs to a session', '/ticket/session', '{"ticket":3}'],
    ['sets a cookie', '/ticket/cookie', '{"ticket":4}'],
  ])('still warns once about a marked route that asks a CDN to keep an answer that %s', async (_case, path, body) => {
    warnings.length = 0;
    const first = await kernel.request(path);
    const second = await kernel.request(path);

    expect([first.status, await first.text(), second.status, await second.text()]).toEqual([200, body, 200, body]);
    expect(warnings).toEqual([expect.stringContaining(`${path} asks shared caches to keep its answer`)]);
    expect([caching(first), caching(second)]).toEqual([only('no-store'), only('no-store')]);
  });
});
