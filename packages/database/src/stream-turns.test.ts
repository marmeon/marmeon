import { setTimeout as sleep } from 'node:timers/promises';
import { sql, type Kysely, type KyselyPlugin } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drivers, freshConnections } from './__fixtures__/databases.ts';
import type { Connections } from './index.ts';
import type { Transaction } from './builder.ts';

// A stream that is read no further must not keep its connection from the queries that need it. Each case has a short timeout: a
// regression fails instead of hanging.
// The MySQL cases run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.

// Marmeon's Postgres dialect has no cursor, so `.stream()` is not available there: the turns of a stream are covered with a fake connection in serial-queries.test.ts.
const streaming = drivers.filter((driver) => driver !== 'pgsql');

/** A hang is a failure, not a stuck suite. */
function within<T>(promise: Promise<T>, ms = 3000): Promise<T> {
  return Promise.race([promise, sleep(ms).then(() => Promise.reject(new Error(`hung for ${ms} ms`)))]);
}

const ENDED = /\[marmeon:D33\]/;
const noPlugin: KyselyPlugin = {
  transformQuery: ({ node }) => node,
  transformResult: async ({ result }) => result,
};
const SHORT = 5000;

describe.each(streaming)('a stream that is not read to its end, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<any>;
  /** The schema the table is in, for `withSchema()`. */
  let schema: string;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    db = connections.get();
    schema = driver === 'sqlite' ? 'main' : (await sql<{ name: string }>`select database() as name`.execute(db)).rows[0]!.name;
    await sql`create table streamed (id integer primary key, title varchar(40) not null)`.execute(db);
  });
  afterAll(() => close());
  beforeEach(async () => {
    await db.deleteFrom('streamed').execute();
    for (let id = 1; id <= 5; id++)
      await db
        .insertInto('streamed')
        .values({ id, title: `row ${id}` })
        .execute();
  });

  const titles = (on: Kysely<any>) =>
    on
      .selectFrom('streamed')
      .select('title')
      .orderBy('id')
      .execute()
      .then((rows) => rows.map((row) => row.title));
  /** A stream of one row per chunk, read once. */
  const abandoned = async (on: Kysely<any>) => {
    const iterator = on.selectFrom('streamed').select('title').orderBy('id').stream(1)[Symbol.asyncIterator]();

    expect(await iterator.next()).toMatchObject({ value: { title: 'row 1' } });

    return iterator;
  };

  it(
    'lets another query on the database run, and on its one connection fails the next read with D33',
    async () => {
      const iterator = await abandoned(db);

      expect(await titles(db)).toHaveLength(5);
      if (driver === 'sqlite') {
        await expect(iterator.next()).rejects.toThrow(ENDED);
      } else {
        // A pool gives the other query a connection of its own: nothing waits for the stream's, which stays readable.
        expect(await iterator.next()).toMatchObject({ value: { title: 'row 2' } });
      }

      // Leaving the stream is harmless, ended or not.
      expect(await iterator.return?.()).toMatchObject({ done: true });
    },
    SHORT,
  );

  it(
    'commits the transaction whose stream (of the transaction handle) is not read to its end, and fails the next read',
    async () => {
      let iterator!: AsyncIterator<unknown>;

      await connections.transaction(async (trx: Transaction<any>) => {
        await trx.insertInto('streamed').values({ id: 100, title: 'inside' }).execute();
        iterator = await abandoned(trx);
      });
      expect(await titles(db)).toContain('inside');
      await expect(iterator.next()).rejects.toThrow(ENDED);
    },
    SHORT,
  );

  it(
    'commits the transaction whose stream (of the connection, in the transaction) is not read to its end, and fails the next read',
    async () => {
      let iterator!: AsyncIterator<unknown>;

      await connections.transaction(async () => {
        await db.insertInto('streamed').values({ id: 100, title: 'inside' }).execute();
        iterator = await abandoned(db);
      });
      expect(await titles(db)).toContain('inside');
      await expect(iterator.next()).rejects.toThrow(ENDED);
      // The connection is free again, for a transaction after it.
      await connections.transaction(() => db.insertInto('streamed').values({ id: 101, title: 'after' }).execute());
      expect(await titles(db)).toContain('after');
    },
    SHORT,
  );

  // A query on the handle the stream was opened on waits in Kysely's queue for that handle until the stream ends, so it cannot end the stream: the cases send it to the other one.
  it.each([
    ['the handle', 'the connection'],
    ['the connection', 'the handle'],
    ['the connection', 'the connection'],
  ] as const)(
    'runs a query inside the transaction while a stream of %s is not read to its end, sent on %s',
    async (streamOn, queryOn) => {
      let iterator!: AsyncIterator<unknown>;

      await connections.transaction(async (trx: Transaction<any>) => {
        iterator = await abandoned(streamOn === 'the handle' ? trx : db);
        expect(await titles(queryOn === 'the handle' ? trx : db)).toHaveLength(5);
        // Kysely holds the handle for the stream until it is left; only then does the handle take the insert.
        await expect(iterator.next()).rejects.toThrow(ENDED);
        await trx.insertInto('streamed').values({ id: 200, title: 'after' }).execute();
      });
      expect(await titles(db)).toContain('after');
    },
    SHORT,
  );

  it(
    'does not disturb a stream that nothing waits for: it reads to its end',
    async () => {
      const rows: string[] = [];

      for await (const row of db.selectFrom('streamed').select('title').orderBy('id').stream(2)) rows.push(row.title);
      expect(rows).toEqual(['row 1', 'row 2', 'row 3', 'row 4', 'row 5']);
    },
    SHORT,
  );

  it(
    'closes a stream that you leave with break, in a transaction too: the next query and the commit run, and nothing is told ended',
    async () => {
      for await (const _row of db.selectFrom('streamed').select('title').stream(1)) {
        void _row;
        break;
      }

      expect(await titles(db)).toHaveLength(5);
      await connections.transaction(async (trx: Transaction<any>) => {
        for await (const _row of trx.selectFrom('streamed').select('title').stream(1)) {
          void _row;
          break;
        }

        for await (const _row of db.selectFrom('streamed').select('title').stream(1)) {
          void _row;
          break;
        }

        expect(await titles(trx)).toHaveLength(5);
      });
    },
    SHORT,
  );

  /** Reads a stream until it fails: the stream ended while others took their turn. */
  const untilEnded = async (iterator: AsyncIterator<unknown>) => {
    for (let read = 0; read < 10; read++) {
      try {
        if ((await iterator.next()).done) break;
      } catch (error) {
        return error;
      }
    }

    throw new Error('The stream was never ended.');
  };

  it(
    'refuses what the callback of a connection sends after its stream ended, and never runs it in the transaction that took the connection',
    async () => {
      let late: unknown;
      let lateStream: unknown;
      const lateRows: unknown[] = [];
      let taken!: Promise<void>;

      await db.connection().execute(async (connection) => {
        const iterator = connection.selectFrom('streamed').select('title').orderBy('id').stream(1)[Symbol.asyncIterator]();

        await iterator.next();
        // On SQLite the transaction waits for this connection, and ends the stream; on a pool it takes another connection.
        taken = connections.transaction(async (trx: Transaction<any>) => {
          await trx.insertInto('streamed').values({ id: 300, title: 'other' }).execute();
        });
        if (driver === 'sqlite') expect(String(await untilEnded(iterator))).toMatch(ENDED);
        await iterator.return?.();
        late = await connection
          .insertInto('streamed')
          .values({ id: 301, title: 'leak' })
          .execute()
          .then(
            () => 'ran',
            (error: unknown) => error,
          );
        lateStream = await (async () => {
          for await (const row of connection.selectFrom('streamed').select('title').stream(1)) lateRows.push(row);
        })().then(
          () => 'ran',
          (error: unknown) => error,
        );
      });
      await taken;
      if (driver === 'sqlite') {
        expect(String(late)).toMatch(ENDED);
        expect(String(lateStream)).toMatch(ENDED);
        expect(lateRows).toEqual([]);
        expect(await titles(db)).not.toContain('leak');
      } else {
        expect(late).toBe('ran');
      }
    },
    SHORT,
  );

  it(
    'refuses the rest of a connection callback that outlives the transaction whose commit ended its stream',
    async () => {
      let started!: () => void;
      const ready = new Promise<void>((resolve) => (started = resolve));
      let open!: () => void;
      const gate = new Promise<void>((resolve) => (open = resolve));
      let late!: Promise<unknown>;

      await connections.transaction(async () => {
        await db.insertInto('streamed').values({ id: 399, title: 'first' }).execute();
        late = db
          .connection()
          .execute(async (connection) => {
            const iterator = connection.selectFrom('streamed').select('title').orderBy('id').stream(1)[Symbol.asyncIterator]();

            await iterator.next();
            started();
            await gate;
            await iterator.return?.();
            await connection.insertInto('streamed').values({ id: 400, title: 'leak' }).execute();
          })
          .then(
            () => 'ran',
            (error: unknown) => error,
          );
        await ready;
      });
      open();
      expect(String(await late)).toMatch(ENDED);
      expect(await titles(db)).not.toContain('leak');
    },
    SHORT,
  );

  it(
    'commits a transaction of Kysely’s own whose stream is not read to its end: the lease of the transaction is never given up',
    async () => {
      let iterator!: AsyncIterator<unknown>;

      await db.transaction().execute(async (trx) => {
        await trx.insertInto('streamed').values({ id: 500, title: 'native' }).execute();
        iterator = await abandoned(trx);
      });
      expect(await titles(db)).toContain('native');
      await expect(iterator.next()).rejects.toThrow(ENDED);
    },
    SHORT,
  );

  describe('the end of a callback that left a stream of its handle unread', () => {
    const boom = new Error('the callback failed');
    const insert = (on: Kysely<any>, id: number, title: string) => on.insertInto('streamed').values({ id, title }).execute();

    it(
      'rolls back, and the caller gets its own error',
      async () => {
        let iterator!: AsyncIterator<unknown>;

        await expect(
          within(
            connections.transaction(async (trx: Transaction<any>) => {
              await insert(trx, 100, 'inside');
              iterator = await abandoned(trx);
              throw boom;
            }),
          ),
        ).rejects.toBe(boom);
        await expect(iterator.next()).rejects.toThrow(ENDED);
        expect(await titles(db)).not.toContain('inside');
      },
      SHORT,
    );

    it(
      'ends a nested transaction(), and the one around it goes on and commits',
      async () => {
        let iterator!: AsyncIterator<unknown>;

        await within(
          connections.transaction(async () => {
            await connections.transaction(async (inner: Transaction<any>) => {
              await insert(inner, 100, 'nested');
              iterator = await abandoned(inner);
            });
            await insert(db, 101, 'after the nested one');
          }),
        );
        await expect(iterator.next()).rejects.toThrow(ENDED);
        expect(await titles(db)).toEqual(expect.arrayContaining(['nested', 'after the nested one']));
      },
      SHORT,
    );

    it.each([
      ['withoutPlugins()', (trx: Kysely<any>) => trx.withoutPlugins()],
      ['withPlugin()', (trx: Kysely<any>) => trx.withPlugin(noPlugin)],
      ['withPlugin().withoutPlugins()', (trx: Kysely<any>) => trx.withPlugin(noPlugin).withoutPlugins()],
      ['withSchema()', (trx: Kysely<any>) => trx.withSchema(schema)],
    ])(
      'commits when the stream is one of a handle derived from the trx by %s',
      async (_how, derive) => {
        let iterator!: AsyncIterator<unknown>;

        await within(
          connections.transaction(async (trx: Transaction<any>) => {
            await insert(trx, 100, 'inside');
            iterator = await abandoned(derive(trx));
          }),
        );
        await expect(iterator.next()).rejects.toThrow(ENDED);
        expect(await titles(db)).toContain('inside');
      },
      SHORT,
    );

    it(
      'commits when the stream is one of an executor derived from the trx by withPlugins()',
      async () => {
        let iterator!: AsyncIterator<unknown>;

        await within(
          connections.transaction(async (trx: Transaction<any>) => {
            await insert(trx, 100, 'inside');
            const executor = trx.getExecutor().withPlugins([noPlugin]);

            iterator = executor
              .stream(trx.selectFrom('streamed').select('title').orderBy('id').compile(), 1)
              [Symbol.asyncIterator]();
            await iterator.next();
          }),
        );
        await expect(iterator.next()).rejects.toThrow(ENDED);
        expect(await titles(db)).toContain('inside');
      },
      SHORT,
    );

    it(
      'runs the statement queued behind the stream before the commit',
      async () => {
        let queued!: Promise<unknown>;

        await within(
          connections.transaction(async (trx: Transaction<any>) => {
            await abandoned(trx);
            queued = insert(trx, 100, 'queued');
            queued.catch(() => undefined);
          }),
        );
        await queued;
        expect(await titles(db)).toContain('queued');
      },
      SHORT,
    );

    it(
      'refuses the statement queued behind the stream before a rollback, and nothing of it is written',
      async () => {
        let queued!: Promise<unknown>;

        await expect(
          within(
            connections.transaction(async (trx: Transaction<any>) => {
              await abandoned(trx);
              queued = insert(trx, 100, 'queued');
              queued.catch(() => undefined);
              throw boom;
            }),
          ),
        ).rejects.toBe(boom);
        await expect(queued).rejects.toThrow('ran after that transaction was rolled back');
        expect(await titles(db)).not.toContain('queued');
      },
      SHORT,
    );

    it.each(['returns', 'throws'] as const)(
      'gives the connection of db.connection() back when the callback %s, and the next query runs',
      async (how) => {
        const run = within(
          db.connection().execute(async (connection) => {
            await abandoned(connection);
            if (how === 'throws') throw boom;
          }),
        );

        if (how === 'throws') await expect(run).rejects.toBe(boom);
        else await run;
        expect(await titles(db)).toHaveLength(5);
      },
      SHORT,
    );

    it(
      'keeps a stream of the same handle that is read after a transaction of the handle ended: it reads to its end',
      async () => {
        const rows: string[] = [];

        await within(
          db.connection().execute(async (connection) => {
            await connection.transaction().execute(async (trx) => {
              await abandoned(trx);
            });
            for await (const row of connection.selectFrom('streamed').select('title').orderBy('id').stream(1))
              rows.push(row.title);
          }),
        );
        expect(rows).toHaveLength(5);
      },
      SHORT,
    );
  });

  describe.runIf(driver === 'sqlite')('a query from outside that waits for a transaction', () => {
    it.each(['connections.transaction()', 'db.transaction()'] as const)(
      'does not end the stream of the transaction (%s): it waits for the end of the transaction',
      async (kind) => {
        const events: string[] = [];
        let entered!: () => void;
        const inside = new Promise<void>((resolve) => (entered = resolve));
        let proceed!: () => void;
        const go = new Promise<void>((resolve) => (proceed = resolve));
        const body = async (trx: Transaction<any>) => {
          const iterator = await abandoned(trx);

          entered();
          await go;
          expect(await iterator.next()).toMatchObject({ value: { title: 'row 2' } });
          events.push('transaction ends');
          await iterator.return?.();
        };
        const transaction = kind === 'db.transaction()' ? db.transaction().execute(body) : connections.transaction(body);

        await inside;
        // Started outside the transaction's call chain.
        const outside = titles(db).then(() => void events.push('outside ran'));

        // Nothing shows that the query waits for the lock: it must have registered before the transaction goes on.
        await sleep(100);
        proceed();
        await Promise.all([transaction, outside]);
        expect(events).toEqual(['transaction ends', 'outside ran']);
      },
      SHORT,
    );

    it.each(['connections.transaction()', 'db.transaction()'] as const)(
      'lets a stream of the transaction (%s) read to its end when the waiting query started in the same tick',
      async (kind) => {
        const events: string[] = [];
        const rows: string[] = [];
        const body = async (trx: Transaction<any>) => {
          for await (const row of trx.selectFrom('streamed').select('title').orderBy('id').stream(1)) rows.push(row.title);
          events.push('transaction ends');
        };
        // The query is sent in the tick in which the transaction asks for its connection: it waits before the transaction exists.
        const transaction = kind === 'db.transaction()' ? db.transaction().execute(body) : connections.transaction(body);
        const outside = titles(db).then(() => void events.push('outside ran'));

        await Promise.all([transaction, outside]);
        expect(rows).toEqual(['row 1', 'row 2', 'row 3', 'row 4', 'row 5']);
        expect(events).toEqual(['transaction ends', 'outside ran']);
      },
      SHORT,
    );

    it.each([
      { ending: 'commits', isolated: false },
      { ending: 'rolls back', isolated: false },
      { ending: 'commits', isolated: true },
      { ending: 'rolls back', isolated: true },
    ])(
      'keeps a connection callback that ran a transaction ($ending, isolated: $isolated) and left a stream: the waiting query waits for the callback',
      async ({ ending, isolated }) => {
        const isolation = isolated ? await connections.isolate() : undefined;

        try {
          let entered!: () => void;
          const inside = new Promise<void>((resolve) => (entered = resolve));
          let proceed!: () => void;
          const go = new Promise<void>((resolve) => (proceed = resolve));
          let outsideDone = false;
          let outside!: Promise<unknown>;
          let second: unknown;
          const work = db.connection().execute(async (connection) => {
            await connection
              .transaction()
              .execute(async (trx) => {
                await trx.insertInto('streamed').values({ id: 700, title: 'inside' }).execute();
                entered();
                await go;
                if (ending === 'rolls back') throw new Error('roll back');
              })
              .catch((error: unknown) =>
                error instanceof Error && error.message === 'roll back' ? undefined : Promise.reject(error),
              );
            // The connection carried a transaction: what it sends next is its own, and the query that waits for the connection waits for the callback.
            const iterator = connection.selectFrom('streamed').select('title').orderBy('id').stream(1)[Symbol.asyncIterator]();

            await iterator.next();
            await sleep(20);
            second = await iterator.next();
            expect(outsideDone).toBe(false);
            await iterator.return?.();
          });

          await inside;
          outside = titles(db).then(() => void (outsideDone = true));
          await sleep(20);
          proceed();
          await work;
          await within(outside);
          expect(second).toMatchObject({ value: { title: 'row 2' } });
        } finally {
          await isolation?.rollback();
        }
      },
      SHORT,
    );

    describe('a connection that carries more than its stream', () => {
      beforeAll(async () => {
        await sql`create table kids (id integer primary key, parent integer not null references streamed(id))`.execute(db);
      });
      beforeEach(async () => {
        await db.deleteFrom('kids').execute();
      });

      it(
        'keeps foreign keys on: the query that waits for a callback that turned them off sees them on again',
        async () => {
          let entered!: () => void;
          const inside = new Promise<void>((resolve) => (entered = resolve));
          let proceed!: () => void;
          const go = new Promise<void>((resolve) => (proceed = resolve));
          const callback = db.connection().execute(async (connection) => {
            await sql`pragma foreign_keys = off`.execute(connection);
            try {
              const iterator = connection.selectFrom('streamed').select('title').orderBy('id').stream(1)[Symbol.asyncIterator]();

              await iterator.next();
              entered();
              await go;
              await iterator.return?.();
            } finally {
              await sql`pragma foreign_keys = on`.execute(connection);
            }
          });

          await inside;
          const orphan = db
            .insertInto('kids')
            .values({ id: 1, parent: 9999 })
            .execute()
            .then(
              () => 'ran',
              (error: unknown) => error,
            );

          // Nothing shows that the insert waits for the lock yet.
          await sleep(20);
          proceed();
          await callback;
          expect(String(await orphan)).toMatch(/FOREIGN KEY/i);
          expect((await sql<{ foreign_keys: number }>`pragma foreign_keys`.execute(db)).rows).toEqual([{ foreign_keys: 1 }]);
        },
        SHORT,
      );

      it(
        'does not show a query that waits the uncommitted work of a callback that began a transaction of its own, and leaves the connection usable',
        async () => {
          let entered!: () => void;
          const inside = new Promise<void>((resolve) => (entered = resolve));
          let proceed!: () => void;
          const go = new Promise<void>((resolve) => (proceed = resolve));
          const callback = db.connection().execute(async (connection) => {
            await sql`begin`.execute(connection);
            await sql`update streamed set title = 'dirty' where id = 1`.execute(connection);
            const iterator = connection.selectFrom('streamed').select('title').orderBy('id').stream(1)[Symbol.asyncIterator]();

            await iterator.next();
            entered();
            await go;
            await iterator.return?.();
            await sql`rollback`.execute(connection);
          });

          await inside;
          const reading = db.selectFrom('streamed').select('title').where('id', '=', 1).execute();

          await sleep(20);
          proceed();
          await callback;
          expect(await reading).toEqual([{ title: 'row 1' }]);
          await connections.transaction((trx: Transaction<any>) =>
            trx.insertInto('streamed').values({ id: 800, title: 'later' }).execute(),
          );
          expect(await titles(db)).toContain('later');
        },
        SHORT,
      );

      it(
        'lets the callback of a connection clean up after its stream ended by a query of the transaction: the session setting it changed is reset',
        async () => {
          await connections.transaction(async () => {
            await db.insertInto('streamed').values({ id: 950, title: 'inside' }).execute();
            await db.connection().execute(async (connection) => {
              await sql`pragma query_only = on`.execute(connection);
              const iterator = connection.selectFrom('streamed').select('title').orderBy('id').stream(1)[Symbol.asyncIterator]();

              await iterator.next();
              // A query of the transaction takes its turn and ends the stream; the connection stays with the callback.
              await titles(db);
              await expect(iterator.next()).rejects.toThrow(ENDED);
              await iterator.return?.();
              await sql`pragma query_only = off`.execute(connection);
            });
          });
          await db.insertInto('streamed').values({ id: 951, title: 'after' }).execute();
          expect(await titles(db)).toContain('after');
        },
        SHORT,
      );

      it(
        'does not give up a stream while the database itself reports an open transaction',
        async () => {
          await db.connection().execute((connection) => sql`begin`.execute(connection));
          try {
            const iterator = await abandoned(db);
            let outsideDone = false;
            const outside = titles(db).then(() => void (outsideDone = true));

            await sleep(20);
            expect(await iterator.next()).toMatchObject({ value: { title: 'row 2' } });
            expect(outsideDone).toBe(false);
            await iterator.return?.();
            await within(outside);
          } finally {
            await sql`rollback`.execute(db);
          }
        },
        SHORT,
      );

      it(
        'keeps the stream of a connection callback inside connections.transaction() for the transaction, and lets the waiting query run after it',
        async () => {
          const events: string[] = [];
          let entered!: () => void;
          const inside = new Promise<void>((resolve) => (entered = resolve));
          let proceed!: () => void;
          const go = new Promise<void>((resolve) => (proceed = resolve));
          const transaction = connections.transaction(async () => {
            await db.insertInto('streamed').values({ id: 900, title: 'inside' }).execute();
            await db.connection().execute(async (connection) => {
              await sql`select 1`.execute(connection);
              const iterator = connection.selectFrom('streamed').select('title').orderBy('id').stream(1)[Symbol.asyncIterator]();

              await iterator.next();
              entered();
              await go;
              expect(await iterator.next()).toMatchObject({ value: { title: 'row 2' } });
              await iterator.return?.();
            });
            events.push('transaction ends');
          });

          await inside;
          const outside = titles(db).then(() => void events.push('outside ran'));

          await sleep(20);
          proceed();
          await Promise.all([transaction, outside]);
          expect(events).toEqual(['transaction ends', 'outside ran']);
        },
        SHORT,
      );
    });

    it(
      'gives the connection up for a query that waits for an abandoned stream under isolate(), where a transaction is open from the start',
      async () => {
        const isolation = await connections.isolate();

        try {
          const iterator = await abandoned(db);

          expect(await within(titles(db), 2000)).toHaveLength(5);
          await expect(iterator.next()).rejects.toThrow(ENDED);
        } finally {
          await isolation.rollback();
        }
      },
      SHORT,
    );

    it(
      'hands the lock to a stream and then to a query that both waited for the transaction: the abandoned stream still gives way',
      async () => {
        let end!: () => void;
        const hold = new Promise<void>((resolve) => (end = resolve));
        const transaction = connections.transaction(async (trx: Transaction<any>) => {
          await trx.insertInto('streamed').values({ id: 600, title: 'held' }).execute();
          await hold;
        });

        await sleep(20);
        const iterator = db.selectFrom('streamed').select('title').orderBy('id').stream(1)[Symbol.asyncIterator]();
        const first = iterator.next();

        await sleep(20);
        const query = titles(db);

        // Nothing shows who waits for the lock; the order of the waiters is what the case needs.
        await sleep(20);
        end();
        await transaction;
        expect(await first).toMatchObject({ value: { title: 'row 1' } });
        expect(await query).toContain('held');
        await expect(iterator.next()).rejects.toThrow(ENDED);
      },
      SHORT,
    );
  });
});
