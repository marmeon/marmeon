import { createApplication, type Application } from '@marmeon/core';
import { Connections, DatabaseServiceProvider, sql } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { freshDirectory, removeDirectories } from './__fixtures__/disks.ts';
import { freshMysql } from './__fixtures__/mysql.ts';
import { StorageServiceProvider, UPLOADS_TABLE } from './index.ts';
import { TemporaryUploads } from './uploads/service.ts';

class Rollback extends Error {}

// An app cannot select MySQL yet: the default connection is made to answer as one, and everything else is the real thing.
describe.runIf(process.env.MARMEON_TEST_MYSQL_URL !== undefined)('temporary uploads on MySQL, with the service the provider makes', () => {
  let app: Application;
  let drop: () => Promise<void>;
  let restore: () => void;

  beforeAll(async () => {
    const fresh = await freshMysql();
    drop = fresh.drop;
    const options = Connections.prototype.options;
    const spy = vi.spyOn(Connections.prototype, 'options').mockImplementation(function (this: Connections, name?: string) {
      return (name ?? 'default') === 'default' ? ({ driver: 'mysql', url: fresh.url, managed: false, poolMax: 10 } as never) : options.call(this, name);
    });
    restore = () => spy.mockRestore();
    app = await createApplication(
      { root: freshDirectory(), discover: false, providers: [EncryptionServiceProvider, DatabaseServiceProvider, HttpServiceProvider, StorageServiceProvider] },
      { env: { APP_KEY: generateKey(), LOG_LEVEL: 'silent', DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', UPLOADS_CONNECTION: 'default' } },
    );
  }, 60_000);

  afterAll(async () => {
    try {
      await app?.shutdown();
    } finally {
      restore?.();
      await drop?.();
      removeDirectories();
    }
  });

  const target = (session: string) => app.container.make(TemporaryUploads).target({ route: 'avatar.update', field: 'avatar', rule: { maxBytes: 100, mime: undefined }, session, name: 'a.png', size: 10 });

  it('makes a target in the MySQL table, and lets exactly one of several consume() calls use its token', async () => {
    const uploads = app.container.make(TemporaryUploads);
    const { token } = await target('first');
    const id = token.slice(3, 39);
    const rows = (await sql<{ n: number | string }>`select count(*) as n from ${sql.table(UPLOADS_TABLE)} where id = ${id}`.execute(app.container.make(Connections).get<any>())).rows;
    expect(Number(rows[0]!.n)).toBe(1);
    const used = await Promise.all(Array.from({ length: 6 }, () => uploads.consume(id)));
    expect(used.filter(Boolean)).toHaveLength(1);
  });

  it('keeps a token used inside a transaction that rolls back used', async () => {
    const uploads = app.container.make(TemporaryUploads);
    const { token } = await target('second');
    const id = token.slice(3, 39);
    await expect(
      app.container.make(Connections).transaction(async () => {
        expect(await uploads.consume(id)).toBe(true);
        throw new Rollback();
      }),
    ).rejects.toThrow(Rollback);
    expect(await uploads.consume(id)).toBe(false);
  });
});
