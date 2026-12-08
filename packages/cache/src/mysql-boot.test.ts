import { createApplication, defineModule } from '@marmeon/core';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import { createHttpKernel } from '@marmeon/server';
import { describe, expect, it } from 'vitest';
import { Cache, StoreCache } from './cache.ts';
import { CacheServiceProvider } from './index.ts';
import { Limit, RateLimiter, throttle } from './rate-limiter.ts';
import { freshMysql, MYSQL_URL } from './__fixtures__/stores.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

// An app that selects MySQL with DB_DRIVER=mysql boots the cache and the throttle on it, without D29. The cases run in `pnpm test:mysql`,
// which sets MARMEON_TEST_MYSQL_URL.

class Limits {
  boot(app: { container: { make(key: typeof RateLimiter): RateLimiter } }) {
    app.container.make(RateLimiter).for('login', () => Limit.perMinute(3).by('everyone'));
  }
}

describe.runIf(MYSQL_URL !== undefined)('CACHE_DRIVER=database on DB_DRIVER=mysql', () => {
  it('boots with the default connection on MySQL, and the cache and the throttle run on it', async () => {
    const database = await freshMysql();
    const app = await createApplication(
      {
        root: import.meta.dirname,
        discover: false,
        providers: [EncryptionServiceProvider, HttpServiceProvider, DatabaseServiceProvider, CacheServiceProvider, Limits],
        modules: [
          defineModule({
            name: 'limits',
            apiRoutes: openRoutes((Route) => Route.middleware(throttle('login')).post('/login', () => ({ ok: true }))),
          }),
        ],
      },
      {
        env: { APP_KEY: generateKey(), DB_DRIVER: 'mysql', DB_URL: database.url, DB_MANAGED: 'false', CACHE_DRIVER: 'database' },
      },
    );

    try {
      expect(app.container.make(Connections).options().driver).toBe('mysql');
      const cache = app.container.make(Cache);

      expect(cache).toBeInstanceOf(StoreCache);
      await cache.put('greeting', 'hello', 60);
      expect(await cache.get('greeting')).toBe('hello');
      const kernel = createHttpKernel(app);
      const statuses = await Promise.all(
        Array.from({ length: 6 }, async () => (await kernel.request('/api/login', { method: 'POST' })).status),
      );

      expect(statuses.sort()).toEqual([200, 200, 200, 429, 429, 429]);
    } finally {
      await app.shutdown();
      await database.close();
    }
  });
});
