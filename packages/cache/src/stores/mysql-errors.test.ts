import { TestClock } from '@marmeon/core/testing';
import { sql } from '@marmeon/database';
import { afterEach, describe, expect, it } from 'vitest';
import { databaseConnections } from '../__fixtures__/stores.ts';
import { DatabaseStore } from './database.ts';

const CACHE = 'create table cache ("key" text primary key, value text, expiration integer)';
const LOCKS = 'create table cache_locks ("key" text primary key, owner text, expiration integer)';
const refuseInserts = (table: string) => `create trigger refuse_insert before insert on ${table} begin select raise(abort, 'insert refused'); end`;

type Db = ReturnType<ReturnType<typeof databaseConnections>['get']>;

/** `db`, whose first `count` statements that match `statement` (inserts into the cache tables by default) fail with `error`; `inserts()` says how many were tried. */
function failingInserts(db: Db, count: number, error: () => Error, statement = /^insert into cache(_locks)? /): { db: Db; inserts: () => number } {
  let tried = 0;
  const bound = (target: object, property: string | symbol) => {
    const value: unknown = Reflect.get(target, property, target);
    return typeof value === 'function' ? value.bind(target) : value;
  };
  const executor = (real: object) =>
    new Proxy(real, {
      get: (target, property) =>
        property === 'executeQuery'
          ? async (query: { sql: string }, ...rest: unknown[]) => {
              if (statement.test(query.sql) && tried++ < count) throw error();
              return (Reflect.get(target, property, target) as (...args: unknown[]) => unknown).call(target, query, ...rest);
            }
          : bound(target, property),
    });
  const proxy = new Proxy(db as object, { get: (target, property) => (property === 'getExecutor' ? () => executor((target as { getExecutor(): object }).getExecutor()) : bound(target, property)) });
  return { db: proxy as Db, inserts: () => tried };
}

const deadlock = () => Object.assign(new Error('Deadlock found when trying to get lock; try restarting transaction'), { errno: 1213, sqlState: '40001' });

