import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { mimes } from 'hono/utils/mime';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { beforeAll, describe, expect, it } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { ASSET_CACHE_CONTROL, serveAssets } from './assets.ts';
import { MIME_TYPES } from './mime.ts';

/** The handler against Hono's `serveStatic`: the same request gives the same status, headers and body. */
describe('serveAssets — the same answers as the file server', () => {
  let clientDir: string;
  let own: (request: Request, path: string) => Promise<Response | undefined>;
  let reference: Hono;
  /** The path the kernel hands the handler: the one the file server reads. */
  let seen = '';
  const body = 'x'.repeat(500);
  const bytes = Buffer.from(Array.from({ length: 64 }, (_, index) => index));

  beforeAll(() => {
    clientDir = tempDir('marmeon-assets-parity-');
    mkdirSync(join(clientDir, 'assets/dir'), { recursive: true });
    mkdirSync(join(clientDir, 'assets/.vite'));
    writeFileSync(join(clientDir, 'package.json'), '{}');
    writeFileSync(join(clientDir, 'assets/dir/index.html'), '<p>i</p>');
    writeFileSync(join(clientDir, 'assets/.vite/manifest.json'), '{}');
    for (const [name, content] of [
      ['app.js', body],
      ['app.css', body],
      ['icon.svg', body],
      ['mod.wasm', bytes],
      ['font.woff2', bytes],
      ['font.otf', bytes],
      ['clip.mp4', bytes],
      ['blob.zzz', bytes],
      ['noext', bytes],
      ['data.json', body],
    ] as const) {
      writeFileSync(join(clientDir, 'assets', name), content);
    }

    for (const name of ['app.js', 'app.css', 'font.otf', 'noext']) {
      writeFileSync(join(clientDir, 'assets', `${name}.br`), brotliCompressSync(body));
      writeFileSync(join(clientDir, 'assets', `${name}.gz`), gzipSync(body));
    }

    writeFileSync(join(clientDir, 'assets/app.css.zst'), 'zstd bytes');
    writeFileSync(join(clientDir, 'assets/empty.txt'), '');
    symlinkSync(join(clientDir, 'package.json'), join(clientDir, 'assets/link.json'));
    own = serveAssets(clientDir);
    reference = new Hono();
    reference.use('/assets/*', async (c, next) => {
      seen = c.req.path;
      await next();
    });
    reference.use('/assets/*', serveStatic({ root: clientDir, precompressed: true }));
  });

  type Case = readonly [string, RequestInit?];

  const cases: Case[] = [
    ['/assets/app.js'],
    ['/assets/app.css'],
    ['/assets/icon.svg'],
    ['/assets/mod.wasm'],
    ['/assets/font.woff2'],
    ['/assets/font.otf'],
    ['/assets/clip.mp4'],
    ['/assets/blob.zzz'],
    ['/assets/noext'],
    ['/assets/data.json'],
    ['/assets/dir'],
    ['/assets/dir/'],
    ['/assets/empty.txt'],
    ['/assets/missing.js'],
    ['/assets/app.js', { method: 'HEAD' }],
    ['/assets/dir', { method: 'HEAD' }],
    ['/assets/app.js', { method: 'POST' }],
    ['/assets/app.js', { headers: { 'accept-encoding': 'br' } }],
    ['/assets/app.js', { headers: { 'accept-encoding': 'gzip' } }],
    ['/assets/app.js', { headers: { 'accept-encoding': 'gzip, deflate, br' } }],
    ['/assets/app.js', { headers: { 'accept-encoding': 'zstd, gzip' } }],
    ['/assets/app.css', { headers: { 'accept-encoding': 'zstd, gzip' } }],
    ['/assets/app.js', { headers: { 'accept-encoding': 'brotli, xgzip, br;q=0' } }],
    ['/assets/app.js', { method: 'HEAD', headers: { 'accept-encoding': 'br' } }],
    ['/assets/app.js', { headers: { 'accept-encoding': 'br', range: 'bytes=0-9' } }],
    ['/assets/font.otf', { headers: { 'accept-encoding': 'gzip' } }],
    ['/assets/noext', { headers: { 'accept-encoding': 'gzip' } }],
    ['/assets/clip.mp4', { headers: { 'accept-encoding': 'br' } }],
    ['/assets/clip.mp4', { headers: { range: 'bytes=0-9' } }],
    ['/assets/clip.mp4', { headers: { range: 'bytes=60-' } }],
    ['/assets/clip.mp4', { headers: { range: 'bytes=-10' } }],
    ['/assets/clip.mp4', { headers: { range: 'bytes=-0' } }],
    ['/assets/clip.mp4', { headers: { range: 'bytes=10-5' } }],
    ['/assets/clip.mp4', { headers: { range: 'bytes=0-9999' } }],
    ['/assets/clip.mp4', { headers: { range: 'bytes=64-' } }],
    ['/assets/clip.mp4', { headers: { range: 'bytes=999-' } }],
    ['/assets/clip.mp4', { headers: { range: '5-9' } }],
    ['/assets/clip.mp4', { headers: { range: 'bytes=-' } }],
    ['/assets/clip.mp4', { headers: { range: 'bytes=0-1,3-4' } }],
    ['/assets/clip.mp4', { headers: { range: 'nonsense' } }],
    ['/assets/clip.mp4', { method: 'HEAD', headers: { range: 'bytes=0-9' } }],
    ['/assets/empty.txt', { headers: { range: 'bytes=0-' } }],
    ['/assets/.vite/manifest.json'],
    ['/assets/..%2F..%2Fpackage.json'],
    ['/assets/%2e%2e/x'],
    ['/assets/a%5Cb'],
    ['/assets/a//b'],
    ['/assets/../package.json'],
    ['/assets/./app.js'],
    ['/assets/dir/../.vite/manifest.json'],
    ['/assets/%61pp.js'],
    ['/assets/app.js%'],
  ];

  /** What a request of the file server alone says: its `404` is "not mine". */
  async function expected(path: string, init?: RequestInit): Promise<Response | undefined> {
    const response = await reference.request(path, init);

    return response.status === 404 && (await response.clone().text()) === '404 Not Found' ? undefined : response;
  }

  /**
   * The named differences: the handler adds the year-long `Cache-Control` to its own 200/206 (the file server alone sends none),
   * and says `Vary` for every compressible file, where the file server says it only on a variant it chose.
   */
  function comparable(response: Response, ownAnswer: boolean): [number, [string, string][]] {
    const headers = new Headers(response.headers);

    if (ownAnswer) {
      if (headers.get('cache-control') === ASSET_CACHE_CONTROL) headers.delete('cache-control');
      if (!headers.has('content-encoding')) headers.delete('vary');
    }

    return [response.status, [...headers].sort(([a], [b]) => a.localeCompare(b))];
  }

  it.each(cases.map(([path, init]) => ({ path, init })))('answers $path the way the file server does', async ({ path, init }) => {
    const request = () => new Request(`http://localhost${path}`, init);
    const wanted = await expected(path, init);
    const answer = await own(request(), seen);

    if (!wanted) {
      expect(answer).toBeUndefined();

      return;
    }

    expect(answer).toBeDefined();
    expect(comparable(answer!, true)).toEqual(comparable(wanted, false));
    expect(Buffer.from(await answer!.arrayBuffer())).toEqual(Buffer.from(await wanted.arrayBuffer()));
  });

  it('differs on a link out of the folder: the file server follows it, the handler refuses', async () => {
    const wanted = await reference.request('/assets/link.json');

    expect(wanted.status).toBe(200);
    expect(await own(new Request('http://localhost/assets/link.json'), '/assets/link.json')).toBeUndefined();
  });

  it('has the content type of the file server for every extension it ships', () => {
    for (const [extension, type] of Object.entries(MIME_TYPES)) expect(mimes[extension]).toBe(type);
  });
});
