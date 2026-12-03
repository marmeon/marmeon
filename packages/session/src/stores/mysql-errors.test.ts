import { TestClock } from '@marmeon/core/testing';
import { sql } from '@marmeon/database';
import { afterEach, describe, expect, it } from 'vitest';
import { intercept, withBinaryColumns } from '../__fixtures__/mysql-on-sqlite.ts';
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
    await sql`create table sessions (id text primary key, user_id text, last_activity integer, version integer)`.execute(connections.get<any>());
    const store = new DatabaseSessionStore({ db: withBinaryColumns(connections.get<any>()), driver: 'mysql' }, LIFETIME, new TestClock());
    await expect(store.write('id', 'data', { expectedVersion: undefined, lifetimeSeconds: LIFETIME })).rejects.toThrow(/payload/);
  });

  it('names a missing column in a message of its own, and prints the statement that fixes a collation', async () => {
    const connections = databaseConnections({ driver: 'sqlite', database: ':memory:' });
    opened.push(connections);
    const db = connections.get<any>();
    const over = (rows: object[]) => new DatabaseSessionStore({ db: intercept(db, (query) => (query.sql.includes('information_schema.columns') ? { rows } : undefined)), driver: 'mysql' }, LIFETIME, new TestClock());
    await expect(over([]).read('id')).rejects.toThrow(/^\[marmeon:D6\] There is no column sessions\.id, which SESSION_DRIVER=database needs: run the migration of `marmeon make:session-table` \(marmeon migrate\)\.$/);
    const rows = [{ column_name: 'id', collation_name: 'utf8mb4_0900_bin', data_type: 'varchar' }, { column_name: 'user_id', collation_name: 'utf8mb4_0900_ai_ci', data_type: 'varchar' }];
    await expect(over(rows).read('id')).rejects.toThrow('run alter table sessions modify `user_id` varchar(255) null collate utf8mb4_0900_bin.');
  });
});
