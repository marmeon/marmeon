import { createApplication, defineModule } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider, json, SharedData, view, type HttpContext, type Next } from '@marmeon/http';
import { ACTION_HEADER, protocolHeaders } from '@marmeon/http/internal';
import { PAGE_HEADER, PROTOCOL_VERSION } from '@marmeon/http/protocol';
import { describe, expect, it } from 'vitest';
import { createHttpKernel } from './kernel.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

class ShareOld {
  constructor(shared: SharedData) {
    this.#shared = shared;
  }

  readonly #shared: SharedData;
  handle(ctx: HttpContext, next: Next<{}>) {
    const share = this.#shared as unknown as { share(key: string, value: unknown): void };
    const { searchParams } = new URL(ctx.request.url);

    if (searchParams.has('old')) share.share('_old', { title: 'typed' });
    if (searchParams.has('conflict')) share.share('_conflict', { message: 'Stale.' });

    return next();
  }
}

/** Shares the form input on the routes it guards only: a layer's deep link reaches it through its base. */
class ShareOldAlways {
  constructor(shared: SharedData) {
    this.#shared = shared;
  }

  readonly #shared: SharedData;
  handle(_ctx: HttpContext, next: Next<{}>) {
    (this.#shared as unknown as { share(key: string, value: unknown): void }).share('_old', { title: 'typed' });

    return next();
  }
}

const kernel = await (async () => {
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider],
      middleware: { web: [ShareOld] },
      modules: [
        defineModule({
          name: 'pages',
          routes: openRoutes((Route) => {
            Route.get('/private', () => view('pages/Show', {}, { headers: { 'cache-control': 'private, no-store' } }));
            Route.get('/hostile', () =>
              view('pages/Show', {}, { headers: { 'cache-control': 'public, max-age=60, must-understand' } }).flash(
                'toast',
                'hi',
              ),
            );
            Route.get('/capitalised', () =>
              view(
                'pages/Show',
                {},
                { headers: { 'Cache-Control': 'No-Cache, Private=x, max-age=5, PRIVATE, must-revalidate' } },
              ),
            );
            Route.get('/conflicted', () =>
              view('pages/Show', {}, { headers: { 'cache-control': 'public, max-age=60, private' } }),
            );
            Route.get('/cdn', () =>
              view(
                'pages/Show',
                {},
                { headers: { 'CDN-Cache-Control': 'max-age=600', 'Surrogate-Control': 'max-age=600' } },
              ).flash('toast', 'hi'),
            );
            Route.post('/saved', () =>
              json({ a: 1 }, { headers: { 'CDN-Cache-Control': 'max-age=600', 'Surrogate-Control': 'max-age=600' } }).flash(
                'toast',
                'hi',
              ),
            );
            Route.middleware(ShareOldAlways)
              .get('/form', () => view('pages/Show', {}))
              .name('form');
            Route.get('/form/edit', () =>
              view('pages/Edit', {}, { headers: { 'cache-control': 'private, max-age=60' } }).layer({ base: 'form' }),
            );
            Route.get('/odd', () =>
              view(
                'pages/Show',
                {},
                {
                  headers: { 'cache-control': undefined as unknown as string, vary: undefined as unknown as string },
                },
              ).flash('toast', 'hi'),
            );
            Route.get('/bare', () => view('pages/Show', {}));
            Route.get('/plain', () => view('pages/Show', {}, { headers: { 'cache-control': 'public, max-age=60' } }));
          }),
        }),
      ],
    },
    { env: { APP_KEY: generateKey() } },
  );

  return createHttpKernel(application, { debug: true });
})();

const VISIT = { [PAGE_HEADER]: PROTOCOL_VERSION };

describe('the Cache-Control of a page that carries _old, a flash message or a conflict', () => {
  it('keeps the route’s private and adds no-store, on a document and on a visit', async () => {
    const document = await kernel.request('/private?old=1');
    const visit = await kernel.request('/private?old=1', { headers: VISIT });

    expect(document.headers.get('cache-control')).toBe('private, no-store');
    expect(visit.headers.get('cache-control')).toBe('private, no-store');
  });

  it('does not merge naively: a flash page drops public, max-age and must-understand, document and visit alike', async () => {
    for (const headers of [{}, VISIT]) {
      const response = await kernel.request('/hostile', { headers });

      expect(response.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('keeps private and drops public and max-age on a page with a _conflict', async () => {
    const response = await kernel.request('/conflicted?conflict=1', { headers: VISIT });

    expect(response.headers.get('cache-control')).toBe('private, no-store');
  });

  it('removes CDN-Cache-Control and Surrogate-Control in any spelling from a flash page and a flash action answer', async () => {
    const answers = [
      await kernel.request('/cdn'),
      await kernel.request('/cdn', { headers: VISIT }),
      await kernel.request('/saved', {
        method: 'POST',
        headers: { ...protocolHeaders(), [ACTION_HEADER]: 'true', accept: 'application/json' },
      }),
    ];

    for (const response of answers) {
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('cdn-cache-control')).toBeNull();
      expect(response.headers.get('surrogate-control')).toBeNull();
    }
  });

  it('merges a differently capitalised Cache-Control into exactly one value, de-duplicated', async () => {
    const response = await kernel.request('/capitalised?old=1', { headers: VISIT });

    expect(response.headers.get('cache-control')).toBe('no-cache, private, must-revalidate, no-store');
  });

  it('sends no-store alone for a route without Cache-Control', async () => {
    const response = await kernel.request('/bare?old=1', { headers: VISIT });

    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('leaves the route’s header untouched on a page without any of them', async () => {
    const response = await kernel.request('/plain', { headers: VISIT });

    expect(response.headers.get('cache-control')).toBe('public, max-age=60');
  });

  it("sends the document of a layer's deep link as no-store when its base carries the input of a form", async () => {
    const response = await kernel.request('/form/edit');

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  });

  it('answers a flash page whose Cache-Control and Vary values are not strings with 200 and no-store', async () => {
    for (const headers of [{}, VISIT]) {
      const response = await kernel.request('/odd', { headers });

      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
  });
});
