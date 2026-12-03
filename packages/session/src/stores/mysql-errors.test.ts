import { TestClock } from '@marmeon/core/testing';
import { sql } from '@marmeon/database';
import { afterEach, describe, expect, it } from 'vitest';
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
    const store = new DatabaseSessionStore({ db: connections.get<any>(), driver: 'mysql' }, LIFETIME, new TestClock());
    await expect(store.write('id', 'data', { expectedVersion: undefined, lifetimeSeconds: LIFETIME })).rejects.toThrow(/payload/);
  });
});
