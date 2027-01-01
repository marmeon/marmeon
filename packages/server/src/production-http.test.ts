import { mkdirSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { createApplication, defineModule, Logger, type Container, type LogContext } from '@marmeon/core';
import { channels, type BrowserLogMessage } from '@marmeon/core/diagnostics';
import { CSP_NONCE_PLACEHOLDER } from '@marmeon/core/internal';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { cacheControl, contentSecurityPolicy, HttpServiceProvider, view, type SsrRender } from '@marmeon/http';
import { PAGE_HEADER, PROTOCOL_VERSION } from '@marmeon/http/protocol';
import { openRoutes } from './test-helpers/open-routes.ts';
import { describe, expect, it } from 'vitest';
import { ASSET_CACHE_CONTROL } from './assets.ts';
import { withNonce } from './html.ts';
import { createHttpKernel, startServer } from './kernel.ts';
import { ServerConfig, ServerServiceProvider } from './provider.ts';
import { forwardedRequest, isProxyEntry, proxyMatcher } from './proxies.ts';
import { assetPreloads } from './preloads.ts';
import { createDocumentRenderer } from './render.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// What a production server does at the HTTP level — the proxies it believes, the assets it sends,
// the nonce every document and its policy share.

const peer = (remoteAddress: string) => ({ remoteAddress });

describe('SERVER_TRUSTED_PROXIES', async () => {
  it('knows addresses and ranges — IPv4, IPv6, an IPv4-mapped peer — and refuses anything else at boot', async () => {
    const trusts = proxyMatcher(['10.0.0.0/8', '192.168.1.7', 'fd00::/8', '::1']);

    expect(['10.200.3.4', '::ffff:10.0.0.1', '192.168.1.7', 'fd12::1', '::1'].map(trusts)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(['11.0.0.1', '192.168.1.8', 'fe80::1', '::2', 'not an ip'].map(trusts)).toEqual([false, false, false, false, false]);
    expect(proxyMatcher([])('10.0.0.1')).toBe(false);
    expect(proxyMatcher(['*'])('203.0.113.9')).toBe(true);
    expect(['10.0.0.0/33', '10.0.0.1/', 'fd00::/129', 'proxy.internal', '10.0.0.0/8/1'].some(isProxyEntry)).toBe(false);
    const refused = await createApplication(
      { root: import.meta.dirname, discover: false, providers: [ServerServiceProvider] },
      { env: { SERVER_TRUSTED_PROXIES: '10.0.0.0/8, proxy.internal' } },
    ).then(
      () => '',
      (error: unknown) => (error as Error).message,
    );

    expect(refused).toContain(
      'server: SERVER_TRUSTED_PROXIES — Expected addresses or ranges like 10.0.0.0/8, or *: entry 2 is not one',
    );
    expect(refused).not.toContain('proxy.internal');
  });

  it('refuses a range that is every peer — /0 in any spelling, and an IPv4-mapped range that covers all of IPv4 — and points to *', async () => {
    const everyone = [
      '0.0.0.0/0',
      '::/0',
      '0.0.0.0/00',
      '0.0.0.0/000',
      '10.0.0.0/0',
      '::ffff:0.0.0.0/96',
      '::ffff:0:0/96',
      '::ffff:0.0.0.0/80',
      '::/80',
    ];

    expect(everyone.some(isProxyEntry)).toBe(false);
    expect(
      ['0.0.0.0/1', '10.0.0.0/8', '::ffff:10.0.0.0/104', '::ffff:0.0.0.0/97', 'fd00::/8', '2001:db8::/32'].every(isProxyEntry),
    ).toBe(true);
    for (const entry of everyone) {
      await expect(
        createApplication(
          { root: import.meta.dirname, discover: false, providers: [ServerServiceProvider] },
          { env: { SERVER_TRUSTED_PROXIES: `10.0.0.1, ${entry}` } },
        ),
      ).rejects.toThrow('use * if every peer is your proxy');
    }
  });

  it("rewrites the URL only from a trusted peer: X-Forwarded-Proto and -Host — the nearest proxy's value, a valid one", () => {
    const request = (headers: Record<string, string>) => new Request('http://10.0.0.5:3000/users?page=2', { headers });
    const trusts = proxyMatcher(['10.0.0.0/8']);
    const forwarded = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'example.com' };

    expect(forwardedRequest(request(forwarded), '10.0.0.2', trusts).url).toBe('https://example.com/users?page=2');
    // Anybody else: ignored — and the very same request (no copy on the common path).
    const untrusted = request(forwarded);

    expect(forwardedRequest(untrusted, '203.0.113.9', trusts)).toBe(untrusted);
    expect(forwardedRequest(untrusted, undefined, trusts)).toBe(untrusted);
    // A list: the right-most value, which the trusted proxy added — not what the client wrote on the left.
    expect(
      forwardedRequest(
        request({ 'x-forwarded-proto': 'https, http', 'x-forwarded-host': 'evil.example, example.com' }),
        '10.0.0.2',
        trusts,
      ).url,
    ).toBe('http://example.com/users?page=2');
    // Not a protocol or not a host: ignored.
    expect(
      forwardedRequest(request({ 'x-forwarded-proto': 'javascript', 'x-forwarded-host': 'a b/c@evil' }), '10.0.0.2', trusts).url,
    ).toBe('http://10.0.0.5:3000/users?page=2');
  });

  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, ServerServiceProvider],
      modules: [
        defineModule({
          name: 'whoami',
          routes: openRoutes((Route) => Route.get('/whoami', (ctx) => ({ ip: ctx.ip, url: ctx.request.url }))),
          apiRoutes: openRoutes((Route) => Route.get('/whoami', (ctx) => ({ ip: ctx.ip, url: ctx.request.url }))),
        }),
      ],
    },
    { env: { APP_KEY: generateKey(), SERVER_TRUSTED_PROXIES: '10.0.0.0/8' } },
  );
  const app = createHttpKernel(application);
  const whoami = async (remote: string, headers: Record<string, string>, path = '/whoami') =>
    (await (await app.request(path, { headers: { accept: 'application/json', ...headers } }, peer(remote))).json()) as {
      ip: string;
      url: string;
    };
  const proxied = { 'x-forwarded-for': '198.51.100.7', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'example.com' };

  it('an untrusted peer: X-Forwarded-* change neither ctx.ip nor the URL', async () => {
    expect(await whoami('203.0.113.9', proxied)).toEqual({ ip: '203.0.113.9', url: 'http://localhost/whoami' });
  });

  it("a trusted peer (in the range): the client's address, the protocol and host the client used — in every group", async () => {
    expect(await whoami('10.1.2.3', proxied)).toEqual({ ip: '198.51.100.7', url: 'https://example.com/whoami' });
    expect(await whoami('::ffff:10.1.2.3', proxied, '/api/whoami')).toEqual({
      ip: '198.51.100.7',
      url: 'https://example.com/api/whoami',
    });
  });

  it('fetch() takes the connection like request() — an untrusted remoteAddress keeps its X-Forwarded-For out, none means no trusted peer', async () => {
    const ask = async (connection?: { remoteAddress: string }) =>
      (await (
        await app.fetch(
          new Request('http://localhost/whoami', { headers: { accept: 'application/json', ...proxied } }),
          connection,
        )
      ).json()) as { ip: string; url: string };

    expect(await ask({ remoteAddress: '203.0.113.9' })).toEqual({ ip: '203.0.113.9', url: 'http://localhost/whoami' });
    expect(await ask({ remoteAddress: '10.1.2.3' })).toEqual({ ip: '198.51.100.7', url: 'https://example.com/whoami' });
    const alone = await ask();

    expect(alone.ip).toBeUndefined();
    expect(alone.url).toBe('http://localhost/whoami');
  });

  it("SERVER_TRUSTED_PROXIES='*' trusts the direct peer only: a client's own X-Forwarded-For through the proxy chooses no address", async () => {
    const behindAny = createHttpKernel(
      await createApplication(
        {
          root: import.meta.dirname,
          discover: false,
          providers: [EncryptionServiceProvider, HttpServiceProvider, ServerServiceProvider],
          modules: [
            defineModule({
              name: 'whoami',
              routes: openRoutes((Route) => Route.get('/whoami', (ctx) => ({ ip: ctx.ip, url: ctx.request.url }))),
            }),
          ],
        },
        { env: { APP_KEY: generateKey(), SERVER_TRUSTED_PROXIES: '*' } },
      ),
    );
    const ask = async (remote: string, headers: Record<string, string>) =>
      (await (
        await behindAny.request('/whoami', { headers: { accept: 'application/json', ...headers } }, peer(remote))
      ).json()) as { ip: string; url: string };

    // A proxy that appends (nginx's $proxy_add_x_forwarded_for): the client sent "6.6.6.6", the proxy added the address it saw.
    expect(await ask('172.18.0.2', { 'x-forwarded-for': '6.6.6.6, 198.51.100.7', 'x-forwarded-proto': 'http, https' })).toEqual({
      ip: '198.51.100.7',
      url: 'https://localhost/whoami',
    });
    // A proxy that replaces the header; and none at all — the peer itself.
    expect((await ask('172.18.0.2', { 'x-forwarded-for': '198.51.100.7' })).ip).toBe('198.51.100.7');
    expect((await ask('172.18.0.2', {})).ip).toBe('172.18.0.2');
  });

  it('the server config: HOST is where it listens (default: this machine only)', async () => {
    expect(application.container.make(ServerConfig).host).toBe('127.0.0.1');
    const open = await createApplication(
      { root: import.meta.dirname, discover: false, providers: [ServerServiceProvider] },
      { env: { APP_KEY: generateKey(), HOST: '0.0.0.0' } },
    );

    expect(open.container.make(ServerConfig).host).toBe('0.0.0.0');
  });
});

