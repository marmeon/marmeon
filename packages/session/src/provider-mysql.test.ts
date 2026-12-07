import { Clock, createApplication, type Application } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider, sql } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';
import { freshMysql } from './__fixtures__/stores.ts';
import { SessionServiceProvider } from './provider.ts';
import { createSessionId, sessionKey, SessionStore } from './store.ts';
import { DatabaseSessionStore } from './stores/database.ts';

// An app cannot select MySQL yet: the default connection is made to answer as one, and everything else (the app's pool, the store's own
// pool, the provider's checks) is the real thing.
describe.runIf(process.env.MARMEON_TEST_MYSQL_URL !== undefined)('SESSION_DRIVER=database on MySQL, with the store the provider makes', () => {
  const clock = new TestClock();
  let app: Application;
  let store: SessionStore;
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
      { root: workspaceTempDir('marmeon-sessions-provider-mysql-'), discover: false, providers: [EncryptionServiceProvider, HttpServiceProvider, DatabaseServiceProvider, SessionServiceProvider] },
      {
        env: { APP_KEY: generateKey(), SESSION_DRIVER: 'database', SESSION_LIFETIME_MINUTES: '1', SESSION_LOTTERY: '0/1', LOG_LEVEL: 'silent', DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:' },
        override: (container) => container.instance(Clock, clock),
      },
    );
    connections = app.container.make(Connections);
    store = app.container.make(SessionStore);
  }, 60_000);

  afterAll(async () => {
    try {
      await app?.shutdown();
    } finally {
      restore?.();
      await drop?.();
    }
  });

  const NEW = { expectedVersion: undefined, lifetimeSeconds: 60 };
  const over = (version: number) => ({ expectedVersion: version, lifetimeSeconds: 60 });
  const key = () => sessionKey(createSessionId());
  const rows = async () => Number((await sql<{ count: number | string }>`select count(*) as count from sessions`.execute(connections.get<any>())).rows[0]!.count);

  it('is the database store, and it writes to the MySQL connection', async () => {
    expect(store).toBeInstanceOf(DatabaseSessionStore);
    const k = key();
    expect(await store.write(k, '{"name":"Ada"}', NEW)).toBe('written');
    expect(await store.read(k)).toEqual({ data: '{"name":"Ada"}', version: 1 });
    expect((await sql<{ id: string }>`select id from sessions where id = ${k}`.execute(connections.get<any>())).rows).toHaveLength(1);
  });

  it('answers a second create under the same key with a conflict, and a stale write-back too, whether they run one after the other or at once', async () => {
    const k = key();
    expect(await store.write(k, '{"v":1}', NEW)).toBe('written');
    expect(await store.write(k, '{"new":true}', NEW)).toBe('conflict');
    expect(await store.write(k, '{"v":2}', over(1))).toBe('written');
    expect(await store.write(k, '{"stale":true}', over(1))).toBe('conflict');
    expect(await store.read(k)).toEqual({ data: '{"v":2}', version: 2 });

    const contested = key();
    const creates = await Promise.all(Array.from({ length: 10 }, (_, i) => store.write(contested, JSON.stringify({ writer: i }), NEW)));
    expect(creates.filter((result) => result === 'written')).toHaveLength(1);
    expect(creates.filter((result) => result === 'conflict')).toHaveLength(9);
  });

  it('lets a session expire, and does not write an expired one back', async () => {
    const k = key();
    // The write names an hour; the store keeps the lifetime the app configured (a minute).
    expect(await store.write(k, '{"user":1}', { expectedVersion: undefined, lifetimeSeconds: 3600 })).toBe('written');
    clock.travel({ seconds: 61 });
    expect(await store.read(k)).toBeUndefined();
    expect(await store.write(k, '{"user":1}', over(1))).toBe('gone');
    expect(await store.read(k)).toBeUndefined();
  });

  it('never leaves a session behind that a logout raced: 50 write-backs and destroys at once', async () => {
    const before = await rows();
    const keys = Array.from({ length: 50 }, key);
    for (const k of keys) await store.write(k, '{"user":1}', NEW);
    expect(await rows()).toBe(before + 50);
    const results = await Promise.all(keys.flatMap((k) => [store.write(k, '{"user":1,"note":"y"}', over(1)), store.destroy(k)]));
    // A write-back lands before its destroy (and the destroy removes it) or after it (and finds nothing): never a revived session.
    expect(results.filter((result) => result === 'conflict')).toEqual([]);
    expect((await Promise.all(keys.map((k) => store.read(k)))).filter((found) => found !== undefined)).toEqual([]);
    expect(await rows()).toBe(before);
  });

  it('keeps a session written inside a transaction that rolls back, and a destroy with it', async () => {
    const [kept, written] = [key(), key()];
    await store.write(kept, '{"user":1}', NEW);
    class Rollback extends Error {}
    await expect(
      connections.transaction(async () => {
        expect(await store.write(written, '{"user":2}', NEW)).toBe('written');
        await store.destroy(kept);
        throw new Rollback();
      }),
    ).rejects.toBeInstanceOf(Rollback);
    expect(await store.read(written)).toEqual({ data: '{"user":2}', version: 1 });
    expect(await store.read(kept)).toBeUndefined();
  });
});
