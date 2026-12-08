import type { Application, ModuleDefinition } from '@marmeon/core';
import { describe, afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import { freshConnections, silent, MYSQL_URL } from './__fixtures__/databases.ts';
import type { FixtureTables } from './__fixtures__/tables.ts';
import { Connections, Migrator, Repository } from './index.ts';
import { retryDeadlock } from './internal.ts';
import { migratorConnection } from './migrator-connection.ts';

// Runs where the server is (MARMEON_TEST_MYSQL_URL, `pnpm test:mysql`). A refresh test is `connections.isolate()`: its transaction is the one InnoDB rolls back when
// work of the test is the victim of a writer on another pool, and a retry would meet a refusal (D24) in place of the deadlock.

type Tables = FixtureTables & { lockers: { id: number; v: number } };
class UserRepository extends Repository<'users', FixtureTables> {
  static table = 'users' as const;
}
const modules: ModuleDefinition[] = [{ name: 'auth', migrations: new URL('./__fixtures__/migrations/auth/', import.meta.url) }];

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));

  return { promise, resolve };
};

function within<T>(promise: Promise<T>, what: string, ms = 30_000): Promise<T> {
  let timer: NodeJS.Timeout;

  return Promise.race([
    promise,
    new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what}: no answer in ${ms} ms`)), ms))),
  ]).finally(() => clearTimeout(timer));
}

describe.runIf(MYSQL_URL !== undefined)('a deadlock inside connections.isolate() on mysql', () => {
  let isolated: Connections;
  let other: Connections;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ connections: isolated, close } = await freshConnections('mysql'));
    await new Migrator({ modules, root: '/' } as unknown as Application, isolated).migrate();
    // A second pool on the same database: not isolated, so its transactions are real ones.
    other = new Connections({ connections: { default: isolated.options() }, root: '/', logger: silent });
    await migratorConnection(isolated)
      .schema.createTable('lockers')
      .addColumn('id', 'integer', (c) => c.primaryKey())
      .addColumn('v', 'integer', (c) => c.notNull())
      .execute();
  });
  afterAll(async () => {
    await other.destroy();
    await close();
  });
  beforeEach(async () => {
    const db = other.get<Tables>();

    await db.deleteFrom('lockers').execute();
    await db.deleteFrom('users').execute();
    // Rows 1 and 2 are the two that cross; the others make the writer of the other pool the heavier transaction, so the isolated one is the victim.
    await db
      .insertInto('lockers')
      .values(Array.from({ length: 40 }, (_, index) => ({ id: index + 1, v: 0 })))
      .execute();
  });

  const errnoOf = (error: unknown) => (error as { errno?: number }).errno;

  it('is thrown as the deadlock, once, by retryDeadlock around a connections.transaction()', async () => {
    const isolation = await isolated.isolate();
    const aHolds = deferred();
    const bHolds = deferred();
    let attempts = 0;
    const writer = other.transaction(async (trx) => {
      const db = trx as unknown as ReturnType<typeof other.get<Tables>>;

      for (let id = 10; id < 40; id++) await db.updateTable('lockers').set({ v: 1 }).where('id', '=', id).execute();
      await db.updateTable('lockers').set({ v: 1 }).where('id', '=', 2).execute();
      bHolds.resolve();
      await aHolds.promise;
      await db.updateTable('lockers').set({ v: 1 }).where('id', '=', 1).execute();
    });

    writer.catch(() => bHolds.resolve());
    try {
      const run = retryDeadlock(async () => {
        attempts++;
        await isolated.transaction(async () => {
          const db = isolated.get<Tables>();

          await db.updateTable('lockers').set({ v: 2 }).where('id', '=', 1).execute();
          if (attempts === 1) {
            aHolds.resolve();
            await bHolds.promise;
          }

          await db.updateTable('lockers').set({ v: 2 }).where('id', '=', 2).execute();
        });
      });
      const outcome = await within(
        run.then(
          () => undefined,
          (error: unknown) => error,
        ),
        'the isolated run',
      );

      expect(errnoOf(outcome), String((outcome as Error)?.message)).toBe(1213);
      expect((outcome as { sqlState?: string }).sqlState).toBe('40001');
      expect(attempts, 'the work ran once: the deadlock ended the isolation, a retry would have met a refusal').toBe(1);
      await within(writer, 'the writer of the other pool');
      // What comes after the lost transaction stays refused.
      await expect(isolated.get<Tables>().selectFrom('lockers').select('v').execute()).rejects.toThrow(/D24/);
      expect((await isolation.rollback()).ended).toBe(true);
    } finally {
      aHolds.resolve();
      await Promise.allSettled([writer]);
      await isolation.rollback().catch(() => undefined);
    }
  }, 90_000);

  it('is thrown as the deadlock, once, by the row-by-row insertMissing()', async () => {
    const users = new UserRepository(isolated);
    const a = { name: 'A', email: 'a@example.com' };
    const b = { name: 'B', email: 'b@example.com' };

    await users.insertMissing([{ name: 'Warm', email: 'warm@example.com' }], { on: ['email'] });
    const isolation = await isolated.isolate();
    const holding = deferred();
    const waiting = deferred();
    const writer = other.transaction(async (trx) => {
      const db = trx as unknown as ReturnType<typeof other.get<Tables>>;

      await db
        .insertInto('users')
        .values(Array.from({ length: 30 }, (_, index) => ({ name: 'Filler', email: `filler-${index}@example.com` })))
        .execute();
      await db.insertInto('users').values(b).execute();
      holding.resolve();
      await waiting.promise;
      await db.insertInto('users').values(a).execute();
    });

    writer.catch(() => holding.resolve());
    // `transaction()` runs once for each run of the row-by-row write on the repository that runs it: a second call would be a retry. The writer's own calls are on `other`.
    const runs = vi.spyOn(Repository.prototype, 'transaction');

    try {
      await within(holding.promise, 'the writer holding b@');
      const missing = users.insertMissing([a, b], { on: ['email'] });
      const outcome = missing.then(
        () => undefined,
        (error: unknown) => error,
      );

      // The cycle needs a@ written by insertMissing(): a locking read with NOWAIT fails at once (3572) while the isolation holds it uncommitted.
      for (let polls = 0; ; polls++) {
        if (polls >= 1000) throw new Error('insertMissing() never wrote a@: the scenario did not start');
        const held = await other
          .transaction(
            async (trx) => void (await sql`select id from users where email = ${a.email} for share nowait`.execute(trx)),
            { isolationLevel: 'read committed' },
          )
          .then(
            () => false,
            (error: unknown) => {
              if (errnoOf(error) === 3572) return true;
              throw error;
            },
          );

        if (held) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      waiting.resolve();
      const error = await within(outcome, 'the isolated insertMissing()');

      expect(errnoOf(error), String((error as Error)?.message)).toBe(1213);
      expect(
        runs.mock.contexts.filter((context) => context === users),
        'the write ran once',
      ).toHaveLength(1);
      await within(writer, 'the writer of the other pool');
      await expect(isolated.get<Tables>().selectFrom('users').select('id').execute()).rejects.toThrow(/D24/);
      expect((await isolation.rollback()).ended).toBe(true);
    } finally {
      runs.mockRestore();
      waiting.resolve();
      await Promise.allSettled([writer]);
      await isolation.rollback().catch(() => undefined);
    }
  }, 90_000);
});
