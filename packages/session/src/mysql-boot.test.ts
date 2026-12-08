import { createApplication } from '@marmeon/core';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import { describe, expect, it } from 'vitest';
import { SessionServiceProvider } from './provider.ts';
import { SessionStore } from './store.ts';
import { freshMysql, MYSQL_URL } from './__fixtures__/stores.ts';

// An app that selects MySQL with DB_DRIVER=mysql boots the database session store on it, without D29. The cases run in `pnpm test:mysql`,
// which sets MARMEON_TEST_MYSQL_URL.

describe.runIf(MYSQL_URL !== undefined)('SESSION_DRIVER=database on DB_DRIVER=mysql', () => {
  it('boots with the default connection on MySQL, and the store writes and reads its row', async () => {
    const database = await freshMysql();
    const app = await createApplication(
      {
        root: import.meta.dirname,
        discover: false,
        providers: [EncryptionServiceProvider, HttpServiceProvider, DatabaseServiceProvider, SessionServiceProvider],
        modules: [],
      },
      {
        env: {
          APP_KEY: generateKey(),
          SESSION_LOTTERY: '0/1',
          LOG_LEVEL: 'silent',
          DB_DRIVER: 'mysql',
          DB_URL: database.url,
          DB_MANAGED: 'false',
          SESSION_DRIVER: 'database',
        },
      },
    );

    try {
      expect(app.container.make(Connections).options().driver).toBe('mysql');
      const store = app.container.make(SessionStore);
      const id = 'a'.repeat(64);

      expect(await store.write(id, 'data', { expectedVersion: undefined, lifetimeSeconds: 60 })).toBe('written');
      expect((await store.read(id))?.data).toBe('data');
    } finally {
      await app.shutdown();
      await database.close();
    }
  });
});
