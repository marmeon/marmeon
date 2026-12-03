import { TestClock } from '@marmeon/core/testing';
import { sql, type Connections } from '@marmeon/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { databaseConnections, freshMysql, LIFETIME, migrator, mysqlConnections } from '../__fixtures__/stores.ts';
import { DatabaseSessionStore } from './database.ts';

// The cases that need a MySQL server: they run when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`). The contract every store
// shares is in stores.test.ts.
describe.runIf(process.env.MARMEON_TEST_MYSQL_URL !== undefined)('the database session store on MySQL', () => {
  let root: string;
  let connections: Connections;
  let dropDatabase: () => Promise<void>;
  let store: DatabaseSessionStore;

  beforeAll(async () => {
    // Made here, not when the suite is collected: a run without MySQL skips the suite and must leave nothing behind.
    root = workspaceTempDir('marmeon-sessions-mysql-app-');
    const fresh = await freshMysql({ root });
    dropDatabase = fresh.close;
    connections = databaseConnections({ driver: 'mysql', url: fresh.url, poolMax: 5 });
    store = new DatabaseSessionStore({ db: connections.get<any>(), driver: 'mysql' }, LIFETIME, new TestClock());
  }, 60_000);
  afterAll(async () => {
    await connections.destroy();
    await dropDatabase();
  });

  const row = async (id: string) => (await sql<{ payload: string; version: number | string }>`select payload, version from sessions where id = ${id}`.execute(connections.get<any>())).rows[0];

  it('answers a new session under an id that exists with a conflict, and leaves the row as it is', async () => {
    const options = { expectedVersion: undefined, lifetimeSeconds: LIFETIME };
    expect(await store.write('existing', 'first', options)).toBe('written');
    expect(await store.write('existing', 'second', options)).toBe('conflict');
    expect(await store.write('existing', 'first', options)).toBe('conflict');
    expect({ ...(await row('existing')) }).toEqual({ payload: 'first', version: 1 });
  });

  it('does not write over a row with a version it has not read', async () => {
    await store.write('versioned', 'v1', { expectedVersion: undefined, lifetimeSeconds: LIFETIME });
    expect(await store.write('versioned', 'v2', { expectedVersion: 1, lifetimeSeconds: LIFETIME })).toBe('written');
    expect(await store.write('versioned', 'stale', { expectedVersion: 1, lifetimeSeconds: LIFETIME })).toBe('conflict');
    expect(await store.write('versioned', 'same', { expectedVersion: 2, lifetimeSeconds: LIFETIME })).toBe('written');
    expect({ ...(await row('versioned')) }).toEqual({ payload: 'same', version: 3 });
  });

  it('keeps a session written inside a transaction that rolls back, on the infrastructure connection', async () => {
    const infrastructure = new DatabaseSessionStore(
      { db: connections.infrastructure('default', { system: 'The sessions test', remedy: 'Use a pool of its own.' }), driver: 'mysql' },
      LIFETIME,
      new TestClock(),
    );
    await expect(
      connections.transaction(async () => {
        expect(await infrastructure.write('survivor', 'data', { expectedVersion: undefined, lifetimeSeconds: LIFETIME })).toBe('written');
        throw new Error('roll back');
      }),
    ).rejects.toThrow('roll back');
    expect(await infrastructure.read('survivor')).toEqual({ data: 'data', version: 1 });
  });

  for (const [column, type] of [['id', 'varchar(64) not null'], ['user_id', 'varchar(255) null']] as const) {
    for (const collation of ['utf8mb4_0900_ai_ci', 'utf8mb4_bin']) {
      it(`refuses sessions.${column} in ${collation} with D6, and writes nothing`, async () => {
        const alter = (to: string) => sql.raw(`alter table sessions modify ${column} ${type} collate ${to}`).execute(connections.get<any>());
        await alter(collation);
        try {
          const fresh = new DatabaseSessionStore({ db: connections.get<any>(), driver: 'mysql' }, LIFETIME, new TestClock());
          const options = { expectedVersion: undefined, lifetimeSeconds: LIFETIME };
          const refused = await fresh.write('refused', 'data', options).then(() => undefined, (error: unknown) => error as Error);
          expect(refused?.message).toMatch(new RegExp(`^\\[marmeon:D6\\] The column sessions\\.${column} has the collation "${collation}"`));
          expect(refused?.message).toContain('utf8mb4_0900_bin');
          expect(await row('refused')).toBeUndefined();
          for (const call of [() => fresh.read('x'), () => fresh.destroy('x'), () => fresh.destroyUser('x'), () => fresh.gc(1)]) await expect(call()).rejects.toThrow(/^\[marmeon:D6\]/);
          const count = await sql<{ n: string | number }>`select count(*) as n from sessions where id = 'refused'`.execute(connections.get<any>());
          expect(Number(count.rows[0]!.n)).toBe(0);
        } finally {
          await alter('utf8mb4_0900_bin');
        }
      });
    }
  }

  for (const column of ['id', 'user_id']) {
    it(`refuses sessions.${column} as a char in utf8mb4_0900_bin with D6, and writes nothing`, async () => {
      const type = column === 'id' ? 'not null' : 'null';
      const alter = (to: string) => sql.raw(`alter table sessions modify ${column} ${to}`).execute(connections.get<any>());
      await alter(`char(64) ${type} collate utf8mb4_0900_bin`);
      try {
        const fresh = new DatabaseSessionStore({ db: connections.get<any>(), driver: 'mysql' }, LIFETIME, new TestClock());
        const refused = await fresh.write('char-refused', 'data', { expectedVersion: undefined, lifetimeSeconds: LIFETIME }).then(() => undefined, (error: unknown) => error as Error);
        expect(refused?.message).toMatch(new RegExp(`^\\[marmeon:D6\\] The column sessions\\.${column} has the type "char"`));
        expect(await row('char-refused')).toBeUndefined();
      } finally {
        await alter(`${column === 'id' ? 'varchar(64)' : 'varchar(255)'} ${type} collate utf8mb4_0900_bin`);
      }
    });
  }

  it('prints a statement that can be run as it stands, and the store works after it', async () => {
    for (const column of ['id', 'user_id']) {
      const type = column === 'id' ? 'varchar(64) not null' : 'varchar(255) null';
      await sql.raw(`alter table sessions modify ${column} ${type} collate utf8mb4_0900_ai_ci`).execute(connections.get<any>());
      const fresh = new DatabaseSessionStore({ db: connections.get<any>(), driver: 'mysql' }, LIFETIME, new TestClock());
      const refused = await fresh.read('x').then(() => undefined, (error: unknown) => error as Error);
      const statement = /run (alter table .+ collate utf8mb4_0900_bin)\.$/.exec(refused?.message ?? '')?.[1];
      expect(statement, column).toContain(`modify \`${column}\` ${type} collate`);
      await sql.raw(statement!).execute(connections.get<any>());
      expect(await fresh.read('x')).toBeUndefined();
    }
  });

  it('runs the stub migration up and down through the Migrator', async () => {
    const { url, close } = await freshMysql({ root, record: true });
    const own = mysqlConnections(url);
    try {
      const exists = async () =>
        (await sql<{ name: string }>`select table_name as name from information_schema.tables where table_schema = database() and table_name = 'sessions'`.execute(own.get<any>())).rows.length === 1;
      expect(await exists()).toBe(true);
      const migrations = await migrator(own, root);
      await migrations.rollback();
      expect(await exists()).toBe(false);
      await migrations.migrate();
      expect(await exists()).toBe(true);
    } finally {
      await own.destroy();
      await close();
    }
  }, 60_000);
});