describe("the build's assets", async () => {
  // Removed with the file (also when a filter skips this suite and its afterAll would not run).
  const clientDir = tempDir('marmeon-assets-');

  mkdirSync(join(clientDir, 'assets'));
  const script = `export const greeting = ${JSON.stringify('hello '.repeat(200))};\n`;

  writeFileSync(join(clientDir, 'assets/index-AbC123.js'), script);
  writeFileSync(join(clientDir, 'assets/index-AbC123.js.br'), brotliCompressSync(script));
  writeFileSync(join(clientDir, 'assets/index-AbC123.js.gz'), gzipSync(script));
  writeFileSync(join(clientDir, 'assets/logo-Zz9.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, ServerServiceProvider],
      modules: [
        defineModule({
          name: 'pages',
          routes: openRoutes((Route) => Route.get('/page', () => view('pages/Show', { secret: 'x'.repeat(4000) }))),
        }),
      ],
    },
    { env: { APP_KEY: generateKey() } },
  );
  const app = createHttpKernel(application, { clientDir });

  it('are kept for a year, immutable — the hash in the name changes with the content', async () => {
    const response = await app.request('/assets/index-AbC123.js');

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe(ASSET_CACHE_CONTROL);
    expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(response.headers.get('content-encoding')).toBeNull();
    expect(response.headers.get('vary')).toBe('Accept-Encoding');
    expect(await response.text()).toBe(script);
    expect((await app.request('/assets/logo-Zz9.png')).headers.get('cache-control')).toBe(ASSET_CACHE_CONTROL);
  });

  it('come as the .br marmeon build wrote (else .gz) when the browser accepts it — with the original Content-Type and Vary', async () => {
    const br = await app.request('/assets/index-AbC123.js', { headers: { 'accept-encoding': 'gzip, deflate, br, zstd' } });

    expect(br.headers.get('content-encoding')).toBe('br');
    expect(br.headers.get('content-type')).toMatch(/^text\/javascript/);
    expect(br.headers.get('vary')).toBe('Accept-Encoding');
    expect(br.headers.get('cache-control')).toBe(ASSET_CACHE_CONTROL);
    expect(Number(br.headers.get('content-length'))).toBeLessThan(script.length / 4);
    const gz = await app.request('/assets/index-AbC123.js', { headers: { 'accept-encoding': 'gzip' } });

    expect(gz.headers.get('content-encoding')).toBe('gzip');
    // An image is not compressible: never a variant, no Vary.
    const png = await app.request('/assets/logo-Zz9.png', { headers: { 'accept-encoding': 'br' } });

    expect(png.headers.get('content-encoding')).toBeNull();
    expect(png.headers.get('vary')).toBeNull();
  });

  it('never serves the manifest — it names the source path of every page', async () => {
    mkdirSync(join(clientDir, '.vite'));
    writeFileSync(join(clientDir, '.vite/manifest.json'), '{}');
    for (const path of ['/.vite/manifest.json', '/assets/..%2f.vite/manifest.json', '/assets/%2e%2e%2f.vite%2fmanifest.json']) {
      expect((await app.request(path, { headers: { accept: 'application/json' } })).status).toBe(404);
    }
  });

  it('a missing asset is a 404, not cached; a document is never compressed here (BREACH) — whatever the browser accepts', async () => {
    const missing = await app.request('/assets/gone-123.js', { headers: { accept: 'application/json' } });

    expect(missing.status).toBe(404);
    expect(missing.headers.get('cache-control')).not.toBe(ASSET_CACHE_CONTROL);
    const page = await app.request('/page', { headers: { accept: 'text/html', 'accept-encoding': 'gzip, deflate, br, zstd' } });

    expect(page.headers.get('content-type')).toMatch(/^text\/html/);
    expect(page.headers.get('content-encoding')).toBeNull();
    expect((await page.text()).length).toBeGreaterThan(4000);
  });
});

