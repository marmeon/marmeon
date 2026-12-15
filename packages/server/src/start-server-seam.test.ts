import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApplication } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import { Router } from '@marmeon/router';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { startServer } from './kernel.ts';
import { ServerServiceProvider } from './provider.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

// What `startServer` hands the kernel and what it sends back, over a real socket.

async function running(routes: ReturnType<typeof openRoutes>) {
  const root = tempDir('marmeon-seam-');

  mkdirSync(join(root, 'dist/client'), { recursive: true });
  mkdirSync(join(root, 'dist/server'), { recursive: true });
  writeFileSync(join(root, 'dist/client/index.html'), '<html><head><!--app-head--></head><body><!--app-html--></body></html>');
  writeFileSync(join(root, 'dist/server/ssr.js'), 'export const render = async () => ({ html: "" });');
  const app = await createApplication(
    { root, discover: false, providers: [EncryptionServiceProvider, HttpServiceProvider, ServerServiceProvider] },
    {
      env: { APP_KEY: generateKey(), HOST: '127.0.0.1', NODE_ENV: 'test', LOG_LEVEL: 'silent' },
      override: (container) => container.make(Router).load(routes),
    },
  );
  const server = await startServer({ app, port: 0, mode: 'production' });

  return {
    url: `http://127.0.0.1:${server.port}`,
    async close() {
      await server.close();
      await app.shutdown();
    },
  };
}

describe('startServer', () => {
  it('gives the kernel the peer of the socket, whatever a header says', async () => {
    const server = await running(openRoutes((Route) => Route.get('/whoami', (ctx) => ({ ip: ctx.ip ?? null }))));

    try {
      const response = await fetch(`${server.url}/whoami`, {
        headers: { accept: 'application/json', 'x-forwarded-for': '203.0.113.9' },
      });

      expect(await response.json()).toEqual({ ip: '127.0.0.1' });
    } finally {
      await server.close();
    }
  });
});
