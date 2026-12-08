import { TestClock } from '@marmeon/core/testing';
import { sql } from '@marmeon/database';
import { afterEach, describe, expect, it } from 'vitest';
import { intercept, shapeRows, withBinaryColumns } from '../__fixtures__/mysql-on-sqlite.ts';
import { databaseConnections, LIFETIME } from '../__fixtures__/stores.ts';
import { DatabaseSessionStore } from './database.ts';

// The MySQL branch driven over SQLite, with a table that makes its INSERT fail with a plain error: what is no duplicate key is thrown,
// never answered with a conflict.
describe('the database session store on MySQL, when the insert fails for another reason', () => {
  const opened: ReturnType<typeof databaseConnections>[] = [];

  afterEach(async () => {
    for (const connections of opened.splice(0)) await connections.destroy();
  });

  it('rejects a new session instead of answering a conflict', async () => {
    const connections = databaseConnections({ driver: 'sqlite', database: ':memory:' });

    opened.push(connections);
    await sql`create table sessions (id text primary key, user_id text, last_activity integer, version integer)`.execute(
      connections.get<any>(),
    );
    const store = new DatabaseSessionStore(
      { db: withBinaryColumns(connections.get<any>()), driver: 'mysql' },
      LIFETIME,
      new TestClock(),
    );

    await expect(store.write('id', 'data', { expectedVersion: undefined, lifetimeSeconds: LIFETIME })).rejects.toThrow(/payload/);
  });

  it('names a missing table in a message of its own, and prints the statement that fixes a collation', async () => {
    const connections = databaseConnections({ driver: 'sqlite', database: ':memory:' });

    opened.push(connections);
    const db = connections.get<any>();
    const over = (change: (row: Record<string, unknown>) => Record<string, unknown> | undefined) =>
      new DatabaseSessionStore(
        {
          db: intercept(db, (query) => {
            const answer = shapeRows(query.sql);

            return (
              answer && {
                rows: answer.rows.map((row) => change(row as Record<string, unknown>)).filter((row) => row !== undefined),
              }
            );
          }),
          driver: 'mysql',
        },
        LIFETIME,
        new TestClock(),
      );

    await expect(over(() => undefined).read('id')).rejects.toThrow(
      /^\[marmeon:D6\] The table sessions is missing, which SESSION_DRIVER=database needs: run the migration of `marmeon make:session-table` \(marmeon migrate\)\.$/,
    );
    await expect(
      over((row) => (row.column_name === 'user_id' ? { ...row, collation_name: 'utf8mb4_0900_ai_ci' } : row)).read('id'),
    ).rejects.toThrow('run alter table sessions modify `user_id` varchar(255) null collate utf8mb4_0900_bin.');
  });
});
