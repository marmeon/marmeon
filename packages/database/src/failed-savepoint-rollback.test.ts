import { join } from 'node:path';
import { TransactionFinishedError } from '@marmeon/core';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { silent } from './__fixtures__/databases.ts';
import { Connections, type Transaction } from './index.ts';

// Kysely sets the state of a nested transaction's `trx` only when its `rollback to savepoint` succeeds. When that fails, the `trx` stays
// `active`, so Kysely itself still sends what is run on it. A new statement on it has no query id the driver knows from the transaction, and
// once the transaction's connection was released, it must not count as infrastructure that merely shares the connection.
describe('a nested transaction whose rollback to its savepoint failed', () => {
  it('refuses a new statement on its trx after the transaction around it ended, and the row is not written', async () => {
    const database = join(tempDir('marmeon-failed-savepoint-'), 'app.db');
    const connections = new Connections({
      connections: { default: { driver: 'sqlite', database, managed: false } },
      root: '/',
      logger: silent,
    });

    try {
      await sql`create table items (id integer primary key)`.execute(connections.get());
      let inner!: Transaction<any>;
      let late!: Promise<unknown>;
      const sent = new Promise<void>((resolve) => {
        const outer = connections.transaction(async () => {
          await connections.transaction(async (trx) => {
            inner = trx as Transaction<any>;
            // Stands in for whatever makes the savepoint go missing: the rollback to it fails.
            await sql`release savepoint ${sql.raw('marmeon_savepoint_1')}`.execute(trx);
            // The same call chain, after the transaction around it ended.
            setTimeout(() => {
              late = inner.insertInto('items').values({ id: 2 }).execute();
              late.catch(() => undefined);
              resolve();
            }, 200);
            throw new Error('the work failed');
          });
        });

        outer.catch(() => undefined);
      });

      await sent;
      await expect(late).rejects.toBeInstanceOf(TransactionFinishedError);
      const rows = await connections.get<any>().selectFrom('items').selectAll().execute();

      expect(rows).toEqual([]);
    } finally {
      await connections.destroy();
    }
  });
});
