import type { Application, Resolver } from '@marmeon/core';
import { describe, expect, it } from 'vitest';
import { mysqlConnections } from './__fixtures__/mysql.ts';
import type { SearchDriverContext } from './driver.ts';
import { databaseDriver } from './drivers/database/index.ts';
import { SearchSetupError } from './errors.ts';

// A hand-built MySQL connection (an app cannot select MySQL yet) never reaches a server here: the refusal needs none.
describe('SEARCH_DRIVER=database on a MySQL default connection', () => {
  it('stops the start with Q9 and requires nothing', async () => {
    const connections = mysqlConnections('mysql://root:secret@127.0.0.1:1/never_connected');
    try {
      const requirements: unknown[] = [];
      const container = { make: () => connections } as unknown as Resolver;
      const driver = databaseDriver({ name: 'database', container, logger: undefined as never } satisfies SearchDriverContext);
      const app = { container: { make: () => ({ require: (r: unknown) => requirements.push(r) }) } } as unknown as Application;
      const error = await driver.boot!(app).then(() => undefined, (e: unknown) => e as Error);
      expect(error).toBeInstanceOf(SearchSetupError);
      expect(error!.message).toBe('[marmeon:Q9] SEARCH_DRIVER=database does not run on MySQL, and the default database connection is a MySQL one.');
      expect(requirements).toEqual([]);
    } finally {
      await connections.destroy();
    }
  });
});