describe('the CSP nonce', async () => {
  const TEMPLATE = `<!doctype html><html><head><meta property="csp-nonce" nonce="${CSP_NONCE_PLACEHOLDER}"><!--app-head--><script type="module" crossorigin src="/assets/index-AbC123.js" nonce="${CSP_NONCE_PLACEHOLDER}"></script></head><body><div id="app"><!--app-html--></div></body></html>`;
  const rendered: (string | undefined)[] = [];
  const render: SsrRender = async (page, options) => {
    rendered.push(options?.nonce);
    const inline = options?.nonce
      ? `<script nonce="${options.nonce}">$RC("B:0","S:0")</script>`
      : '<script>$RC("B:0","S:0")</script>';

    return { html: `<main>${page.component}</main>${inline}`, head: '' };
  };
  const warnings: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (message: string, _context?: LogContext) => void warnings.push(message),
    error() {},
    child: () => logger,
  };
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, ServerServiceProvider],
      middleware: { global: [contentSecurityPolicy({ imgSrc: ["'self'", 'data:'] })] },
      redact: { patterns: [/\bhk_[a-z0-9]{12}\b/] },
      modules: [
        defineModule({
          name: 'pages',
          routes: openRoutes((Route) => {
            Route.get('/page', () => view('pages/Show', {}));
            Route.get('/data', () => ({ ok: true }));
            Route.get(
              '/own',
              () =>
                new Response('<p>sandboxed</p>', {
                  headers: { 'content-type': 'text/html', 'content-security-policy': 'sandbox' },
                }),
            );
            Route.get(
              '/handmade',
              (ctx) => new Response(`<script nonce="${ctx.nonce()}">ok()</script>`, { headers: { 'content-type': 'text/html' } }),
            );
            Route.middleware(cacheControl('public, max-age=60')).get('/public', () => view('pages/Show', {}));
            // A secret written into the pattern, of a shape only the app's own redaction knows.
            Route.middleware(cacheControl('public, max-age=60')).get('/hooks/hk_abc123def456/status', () =>
              view('pages/Show', {}),
            );
          }),
        }),
      ],
    },
    { env: { APP_KEY: generateKey(), NODE_ENV: 'test' }, override: (container: Container) => container.instance(Logger, logger) },
  );
  const app = createHttpKernel(application, {
    renderer: createDocumentRenderer({ template: () => TEMPLATE, ssr: () => render }),
  });
  const nonceOf = (response: Response) => /'nonce-([^']+)'/.exec(response.headers.get('content-security-policy') ?? '')?.[1];

  it("one per response — in the header, on the template's tags and React's streamed scripts alike; the next response gets another", async () => {
    const first = await app.request('/page', { headers: { accept: 'text/html' } });
    const html = await first.text();
    const nonce = nonceOf(first);

    expect(first.headers.get('content-security-policy')).toBe(
      `script-src 'nonce-${nonce}' 'strict-dynamic'; object-src 'none'; base-uri 'self'; img-src 'self' data:`,
    );
    expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(html.replaceAll(nonce!, 'N').replace(/"epoch":"[^"]+"/, '"epoch":"E"')).toBe(
      '<!doctype html><html><head><meta property="csp-nonce" nonce="N"><script type="module" crossorigin src="/assets/index-AbC123.js" nonce="N"></script><script type="application/json" id="marmeon-page">{"component":"pages/Show","props":{},"url":"/page","version":null,"epoch":"E"}</script>\n</head><body><div id="app"><main>pages/Show</main><script nonce="N">$RC("B:0","S:0")</script></div></body></html>',
    );
    expect(html).toContain(`<meta property="csp-nonce" nonce="${nonce}">`);
    expect(html).toContain(`src="/assets/index-AbC123.js" nonce="${nonce}"`);
    expect(html).toContain(`<script nonce="${nonce}">$RC`);
    expect(rendered.at(-1)).toBe(nonce);
    // Every executable script of the document carries it (the page object is data: type="application/json").
    for (const tag of html.match(/<script\b[^>]*>/g)!)
      if (!tag.includes('application/json')) expect(tag).toContain(`nonce="${nonce}"`);
    const second = await app.request('/page', { headers: { accept: 'text/html' } });

    expect(nonceOf(second)).toBeDefined();
    expect(nonceOf(second)).not.toBe(nonce);
  });

  it("the preloads the server adds carry the response's nonce — the very one of the policy", async () => {
    const preloaded = createHttpKernel(application, {
      renderer: createDocumentRenderer({
        template: () => TEMPLATE,
        ssr: () => render,
        preloads: assetPreloads({ 'modules/pages/views/Show.tsx': { file: 'assets/Show-1.js' } }),
      }),
    });
    const response = await preloaded.request('/page', { headers: { accept: 'text/html' } });
    const nonce = nonceOf(response);
    const html = await response.text();

    expect(html).toContain(`<link rel="modulepreload" href="/assets/Show-1.js" crossorigin nonce="${nonce}">`);
    expect(html.replaceAll(nonce!, 'N').replace(/"epoch":"[^"]+"/, '"epoch":"E"')).toBe(
      '<!doctype html><html><head><meta property="csp-nonce" nonce="N"><link rel="modulepreload" href="/assets/Show-1.js" crossorigin nonce="N">\n<script type="module" crossorigin src="/assets/index-AbC123.js" nonce="N"></script><script type="application/json" id="marmeon-page">{"component":"pages/Show","props":{},"url":"/page","version":null,"epoch":"E"}</script>\n</head><body><div id="app"><main>pages/Show</main><script nonce="N">$RC("B:0","S:0")</script></div></body></html>',
    );
    const visit = await preloaded.request('/page', { headers: { [PAGE_HEADER]: PROTOCOL_VERSION, accept: 'text/html' } });

    expect(await visit.json()).toEqual({
      component: 'pages/Show',
      props: {},
      url: '/page',
      version: null,
      epoch: expect.any(String),
    });
  });

  it('a JSON visit or answer neither makes a nonce nor gets the header — nothing in it depends on one', async () => {
    const before = rendered.length;
    const visit = await app.request('/page', {
      headers: { [PAGE_HEADER]: PROTOCOL_VERSION, accept: 'text/html, application/xhtml+xml' },
    });

    expect(visit.headers.get('content-type')).toBe('application/json');
    expect(visit.headers.get('content-security-policy')).toBeNull();
    expect(await visit.json()).toEqual({
      component: 'pages/Show',
      props: {},
      url: '/page',
      version: null,
      epoch: expect.any(String),
    });
    expect(rendered.length).toBe(before); // never rendered — no document, no nonce
    const data = await app.request('/data', { headers: { accept: 'application/json' } });

    expect(data.headers.get('content-security-policy')).toBeNull();
  });

  it('leaves a response with a policy of its own alone; HTML the app writes itself gets the nonce through ctx.nonce()', async () => {
    expect((await app.request('/own')).headers.get('content-security-policy')).toBe('sandbox');
    const handmade = await app.request('/handmade');

    expect(await handmade.text()).toBe(`<script nonce="${nonceOf(handmade)}">ok()</script>`);
  });

  it('warns once when a page with a nonce is cached publicly — a shared cache would hand the nonce to everybody', async () => {
    await app.request('/public', { headers: { accept: 'text/html' } });
    await app.request('/public', { headers: { accept: 'text/html' } });
    expect(warnings.filter((message) => message.includes('cached publicly'))).toEqual([
      expect.stringContaining(
        'The route GET /public is cached publicly (Cache-Control: public, max-age=60) and carries a CSP nonce',
      ),
    ]);
  });

  it("masks a secret in the route's pattern with the app's redaction when it warns about a page in a shared cache", async () => {
    await app.request('/hooks/hk_abc123def456/status', { headers: { accept: 'text/html' } });
    const lines = warnings.filter((message) => message.includes('/hooks/'));

    expect(lines.map((message) => message.split(' is cached')[0])).toEqual(['The route GET /hooks/[redacted]/status']);
  });

  it('without the policy, documents carry no nonce at all — the placeholder attributes are taken out', async () => {
    const plain = await createApplication(
      {
        root: import.meta.dirname,
        discover: false,
        providers: [EncryptionServiceProvider, HttpServiceProvider, ServerServiceProvider],
        modules: [
          defineModule({ name: 'pages', routes: openRoutes((Route) => Route.get('/page', () => view('pages/Show', {}))) }),
        ],
      },
      { env: { APP_KEY: generateKey(), NODE_ENV: 'test' } },
    );
    const kernel = createHttpKernel(plain, { renderer: createDocumentRenderer({ template: () => TEMPLATE, ssr: () => render }) });
    const response = await kernel.request('/page', { headers: { accept: 'text/html' } });
    const html = await response.text();

    expect(response.headers.get('content-security-policy')).toBeNull();
    expect(html.replace(/"epoch":"[^"]+"/, '"epoch":"E"')).toBe(
      '<!doctype html><html><head><meta property="csp-nonce"><script type="module" crossorigin src="/assets/index-AbC123.js"></script><script type="application/json" id="marmeon-page">{"component":"pages/Show","props":{},"url":"/page","version":null,"epoch":"E"}</script>\n</head><body><div id="app"><main>pages/Show</main><script>$RC("B:0","S:0")</script></div></body></html>',
    );
    expect(html).toContain('<meta property="csp-nonce">');
    expect(rendered.at(-1)).toBeUndefined();
    const bare = createHttpKernel(plain, {
      renderer: createDocumentRenderer({
        template: () => TEMPLATE,
        ssr: () => render,
        preloads: assetPreloads({ 'modules/pages/views/Show.tsx': { file: 'assets/Show-1.js' } }),
      }),
    });
    const preloaded = await (await bare.request('/page', { headers: { accept: 'text/html' } })).text();

    expect(preloaded).toContain('<link rel="modulepreload" href="/assets/Show-1.js" crossorigin>');
    expect(preloaded.replace(/"epoch":"[^"]+"/, '"epoch":"E"')).toBe(
      '<!doctype html><html><head><meta property="csp-nonce"><link rel="modulepreload" href="/assets/Show-1.js" crossorigin>\n<script type="module" crossorigin src="/assets/index-AbC123.js"></script><script type="application/json" id="marmeon-page">{"component":"pages/Show","props":{},"url":"/page","version":null,"epoch":"E"}</script>\n</head><body><div id="app"><main>pages/Show</main><script>$RC("B:0","S:0")</script></div></body></html>',
    );
    expect(withNonce('<p>no placeholder</p>', 'abc')).toBe('<p>no placeholder</p>');
  });
});

