import { createApplication, Logger } from '@marmeon/core';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import { SessionServiceProvider } from '@marmeon/session';
import { describe, expect, it } from 'vitest';
import { LiveBackend } from './backend.ts';
import { LiveServiceProvider } from './index.ts';
import { freshMysql, MYSQL_URL, silent } from './__fixtures__/database.ts';

// An app that selects MySQL with DB_DRIVER=mysql boots the database live backend on it, without D29. The cases run in `pnpm test:mysql`,
// which sets MARMEON_TEST_MYSQL_URL.

describe.runIf(MYSQL_URL !== undefined)('LIVE_DRIVER=database on DB_DRIVER=mysql', () => {
  it('boots with the default connection on MySQL, and a hint gets its sequence number from the table', async () => {
    const database = await freshMysql();
    const app = await createApplication(
      {
        root: import.meta.dirname,
        discover: false,
        providers: [
          EncryptionServiceProvider,
          HttpServiceProvider,
          DatabaseServiceProvider,
          SessionServiceProvider,
          LiveServiceProvider,
        ],
      },
      {
        env: {
          APP_KEY: generateKey(),
          NODE_ENV: 'test',
          SESSION_DRIVER: 'memory',
          DB_DRIVER: 'mysql',
          DB_URL: (database.target as { url: string }).url,
          DB_MANAGED: 'false',
          LIVE_DRIVER: 'database',
        },
        override: (container) => container.instance(Logger, silent),
      },
    );

    try {
      expect(app.container.make(Connections).options().driver).toBe('mysql');
      const backend = app.container.make(LiveBackend);
      const first = await backend.refresh('orders.1', null, undefined);
      const second = await backend.refresh('orders.1', null, undefined);

      expect(second).toBeGreaterThan(first);
      expect(await backend.seqs(['orders.1', 'users.1'])).toEqual([second, 0]);
    } finally {
      await app.shutdown();
      await database.drop();
    }
  });
});
