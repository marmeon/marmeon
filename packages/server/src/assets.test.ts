import { createApplication, defineModule } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import type { RouteDefinitions } from '@marmeon/router';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { beforeAll, describe, expect, it } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { ASSET_CACHE_CONTROL } from './assets.ts';
import { createHttpKernel } from './kernel.ts';
import { ServerServiceProvider } from './provider.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

const script = `export const greeting = ${JSON.stringify('hello '.repeat(200))};\n`;

/** A page of the app: one person's answer, so it sets a cookie and asks to stay private. */
const page = () =>
  new Response('page', { headers: { 'content-type': 'text/html', 'set-cookie': 'sid=1; Path=/', 'cache-control': 'private' } });

const wildcard = openRoutes((Route) => void Route.get('/:a/:b', page));
const withFallback = openRoutes((Route) => void Route.fallback(() => 'fallback'));
const routeAndFallback = openRoutes((Route) => {
  Route.get('/:a/:b', page);
  Route.fallback(() => 'fallback');
});
const otherMethods = openRoutes((Route) => {
  Route.post('/:a/:b', page);
  Route.put('/:a/:b', page);
  Route.delete('/:a/:b', page);
});

describe('serveAssets — only a file of the build gets the year-long cache', () => {
  let clientDir: string;

  beforeAll(() => {
    clientDir = tempDir('marmeon-assets-cache-');
    mkdirSync(join(clientDir, 'assets'));
    writeFileSync(join(clientDir, 'assets/app.js'), script);
    writeFileSync(join(clientDir, 'assets/app.js.br'), brotliCompressSync(script));
    writeFileSync(join(clientDir, 'assets/app.js.gz'), gzipSync(script));
    writeFileSync(join(clientDir, 'assets/logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  async function boot(routes: RouteDefinitions) {
    const application = await createApplication(
      {
        root: import.meta.dirname,
        discover: false,
        providers: [EncryptionServiceProvider, HttpServiceProvider, ServerServiceProvider],
        modules: [defineModule({ name: 'pages', routes })],
      },
      { env: { APP_KEY: generateKey(), APP_URL: 'https://app.example', LOG_LEVEL: 'silent' } },
    );

    return createHttpKernel(application, { clientDir });
  }

  describe.each([['a route'], ['a route and a fallback']] as const)('with %s', (label) => {
    const routes = label === 'a route' ? wildcard : routeAndFallback;

    it.each(['GET', 'HEAD'])('keeps a page of the app under /assets/ private on %s', async (method) => {
      const kernel = await boot(routes);
      const response = await kernel.request('/assets/nope', { method });

      expect(response.status).toBe(200);
      expect(response.headers.get('set-cookie')).toContain('sid=1');
      expect(response.headers.get('cache-control')).toBe('private');
      expect(response.headers.get('cache-control')).not.toContain('immutable');
      expect(response.headers.get('vary')).toBeNull();
    });

    it('still gives the files of the build the year, with Vary for what is compressible', async () => {
      const kernel = await boot(routes);
      const js = await kernel.request('/assets/app.js');

      expect(js.headers.get('cache-control')).toBe(ASSET_CACHE_CONTROL);
      expect(js.headers.get('vary')).toMatch(/accept-encoding/i);
      expect(js.headers.get('set-cookie')).toBeNull();
      expect((await kernel.request('/assets/logo.png')).headers.get('cache-control')).toBe(ASSET_CACHE_CONTROL);
    });
  });

  it('gives the year to the .br variant, a HEAD request and a range of a file of the build', async () => {
    const kernel = await boot(wildcard);
    const br = await kernel.request('/assets/app.js', { headers: { 'accept-encoding': 'br' } });

    expect(br.headers.get('content-encoding')).toBe('br');
    expect(br.headers.get('cache-control')).toBe(ASSET_CACHE_CONTROL);
    expect(br.headers.get('vary')).toMatch(/accept-encoding/i);

    const head = await kernel.request('/assets/app.js', { method: 'HEAD' });

    expect(head.status).toBe(200);
    expect(head.headers.get('cache-control')).toBe(ASSET_CACHE_CONTROL);
    expect(head.headers.get('vary')).toMatch(/accept-encoding/i);

    const range = await kernel.request('/assets/logo.png', { headers: { range: 'bytes=0-1' } });

    expect(range.status).toBe(206);
    expect(range.headers.get('cache-control')).toBe(ASSET_CACHE_CONTROL);
  });

  it('does not give the year to a 206 of the app under /assets/', async () => {
    const partial = openRoutes(
      (Route) =>
        void Route.get(
          '/:a/:b',
          () =>
            new Response('part', {
              status: 206,
              headers: { 'content-type': 'text/plain', 'set-cookie': 'sid=1', 'cache-control': 'private' },
            }),
        ),
    );
    const kernel = await boot(partial);
    const response = await kernel.request('/assets/nope');

    expect(response.status).toBe(206);
    expect(response.headers.get('cache-control')).toBe('private');
    expect(response.headers.get('vary')).toBeNull();
  });

  it('gives the year to the .gz variant', async () => {
    const kernel = await boot(wildcard);
    const gz = await kernel.request('/assets/app.js', { headers: { 'accept-encoding': 'gzip' } });

    expect(gz.headers.get('content-encoding')).toBe('gzip');
    expect(gz.headers.get('cache-control')).toBe(ASSET_CACHE_CONTROL);
  });

  it("answers an unsatisfiable range with the file server's 416, not the year", async () => {
    const kernel = await boot(wildcard);
    const response = await kernel.request('/assets/logo.png', { headers: { range: 'bytes=999999-' } });

    expect(response.status).toBe(416);
    expect(response.headers.get('cache-control')).toBeNull();
  });

  it.each(['POST', 'PUT', 'DELETE'])('keeps the %s answer of the app under /assets/ private', async (method) => {
    const kernel = await boot(otherMethods);
    const response = await kernel.request('/assets/nope', { method });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private');
    expect(response.headers.get('vary')).toBeNull();
  });

  it("sends no cache-control with the kernel's 404 of a missing file when only a fallback exists", async () => {
    const kernel = await boot(withFallback);
    const response = await kernel.request('/assets/missing.js');

    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBeNull();
  });

  it('decides per dispatch: the same Request, its file gone, is answered by the app with its own headers', async () => {
    const kernel = await boot(wildcard);

    writeFileSync(join(clientDir, 'assets/gone.js'), script);
    const request = new Request('http://localhost/assets/gone.js');

    expect((await kernel.fetch(request)).headers.get('cache-control')).toBe(ASSET_CACHE_CONTROL);
    rmSync(join(clientDir, 'assets/gone.js'));
    const second = await kernel.fetch(request);

    expect(second.status).toBe(200);
    expect(second.headers.get('cache-control')).toBe('private');
    expect(second.headers.get('vary')).toBeNull();
    expect(second.headers.get('set-cookie')).toContain('sid=1');
  });
});
