import { TestClock } from '@marmeon/core/testing';
import { isUniqueViolation, Migrator, sql, type Connections } from '@marmeon/database';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseConnections, freshMysql, migrator, mysqlConnections } from '../__fixtures__/stores.ts';
import { DatabaseStore } from './database.ts';

// The cases that need a MySQL server: they run when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`). The contract every store
// shares is in stores.test.ts.
describe.runIf(process.env.MARMEON_TEST_MYSQL_URL !== undefined)('the database store on MySQL', () => {
  let root: string;
  let url: string;
  let dropDatabase: () => Promise<void>;
  const opened: Connections[] = [];

  beforeAll(async () => {
    // Made here, not when the suite is collected: a run without MySQL skips the suite and must leave nothing behind.
    root = workspaceTempDir('marmeon-cache-mysql-app-');
    ({ url, close: dropDatabase } = await freshMysql({ root }));
  }, 60_000);
  afterAll(async () => {
    for (const connections of opened) await connections.destroy();
    await dropDatabase();
  });

  /** A store with a connection pool of its own on the shared database — a second one is a second process's. */
  const open = (clock = new TestClock(), poolMax = 10) => {
    const connections = databaseConnections({ driver: 'mysql', url, poolMax });

    opened.push(connections);
    const db = connections.get<any>();

    return { store: new DatabaseStore({ db, driver: 'mysql' }, clock), db, clock };
  };
  const lockRow = async (db: ReturnType<typeof open>['db'], key: string) =>
    (
      await sql<{
        owner: string;
        expiration: string | number;
      }>`select owner, expiration from cache_locks where "key" = ${key}`.execute(db)
    ).rows[0];

  it('has no other unique key than the primary key — the upserts rely on it', async () => {
    const { db } = open();
    const { rows } = await sql<{
      table_name: string;
      index_name: string;
    }>`select table_name as table_name, index_name as index_name from information_schema.statistics
      where table_schema = database() and non_unique = 0 and table_name in ('cache', 'cache_locks') order by table_name, index_name`.execute(
      db,
    );

    expect(rows).toEqual([
      { table_name: 'cache', index_name: 'PRIMARY' },
      { table_name: 'cache_locks', index_name: 'PRIMARY' },
    ]);
  });

  describe('locks', () => {
    it('lets exactly one of two connections racing on a free key take it, 50 rounds', async () => {
      const [a, b] = [open(), open()];

      for (let round = 0; round < 50; round++) {
        const results = await Promise.all([
          a.store.lock(`race:${round}`, 'a', a.clock.now() + 60_000),
          b.store.lock(`race:${round}`, 'b', b.clock.now() + 60_000),
        ]);

        expect(results.filter(Boolean), `round ${round}`).toHaveLength(1);
        expect(await a.store.lockOwner(`race:${round}`)).toBe(results[0] ? 'a' : 'b');
      }
    }, 60_000);

    it('takes an expired lock over', async () => {
      const { store, clock } = open();

      expect(await store.lock('expiring', 'a', clock.now() + 1_000)).toBe(true);
      clock.travel({ seconds: 2 });
      expect(await store.lock('expiring', 'b', clock.now() + 60_000)).toBe(true);
      expect(await store.lockOwner('expiring')).toBe('b');
      expect(await store.unlock('expiring', 'a')).toBe(false);
    });

    it('never takes a live lock of another owner — its owner and expiry stay as they were', async () => {
      const { store, db, clock } = open();
      const until = clock.now() + 60_000;

      expect(await store.lock('live', 'a', until)).toBe(true);
      expect(await store.lock('live', 'b', until + 60_000)).toBe(false);
      expect(await store.lock('live', 'b', clock.now() - 1)).toBe(false);
      expect(Number((await lockRow(db, 'live'))!.expiration)).toBe(until);
      expect((await lockRow(db, 'live'))!.owner).toBe('a');
      expect(await store.lockOwner('live')).toBe('a');
      // The owner extends its own lock.
      expect(await store.lock('live', 'a', until + 5_000)).toBe(true);
      expect(Number((await lockRow(db, 'live'))!.expiration)).toBe(until + 5_000);
    });
  });

  describe('add', () => {
    it('returns false on a live key and leaves its value; true on an expired key', async () => {
      const { store, clock } = open();
      const until = clock.now() + 1_000;

      expect(await store.add('once', { value: 'first', expires: until })).toBe(true);
      expect(await store.add('once', { value: 'second', expires: clock.now() + 60_000 })).toBe(false);
      expect(await store.read('once')).toEqual({ value: 'first', expires: until });
      clock.travel({ seconds: 2 });
      expect(await store.add('once', { value: 'third', expires: null })).toBe(true);
      expect(await store.read('once')).toEqual({ value: 'third', expires: null });
    });
  });

  describe('increment', () => {
    /** Leaves a LAST_INSERT_ID behind on the connection, as an earlier call of the pool would have. */
    const stale = (db: ReturnType<typeof open>['db']) => sql`select last_insert_id(12345)`.execute(db);
    /** A store on one physical connection, so the stale value is the one its next statement meets. */
    const single = () => open(new TestClock(), 1);
    const countAfterStale = async ({ store, db }: ReturnType<typeof open>, key: string, by: number, expires: number | null) => {
      await stale(db);

      return store.increment(key, by, expires);
    };

    it('counts 50 parallel calls to 50 — each call gets its own number', async () => {
      const { store } = open();
      const results = await Promise.all(Array.from({ length: 50 }, () => store.increment('parallel', 1, null)));

      expect([...results].sort((x, y) => x - y)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
      expect((await store.read('parallel'))!.value).toBe(50);
    });

    it('refuses a step past the range without writing, whatever LAST_INSERT_ID the connection holds', async () => {
      const target = single();
      const until = target.clock.now() + 60_000;
      const MAX = Number.MAX_SAFE_INTEGER;

      await target.store.write('edge', { value: MAX, expires: until });
      expect(await countAfterStale(target, 'edge', 1, until + 1_000)).toBe(Number.POSITIVE_INFINITY);
      expect(await target.store.read('edge')).toEqual({ value: MAX, expires: until });
      await target.store.write('edge', { value: -MAX, expires: until });
      expect(await countAfterStale(target, 'edge', -1, until + 1_000)).toBe(Number.NEGATIVE_INFINITY);
      expect(await target.store.read('edge')).toEqual({ value: -MAX, expires: until });
      await target.store.write('edge', { value: MAX - 1, expires: until });
      expect(await countAfterStale(target, 'edge', 1, until + 1_000)).toBe(MAX);
      expect(await target.store.read('edge')).toEqual({ value: MAX, expires: until });
    });

    it('refuses a negative step whose refused sum has the high bit of its low 32-bit word set', async () => {
      const target = single();
      const until = target.clock.now() + 60_000;
      const MAX = Number.MAX_SAFE_INTEGER;

      await target.store.write('edge', { value: -MAX, expires: until });
      expect(await countAfterStale(target, 'edge', -(2 ** 31 + 5), until + 1_000)).toBe(Number.NEGATIVE_INFINITY);
      expect(await target.store.read('edge')).toEqual({ value: -MAX, expires: until });
      await target.store.write('edge', { value: MAX, expires: until });
      expect(await countAfterStale(target, 'edge', 2 ** 31 + 5, until + 1_000)).toBe(Number.POSITIVE_INFINITY);
    });

    it('starts at the first call on a key that is not there', async () => {
      const target = single();

      expect(await countAfterStale(target, 'fresh', 3, null)).toBe(3);
      expect(await countAfterStale(target, 'fresh-negative', -3, null)).toBe(-3);
      expect((await target.store.read('fresh-negative'))!.value).toBe(-3);
    });

    it('counts on a live number and keeps its expiry', async () => {
      const target = single();
      const until = target.clock.now() + 60_000;

      expect(await countAfterStale(target, 'live', 3, until)).toBe(3);
      expect(await countAfterStale(target, 'live', 2, until + 1_000)).toBe(5);
      expect(await target.store.read('live')).toEqual({ value: 5, expires: until });
    });

    it('starts over on an expired number, with the new expiry', async () => {
      const target = single();

      await target.store.write('expired', { value: 99, expires: target.clock.now() + 1_000 });
      target.clock.travel({ seconds: 2 });
      const restart = target.clock.now() + 10_000;

      expect(await countAfterStale(target, 'expired', 2, restart)).toBe(2);
      expect(await target.store.read('expired')).toEqual({ value: 2, expires: restart });
    });

    it('starts over on a live value that is no number, with the new expiry', async () => {
      const target = single();

      await target.store.write('text', { value: 'abc', expires: target.clock.now() + 60_000 });
      const shorter = target.clock.now() + 1_000;

      expect(await countAfterStale(target, 'text', 4, shorter)).toBe(4);
      expect(await target.store.read('text')).toEqual({ value: 4, expires: shorter });
    });

    it('counts on a live 0 — the sum equals the step — and keeps its expiry', async () => {
      const target = single();
      const until = target.clock.now() + 60_000;

      await target.store.write('zero', { value: 0, expires: until });
      expect(await countAfterStale(target, 'zero', 5, until + 1_000)).toBe(5);
      expect(await target.store.read('zero')).toEqual({ value: 5, expires: until });
    });

    it('counts below zero on a number that never expires', async () => {
      const target = single();

      expect(await countAfterStale(target, 'below', 3, null)).toBe(3);
      expect(await countAfterStale(target, 'below', -10, null)).toBe(-7);
      expect(await countAfterStale(target, 'below', -10, null)).toBe(-17);
      expect((await target.store.read('below'))!.value).toBe(-17);
    });

    it('starts over on a number of 19 digits', async () => {
      const target = single();

      await target.store.write('wide', { value: 1e18, expires: null });
      expect(await countAfterStale(target, 'wide', 2, null)).toBe(2);
    });

    it('answers 0 for 1 + -1, and the same count for a step of 0', async () => {
      const target = single();

      expect(await countAfterStale(target, 'cancel', 1, null)).toBe(1);
      expect(await countAfterStale(target, 'cancel', -1, null)).toBe(0);
      expect(await countAfterStale(target, 'cancel', 1, null)).toBe(1);
      expect(await countAfterStale(target, 'cancel', 0, null)).toBe(1);
      expect((await target.store.read('cancel'))!.value).toBe(1);
    });

    it('counts right on an isolated connection that every caller shares, whatever else runs on it', async () => {
      const connections = databaseConnections({ driver: 'mysql', url, poolMax: 2 });

      opened.push(connections);
      const isolated = await connections.isolate();

      try {
        const db = connections.infrastructure('default');
        const store = new DatabaseStore({ db, driver: 'mysql' }, new TestClock());

        await store.write('shared-a', { value: 100, expires: null });
        const results = await Promise.all(
          Array.from({ length: 60 }, async (_, i) => {
            if (i % 3 === 0) await stale(db);

            return {
              key: i % 2 === 0 ? 'shared-a' : 'shared-b',
              count: await store.increment(i % 2 === 0 ? 'shared-a' : 'shared-b', 1, null),
            };
          }),
        );
        const of = (key: string) =>
          results
            .filter((result) => result.key === key)
            .map((result) => result.count)
            .sort((x, y) => x - y);

        expect(of('shared-a')).toEqual(Array.from({ length: 30 }, (_, i) => 101 + i));
        expect(of('shared-b')).toEqual(Array.from({ length: 30 }, (_, i) => 1 + i));
      } finally {
        await isolated.rollback();
      }
    });
  });

  describe('survives a rollback of the app', () => {
    it('keeps a count, a lock and an add made inside a transaction that rolls back, on the infrastructure connection', async () => {
      const connections = databaseConnections({ driver: 'mysql', url, poolMax: 4 });

      opened.push(connections);
      const store = new DatabaseStore(
        {
          db: connections.infrastructure('default', { system: 'The cache test', remedy: 'Use a pool of its own.' }),
          driver: 'mysql',
        },
        new TestClock(),
      );

      await expect(
        connections.transaction(async () => {
          expect(await store.increment('rolled-back', 1, null)).toBe(1);
          expect(await store.increment('rolled-back', 1, null)).toBe(2);
          expect(await store.lock('rolled-back-lock', 'a', Date.now() + 60_000)).toBe(true);
          expect(await store.add('rolled-back-add', { value: 'kept', expires: null })).toBe(true);
          throw new Error('roll back');
        }),
      ).rejects.toThrow('roll back');
      expect((await store.read('rolled-back'))!.value).toBe(2);
      expect(await store.lockOwner('rolled-back-lock')).toBe('a');
      expect((await store.read('rolled-back-add'))!.value).toBe('kept');
    });
  });

  describe('locks taken and released in a loop', () => {
    it('throws no duplicate key and nothing but a deadlock', { timeout: 120_000 }, async () => {
      const pools = Array.from({ length: 12 }, () => databaseConnections({ driver: 'mysql', url, poolMax: 1 }));
      const clock = new TestClock();
      const failures: unknown[] = [];
      const attempt = async (work: () => Promise<unknown>) => {
        try {
          await work();
        } catch (error) {
          failures.push(error);
        }
      };

      try {
        const stores = pools.map((pool) => new DatabaseStore({ db: pool.get<any>(), driver: 'mysql' }, clock));

        await Promise.all(
          stores.map(async (store, i) => {
            for (let n = 0; n < 150; n++) {
              await attempt(() => store.lock('churn', `owner-${i}`, clock.now() + 60_000));
              await attempt(() => store.forceUnlock('churn'));
            }
          }),
        );
        // A deadlock that outlives its attempts is thrown as it is; nothing else may be thrown, the duplicate key least of all.
        expect(failures.filter((error) => isUniqueViolation(error)).map(String)).toEqual([]);
        expect(
          failures
            .filter(
              (error) => (error as { errno?: unknown }).errno !== 1213 || (error as { sqlState?: unknown }).sqlState !== '40001',
            )
            .map(String),
        ).toEqual([]);
      } finally {
        await Promise.all(pools.map((pool) => pool.destroy()));
      }
    });
  });

  describe('contenders for a row that was just deleted', () => {
    const contenders = 16;
    const rounds = 100;

    type Setup = (store: DatabaseStore, key: string, clock: TestClock) => Promise<void>;

    /** 16 stores of their own (a process each, as far as the server can tell) race on one key per round; one wins, none is rejected. */
    const race = async (
      name: string,
      setup: Setup,
      attempt: (store: DatabaseStore, key: string, i: number, clock: TestClock) => Promise<boolean>,
    ) => {
      const clock = new TestClock();
      const pools = Array.from({ length: contenders }, () => databaseConnections({ driver: 'mysql', url, poolMax: 1 }));
      const stores = pools.map((pool) => new DatabaseStore({ db: pool.get<any>(), driver: 'mysql' }, clock));

      try {
        for (let round = 0; round < rounds; round++) {
          const key = `${name}:${round}`;

          await setup(stores[0]!, key, clock);
          const settled = await Promise.allSettled(stores.map((store, i) => attempt(store, key, i, clock)));
          const rejected = settled.filter((result) => result.status === 'rejected');

          expect(
            rejected.map((result) => String(result.reason)),
            `round ${round}`,
          ).toEqual([]);
          expect(
            settled.filter((result) => result.status === 'fulfilled' && result.value),
            `round ${round}`,
          ).toHaveLength(1);
        }
      } finally {
        await Promise.all(pools.map((pool) => pool.destroy()));
      }
    };
    const lock = (store: DatabaseStore, key: string, i: number, clock: TestClock) =>
      store.lock(key, `owner-${i}`, clock.now() + 60_000);
    const add = (store: DatabaseStore, key: string, i: number, clock: TestClock) =>
      store.add(key, { value: i, expires: clock.now() + 60_000 });

    it('lets exactly one take an expired lock', { timeout: 120_000 }, () =>
      race('lock-expired', async (store, key, clock) => void (await store.lock(key, 'old', clock.now() - 1)), lock),
    );
    it('lets exactly one take a lock that was released', { timeout: 120_000 }, () =>
      race(
        'lock-released',
        async (store, key, clock) => {
          await store.lock(key, 'old', clock.now() + 60_000);
          await store.unlock(key, 'old');
        },
        lock,
      ),
    );
    it('lets exactly one add an expired key', { timeout: 120_000 }, () =>
      race('add-expired', (store, key, clock) => store.write(key, { value: 'old', expires: clock.now() - 1 }), add),
    );
    it('lets exactly one add a key that was forgotten', { timeout: 120_000 }, () =>
      race(
        'add-forgotten',
        async (store, key, clock) => {
          await store.write(key, { value: 'old', expires: clock.now() + 60_000 });
          await store.delete(key);
        },
        add,
      ),
    );
  });

  describe('keys', () => {
    it('round-trips a key of 767 and of 768 code points, astral ones included', async () => {
      const { store, clock } = open();

      for (const unit of ['k', '😀']) {
        for (const length of [767, 768]) {
          const key = unit.repeat(length);

          await store.write(key, { value: `${unit}${length}`, expires: null });
          expect(await store.read(key)).toEqual({ value: `${unit}${length}`, expires: null });
          expect(await store.lock(key, 'a', clock.now() + 1_000)).toBe(true);
          expect(await store.lockOwner(key)).toBe('a');
          expect(await store.unlock(key, 'a')).toBe(true);
          await store.delete(key);
          expect(await store.read(key)).toBeUndefined();
        }
      }
    });

    it('keeps two keys of 2000 code points that share their first 1000 apart — value and lock', async () => {
      const { store, clock } = open();
      const shared = 'x'.repeat(1000);
      const [one, two] = [`${shared}${'1'.repeat(1000)}`, `${shared}${'2'.repeat(1000)}`];

      await store.write(one, { value: 'one', expires: null });
      await store.write(two, { value: 'two', expires: null });
      expect((await store.read(one))!.value).toBe('one');
      expect((await store.read(two))!.value).toBe('two');
      expect(await store.add(one, { value: 'again', expires: null })).toBe(false);
      expect(await store.lock(one, 'a', clock.now() + 60_000)).toBe(true);
      expect(await store.lock(two, 'b', clock.now() + 60_000)).toBe(true);
      expect(await store.lockOwner(one)).toBe('a');
      expect(await store.lockOwner(two)).toBe('b');
      expect(await store.increment(`${one}!`, 1, null)).toBe(1);
    });
  });

  it('runs the stub migration up and down through the Migrator', async () => {
    const { url: own, close } = await freshMysql({ root, record: true });
    const connections = mysqlConnections(own);

    try {
      const tables = async () =>
        (
          await sql<{
            name: string;
          }>`select table_name as name from information_schema.tables where table_schema = database() and table_name in ('cache', 'cache_locks') order by 1`.execute(
            connections.get<any>(),
          )
        ).rows.map((row) => row.name);

      expect(await tables()).toEqual(['cache', 'cache_locks']);
      const migrations: Migrator = await migrator(connections, root);

      await migrations.rollback();
      expect(await tables()).toEqual([]);
      await migrations.migrate();
      expect(await tables()).toEqual(['cache', 'cache_locks']);
    } finally {
      await connections.destroy();
      await close();
    }
  }, 60_000);
});