describe('startServer and HOST', () => {
  it('listens on HOST only — 127.0.0.1 answers, the start line names it', async () => {
    const root = tempDir('marmeon-host-');

    mkdirSync(join(root, 'dist/client'), { recursive: true });
    mkdirSync(join(root, 'dist/server'), { recursive: true });
    writeFileSync(join(root, 'dist/client/index.html'), '<html><head><!--app-head--></head><body><!--app-html--></body></html>');
    writeFileSync(join(root, 'dist/server/ssr.js'), 'export const render = async () => ({ html: "" });');
    const lines: string[] = [];
    const logger: Logger = {
      debug() {},
      info: (message: string) => void lines.push(message),
      warn() {},
      error() {},
      child: () => logger,
    };
    const app = await createApplication(
      {
        root,
        discover: false,
        providers: [EncryptionServiceProvider, HttpServiceProvider, ServerServiceProvider],
      },
      {
        env: { APP_KEY: generateKey(), HOST: '127.0.0.1', NODE_ENV: 'test' },
        override: (container: Container) => container.instance(Logger, logger),
      },
    );
    const running = await startServer({ app, port: 0, mode: 'production' });

    try {
      const address = running.server.address() as AddressInfo;

      expect(address.address).toBe('127.0.0.1');
      expect((await fetch(`http://127.0.0.1:${address.port}/up`)).status).toBe(200);
      expect(lines.find((line) => line.startsWith('Marmeon in'))).toContain(`on http://localhost:${address.port}`);
    } finally {
      await running.close();
      await app.shutdown();
    }
  });
});

