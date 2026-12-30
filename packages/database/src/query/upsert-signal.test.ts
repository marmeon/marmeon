import { setTimeout as sleep } from 'node:timers/promises';
import { sql as raw } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drivers } from '../__fixtures__/databases.ts';
import type { Connections, QueryEvent } from '../connections.ts';
import { migrated, type UpsertedTables } from './__fixtures__/written.ts';
import { databaseOf } from './index.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

describe.each(drivers)('the signal of an insert or update, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let log: QueryEvent[];
  const reason = new Error('enough');
  const db = () => databaseOf<UpsertedTables>(connections);
  const byEmail = (rows: object[], on = db()) =>
    (on as any)
      .insertInto('upserted')
      .values(rows)
      .onConflict((t: any) => t.email)
      .doUpdate((_: any, excluded: any) => ({ visits: excluded.visits }));
  const visits = async () =>
    (
      await db()
        .from('upserted')
        .orderBy((t) => t.email)
        .select((t) => ({ email: t.email, visits: t.visits }))
        .rows()
    ).map((row) => [row.email, row.visits]);

  beforeAll(async () => {
    ({ connections, close } = await migrated(driver, 'upserted', 'upsert_signal'));
    connections.onQuery((event) => void log?.push(event));
  });
  afterAll(() => close());
  beforeEach(async () => {
    await db().deleteFrom('upserted').all().run();
    await db().insertInto('upserted').values({ email: 'a', visits: 1, code: 5 }).run();
    log = [];
  });

  /** Aborts once the server answered the first insert, before its caller is told. */
  async function abortedByAnswer(run: (signal: AbortSignal) => Promise<unknown>): Promise<QueryEvent[]> {
    const stop = new AbortController();
    const inserts: QueryEvent[] = [];
    const off = connections.onQuery((event) => {
      if (!event.sql.startsWith('insert')) return;
      inserts.push(event);
      stop.abort(reason);
    });

    try {
      await expect(run(stop.signal)).rejects.toBe(reason);
    } finally {
      off();
    }

    return inserts;
  }

  it('that is aborted already sends nothing', async () => {
    const signal = AbortSignal.abort(reason);
    const upsert = byEmail([{ email: 'a', visits: 2 }]);

    await expect(upsert.run({ signal })).rejects.toBe(reason);
    if (driver !== 'mysql') await expect(upsert.returning((t: any) => ({ id: t.id })).rows({ signal })).rejects.toBe(reason);
    expect(log).toEqual([]);
  });

  it('that is never aborted changes nothing', async () => {
    const { signal } = new AbortController();

    expect(
      await byEmail([
        { email: 'a', visits: 2 },
        { email: 'b', visits: 3 },
      ]).run({ signal }),
    ).toBe(2);
    expect(await visits()).toEqual([
      ['a', 2],
      ['b', 3],
    ]);
  });

  it('gives its reason as it is, also one that reads like two rows of one key', async () => {
    const same = Object.assign(new Error('enough'), { code: '21000', routine: 'ExecOnConflictUpdate' });

    await expect(byEmail([{ email: 'a', visits: 2 }]).run({ signal: AbortSignal.abort(same) })).rejects.toBe(same);
  });

  it('wins over the error for a value that another unique index holds', async () => {
    const taken = byEmail([{ email: 'b', visits: 2, code: 5 }]);

    await expect(taken.run()).rejects.not.toBe(reason);
    const [failed] = await abortedByAnswer((signal) => taken.run({ signal }));

    expect(failed!.error).toBeDefined();
    expect(await visits()).toEqual([['a', 1]]);
  });

  // MySQL reports the check for two rows of one key as failed with this number too where `KILL QUERY` ends it.
  it.runIf(driver === 'mysql')('wins over the error for two rows of one key', async () => {
    // The column of a migration keeps the two apart, so the check would find nothing.
    await raw`alter table upserted modify email varchar(255) collate utf8mb4_0900_ai_ci not null`.execute(connections.get<any>());
    const twice = byEmail([
      { email: 'b', visits: 2 },
      { email: 'B', visits: 3 },
    ]);

    await expect(twice.run()).rejects.toThrow('Two rows of this insert have the same value');
    const [failed] = await abortedByAnswer((signal) => twice.run({ signal }));

    expect(failed!.error).toMatchObject({ errno: 1411 });
    expect(await visits()).toEqual([['a', 1]]);
  });

  // SQLite has one connection, so what waits for it can be seen to wait.
  it.runIf(driver === 'sqlite')(
    'an insert of rows with different columns stops waiting for the connection when its signal fires',
    async () => {
      const stop = new AbortController();
      const held = Promise.withResolvers<void>();
      const begun = Promise.withResolvers<void>();
      const other = connections
        .get<any>()
        .transaction()
        .execute(async () => {
          begun.resolve();
          await held.promise;
        });

      await begun.promise;
      const insert = db()
        .insertInto('upserted')
        .values([{ email: 'x' }, { email: 'y', name: 'n' }])
        .run({ signal: stop.signal })
        .then(
          () => 'written',
          (error: unknown) => error,
        );

      stop.abort(reason);
      // While the other transaction is open. The bound only lets the test end where the insert still waits.
      const answer = await Promise.race([insert, sleep(2000, 'still waiting')]);

      held.resolve();
      await other;
      await insert;
      expect(answer).toBe(reason);
      expect(await visits()).toEqual([['a', 1]]);
    },
  );

  it.runIf(driver === 'sqlite')('tells an upsert of several statements only once it was taken back', async () => {
    await connections.transaction(async () => {
      const inserts = await abortedByAnswer((signal) =>
        byEmail([
          { email: 'a', visits: 2 },
          { email: 'b', visits: 3, name: 'B' },
        ]).run({ signal }),
      );

      expect(inserts).toHaveLength(1);
      expect(inserts[0]!.error).toBeUndefined();
      // Not into the savepoint of the upsert.
      await db().insertInto('upserted').values({ email: 'c', visits: 4 }).run();
    });

    expect(await visits()).toEqual([
      ['a', 1],
      ['c', 4],
    ]);
  });
});
