import { createApplication, defineModule } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider, view, type PageObject } from '@marmeon/http';
import { PAGE_HEADER, PROTOCOL_VERSION } from '@marmeon/http/protocol';
import { describe, expect, it } from 'vitest';
import { packageTemplate } from './documents.ts';
import { FALLBACK_TEMPLATE } from './html.ts';
import { createHttpKernel, type KernelOptions } from './kernel.ts';
import { createDocumentRenderer, type DocumentRendererOptions } from './render.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

const document = packageTemplate({ script: '/assets/pkg-status-a.js', preloads: [], stylesheets: [] });

/** An app whose `/status` page belongs to the package entry "status", `/help` to a package without one. */
async function appWith(options: KernelOptions = {}, renderer: Partial<DocumentRendererOptions> = {}) {
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider],
      modules: [
        defineModule({
          name: 'pages',
          routes: openRoutes((Route) => {
            Route.get('/', () => view('demo/Home', {}));
            Route.get('/status', () => view('status::Index', {}));
            Route.get('/help', () => view('help::Article', {}));
            Route.get('/nope', () => view('nope::X', {}));
          }),
        }),
      ],
    },
    { env: { APP_KEY: generateKey() } },
  );
  const documentRenderer = createDocumentRenderer({
    template: () => FALLBACK_TEMPLATE,
    ssr: () => async () => ({ html: '<p>app</p>' }),
    version: 'app-v',
    packages: new Map([
      ['status', { template: () => document, ssr: () => async () => ({ html: '<p>status</p>' }), version: 'status-v' }],
    ]),
    ...renderer,
  });

  return createHttpKernel(application, { renderer: documentRenderer, ...options });
}

const html = { accept: 'text/html' };
const visit = (version?: string, entry?: string) => ({
  [PAGE_HEADER]: PROTOCOL_VERSION,
  ...(version ? { 'x-marmeon-version': version } : {}),
  ...(entry ? { 'x-marmeon-entry': entry } : {}),
});

/** The document with its per-session epoch fixed, so it compares whole. */
const withoutEpoch = (html: string) => html.replace(/"epoch":"[^"]+"/, '"epoch":"E"');

/** The document of the test renderer around the page object `page` and the markup `app`. */
const documentOf = (page: string, app: string) =>
  `<!doctype html>\n<html lang="en">\n  <head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>Marmeon</title><script type="application/json" id="marmeon-page">${page}</script>\n</head>\n  <body><div id="app">${app}</div></body>\n</html>`;

describe('a package entry in the kernel', () => {
  it("renders each view in its own document: the package's page in the package's, the app's in the app's", async () => {
    const app = await appWith();
    const status = await (await app.request('/status', { headers: html })).text();

    expect(status).toContain('<p>status</p>');
    expect(status).toContain('src="/assets/pkg-status-a.js"');
    const home = await (await app.request('/', { headers: html })).text();

    expect(home).toContain('<p>app</p>');
    expect(withoutEpoch(home)).toBe(
      documentOf('{"component":"demo/Home","props":{},"url":"/","version":"app-v","epoch":"E"}', '<p>app</p>'),
    );
    // A namespace without an entry has no document.
    expect((await app.request('/help', { headers: html })).status).toBe(500);
  });

  it('carries the version of the document the page renders in', async () => {
    const app = await appWith();

    expect(((await (await app.request('/status', { headers: visit('status-v', 'status') })).json()) as PageObject).version).toBe(
      'status-v',
    );
    expect(((await (await app.request('/', { headers: visit('app-v') })).json()) as PageObject).version).toBe('app-v');
  });

  it("answers an unknown namespace with 500 and H16 — never with the app's document", async () => {
    const app = await appWith({ debug: true });
    const response = await app.request('/nope', { headers: html });

    expect(response.status).toBe(500);
    const body = await response.text();

    expect(body).toContain('H16');
    // oxlint-disable-next-line marmeon/exact-body-assertion -- the development error page carries the request's id and absolute stack paths, so it cannot be compared whole; the H16 above pins it as the right answer
    expect(body).not.toContain('<p>app</p>');
    expect((await app.request('/nope', { headers: visit('app-v') })).status).toBe(500);
  });

  it("counts every entry's version as current: only a version no entry has is stale", async () => {
    const app = await appWith();

    // Each client visits a page of its own document; a visit across is about the entry (entry-change.test.ts), not the version.
    expect((await app.request('/', { headers: visit('app-v') })).status).toBe(200);
    expect((await app.request('/status', { headers: visit('status-v', 'status') })).status).toBe(200);
    const across = await app.request('/status', { headers: visit('app-v') });

    expect([across.status, across.headers.get('x-marmeon-reload')]).toEqual([409, 'entry']);
    const stale = await app.request('/status', { headers: visit('old-v') });

    expect([stale.status, stale.headers.get('x-marmeon-reload')]).toEqual([409, 'version']);
  });

  it('derives the versions from an assetVersion the app sets: the value for the app, `<value>+<namespace>` for a package', async () => {
    const app = await appWith({ assetVersion: 'v9' });

    expect(((await (await app.request('/', { headers: visit('v9') })).json()) as PageObject).version).toBe('v9');
    expect(((await (await app.request('/status', { headers: visit('v9+status', 'status') })).json()) as PageObject).version).toBe(
      'v9+status',
    );
    expect((await app.request('/status', { headers: visit('status-v', 'status') })).status).toBe(409);
  });
});

describe('an app without package entries', () => {
  it("keeps one version and one document: every view is the app's, whatever its name", async () => {
    const app = await appWith({}, { packages: undefined });
    const nope = await app.request('/nope', { headers: html });

    expect(nope.status).toBe(200);
    expect(await nope.text()).toContain('<p>app</p>');
    expect(((await (await app.request('/status', { headers: visit('app-v') })).json()) as PageObject).version).toBe('app-v');
    expect((await app.request('/', { headers: visit('status-v') })).status).toBe(409);
  });
});