// The MySQL branch driven over SQLite: tables that make its INSERT fail, and a connection that fails it the way InnoDB does.
describe('the database store on MySQL, when a statement fails', () => {
  const opened: ReturnType<typeof databaseConnections>[] = [];
  afterEach(async () => {
    for (const connections of opened.splice(0)) await connections.destroy();
  });

  const open = async (...statements: string[]) => {
    const connections = databaseConnections({ driver: 'sqlite', database: ':memory:' });
    opened.push(connections);
    const db = connections.get<any>();
    for (const statement of statements) await sql.raw(statement).execute(db);
    return db;
  };
  const storeOn = (db: Db) => new DatabaseStore({ db, driver: 'mysql' }, new TestClock());
  const future = () => Date.now() + 60_000;

  describe('for another reason than a duplicate key or a deadlock', () => {
    it('rejects an add whose insert fails, though a live row is there', async () => {
      const db = await open(CACHE, "insert into cache (\"key\", value, expiration) values ('k', '1', null)");
      await sql.raw(refuseInserts('cache')).execute(db);
      await expect(storeOn(db).add('k', { value: 2, expires: null })).rejects.toThrow(/insert refused/);
    });

    it('rejects a lock whose insert fails, though another owner holds it', async () => {
      const db = await open(LOCKS);
      await sql`insert into cache_locks ("key", owner, expiration) values ('k', 'b', ${future()})`.execute(db);
      await sql.raw(refuseInserts('cache_locks')).execute(db);
      await expect(storeOn(db).lock('k', 'a', future())).rejects.toThrow(/insert refused/);
    });
  });

  describe('as a deadlock victim', () => {
    it('adds and locks again when no live row is there', async () => {
      const cache = failingInserts(await open(CACHE), 1, deadlock);
      expect(await storeOn(cache.db).add('k', { value: 1, expires: null })).toBe(true);
      expect(cache.inserts()).toBe(2);
      const locks = failingInserts(await open(LOCKS), 1, deadlock);
      expect(await storeOn(locks.db).lock('k', 'a', future())).toBe(true);
      expect(locks.inserts()).toBe(2);
    });

    it('answers by the live row: an add is false, a lock is its owner\'s', async () => {
      const cacheDb = await open(CACHE, "insert into cache (\"key\", value, expiration) values ('k', '1', null)");
      expect(await storeOn(failingInserts(cacheDb, 100, deadlock).db).add('k', { value: 2, expires: null })).toBe(false);
      const lockDb = await open(LOCKS);
      await sql`insert into cache_locks ("key", owner, expiration) values ('mine', 'a', ${future()}), ('theirs', 'b', ${future()})`.execute(lockDb);
      const store = storeOn(failingInserts(lockDb, 100, deadlock).db);
      expect(await store.lock('mine', 'a', future())).toBe(true);
      expect(await store.lock('theirs', 'a', future())).toBe(false);
    });

    it('answers a lock with false when every attempt ends in a duplicate key and no lock is there', async () => {
      const duplicate = () => Object.assign(new Error('Duplicate entry'), { errno: 1062, sqlState: '23000' });
      const locks = failingInserts(await open(LOCKS), 100, duplicate);
      expect(await storeOn(locks.db).lock('k', 'a', future())).toBe(false);
      expect(locks.inserts()).toBe(3);
    });

    it('throws the deadlock when three attempts end in it', async () => {
      const cache = failingInserts(await open(CACHE), 3, deadlock);
      await expect(storeOn(cache.db).add('k', { value: 1, expires: null })).rejects.toMatchObject({ errno: 1213 });
      expect(cache.inserts()).toBe(3);
      const locks = failingInserts(await open(LOCKS), 3, deadlock);
      await expect(storeOn(locks.db).lock('k', 'a', future())).rejects.toMatchObject({ errno: 1213 });
      expect(locks.inserts()).toBe(3);
    });

    it('deletes again for unlock and forceUnlock, and throws the deadlock when three attempts end in it', async () => {
      const deleteLock = /^delete from cache_locks where "key" = \? and owner/;
      const deleteAny = /^delete from cache_locks where "key" = \?$/;
      const held = async (): Promise<Db> => {
        const db = await open(LOCKS);
        await sql`insert into cache_locks ("key", owner, expiration) values ('k', 'a', ${future()})`.execute(db);
        return db;
      };
      const left = async (db: Db) => (await sql<{ n: number }>`select count(*) as n from cache_locks`.execute(db)).rows[0]!.n;

      const once = failingInserts(await held(), 1, deadlock, deleteLock);
      expect(await storeOn(once.db).unlock('k', 'a')).toBe(true);
      expect(once.inserts()).toBe(2);
      expect(await left(once.db)).toBe(0);
      const forced = failingInserts(await held(), 1, deadlock, deleteAny);
      await storeOn(forced.db).forceUnlock('k');
      expect(forced.inserts()).toBe(2);
      expect(await left(forced.db)).toBe(0);

      const unlocking = failingInserts(await held(), 3, deadlock, deleteLock);
      await expect(storeOn(unlocking.db).unlock('k', 'a')).rejects.toMatchObject({ errno: 1213 });
      expect(unlocking.inserts()).toBe(3);
      const forcing = failingInserts(await held(), 3, deadlock, deleteAny);
      await expect(storeOn(forcing.db).forceUnlock('k')).rejects.toMatchObject({ errno: 1213 });
      expect(forcing.inserts()).toBe(3);
      expect(await left(forcing.db)).toBe(1);
    });

    it('does not retry a lock wait timeout (1205), nor a 1213 without its SQLSTATE', async () => {
      for (const error of [() => Object.assign(new Error('Lock wait timeout'), { errno: 1205, sqlState: 'HY000' }), () => Object.assign(new Error('Deadlock'), { errno: 1213 })]) {
        const cache = failingInserts(await open(CACHE), 1, error);
        await expect(storeOn(cache.db).add('k', { value: 1, expires: null })).rejects.toThrow();
        expect(cache.inserts()).toBe(1);
        const locks = failingInserts(await open(LOCKS), 1, error);
        await expect(storeOn(locks.db).lock('k', 'a', future())).rejects.toThrow();
        expect(locks.inserts()).toBe(1);
        for (const [statement, release] of [
          [/^delete from cache_locks where "key" = \? and owner/, (store: DatabaseStore) => store.unlock('k', 'a')],
          [/^delete from cache_locks where "key" = \?$/, (store: DatabaseStore) => store.forceUnlock('k')],
        ] as const) {
          const db = await open(LOCKS);
          await sql`insert into cache_locks ("key", owner, expiration) values ('k', 'a', ${future()})`.execute(db);
          const held = failingInserts(db, 1, error, statement);
          await expect(release(storeOn(held.db))).rejects.toThrow();
          expect(held.inserts()).toBe(1);
        }
      }
    });
  });
});
