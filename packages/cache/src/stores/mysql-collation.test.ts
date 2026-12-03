import { TestClock } from '@marmeon/core/testing';
import { sql, type Connections } from '@marmeon/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { databaseConnections, freshMysql } from '../__fixtures__/stores.ts';
import { DatabaseStore } from './database.ts';

// Runs when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`): the tables of the store compare keys byte by byte, or the store refuses them.
describe.runIf(process.env.MARMEON_TEST_MYSQL_URL !== undefined)('the database store on MySQL, with key columns of another collation', () => {
  let connections: Connections;
  let dropDatabase: () => Promise<void>;

  beforeAll(async () => {
    const fresh = await freshMysql({ root: workspaceTempDir('marmeon-cache-collation-app-') });
    dropDatabase = fresh.close;
    connections = databaseConnections({ driver: 'mysql', url: fresh.url, poolMax: 3 });
  }, 60_000);
  afterAll(async () => {
    await connections.destroy();
    await dropDatabase();
  });

  const db = () => connections.get<any>();
  const COLUMNS = {
    'cache.key': (collation: string) => `alter table cache modify "key" varchar(768) not null collate ${collation}`,
    'cache_locks.key': (collation: string) => `alter table cache_locks modify "key" varchar(768) not null collate ${collation}`,
    'cache_locks.owner': (collation: string) => `alter table cache_locks modify owner varchar(255) not null collate ${collation}`,
  };
  const rows = async () => Number((await sql<{ n: string | number }>`select (select count(*) from cache) + (select count(*) from cache_locks) as n`.execute(db())).rows[0]!.n);

  /** Gives `column` the `collation` while `work` runs, and the right one back after it. */
  const collated = async (column: keyof typeof COLUMNS, collation: string, work: () => Promise<void>) => {
    await sql.raw(COLUMNS[column](collation)).execute(db());
    try {
      await work();
    } finally {
      await sql.raw(COLUMNS[column]('utf8mb4_0900_bin')).execute(db());
    }
  };

  const touch: Record<keyof typeof COLUMNS, (store: DatabaseStore) => Promise<unknown>> = {
    'cache.key': (store) => store.write('profile:aB3', { value: 1, expires: null }),
    'cache_locks.key': (store) => store.lock('profile:aB3', 'a', Date.now() + 60_000),
    'cache_locks.owner': (store) => store.lock('profile:aB3', 'a', Date.now() + 60_000),
  };

  for (const column of Object.keys(COLUMNS) as (keyof typeof COLUMNS)[]) {
    for (const collation of ['utf8mb4_0900_ai_ci', 'utf8mb4_bin']) {
      it(`refuses ${column} in ${collation} with D6, and writes nothing`, async () => {
        await collated(column, collation, async () => {
          const store = new DatabaseStore({ db: db(), driver: 'mysql' }, new TestClock());
          const refused = await touch[column](store).then(() => undefined, (error: unknown) => error as Error);
          expect(refused?.message).toMatch(new RegExp(`^\\[marmeon:D6\\] The column ${column.replace('.', '\\.')} has the collation "${collation}"`));
          expect(refused?.message).toContain('utf8mb4_0900_bin');
          expect(await rows()).toBe(0);
          // Every method is behind the check, the ones that only look included.
          for (const call of [() => store.read('k'), () => store.delete('k'), () => store.lockOwner('k'), () => store.unlock('k', 'a'), () => store.forceUnlock('k'), () => store.increment('k', 1, null), () => store.prune()]) {
            await expect(call()).rejects.toThrow(/^\[marmeon:D6\]/);
          }
        });
      });
    }
  }

  for (const column of Object.keys(COLUMNS) as (keyof typeof COLUMNS)[]) {
    it(`refuses ${column} as a char in utf8mb4_0900_bin with D6, and writes nothing — a char pads, so 'a' and 'a ' would be one key`, async () => {
      const [table, name] = column.split('.') as [string, string];
      const alter = (to: string) => sql.raw(`alter table ${table} modify ${name === 'key' ? '"key"' : name} ${to}`).execute(db());
      await alter('char(255) not null collate utf8mb4_0900_bin');
      try {
        const store = new DatabaseStore({ db: db(), driver: 'mysql' }, new TestClock());
        const refused = await touch[column](store).then(() => undefined, (error: unknown) => error as Error);
        expect(refused?.message).toMatch(new RegExp(`^\\[marmeon:D6\\] The column ${column.replace('.', '\\.')} has the type "char"`));
        expect(refused?.message).toContain('varchar');
        expect(await rows()).toBe(0);
      } finally {
        await alter(`${name === 'owner' ? 'varchar(255)' : 'varchar(768)'} not null collate utf8mb4_0900_bin`);
      }
    });
  }

  it('prints a statement that can be run as it stands, and the store works after it', async () => {
    for (const column of Object.keys(COLUMNS) as (keyof typeof COLUMNS)[]) {
      // A store that passed its check keeps the answer: each column gets a store of its own.
      const store = new DatabaseStore({ db: db(), driver: 'mysql' }, new TestClock());
      await sql.raw(COLUMNS[column]('utf8mb4_0900_ai_ci')).execute(db());
      const refused = await touch[column](store).then(() => undefined, (error: unknown) => error as Error);
      const statement = /run (alter table .+ collate utf8mb4_0900_bin)\.$/.exec(refused?.message ?? '')?.[1];
      expect(statement, column).toMatch(/^alter table \w+ modify `(key|owner)` varchar\(\d+\) not null collate/);
      await sql.raw(statement!).execute(db());
      await touch[column](store);
      await sql`delete from cache`.execute(db());
      await sql`delete from cache_locks`.execute(db());
    }
  });

  it('checks again after a refusal, and works once the column is right', async () => {
    const store = new DatabaseStore({ db: db(), driver: 'mysql' }, new TestClock());
    await collated('cache.key', 'utf8mb4_0900_ai_ci', async () => {
      await expect(store.write('k', { value: 1, expires: null })).rejects.toThrow(/^\[marmeon:D6\]/);
    });
    await store.write('k', { value: 1, expires: null });
    expect((await store.read('k'))!.value).toBe(1);
    // Keys that differ in case stay two keys.
    await store.write('profile:aB3', { value: 'a', expires: null });
    await store.write('profile:Ab3', { value: 'b', expires: null });
    expect((await store.read('profile:aB3'))!.value).toBe('a');
    expect((await store.read('profile:Ab3'))!.value).toBe('b');
  });
});
