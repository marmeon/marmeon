import { createApplication, defineModule } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import {
  abort,
  cacheControl,
  Controller,
  defineRequest,
  HttpServiceProvider,
  island,
  view,
  type HttpContext,
  type Next,
} from '@marmeon/http';
import {
  ACTION_HEADER,
  ACTION_REDIRECT_HEADER,
  LOCATION_HEADER,
  protocolHeaders,
  REGION_HEADER,
  RELOAD_HEADER,
  VALIDATE_HEADER,
  VALIDATED_HEADER,
  VERSION_HEADER,
} from '@marmeon/http/internal';
import { REGION_STATUS_HEADER } from '@marmeon/http/protocol';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { packageTemplate } from './documents.ts';
import { FALLBACK_TEMPLATE } from './html.ts';
import { createHttpKernel } from './kernel.ts';
import { createDocumentRenderer } from './render.ts';
import { islandRoute } from './test-helpers/island-route.ts';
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

/** An app's own `Cache-Control` on a route, refusals included. */
class KeptInTheBrowser {
  async handle(_ctx: HttpContext, next: Next<{}>) {
    const response = await next();
    const edited = new Response(response.body, response);

    edited.headers.set('cache-control', 'private, max-age=60');

    return edited;
  }
}

class SignUpController extends Controller {
  static request = defineRequest({
    schema: v.object({ name: v.pipe(v.string(), v.minLength(2, 'At least 2 characters.')) }),
    live: true,
  });

  handle() {
    return this.redirect('/welcome');
  }
}

class SendsAway {
  async handle() {
    return new Response(null, { status: 302, headers: { location: '/home' } });
  }
}

const redirectTo = (location: string) => () => new Response(null, { status: 302, headers: { location } });

const kernel = await (async () => {
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider],
      middleware: { global: [KeptAtTheCdn] },
      modules: [
        defineModule({
          name: 'cdn',
          routes: openRoutes((Route) => {
            Route.get('/data', () => ({ ok: true }));
            Route.get('/away', redirectTo('https://other.example/start'));
            Route.get('/moved', redirectTo('/data'));
            Route.get('/busy', () => new Response(null, { status: 409 }));
            Route.get('/status', () => view('status::Index', {}));
            Route.post('/sign-up', SignUpController);
            Route.middleware(SendsAway).post('/guests-only', SignUpController);
            Route.get(
              '/islands/feed',
              islandRoute(() => island('dashboard/Feed', { items: [] })),
            );
            Route.get(
              '/islands/forbidden',
              islandRoute(() => abort(403)),
            );
            Route.get(
              '/islands/broken',
              islandRoute(() => Response.json({ message: 'Broken.' }, { status: 502 })),
            );
            Route.middleware(cacheControl('public, s-maxage=600, max-age=60')).get(
              '/islands/shared',
              islandRoute(() => abort(403)),
            );
            Route.middleware(KeptInTheBrowser).get(
              '/islands/kept',
              islandRoute(() => abort(403)),
            );
          }),
        }),
      ],
    },
    { env: { APP_KEY: generateKey() } },
  );

  const ssr = () => async () => ({ html: '' });
  const renderer = createDocumentRenderer({
    template: () => FALLBACK_TEMPLATE,
    ssr,
    version: 'v2',
    packages: new Map([
      ['status', { template: () => packageTemplate({ script: '/s.js', preloads: [], stylesheets: [] }), ssr, version: 's' }],
    ]),
  });

  return createHttpKernel(application, { debug: true, renderer, assetVersion: 'v2' });
})();

const VISIT = protocolHeaders();
const ACTION = { ...VISIT, [ACTION_HEADER]: 'true', accept: 'application/json' };
const ISLAND = { ...VISIT, [REGION_HEADER]: 'island' };
const validating = (name: string): RequestInit => ({
  method: 'POST',
  headers: { ...VISIT, [VALIDATE_HEADER]: 'name', accept: 'application/json', 'content-type': 'application/json' },
  body: JSON.stringify({ name }),
});

/** What a cache reads. */
const caching = (response: Response) => ({
  control: response.headers.get('cache-control'),
  cdn: response.headers.get('cdn-cache-control'),
  surrogate: response.headers.get('surrogate-control'),
});

const NEVER_STORED = { control: 'no-store', cdn: null, surrogate: null };

