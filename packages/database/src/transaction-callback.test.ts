import { DummyDriver, Kysely, SqliteAdapter, SqliteIntrospector, SqliteQueryCompiler, TransactionBuilder } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { freshConnections } from './__fixtures__/databases.ts';
import type { Connections } from './connections.ts';
import { claimCallbackMark, currentCallbackMark, insideCallback, runAsCallback } from './transaction-callback.ts';

// SQLite only: the wrapper sits on Kysely's TransactionBuilder, which no dialect changes.
describe('the mark of a db.transaction() callback', () => {
  let connections: Connections;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections('sqlite', { managed: false }));
  });

  afterAll(async () => {
    await close();
  });

  it('is set inside the callback, and the mark of a nested db.transaction() has the outer one as its parent', async () => {
    const marks: Array<ReturnType<typeof currentCallbackMark>> = [];

    // Inside a transaction() the nested db.transaction() joins it as a savepoint; on a lone SQLite connection it could not run otherwise.
    await connections.transaction(async () => {
      await connections
        .get()
        .transaction()
        .execute(async () => {
          marks.push(currentCallbackMark());
          await connections
            .get()
            .transaction()
            .execute(async () => {
              marks.push(currentCallbackMark());
            });
        });
    });

    const [outer, inner] = marks;

    expect(outer).toBeDefined();
    expect(inner).toBeDefined();
    expect(inner).not.toBe(outer);
    expect(inner!.parent).toBe(outer);
    expect(insideCallback(outer!)).toBe(false);
  });

  it('never reaches the caller of an un-awaited execute(), right after the call or after an await', async () => {
    const run = connections
      .get()
      .transaction()
      .execute(async () => {});

    expect(currentCallbackMark()).toBeUndefined();
    await Promise.resolve();
    expect(currentCallbackMark()).toBeUndefined();
    await run;
    expect(currentCallbackMark()).toBeUndefined();
  });

  it('never reaches the caller on a db.connection() handle, where Kysely begins synchronously in the caller (the path an enterWith design fails)', async () => {
    await connections
      .get()
      .connection()
      .execute(async (handle) => {
        const run = handle.transaction().execute(async () => {});

        expect(currentCallbackMark()).toBeUndefined();
        await Promise.resolve();
        expect(currentCallbackMark()).toBeUndefined();
        await run;
        expect(currentCallbackMark()).toBeUndefined();
      });
  });

  it("leaves the caller's store unchanged around db.startTransaction(), which runs under a claimed mark", async () => {
    const trx = await connections.get().startTransaction().execute();

    expect(currentCallbackMark()).toBeUndefined();
    await trx.commit().execute();
    expect(currentCallbackMark()).toBeUndefined();
  });

  it('is claimed once', async () => {
    // Kysely without Marmeon's driver: the driver itself claims the mark of a transaction it begins.
    const bare = new Kysely<object>({
      dialect: {
        createAdapter: () => new SqliteAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (db) => new SqliteIntrospector(db),
        createQueryCompiler: () => new SqliteQueryCompiler(),
      },
    });

    await bare.transaction().execute(async () => {
      const mark = currentCallbackMark();

      expect(mark).toBeDefined();
      // The callback claimed it before it ran: a begin inside it is no begin of this execute().
      expect(claimCallbackMark()).toBeUndefined();
    });
    expect(claimCallbackMark()).toBeUndefined();
    runAsCallback(() => {
      const mark = currentCallbackMark();

      expect(claimCallbackMark()).toBe(mark);
      expect(claimCallbackMark()).toBeUndefined();
    });
  });

  it('keeps no chain of finished marks: a poller that starts its next db.transaction() from the callback of the last one stays at a bounded depth', async () => {
    const bare = new Kysely<object>({
      dialect: {
        createAdapter: () => new SqliteAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (db) => new SqliteIntrospector(db),
        createQueryCompiler: () => new SqliteQueryCompiler(),
      },
    });
    const depths: number[] = [];
    let finished!: () => void;
    const done = new Promise<void>((resolve) => (finished = resolve));
    const poll = (left: number): Promise<void> =>
      bare.transaction().execute(async () => {
        let depth = 0;

        for (let mark = currentCallbackMark(); mark; mark = mark.parent) depth++;
        depths.push(depth);
        if (left > 0) setImmediate(() => void poll(left - 1));
        else finished();
      });

    await poll(300);
    await done;
    await new Promise((resolve) => setImmediate(resolve));

    expect(depths).toHaveLength(301);
    expect(Math.max(...depths)).toBeLessThanOrEqual(3);
  });

  it('is wrapped once, and one store serves two copies of the module', async () => {
    const before = TransactionBuilder.prototype.execute;

    vi.resetModules();
    const copy = await import('./transaction-callback.ts');

    expect(copy.currentCallbackMark).not.toBe(currentCallbackMark);
    expect(TransactionBuilder.prototype.execute).toBe(before);
    await connections
      .get()
      .transaction()
      .execute(async () => {
        expect(copy.currentCallbackMark()).toBeDefined();
        expect(copy.currentCallbackMark()).toBe(currentCallbackMark());
      });
  });
});
