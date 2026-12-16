import { createApplication, defineModule } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import type { RouteDefinitions } from '@marmeon/router';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { brotliCompressSync, gzipSync, zstdCompressSync } from 'node:zlib';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { ASSET_CACHE_CONTROL, serveAssets } from './assets.ts';
import { MIME_TYPES, mimeTypeOf } from './mime.ts';
import { createHttpKernel } from './kernel.ts';
import { ServerServiceProvider } from './provider.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

// What the handler opened. Holding a handle does not hold the body that reads it.
const opened = vi.hoisted(() => [] as FileHandle[]);

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();

  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);

      opened.push(handle);

      return handle;
    },
  };
});

/** Every extension the handler knows and its content type, written out: a new extension needs a new line. */
const CONTENT_TYPES: readonly (readonly [extension: string, type: string])[] = [
  ['aac', 'audio/aac'],
  ['avi', 'video/x-msvideo'],
  ['avif', 'image/avif'],
  ['av1', 'video/av1'],
  ['bin', 'application/octet-stream'],
  ['bmp', 'image/bmp'],
  ['css', 'text/css; charset=utf-8'],
  ['csv', 'text/csv; charset=utf-8'],
  ['eot', 'application/vnd.ms-fontobject'],
  ['epub', 'application/epub+zip'],
  ['gif', 'image/gif'],
  ['gz', 'application/gzip'],
  ['htm', 'text/html; charset=utf-8'],
  ['html', 'text/html; charset=utf-8'],
  ['ico', 'image/x-icon'],
  ['ics', 'text/calendar; charset=utf-8'],
  ['jpeg', 'image/jpeg'],
  ['jpg', 'image/jpeg'],
  ['js', 'text/javascript; charset=utf-8'],
  ['json', 'application/json'],
  ['jsonld', 'application/ld+json'],
  ['map', 'application/json'],
  ['mid', 'audio/x-midi'],
  ['midi', 'audio/x-midi'],
  ['mjs', 'text/javascript; charset=utf-8'],
  ['mp3', 'audio/mpeg'],
  ['mp4', 'video/mp4'],
  ['mpeg', 'video/mpeg'],
  ['oga', 'audio/ogg'],
  ['ogv', 'video/ogg'],
  ['ogx', 'application/ogg'],
  ['opus', 'audio/opus'],
  ['otf', 'font/otf'],
  ['pdf', 'application/pdf'],
  ['png', 'image/png'],
  ['rtf', 'application/rtf'],
  ['svg', 'image/svg+xml; charset=utf-8'],
  ['tif', 'image/tiff'],
  ['tiff', 'image/tiff'],
  ['ts', 'video/mp2t'],
  ['ttf', 'font/ttf'],
  ['txt', 'text/plain; charset=utf-8'],
  ['wasm', 'application/wasm'],
  ['webm', 'video/webm'],
  ['weba', 'audio/webm'],
  ['webmanifest', 'application/manifest+json'],
  ['webp', 'image/webp'],
  ['woff', 'font/woff'],
  ['woff2', 'font/woff2'],
  ['xhtml', 'application/xhtml+xml; charset=utf-8'],
  ['xml', 'application/xml; charset=utf-8'],
  ['zip', 'application/zip'],
  ['3gp', 'video/3gpp'],
  ['3g2', 'video/3gpp2'],
  ['gltf', 'model/gltf+json'],
  ['glb', 'model/gltf-binary'],
];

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
    writeFileSync(join(clientDir, 'package.json'), '{"secret":true}');
    writeFileSync(join(clientDir, 'assets/100%.txt'), 'percent');
    writeFileSync(join(clientDir, 'assets/100%25.txt'), 'literal percent twenty-five');
    writeFileSync(join(clientDir, 'assets/a.txt'), 'decoded once');
    symlinkSync(join(clientDir, 'package.json'), join(clientDir, 'assets/link.json'));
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

  it("answers an unsatisfiable range with the handler's 416, not the year", async () => {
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

  it.each(['/assets/link.json', '/assets/100%25.txt'])(
    'leaves %s to the app: its own private answer, never the file',
    async (path) => {
      const kernel = await boot(wildcard);
      const response = await kernel.request(path);

      expect(response.status).toBe(200);
      expect(await response.text()).toBe('page');
      expect(response.headers.get('cache-control')).toBe('private');
      expect(response.headers.get('set-cookie')).toContain('sid=1');
    },
  );

  it('answers 404 to /assets/..%2fpackage.json: a value with a dot segment never reaches the app, and the file is never served', async () => {
    const kernel = await boot(wildcard);
    const response = await kernel.request('/assets/..%2fpackage.json');

    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBeNull();
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it('serves a name the router decoded once: /assets/%61.txt is a.txt', async () => {
    const kernel = await boot(wildcard);
    const response = await kernel.request('/assets/%61.txt');

    expect(await response.text()).toBe('decoded once');
    expect(response.headers.get('cache-control')).toBe(ASSET_CACHE_CONTROL);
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

describe('serveAssets — the handler itself', () => {
  let clientDir: string;
  let handle: (request: Request, path: string) => Promise<Response | undefined>;
  const text = 'hello assets';
  const binary = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);

  beforeAll(() => {
    clientDir = tempDir('marmeon-assets-handler-');
    mkdirSync(join(clientDir, 'assets/.vite'), { recursive: true });
    mkdirSync(join(clientDir, 'assets/dir'));
    writeFileSync(join(clientDir, 'package.json'), '{"secret":true}');
    writeFileSync(join(clientDir, 'secret.txt'), 'outside the assets');
    writeFileSync(join(clientDir, 'assets/.vite/manifest.json'), '{}');
    writeFileSync(join(clientDir, 'assets/dir/index.html'), '<p>index</p>');
    writeFileSync(join(clientDir, 'assets/app.js'), script);
    writeFileSync(join(clientDir, 'assets/app.js.br'), brotliCompressSync(script));
    writeFileSync(join(clientDir, 'assets/app.js.gz'), gzipSync(script));
    writeFileSync(join(clientDir, 'assets/app.js.zst'), zstdCompressSync(script));
    writeFileSync(join(clientDir, 'assets/100%.txt'), 'percent');
    writeFileSync(join(clientDir, 'assets/big.bin'), Buffer.alloc(200 * 1024, 7));
    if (process.platform !== 'win32') execFileSync('mkfifo', [join(clientDir, 'assets/pipe.txt')]);
    writeFileSync(join(clientDir, 'assets/closed.txt'), 'closed');
    chmodSync(join(clientDir, 'assets/closed.txt'), 0o000);
    writeFileSync(join(clientDir, 'assets/plain.css'), 'a{}');
    writeFileSync(join(clientDir, 'assets/icon.svg'), '<svg/>');
    writeFileSync(join(clientDir, 'assets/mod.wasm'), binary);
    writeFileSync(join(clientDir, 'assets/font.woff2'), binary);
    writeFileSync(join(clientDir, 'assets/clip.mp4'), binary);
    writeFileSync(join(clientDir, 'assets/blob.zzz'), text);
    writeFileSync(join(clientDir, 'assets/range.bin'), binary);
    writeFileSync(join(clientDir, 'assets/empty.txt'), '');
    for (const name of ['font.otf', 'noext']) {
      writeFileSync(join(clientDir, 'assets', name), binary);
      writeFileSync(join(clientDir, 'assets', `${name}.gz`), gzipSync(text));
    }

    symlinkSync(join(clientDir, 'secret.txt'), join(clientDir, 'assets/link.txt'));
    symlinkSync(join(clientDir, 'secret.txt'), join(clientDir, 'assets/linked.css.br'));
    writeFileSync(join(clientDir, 'assets/linked.css'), 'a{}');
    symlinkSync(join(clientDir, 'package.json'), join(clientDir, 'assets/linked-dir'));
    handle = serveAssets(clientDir);
  });

  const get = (path: string, init?: RequestInit) => handle(new Request(`http://localhost${path}`, init), path);

  it.each([
    ['/assets/app.js', 'text/javascript; charset=utf-8'],
    ['/assets/plain.css', 'text/css; charset=utf-8'],
    ['/assets/icon.svg', 'image/svg+xml; charset=utf-8'],
    ['/assets/mod.wasm', 'application/wasm'],
    ['/assets/font.woff2', 'font/woff2'],
    ['/assets/clip.mp4', 'video/mp4'],
    ['/assets/blob.zzz', 'application/octet-stream'],
  ])('sends %s as %s with the year-long cache and its length', async (path, type) => {
    const response = (await get(path))!;
    const size = String(Buffer.byteLength(await response.clone().arrayBuffer().then(Buffer.from)));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(type);
    expect(response.headers.get('cache-control')).toBe(ASSET_CACHE_CONTROL);
    expect(response.headers.get('content-length')).toBe(size);
    expect(response.headers.get('last-modified')).toMatch(/GMT$/);
    expect(response.headers.get('content-encoding')).toBeNull();
  });

  it('sends the bytes of the file, and says Vary only for what is compressible', async () => {
    expect(await (await get('/assets/app.js'))!.text()).toBe(script);
    expect((await get('/assets/app.js'))!.headers.get('vary')).toBe('Accept-Encoding');
    expect((await get('/assets/plain.css'))!.headers.get('vary')).toBe('Accept-Encoding');
    expect((await get('/assets/mod.wasm'))!.headers.get('vary')).toBe('Accept-Encoding');
    expect((await get('/assets/font.woff2'))!.headers.get('vary')).toBeNull();
    expect((await get('/assets/clip.mp4'))!.headers.get('vary')).toBeNull();
  });

  it('chooses .br before .gz by Accept-Encoding, and the plain file when the build wrote none', async () => {
    const both = (await get('/assets/app.js', { headers: { 'accept-encoding': 'gzip, br' } }))!;

    expect(both.headers.get('content-encoding')).toBe('br');
    expect(both.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(both.headers.get('vary')).toBe('Accept-Encoding');
    expect(Buffer.from(await both.arrayBuffer())).toEqual(brotliCompressSync(script));

    const gz = (await get('/assets/app.js', { headers: { 'accept-encoding': 'gzip' } }))!;

    expect(gz.headers.get('content-encoding')).toBe('gzip');
    expect(Buffer.from(await gz.arrayBuffer())).toEqual(gzipSync(script));

    // a token that only contains a name is not that name
    const near = (await get('/assets/app.js', { headers: { 'accept-encoding': 'xbr;q=1, gzipped' } }))!;

    expect(near.headers.get('content-encoding')).toBeNull();
    expect(await near.text()).toBe(script);
    expect(
      (await get('/assets/plain.css', { headers: { 'accept-encoding': 'br, gzip' } }))!.headers.get('content-encoding'),
    ).toBeNull();
    expect((await get('/assets/clip.mp4', { headers: { 'accept-encoding': 'br' } }))!.headers.get('content-encoding')).toBeNull();
  });

  it('answers HEAD with the length and no body', async () => {
    const response = (await get('/assets/blob.zzz', { method: 'HEAD' }))!;

    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe(String(text.length));
    expect(response.headers.get('cache-control')).toBe(ASSET_CACHE_CONTROL);
    expect(response.body).toBeNull();
  });

  it('answers a range with 206, an open end up to the last byte, and an unreadable header as the whole file', async () => {
    const part = (await get('/assets/range.bin', { headers: { range: 'bytes=2-4' } }))!;

    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 2-4/10');
    expect(part.headers.get('content-length')).toBe('3');
    expect(part.headers.get('accept-ranges')).toBe('bytes');
    expect(part.headers.get('cache-control')).toBe(ASSET_CACHE_CONTROL);
    expect(Buffer.from(await part.arrayBuffer())).toEqual(binary.subarray(2, 5));

    const open = (await get('/assets/range.bin', { headers: { range: 'bytes=7-' } }))!;

    expect(open.headers.get('content-range')).toBe('bytes 7-9/10');
    expect((await get('/assets/range.bin', { headers: { range: 'bytes=-3' } }))!.headers.get('content-range')).toBe(
      'bytes 7-9/10',
    );

    const unreadable = (await get('/assets/range.bin', { headers: { range: 'lines=1,2' } }))!;

    expect(unreadable.status).toBe(206);
    expect(unreadable.headers.get('content-range')).toBe('bytes 0-9/10');
  });

  it('answers an unsatisfiable range with 416, Content-Range */size and no year', async () => {
    const response = (await get('/assets/range.bin', { headers: { range: 'bytes=10-' } }))!;

    expect(response.status).toBe(416);
    expect(response.headers.get('content-range')).toBe('bytes */10');
    expect(response.headers.get('cache-control')).toBeNull();
    expect(response.body).toBeNull();
  });

  it('serves index.html of a directory', async () => {
    const response = (await get('/assets/dir'))!;

    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await response.text()).toBe('<p>index</p>');
  });

  it.each(['POST', 'PUT', 'DELETE', 'PATCH'])('passes %s on', async (method) => {
    expect(await get('/assets/app.js', { method })).toBeUndefined();
  });

  it('passes on a file that does not exist', async () => {
    expect(await get('/assets/missing.js')).toBeUndefined();
  });

  it.each([
    '/assets/..%2F..%2Fpackage.json',
    '/assets/../x',
    '/assets/a\\b',
    '/assets/100%.txt',
    '/assets/100%25.txt',
    '/assets/a//b',
    '/assets/../package.json',
    '/assets/./app.js',
    '/assets/dir/../../package.json',
    '/assets/..\\package.json',
    '/package.json',
    '/assetsx/app.js',
  ])('never serves %s', async (path) => {
    expect(await get(path)).toBeUndefined();
  });

  it('serves a file of .vite only by its own name, never by way of ..', async () => {
    expect(await get('/assets/dir/../.vite/manifest.json')).toBeUndefined();
    expect((await get('/assets/.vite/manifest.json'))!.status).toBe(200);
  });

  it('never serves a link in assets/ that leads out of the folder', async () => {
    expect(await get('/assets/link.txt')).toBeUndefined();
    expect(await get('/assets/linked-dir')).toBeUndefined();
  });

  it('never sends a .br that is a link out of the folder', async () => {
    const response = (await get('/assets/linked.css', { headers: { 'accept-encoding': 'br' } }))!;

    expect(response.headers.get('content-encoding')).toBeNull();
    expect(await response.text()).toBe('a{}');
  });
  it('prefers .br over .zst over .gz, whatever the order of the tokens', async () => {
    const encodingOf = async (accept: string) =>
      (await get('/assets/app.js', { headers: { 'accept-encoding': accept } }))!.headers.get('content-encoding');

    expect(await encodingOf('br, zstd')).toBe('br');
    expect(await encodingOf('zstd, br')).toBe('br');
    expect(await encodingOf('zstd, gzip')).toBe('zstd');
    expect(await encodingOf('gzip, zstd')).toBe('zstd');
    expect(await encodingOf('gzip;q=1')).toBeNull();
  });

  it.each<[string, number, string | null]>([
    ['bytes=-0', 416, 'bytes */10'],
    ['bytes=7-3', 416, 'bytes */10'],
    ['bytes=999-', 416, 'bytes */10'],
    ['bytes=0-9999', 206, 'bytes 0-9/10'],
    ['5-9', 206, 'bytes 5-9/10'],
    ['bytes=-', 206, 'bytes 0-9/10'],
    ['bytes=0-1,3-4', 206, 'bytes 0-9/10'],
    ['nonsense', 206, 'bytes 0-9/10'],
  ])('answers the range %j with %i and Content-Range %j', async (range, status, contentRange) => {
    const response = (await get('/assets/range.bin', { headers: { range } }))!;

    expect(response.status).toBe(status);
    expect(response.headers.get('content-range')).toBe(contentRange);
    expect(response.headers.get('cache-control')).toBe(status === 206 ? ASSET_CACHE_CONTROL : null);
  });

  it('answers a range of a HEAD request with the whole length and no range', async () => {
    const response = (await get('/assets/range.bin', { method: 'HEAD', headers: { range: 'bytes=0-4' } }))!;

    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe('10');
    expect(response.headers.get('content-range')).toBeNull();
    expect(response.body).toBeNull();
  });

  it('serves an empty file whole and refuses every range of it with 416 */0', async () => {
    const whole = (await get('/assets/empty.txt'))!;

    expect(whole.status).toBe(200);
    expect(whole.headers.get('content-length')).toBe('0');

    const ranged = (await get('/assets/empty.txt', { headers: { range: 'bytes=0-' } }))!;

    expect(ranged.status).toBe(416);
    expect(ranged.headers.get('content-range')).toBe('bytes */0');
  });

  it('answers a range of a chosen variant by the size of the variant', async () => {
    const response = (await get('/assets/app.js', { headers: { 'accept-encoding': 'br', range: 'bytes=0-9' } }))!;
    const size = brotliCompressSync(script).length;

    expect(response.status).toBe(206);
    expect(response.headers.get('content-encoding')).toBe('br');
    expect(response.headers.get('content-range')).toBe(`bytes 0-9/${size}`);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(brotliCompressSync(script).subarray(0, 10));
  });

  it('answers HEAD for a chosen variant with the length of the variant and no body', async () => {
    const response = (await get('/assets/app.js', { method: 'HEAD', headers: { 'accept-encoding': 'br' } }))!;

    expect(response.headers.get('content-encoding')).toBe('br');
    expect(response.headers.get('content-length')).toBe(String(brotliCompressSync(script).length));
    expect(response.body).toBeNull();
  });

  it.each(['/assets/font.otf', '/assets/noext'])('sends the .gz variant of %s, whatever its type', async (path) => {
    const response = (await get(path, { headers: { 'accept-encoding': 'gzip' } }))!;

    expect(response.headers.get('content-encoding')).toBe('gzip');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(gzipSync(text));
  });

  it('sends no variant for a token with q=0 or one that only contains a name', async () => {
    const response = (await get('/assets/app.js', { headers: { 'accept-encoding': 'brotli, xgzip, br;q=0' } }))!;

    expect(response.headers.get('content-encoding')).toBeNull();
    expect(await response.text()).toBe(script);
  });

  it('knows exactly the extensions of the list', () => {
    expect(Object.keys(MIME_TYPES).sort()).toEqual(CONTENT_TYPES.map(([extension]) => extension).sort());
  });

  it.each(CONTENT_TYPES)('sends .%s as %s', (extension, type) => {
    expect(mimeTypeOf(`file.${extension}`)).toBe(type);
    expect(MIME_TYPES[extension]).toBe(type);
  });

  it('serves index.html for GET of a directory with or without the slash', async () => {
    for (const path of ['/assets/dir', '/assets/dir/']) {
      const response = (await get(path))!;

      expect(response.status, path).toBe(200);
      expect(response.headers.get('content-length'), path).toBe(String('<p>index</p>'.length));
      expect(await response.text(), path).toBe('<p>index</p>');
    }
  });

  it('answers HEAD of a directory with the length of its index.html and no body', async () => {
    const response = (await get('/assets/dir', { method: 'HEAD' }))!;

    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe(String('<p>index</p>'.length));
    expect(response.body).toBeNull();
  });

  it.skipIf(process.getuid?.() === 0)('passes on a file that cannot be opened', async () => {
    expect(await get('/assets/closed.txt')).toBeUndefined();
  });
  it.skipIf(process.platform === 'win32')(
    'passes on a FIFO without waiting for a writer',
    async () => {
      expect(await get('/assets/pipe.txt')).toBeUndefined();
    },
    2000,
  );

  it('closes the file of a response that was dropped unread', async () => {
    opened.length = 0;
    await (async () => void (await get('/assets/big.bin'))!.status)();
    expect(opened).toHaveLength(1);
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc') as () => void;

    await vi.waitFor(() => {
      collect();
      expect(opened.map((handle) => handle.fd)).toEqual([-1]);
    });
  });

  it('closes the file when its body is read to the end and when it is cancelled', async () => {
    opened.length = 0;
    const whole = (await get('/assets/big.bin'))!;

    expect(Buffer.from(await whole.arrayBuffer())).toEqual(Buffer.alloc(200 * 1024, 7));
    await (await get('/assets/big.bin'))!.body!.cancel();
    expect(opened.map((handle) => handle.fd)).toEqual([-1, -1]);
  });
  it('has closed every file right after a HEAD, a 416 and a chosen variant', async () => {
    opened.length = 0;
    await get('/assets/big.bin', { method: 'HEAD' });
    await get('/assets/range.bin', { headers: { range: 'bytes=10-' } });
    await (await get('/assets/app.js', { headers: { 'accept-encoding': 'br' } }))!.arrayBuffer();
    expect(opened).toHaveLength(4);
    expect(opened.map((handle) => handle.fd)).toEqual(opened.map(() => -1));
  });
});