// No session and no cookie: the kernel's guard over personal answers (`keepFromSharedCaches`) does not run, so only the
// code that sets `no-store` can remove the headers a CDN obeys first.
describe('an answer the kernel rewrites as no-store on its way out, in an app whose middleware sets CDN-Cache-Control and Surrogate-Control', () => {
  it("leaves them on an answer that is the app's own", async () => {
    for (const [path, headers, status] of [
      ['/data', {}, 200],
      ['/moved', VISIT, 302],
      ['/away', {}, 302],
      ['/busy', VISIT, 409],
      ['/islands/feed', ISLAND, 200],
    ] as const) {
      const response = await kernel.request(path, { headers });

      expect(response.status, path).toBe(status);
      expect(caching(response), path).toEqual({ control: null, cdn: 'max-age=600', surrogate: 'max-age=600' });
      expect(response.headers.has('set-cookie'), path).toBe(false);
    }
  });

  it("removes them from an action's data", async () => {
    const response = await kernel.request('/data', { headers: ACTION });

    expect(await response.json()).toEqual({ ok: true });
    expect(caching(response)).toEqual(NEVER_STORED);
  });

  it("removes them from an action's reported redirect", async () => {
    const response = await kernel.request('/moved', { headers: ACTION });

    expect([response.status, response.headers.get(ACTION_REDIRECT_HEADER)]).toEqual([204, '/data']);
    expect(caching(response)).toEqual(NEVER_STORED);
  });

  it.each([
    ['valid', 'Ada', 204],
    ['invalid', 'A', 422],
  ])('removes them from a live validation of %s input', async (_case, name, status) => {
    const response = await kernel.request('/sign-up', validating(name));

    expect([response.status, response.headers.get(VALIDATED_HEADER)]).toEqual([status, 'name']);
    expect(caching(response)).toEqual(NEVER_STORED);
  });

  it("removes them from a live validation's reported redirect", async () => {
    const response = await kernel.request('/guests-only', validating('Ada'));

    expect([response.status, response.headers.get(ACTION_REDIRECT_HEADER)]).toEqual([204, '/home']);
    expect(caching(response)).toEqual(NEVER_STORED);
  });

  it('removes them from the 409 of a visit whose page redirects to another origin', async () => {
    const response = await kernel.request('/away', { headers: VISIT });

    expect([response.status, response.headers.get(LOCATION_HEADER)]).toEqual([409, 'https://other.example/start']);
    expect(caching(response)).toEqual(NEVER_STORED);
  });

  // The 409 lies under the URL the full load asks for next: kept at a CDN, it would answer that load too.
  it.each([
    ['another package entry', '/status', VISIT, 'entry'],
    ['a newer build', '/data', { ...VISIT, [VERSION_HEADER]: 'v1' }, 'version'],
    ['a newer build, asked by an island', '/islands/feed', { ...ISLAND, [VERSION_HEADER]: 'v1' }, 'version'],
  ])('removes them from the 409 that asks for a full load: %s', async (_case, path, headers, reload) => {
    const response = await kernel.request(path, { headers });

    expect([response.status, response.headers.get(LOCATION_HEADER), response.headers.get(RELOAD_HEADER)]).toEqual([
      409,
      path,
      reload,
    ]);
    expect(caching(response)).toEqual(NEVER_STORED);
  });

  it.each([
    ['/islands/forbidden', 204, 'forbidden'],
    ['/islands/broken', 502, 'exception'],
  ])("removes them from an island's outcome: %s", async (path, status, outcome) => {
    const response = await kernel.request(path, { headers: ISLAND });

    expect([response.status, response.headers.get(REGION_STATUS_HEADER)]).toEqual([status, outcome]);
    expect(caching(response)).toEqual(NEVER_STORED);
  });

  it("removes them from an island's outcome that keeps the route's own Cache-Control", async () => {
    const response = await kernel.request('/islands/kept', { headers: ISLAND });

    expect([response.status, response.headers.get(REGION_STATUS_HEADER)]).toEqual([204, 'forbidden']);
    expect(caching(response)).toEqual({ control: 'private, max-age=60', cdn: null, surrogate: null });
  });

  it("keeps an island's outcome from shared caches when the route's own Cache-Control is public", async () => {
    const response = await kernel.request('/islands/shared', { headers: ISLAND });

    expect([response.status, response.headers.get(REGION_STATUS_HEADER)]).toEqual([204, 'forbidden']);
    expect(caching(response)).toEqual({ control: 'private, max-age=60', cdn: null, surrogate: null });
  });
});
