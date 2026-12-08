import { createApplication, type Application, type Resolver } from '@marmeon/core';
import { DatabaseServiceProvider } from '@marmeon/database';
import { describe, expect, it } from 'vitest';
import { mysqlConnections } from './__fixtures__/mysql.ts';
import type { SearchDriverContext } from './driver.ts';
import { databaseDriver } from './drivers/database/index.ts';
import { SearchServiceProvider } from './provider.ts';
import { SearchSetupError } from './errors.ts';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';

// The refusal needs no server: the connections are never opened, and the address has none.
describe('SEARCH_DRIVER=database on a MySQL default connection', () => {
  it('stops the start with Q9 and requires nothing', async () => {
    const connections = mysqlConnections('mysql://root:secret@127.0.0.1:1/never_connected');

    try {
      const requirements: unknown[] = [];
      const container = { make: () => connections } as unknown as Resolver;
      const driver = databaseDriver({ name: 'database', container, logger: undefined as never } satisfies SearchDriverContext);
      const app = { container: { make: () => ({ require: (r: unknown) => requirements.push(r) }) } } as unknown as Application;
      const error = await driver.boot!(app).then(
        () => undefined,
        (e: unknown) => e as Error,
      );

      expect(error).toBeInstanceOf(SearchSetupError);
      expect(error!.message).toBe(
        '[marmeon:Q9] SEARCH_DRIVER=database does not run on MySQL, and the default database connection is a MySQL one.',
      );
      expect(requirements).toEqual([]);
    } finally {
      await connections.destroy();
    }
  });
});

describe('an app with DB_DRIVER=mysql', () => {
  const boot = (search: string) =>
    createApplication(
      {
        root: workspaceTempDir('marmeon-search-mysql-'),
        discover: false,
        providers: [DatabaseServiceProvider, SearchServiceProvider],
      },
      {
        env: {
          LOG_LEVEL: 'silent',
          NODE_ENV: 'test',
          DB_DRIVER: 'mysql',
          DB_URL: 'mysql://root:secret@127.0.0.1:1/never_connected',
          SEARCH_DRIVER: search,
        },
      },
    );

  it('refuses SEARCH_DRIVER=database with Q9 at the start, the stated way to refuse MySQL', async () => {
    const error = await boot('database').then(
      () => undefined,
      (caught: unknown) => caught as Error,
    );

    expect(error).toBeInstanceOf(SearchSetupError);
    expect(error!.message).toBe(
      '[marmeon:Q9] SEARCH_DRIVER=database does not run on MySQL, and the default database connection is a MySQL one.',
    );
  });
});