describe('browser reports in production', () => {
  it('start no HMR channel: the production server has no WebSocket upgrade, and a page cannot reach browser.log', async () => {
    const root = tempDir('marmeon-browser-log-');

    mkdirSync(join(root, 'dist/client'), { recursive: true });
    mkdirSync(join(root, 'dist/server'), { recursive: true });
    writeFileSync(join(root, 'dist/client/index.html'), '<html><head><!--app-head--></head><body><!--app-html--></body></html>');
    writeFileSync(join(root, 'dist/server/ssr.js'), 'export const render = async () => ({ html: "" });');
    const app = await createApplication(
      { root, discover: false, providers: [EncryptionServiceProvider, HttpServiceProvider, ServerServiceProvider] },
      { env: { APP_KEY: generateKey(), HOST: '127.0.0.1', NODE_ENV: 'test', LOG_LEVEL: 'silent' } },
    );
    const seen: BrowserLogMessage[] = [];
    const off = channels.subscribe(app, 'browser.log', (message) => void seen.push(message));
    const running = await startServer({ app, port: 0, mode: 'production' });
    let socket: WebSocket | undefined;

    try {
      expect(running.server.listenerCount('upgrade')).toBe(0);
      socket = new WebSocket(`ws://127.0.0.1:${running.port}/`, 'vite-hmr');
      const opening = socket;
      const opened = await new Promise<boolean>((resolve) => {
        opening.onopen = () => resolve(true);
        opening.onerror = () => resolve(false);
        opening.onclose = () => resolve(false);
      });

      expect(opened).toBe(false);
      expect(seen).toEqual([]);
    } finally {
      socket?.close();
      off();
      await running.close();
      await app.shutdown();
    }
  });
});

