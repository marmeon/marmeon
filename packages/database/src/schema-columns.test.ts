import { join } from 'node:path';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { Connections } from './connections.ts';
import { defineMigration } from './migrations/migration.ts';
import { runMigration } from './migrations/run.ts';
import { tableHasColumn } from './schema-columns.ts';
import { drivers, freshConnections, silent } from './__fixtures__/databases.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// The cases on MySQL run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.

describe.each(drivers)('tableHasColumn on %s', (driver) => {
  it('answers from the migrations of a managed connection, and says no to a column or a table they do not have', async () => {
    const { connections, close } = await freshConnections(driver);

    try {
      await runMigration(
        connections,
        defineMigration({
          up: (schema) =>
            schema.create('things', (table) => {
              table.id();
              table.integer('rank').default(0);
            }),
          down: (schema) => schema.drop('things'),
        }),
      );
      expect((await tableHasColumn(connections, 'default', 'things', 'rank')).found).toBe(true);
      expect((await tableHasColumn(connections, 'default', 'things', 'priority')).found).toBe(false);
      expect((await tableHasColumn(connections, 'default', 'others', 'rank')).found).toBe(false);
    } finally {
      await close();
    }
  });

  // MySQL commits at a schema change, and the DDL these cases run is SQLite's and Postgres's text.
  it.skipIf(driver === 'mysql')(
    'does not let its answer be kept while a transaction of this process changes the schema, and says no again after the rollback',
    async () => {
      const { connections, close } = await freshConnections(driver, { managed: false });

      try {
        await sql`create table things (id integer primary key)`.execute(connections.get());
        expect((await tableHasColumn(connections, 'default', 'things', 'extra')).keep).toBe(true);
        await connections
          .get()
          .transaction()
          .execute(async (trx) => {
            await sql`alter table things add column extra integer`.execute(trx);
            const inside = await tableHasColumn(connections, 'default', 'things', 'extra', 'integer', trx);

            expect(inside).toEqual({ found: true, keep: false });
            throw new Error('rollback');
          })
          .catch(() => {});
        expect(await tableHasColumn(connections, 'default', 'things', 'extra')).toEqual({ found: false, keep: true });
      } finally {
        await close();
      }
    },
  );

  it.skipIf(driver === 'mysql')(
    'reads the catalog of a connection another tool manages, loading it on the first question',
    async () => {
      const { connections, close } = await freshConnections(driver, { managed: false });

      try {
        await sql`create table things (id integer primary key, rank integer not null default 0, label varchar(20))`.execute(
          connections.get(),
        );
        expect((await tableHasColumn(connections, 'default', 'things', 'rank')).found).toBe(true);
        expect((await tableHasColumn(connections, 'default', 'things', 'rank', 'integer')).found).toBe(true);
        expect((await tableHasColumn(connections, 'default', 'things', 'label', 'integer')).found).toBe(false);
        expect((await tableHasColumn(connections, 'default', 'things', 'rank', 'integer')).found).toBe(true);
        expect((await tableHasColumn(connections, 'default', 'things', 'rank', 'boolean')).found).toBe(false);
        expect((await tableHasColumn(connections, 'default', 'things', 'priority')).found).toBe(false);
      } finally {
        await close();
      }
    },
  );
});

describe('tableHasColumn', () => {
  it('throws when the metadata cannot be loaded, instead of answering false', async () => {
    const connections = new Connections({
      connections: {
        default: {
          driver: 'sqlite',
          database: join(tempDir('marmeon-schema-columns-'), 'missing', 'app.sqlite'),
          managed: false,
        },
      },
      root: '/',
      logger: silent,
    });

    try {
      await expect(tableHasColumn(connections, 'default', 'jobs', 'priority')).rejects.toThrow();
    } finally {
      await connections.destroy().catch(() => {});
    }
  });
});
