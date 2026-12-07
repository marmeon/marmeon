import { createApplication, type Application } from '@marmeon/core';
import { Connections, DatabaseServiceProvider, sql } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';
import { Cache, StoreCache } from './cache.ts';
import { CacheServiceProvider } from './index.ts';
import { freshMysql } from './__fixtures__/stores.ts';

// An app cannot select MySQL yet: the default connection is made to answer as one, and everything else is the real thing.
describe.runIf(process.env.MARMEON_TEST_MYSQL_URL !== undefined)('CACHE_DRIVER=database on MySQL, with the store the provider makes', () => {
  let app: Application;
  let cache: Cache;
  let connections: Connections;
  let drop: () => Promise<void>;
  let restore: () => void;

  beforeAll(async () => {
    const fresh = await freshMysql();
    drop = fresh.close;
    const options = Connections.prototype.options;
    const spy = vi.spyOn(Connections.prototype, 'options').mockImplementation(function (this: Connections, name?: string) {
      return (name ?? 'default') === 'default' ? ({ driver: 'mysql', url: fresh.url, managed: false, poolMax: 10 } as never) : options.call(this, name);
    });
    restore = () => spy.mockRestore();
    app = await createApplication(
      { root: workspaceTempDir('marmeon-cache-provider-mysql-'), discover: false, providers: [EncryptionServiceProvider, DatabaseServiceProvider, CacheServiceProvider] },
      { env: { APP_KEY: generateKey(), CACHE_DRIVER: 'database', LOG_LEVEL: 'silent', DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:' } },
    );
    connections = app.container.make(Connections);
    cache = app.container.make(Cache);
  }, 60_000);

  afterAll(async () => {
    try {
      await app?.shutdown();
    } finally {
      restore?.();
      await drop?.();
    }
  });

  it('puts, adds once, counts and locks through the MySQL connection', async () => {
    await cache.put('greeting', { hello: 'world' }, 60);
    expect(await cache.get('greeting')).toEqual({ hello: 'world' });
    expect(await cache.add('once', 1, 60)).toBe(true);
    expect(await cache.add('once', 2, 60)).toBe(false);
    expect(await cache.get('once')).toBe(1);
    await Promise.all(Array.from({ length: 10 }, () => cache.increment('hits', 1, 60)));
    expect(await cache.get('hits')).toBe(10);
    const first = cache.lock('job', 60, 'one');
    expect(await first.get()).toBe(true);
    expect(await cache.lock('job', 60, 'two').get()).toBe(false);
    await first.release();
    expect(await cache.lock('job', 60, 'two').get()).toBe(true);
    expect(Number((await sql<{ count: number | string }>`select count(*) as count from cache`.execute(connections.get<any>())).rows[0]!.count)).toBeGreaterThan(0);
  });

  it('keeps an entry written inside a transaction that rolls back, in the MySQL table', async () => {
    expect(cache).toBeInstanceOf(StoreCache);
    class Rollback extends Error {}
    await expect(
      connections.transaction(async () => {
        await cache.put('survivor', 'data', 60);
        throw new Rollback();
      }),
    ).rejects.toBeInstanceOf(Rollback);
    expect(await cache.get('survivor')).toBe('data');
    expect(Number((await sql<{ count: number | string }>`select count(*) as count from cache where ${sql.id('key')} like '%survivor'`.execute(connections.get<any>())).rows[0]!.count)).toBe(1);
  });
});