describe('keep-alive behind a proxy', () => {
  /** The `Keep-Alive` header of an answer — what Node tells the client (the proxy) about idle connections. */
  const keepAliveOf = (port: number) =>
    new Promise<string | undefined>((resolve, reject) => {
      get({ host: '127.0.0.1', port, path: '/up', agent: false, headers: { connection: 'keep-alive' } }, (response) => {
        response.resume();
        resolve(response.headers['keep-alive'] as string | undefined);
      }).once('error', reject);
    });

  it('keeps idle connections 65 s (longer than nginx keeps its own to the app, 60 s) — SERVER_KEEP_ALIVE_TIMEOUT_SECONDS sets it; headers may take a second more', async () => {
    const root = tempDir('marmeon-keepalive-');

    mkdirSync(join(root, 'dist/client'), { recursive: true });
    mkdirSync(join(root, 'dist/server'), { recursive: true });
    writeFileSync(join(root, 'dist/client/index.html'), '<html><head><!--app-head--></head><body><!--app-html--></body></html>');
    writeFileSync(join(root, 'dist/server/ssr.js'), 'export const render = async () => ({ html: "" });');
    for (const [env, seconds] of [
      [{}, 65],
      [{ SERVER_KEEP_ALIVE_TIMEOUT_SECONDS: '620' }, 620],
    ] as const) {
      const app = await createApplication(
        { root, discover: false, providers: [EncryptionServiceProvider, HttpServiceProvider, ServerServiceProvider] },
        { env: { APP_KEY: generateKey(), HOST: '127.0.0.1', NODE_ENV: 'test', LOG_LEVEL: 'silent', ...env } },
      );
      const running = await startServer({ app, port: 0, mode: 'production' });

      try {
        expect([running.server.keepAliveTimeout, running.server.headersTimeout, running.server.requestTimeout]).toEqual([
          seconds * 1000,
          seconds === 65 ? 66_000 : 300_000,
          300_000,
        ]);
        expect(await keepAliveOf(running.port)).toBe(`timeout=${seconds}`);
      } finally {
        await running.close();
        await app.shutdown();
      }
    }

    await expect(
      createApplication(
        { root: import.meta.dirname, discover: false, providers: [ServerServiceProvider] },
        { env: { SERVER_KEEP_ALIVE_TIMEOUT_SECONDS: '0' } },
      ),
    ).rejects.toThrow('server: SERVER_KEEP_ALIVE_TIMEOUT_SECONDS — Expected at least 1 second');
  });
});
