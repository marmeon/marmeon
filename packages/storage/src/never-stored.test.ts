import { join } from 'node:path';
import { Clock, createApplication } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider, UrlSigner, type HttpContext, type Next } from '@marmeon/http';
import { createHttpKernel } from '@marmeon/server';
import { afterAll, describe, expect, it } from 'vitest';
import { freshDirectory, removeDirectories } from './__fixtures__/disks.ts';
import { defineStorage } from './config.ts';
import { Storage, StorageServiceProvider } from './index.ts';
import type { StorageManager } from './storage.ts';

afterAll(removeDirectories);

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

async function boot() {
  const clock = new TestClock();

  clock.freeze();
  const app = await createApplication(
    {
      root: freshDirectory(),
      discover: false,
      config: [
        defineStorage({
          default: 'local',
          disks: { local: { driver: 'local', root: join(freshDirectory(), 'private') } },
        }),
      ],
      providers: [EncryptionServiceProvider, HttpServiceProvider, StorageServiceProvider],
      middleware: { global: [KeptAtTheCdn] },
    },
    {
      env: { APP_KEY: generateKey(), LOG_LEVEL: 'silent' },
      override: (container) => void container.instance(Clock, clock),
    },
  );
  const storage = app.container.make(Storage) as StorageManager;

  await storage.disk('local').put('a.txt', '0123456789');

  return { app, clock, storage, kernel: createHttpKernel(app) };
}

/** What a cache reads. */
const caching = (response: Response) => ({
  control: response.headers.get('cache-control'),
  cdn: response.headers.get('cdn-cache-control'),
  surrogate: response.headers.get('surrogate-control'),
});

const only = (control: string) => ({ control, cdn: null, surrogate: null });

describe('a signed file, in an app whose middleware sets CDN-Cache-Control and Surrogate-Control', () => {
  it.each([
    ['the file', {}, 200, '0123456789', 'private, no-store'],
    ['a range', { range: 'bytes=2-4' }, 206, '234', 'private, no-store'],
    ['a range beyond the file', { range: 'bytes=10-' }, 416, '', 'no-store'],
    ['an unchanged file', { 'if-modified-since': new Date(Date.now() + 60_000).toUTCString() }, 304, '', 'private, no-store'],
    ['a failed precondition', { 'if-match': '"other"' }, 412, '', 'no-store'],
  ])('removes them from %s', async (_case, headers, status, body, control) => {
    const { kernel, storage } = await boot();
    const response = await kernel.request(await storage.disk('local').temporaryUrl('a.txt', { expiresIn: 60 }), { headers });

    expect([response.status, await response.text()]).toEqual([status, body]);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(caching(response)).toEqual(only(control));
  });

  it('removes them from the 404 of a missing file', async () => {
    const { kernel, storage } = await boot();
    const response = await kernel.request(await storage.disk('local').temporaryUrl('gone.txt', { expiresIn: 60 }));

    expect([response.status, response.headers.get('x-content-type-options')]).toEqual([404, 'nosniff']);
    expect(caching(response)).toEqual(only('no-store'));
  });

  it('removes them from the 403 of a refused signature', async () => {
    const { kernel, storage } = await boot();
    const url = await storage.disk('local').temporaryUrl('a.txt', { expiresIn: 60 });
    const response = await kernel.request(url.replace('a.txt', 'b.txt'), { headers: { accept: 'application/json' } });

    expect([response.status, await response.json()]).toEqual([403, { message: 'Invalid signature.' }]);
    expect(caching(response)).toEqual(only('no-store'));
  });

  it('removes them from the 403 of a link that outlives the cap', async () => {
    const { app, kernel } = await boot();
    const url = app.container.make(UrlSigner).signedPath('/_marmeon/storage/local/a.txt', { expiresIn: { days: 30 } });
    const response = await kernel.request(url, { headers: { accept: 'application/json' } });

    expect([response.status, await response.json()]).toEqual([403, { message: 'Invalid signature.' }]);
    expect(caching(response)).toEqual(only('no-store'));
  });
});
