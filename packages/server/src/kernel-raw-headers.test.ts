import { mkdirSync, writeFileSync } from 'node:fs';
import { request as nodeRequest } from 'node:http';
import { join } from 'node:path';
import { createApplication, defineModule } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import { IncomingRawHeaders } from '@marmeon/http/internal';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { createHttpKernel, startServer } from './kernel.ts';
import { ServerServiceProvider } from './provider.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

/** Answers with the header lines the request's scope was given. */
class ShowRawHeaders {
  static readonly inject = [IncomingRawHeaders] as const;
  readonly #raw: { readonly list: readonly string[] | undefined };

  constructor(raw: { readonly list: readonly string[] | undefined }) {
    this.#raw = raw;
  }

  handle() {
    return Response.json({ list: this.#raw.list ?? null });
  }
}

async function boot() {
  const root = tempDir('marmeon-raw-headers-');

  mkdirSync(join(root, 'dist/client'), { recursive: true });
  mkdirSync(join(root, 'dist/server'), { recursive: true });
  writeFileSync(join(root, 'dist/client/index.html'), '<html><head><!--app-head--></head><body><!--app-html--></body></html>');
  writeFileSync(join(root, 'dist/server/ssr.js'), 'export const render = async () => ({ html: "" });');

  return createApplication(
    {
      root,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, ServerServiceProvider],
      modules: [defineModule({ name: 'raw', routes: openRoutes((Route) => void Route.get('/raw', ShowRawHeaders)) })],
    },
    { env: { APP_KEY: generateKey(), HOST: '127.0.0.1', NODE_ENV: 'test', LOG_LEVEL: 'silent' } },
  );
}

describe('the header lines of a request, bound in its scope', () => {
  it('hold what the socket carried, a header sent twice included, for a request that arrived on a Node server', async () => {
    const app = await boot();
    const running = await startServer({ app, port: 0, mode: 'production' });

    try {
      const body = await new Promise<{ list: string[] }>((resolve, reject) => {
        const req = nodeRequest(
          {
            host: '127.0.0.1',
            port: running.port,
            path: '/raw',
            headers: ['Host', `127.0.0.1:${running.port}`, 'X-Twice', 'a', 'X-Twice', 'b'],
          },
          (res) => {
            const chunks: Buffer[] = [];

            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as { list: string[] }));
          },
        );

        req.on('error', reject);
        req.end();
      });

      expect(body.list.filter((line, index) => index % 2 === 0 && line.toLowerCase() === 'x-twice')).toHaveLength(2);
      expect(body.list).toContain('Host');
    } finally {
      await running.close();
      await app.shutdown();
    }
  });

  it('are none for a request of kernel.request() and kernel.fetch()', async () => {
    const app = await boot();
    const kernel = createHttpKernel(app);

    try {
      expect(await (await kernel.request('/raw')).json()).toEqual({ list: null });
      expect(await (await kernel.fetch(new Request('http://localhost/raw'), { remoteAddress: '203.0.113.9' })).json()).toEqual({
        list: null,
      });

      // A connection that answers every key, symbols included, is still no Node request's.
      const claims = new Proxy(
        { remoteAddress: '203.0.113.9' },
        { get: (target, key) => (key === 'remoteAddress' ? target.remoteAddress : []) },
      );
      const keyed = { remoteAddress: '203.0.113.9', rawHeaders: [], [Symbol.for('marmeon.kernel.rawHeaders')]: [] };

      for (const connection of [claims, keyed])
        expect(await (await kernel.fetch(new Request('http://localhost/raw'), connection)).json()).toEqual({ list: null });
    } finally {
      await app.shutdown();
    }
  });
});
