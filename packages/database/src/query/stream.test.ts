import { AsyncLocalStorage } from 'node:async_hooks';
import { getEventListeners } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { ConsoleLogger, Redactor } from '@marmeon/core';
import { Kysely, sql as raw } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { appOf, drivers, freshConnections, silent, unfresh } from '../__fixtures__/databases.ts';
import { Connections, type QueryEvent } from '../connections.ts';
import { createMysqlDialect } from '../mysql.ts';
import { kin, kinMigrations, type KinTables } from './__fixtures__/kin.ts';
import { sql } from './builder.ts';
import { databaseOf } from './database.ts';
import { related } from './relations.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

/** A hang is a failure, not a stuck suite. */
const within = <T>(promise: Promise<T>, ms = 3000): Promise<T> =>
  Promise.race([promise, sleep(ms).then(() => Promise.reject(new Error(`hung for ${ms} ms`)))]);

describe.each(drivers)('streams and signals, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let log: QueryEvent[];
  const db = () => databaseOf<KinTables>(connections);
  const users = () =>
    db()
      .from('twin_users')
      .orderBy((u) => u.id);
  const docs = async () => (await db().from('kin_docs').rows()).length;
  const DOC = { id: '019a0000-0000-7000-8000-0000000000d1', title: 'new' };

  beforeAll(async () => {
    ({ connections, close } = await kin(driver, 'stream'));
    connections.onQuery((event) => void log?.push(event));
  });
  afterAll(() => close());
  beforeEach(() => {
    log = [];
  });

  describe.runIf(driver === 'pgsql')('a stream', () => {
    it('is refused at the call, before anything is sent', () => {
      expect(() => users().stream()).toThrow(
        new TypeError(
          'stream() reads row by row on SQLite and MySQL, and the Postgres driver has no such way, so the query was not sent: read the rows in parts with cursorPaginate(), or with the chunk() of a repository.',
        ),
      );
      expect(log).toEqual([]);
    });
  });

  describe.skipIf(driver === 'pgsql')('a stream', () => {
    it('gives the rows one by one, as rows() gives them', async () => {
      const query = users().select((u) => ({
        id: u.id,
        price: u.price,
        seen_at: u.seen_at,
        active: u.active,
        notes: related(u, 'notes', (notes) => notes.select((n) => ({ id: n.id }))),
      }));
      const rows: unknown[] = [];

      for await (const row of query.stream()) rows.push(row);
      expect(rows).toEqual(await query.rows());
      const known = unfresh(connections);

      try {
        expect(await Array.fromAsync(query.limit(2).stream())).toEqual(rows.slice(0, 2));
      } finally {
        known();
      }
    });

    it('sends nothing before it is read, and a refusal comes with the first row', async () => {
      const rows = users().stream();

      expect(log).toEqual([]);
      await rows.return();
      const secret = (db().from('kin_keys') as any).select((k: any) => ({ token: k.token })).stream();

      await expect(secret.next()).rejects.toThrow('The query was not sent.');
      expect(log).toEqual([]);
    });

    it('gives its connection back when the loop is left', async () => {
      await within(
        connections
          .get<any>()
          .transaction()
          .execute(async (trx) => {
            const inside = databaseOf<KinTables>(trx as any);
            const seen: number[] = [];

            for await (const { id } of inside
              .from('twin_users')
              .orderBy((u) => u.id)
              .stream()) {
              seen.push(id);
              if (id === 2) break;
            }

            const thrown = (async () => {
              for await (const { id } of inside.from('twin_users').stream()) throw new Error(`at ${id > 0}`);
            })();

            await expect(thrown).rejects.toThrow('at true');
            expect(seen).toEqual([1, 2]);
            // One connection: a stream that still held it would keep this one waiting.
            expect(await inside.from('kin_docs').rows()).toHaveLength(2);
          }),
      );
    });

    it('ends with the reason of its signal', async () => {
      const stop = new AbortController();
      const reason = new Error('enough');
      const seen: number[] = [];
      const read = (async () => {
        for await (const { id } of users().stream({ signal: stop.signal })) {
          seen.push(id);
          if (id === 2) stop.abort(reason);
        }
      })();

      await expect(within(read)).rejects.toBe(reason);
      expect(seen).toEqual([1, 2]);
      expect(await within(docs())).toBe(2);
    });
  });

  describe('a signal', () => {
    const reason = new Error('enough');
    const aborted = AbortSignal.abort(reason);

    it('that is aborted already sends nothing', async () => {
      const write = db().insertInto('kin_docs').values(DOC);
      const attempts: Record<string, () => Promise<unknown>> = {
        rows: () => users().rows({ signal: aborted }),
        first: () => users().first({ signal: aborted }),
        firstOrThrow: () => users().firstOrThrow({ signal: aborted }),
        'rows of sql': () => db().rows(sql<{ n: number }>`select 1 as n`, { signal: aborted }),
        'first of sql': () => db().first(sql<{ n: number }>`select 1 as n`, { signal: aborted }),
        'run of sql': () => db().run(sql`delete from kin_docs`, { signal: aborted }),
        insert: () => write.run({ signal: aborted }),
        'an insert of nothing': () => db().insertInto('kin_docs').values([]).run({ signal: aborted }),
        update: () => db().update('kin_docs').set({ title: 'x' }).all().run({ signal: aborted }),
        delete: () => db().deleteFrom('kin_docs').all().run({ signal: aborted }),
        ...(driver === 'mysql'
          ? {}
          : {
              'rows of a write': () => write.returning((d) => ({ id: d.id })).rows({ signal: aborted }),
              'first of a write': () => write.returning((d) => ({ id: d.id })).first({ signal: aborted }),
              'firstOrThrow of a write': () => write.returning((d) => ({ id: d.id })).firstOrThrow({ signal: aborted }),
            }),
      };

      for (const [name, attempt] of Object.entries(attempts)) await expect(attempt(), name).rejects.toBe(reason);
      expect(log).toEqual([]);
      expect(await docs()).toBe(2);
    });

    it('that is never aborted changes nothing', async () => {
      const { signal } = new AbortController();

      expect(await users().rows({ signal })).toEqual(await users().rows());
      expect(await users().rows({ signal: undefined })).toHaveLength(5);
      expect(await db().insertInto('kin_docs').values(DOC).run({ signal })).toBe(1);
      expect(
        await db()
          .deleteFrom('kin_docs')
          .where((d) => d.id.eq(DOC.id))
          .run({ signal }),
      ).toBe(1);
    });

    it('is refused where it is none', async () => {
      const query = users() as any;

      for (const options of [
        null,
        5,
        'x',
        [],
        { signal: null },
        { signal: {} },
        { signal: new AbortController() },
        { timeout: 5 },
      ])
        for (const method of ['rows', 'first', 'firstOrThrow'])
          await expect(query[method](options), method).rejects.toThrow(
            new TypeError(`${method}() takes its options as { signal }, with an AbortSignal. The query was not sent.`),
          );
      await expect((db().deleteFrom('kin_docs').all() as any).run({ timeout: 5 })).rejects.toThrow(
        'run() takes its options as { signal }',
      );
      await expect((db() as any).run(sql`delete from kin_docs`, { timeout: 5 })).rejects.toThrow(
        'run() takes its options as { signal }',
      );
      if (driver !== 'pgsql') expect(() => query.stream({ timeout: 5 })).toThrow('stream() takes its options as { signal }');
      expect(log).toEqual([]);
      expect(await docs()).toBe(2);
    });

    it('takes back all of an insert that is several statements, and not one that is carried out', async () => {
      const stop = new AbortController();
      // Told when the first statement is through.
      const off = connections.onQuery(({ sql: text }) => {
        if (text.startsWith('insert')) stop.abort(reason);
      });
      const added = () =>
        db()
          .from('twin_posts')
          .where((p) => p.title.in(['n1', 'n2', 'n3']))
          .rows();

      try {
        await expect(
          db()
            .insertInto('twin_posts')
            // On SQLite, rows that name different columns are a statement each.
            .values([
              { id: 101, title: 'n1', views: 1 },
              { id: 102, title: 'n2', views: 1, user_id: 1 },
              { id: 103, title: 'n3', views: 1 },
            ])
            .run({ signal: stop.signal }),
        ).rejects.toBe(reason);
      } finally {
        off();
      }

      expect(await added()).toHaveLength(driver === 'sqlite' ? 0 : 3);
      await db()
        .deleteFrom('twin_posts')
        .where((p) => p.title.in(['n1', 'n2', 'n3']))
        .run();
    });

    it.skipIf(driver === 'sqlite')('ends the wait and not the statement, and a transaction takes it back', async () => {
      await db().insertInto('kin_docs').values(DOC).run();
      const retitle = (on: ReturnType<typeof db>, title: string, signal?: AbortSignal) =>
        on
          .update('kin_docs')
          .set({ title })
          .where((d) => d.id.eq(DOC.id))
          .run(signal ? { signal } : {});
      let release!: () => void;
      let taken!: () => void;
      const locked = new Promise<void>((resolve) => (taken = resolve));
      const held = new Promise<void>((resolve) => (release = resolve));
      const other = connections
        .get<any>()
        .transaction()
        .execute(async (trx) => {
          await retitle(databaseOf<KinTables>(trx as any), 'theirs');
          taken();
          await held;
        });

      try {
        await Promise.race([locked, other]);
        const stop = new AbortController();
        const waiting = connections
          .get<any>()
          .transaction()
          .execute(async (trx) => {
            const mine = retitle(databaseOf<KinTables>(trx as any), 'mine', stop.signal);

            setTimeout(() => stop.abort(reason), 50);
            // The row is still held: the call did not wait for it.
            await expect(within(mine)).rejects.toBe(reason);
            release();
            throw reason;
          });

        await expect(within(waiting)).rejects.toBe(reason);
        await other;
        expect(
          await db()
            .from('kin_docs')
            .where((d) => d.id.eq(DOC.id))
            .select((d) => ({ title: d.title }))
            .rows(),
        ).toEqual([{ title: 'theirs' }]);
      } finally {
        release();
        await db()
          .deleteFrom('kin_docs')
          .where((d) => d.id.eq(DOC.id))
          .run();
      }
    });

    it('sends nothing when it is aborted right after the call', async () => {
      const reads: Record<string, (signal: AbortSignal) => Promise<unknown>> = {
        rows: (signal) => users().rows({ signal }),
        first: (signal) => users().first({ signal }),
        firstOrThrow: (signal) => users().firstOrThrow({ signal }),
      };

      for (const [name, read] of Object.entries(reads)) {
        const stop = new AbortController();
        const reading = read(stop.signal);

        stop.abort(reason);
        await expect(within(reading), name).rejects.toBe(reason);
      }

      await docs();
      expect(log.filter(({ sql: text }) => text.includes('twin_users'))).toEqual([]);
    });

    it('leaves no listener on its signal once the call is settled', async () => {
      const stop = new AbortController();

      await users().rows({ signal: stop.signal });
      await db().run(sql`delete from kin_docs where title = 'none'`, { signal: stop.signal });
      if (driver !== 'pgsql') await Array.fromAsync(users().stream({ signal: stop.signal }));
      expect(getEventListeners(stop.signal, 'abort')).toEqual([]);
    });

    it('tells a split insert its abort only once that insert was taken back', async () => {
      const stop = new AbortController();

      await connections.transaction(async () => {
        const split = db()
          .insertInto('twin_posts')
          .values([
            { id: 121, title: 'o1', views: 1 },
            { id: 122, title: 'o2', views: 1, user_id: 1 },
          ])
          .run({ signal: stop.signal });

        // Before a single statement of it was sent.
        stop.abort(reason);
        await expect(split).rejects.toBe(reason);
        await db().insertInto('kin_docs').values(DOC).run();
      });

      expect(await docs()).toBe(3);
      await db()
        .deleteFrom('kin_docs')
        .where((d) => d.id.eq(DOC.id))
        .run();
    });

    it('does not take the next insert into the savepoint of the one it took back', async () => {
      const stop = new AbortController();
      const off = connections.onQuery(({ sql: text }) => {
        if (text.startsWith('insert')) stop.abort(reason);
      });

      try {
        await connections
          .get<any>()
          .transaction()
          .execute(async (trx) => {
            const inside = databaseOf<KinTables>(trx as any);

            await expect(
              inside
                .insertInto('twin_posts')
                .values([
                  { id: 111, title: 'm1', views: 1 },
                  { id: 112, title: 'm2', views: 1, user_id: 1 },
                  { id: 113, title: 'm3', views: 1 },
                ])
                .run({ signal: stop.signal }),
            ).rejects.toBe(reason);
            off();
            await inside.insertInto('kin_docs').values(DOC).run();
          });
      } finally {
        off();
      }

      expect(await docs()).toBe(3);
      await db()
        .deleteFrom('kin_docs')
        .where((d) => d.id.eq(DOC.id))
        .run();
      await db()
        .deleteFrom('twin_posts')
        .where((p) => p.title.in(['m1', 'm2', 'm3']))
        .run();
    });

    describe.skipIf(driver === 'sqlite')('while the statement waits for its turn', () => {
      const reasons = {
        'an error': new Error('enough'),
        'a text': 'enough',
        'what looks like an error of the server': Object.assign(new Error('enough'), { severity: 'ERROR', code: '40001' }),
      };

      /** What the statements of a transaction are written on: the connections, which join it, or the handle of Kysely. */
      const handles = {
        'the connections': () => db(),
        'the handle': (trx: unknown) => databaseOf<KinTables>(trx as any),
      };
      const cases = Object.entries(reasons).flatMap(([name, why]) =>
        Object.entries(handles).map(([through, handle]) => [name, through, why, handle] as const),
      );

      /** Returns once the sleeping statement of this database runs on the server. */
      const sleeping = () =>
        vi.waitFor(
          async () => {
            const found =
              driver === 'pgsql'
                ? raw`select 1 from pg_stat_activity where datname = current_database() and wait_event = 'PgSleep'`
                : raw`select 1 from information_schema.processlist where db = database() and state = 'User sleep'`;

            expect((await found.execute(connections.get<any>())).rows).not.toEqual([]);
          },
          { interval: 10 },
        );

      it.each(cases)('is not sent once it is aborted with %s, on %s', async (_, __, why, handle) => {
        await db().insertInto('kin_docs').values(DOC).run();
        log = [];
        const stop = new AbortController();
        // Looks at the server from outside the transaction, where a statement would wait for its turn too.
        const outside = AsyncLocalStorage.snapshot();

        try {
          await connections.transaction(async (trx) => {
            const inside = handle(trx);
            const slow = inside.rows(sql<{ n: unknown }>`select ${asleep(driver)} as n`);
            const queued = [
              inside.update('kin_docs').set({ title: 'changed' }).all().run({ signal: stop.signal }),
              inside.run(sql`update kin_docs set title = 'changed'`, { signal: stop.signal }),
              inside.from('twin_users').rows({ signal: stop.signal }),
              ...(driver === 'mysql' ? [inside.from('twin_users').stream({ signal: stop.signal }).next()] : []),
            ];
            const rejected = queued.map((sent) => expect(sent).rejects.toBe(why));

            await outside(sleeping);
            stop.abort(why);
            await Promise.all(rejected);
            await slow;
          });

          expect(
            await db()
              .from('kin_docs')
              .where((d) => d.id.eq(DOC.id))
              .select((d) => ({ title: d.title }))
              .rows(),
          ).toEqual([{ title: 'new' }]);
          expect(log.filter(({ sql: text }) => /changed|twin_users/.test(text) || text.startsWith('update'))).toEqual([]);
        } finally {
          await db()
            .deleteFrom('kin_docs')
            .where((d) => d.id.eq(DOC.id))
            .run();
        }
      });
    });

    describe.skipIf(driver === 'sqlite')('when the statement fails after it', () => {
      /** What the real logger wrote for the last `failsLater`. */
      let lines: string[];

      /** Returns once an insert of this database waits on the server for a lock. */
      const waiting = (on: Connections) =>
        vi.waitFor(
          async () => {
            const found =
              driver === 'pgsql'
                ? raw`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like 'insert into %'`
                : raw`select 1 from information_schema.innodb_trx t join information_schema.processlist p on p.id = t.trx_mysql_thread_id where p.db = database() and t.trx_state = 'LOCK WAIT' and t.trx_query like 'insert into %'`;

            expect((await found.execute(on.get<any>())).rows).not.toEqual([]);
          },
          // InnoDB renews what it tells of transactions only after 100 ms without a read.
          { timeout: 3000, interval: 150 },
        );

      /** Another transaction holds the key until the call was rejected, so the statement fails later, with a duplicate. */
      async function failsLater(
        insert: (on: ReturnType<typeof db>, signal?: AbortSignal) => Promise<unknown>,
        on: Connections = connections,
      ) {
        const printed = vi.spyOn(console, 'error').mockImplementation(() => {});
        const warned = vi.spyOn(ConsoleLogger.prototype, 'warn');

        let release!: () => void;

        try {
          const stop = new AbortController();
          let taken!: () => void;
          const holding = new Promise<void>((resolve) => (taken = resolve));
          const held = new Promise<void>((resolve) => (release = resolve));
          const other = on
            .get<any>()
            .transaction()
            .execute(async (trx) => {
              await insert(databaseOf<KinTables>(trx as any));
              taken();
              await held;
            });

          await Promise.race([holding, other]);
          const mine = insert(databaseOf<KinTables>(on), stop.signal);
          const rejected = expect(within(mine, 5000)).rejects.toBe(reason);

          await waiting(on);
          stop.abort(reason);
          await rejected;
          release();
          await other;
          await vi.waitFor(() => expect(warned).toHaveBeenCalled());
          await sleep(20);
          lines = printed.mock.calls.map((line) => line.join(' '));
          // Only the line of the app's logger: nothing else reaches the console.
          expect(lines).toEqual([expect.stringMatching(/^\[warn\] A statement failed after/)]);

          return warned.mock.calls;
        } finally {
          release?.();
          printed.mockRestore();
          warned.mockRestore();
        }
      }

      const WARNING = 'A statement failed after its signal was aborted, so its caller did not get the error';
      const DUPLICATE = driver === 'pgsql' ? '23505' : 'ER_DUP_ENTRY';
      const twice = (on: ReturnType<typeof db>, signal?: AbortSignal) =>
        on
          .insertInto('kin_docs')
          .values(DOC)
          .run(signal ? { signal } : {});
      const forget = () =>
        db()
          .deleteFrom('kin_docs')
          .where((d) => d.id.eq(DOC.id))
          .run();

      it('tells the log of the app, once, with the code and the text of the database', async () => {
        try {
          const calls = await failsLater(twice);

          expect(calls).toEqual([
            [WARNING, expect.objectContaining({ connection: 'default', error: expect.stringMatching(/duplicate/i) })],
          ]);
          expect(lines[0]).toContain(`"errorCode":"${DUPLICATE}"`);
        } finally {
          await forget();
        }
      });

      it('writes what the redactor makes of the text of the database', async () => {
        const redacted = vi.spyOn(Redactor.prototype, 'text').mockReturnValue('[redacted text]');

        try {
          const calls = await failsLater(twice);

          expect(calls).toEqual([[WARNING, { connection: 'default', errorCode: DUPLICATE, error: '[redacted text]' }]]);
          expect(redacted).toHaveBeenCalledWith(expect.stringMatching(/duplicate/i));
        } finally {
          redacted.mockRestore();
          await forget();
        }
      });

      it('leaves the text of the database out while a migration runs', async () => {
        try {
          const calls = await connections.whileMigrating(() => failsLater(twice));

          expect(calls).toEqual([[WARNING, { connection: 'default', errorCode: DUPLICATE, error: undefined }]]);
        } finally {
          await forget();
        }
      });

      it('leaves the text out on a connection that another tool manages, and keeps the code', async () => {
        const { connections: unmanaged, close: drop } = await freshConnections(driver as 'pgsql' | 'mysql', {
          managed: false,
        });
        const token = ['tok', 'en_', 'f3a9c1'].join('');

        try {
          await raw`create table kept_tokens (id integer primary key, token varchar(80) not null unique)`.execute(
            unmanaged.get<any>(),
          );
          const calls = await failsLater(
            (on, signal) =>
              (on as any)
                .insertInto('kept_tokens')
                .values({ id: signal ? 2 : 1, token })
                .run(signal ? { signal } : {}),
            unmanaged,
          );

          expect(calls).toEqual([[WARNING, { connection: 'default', errorCode: DUPLICATE, error: undefined }]]);
          expect(JSON.stringify(calls)).not.toContain(token);
        } finally {
          await drop();
        }
      });

      it('leaves the text of the database out for a table with secrets', async () => {
        const row = { id: 301, name: 'late', email: 'late@x.io', age: 1 };
        const calls = await failsLater((on, signal) =>
          on
            .insertInto('twin_users')
            .values(row as any)
            .run({ signal }),
        );

        expect(calls).toEqual([[WARNING, { connection: 'default', errorCode: DUPLICATE, error: undefined }]]);
        await db().run(sql`delete from twin_users where id = 301`);
      });
    });

    describe.skipIf(driver === 'pgsql')('of a stream', () => {
      it('gives the connection back while the body of the loop still waits', async () => {
        const options = connections.options();
        const root = workspaceTempDir('marmeon-query-pool-');
        const one =
          driver === 'sqlite'
            ? connections
            : new Connections({
                connections: { default: { ...options, poolMax: 1 } as typeof options },
                root,
                logger: silent,
                app: appOf(kinMigrations, root),
              });
        const stop = new AbortController();

        try {
          const inside = databaseOf<KinTables>(one);
          const read = (async () => {
            for await (const _ of inside.from('twin_users').stream({ signal: stop.signal })) {
              stop.abort(reason);
              expect(await within(inside.from('kin_docs').rows())).toHaveLength(2);
            }
          })();

          await expect(within(read, 5000)).rejects.toBe(reason);
          expect(getEventListeners(stop.signal, 'abort')).toEqual([]);
        } finally {
          if (one !== connections) await one.destroy();
        }
      });

      it('rolls its transaction back when the reason leaves the callback', async () => {
        const stop = new AbortController();
        const read = connections.transaction(async () => {
          await db().insertInto('kin_docs').values(DOC).run();
          for await (const _ of users().stream({ signal: stop.signal })) stop.abort(reason);
        });

        await expect(within(read)).rejects.toBe(reason);
        expect(await within(docs())).toBe(2);
      });

      it('aborted before it is read throws the reason and sends nothing', async () => {
        await expect(users().stream({ signal: aborted }).next()).rejects.toBe(reason);
        expect(log).toEqual([]);
      });
    });

    describe.runIf(driver === 'mysql')('of a stream, while the server still sends', () => {
      const slow = () =>
        db()
          .from('twin_users')
          .select(() => ({
            connection: sql<number>`connection_id()`,
            nap: sql<number>`sleep(0.2)`,
            pad: sql<string>`repeat('x', 20000)`,
          }));

      it('rejects the read at once, and prints nothing', async () => {
        const printed = vi.spyOn(console, 'error').mockImplementation(() => {});

        try {
          const stop = new AbortController();
          const rows = slow().stream({ signal: stop.signal });

          await rows.next();
          const next = rows.next();

          stop.abort(reason);
          // A read that waited for the server would have given its row instead.
          await expect(within(next)).rejects.toBe(reason);
          await sleep(1200);
          expect(printed).not.toHaveBeenCalled();
        } finally {
          printed.mockRestore();
        }
      });

      /** Ends the connection the first row names, which is the one this stream reads on. */
      async function killed(rows: AsyncIterator<{ connection: unknown }>): Promise<void> {
        const admin = new Kysely<any>({
          dialect: createMysqlDialect({ url: (connections.options() as { url: string }).url, poolMax: 1 }),
        });

        try {
          const first = await rows.next();

          await raw`kill ${raw.lit(Number(first.value.connection))}`.execute(admin);
          await expect(
            within(
              (async () => {
                while (!(await rows.next()).done);
              })(),
            ),
          ).rejects.toThrow(/connection/i);
        } finally {
          await admin.destroy();
        }
      }

      it('leaves no listener on its connection, however many streams one connection reads', async () => {
        const root = workspaceTempDir('marmeon-query-listeners-');
        const one = new Connections({
          connections: { default: { ...connections.options(), poolMax: 1 } as ReturnType<Connections['options']> },
          root,
          logger: silent,
          app: appOf(kinMigrations, root),
        });
        const warnings: string[] = [];
        const warned = (warning: Error) => void warnings.push(warning.name);

        process.on('warning', warned);
        try {
          for (let turn = 0; turn < 15; turn++)
            expect(await Array.fromAsync(databaseOf<KinTables>(one).from('kin_docs').stream())).toHaveLength(2);
          // A warning is told on the next tick.
          await sleep(10);
          expect(warnings).toEqual([]);
        } finally {
          process.off('warning', warned);
          await one.destroy();
        }
      });

      it('fails on a connection that died before it was started', async () => {
        const admin = new Kysely<any>({
          dialect: createMysqlDialect({ url: (connections.options() as { url: string }).url, poolMax: 1 }),
        });

        try {
          const read = connections
            .get<any>()
            .transaction()
            .execute(async (trx) => {
              const [row] = (await raw<{ id: number }>`select connection_id() as id`.execute(trx)).rows;

              await raw`kill ${raw.lit(Number(row!.id))}`.execute(admin);
              for await (const _ of trx.selectFrom('kin_docs').selectAll().stream());
            });

          // Which of the two it is depends on whether the driver has heard of the end yet.
          await expect(within(read)).rejects.toThrow(/closed state|Connection lost/);
        } finally {
          await admin.destroy();
        }

        expect(await within(docs())).toBe(2);
      });

      it('ends with an error when its connection dies', async () => {
        await killed(slow().stream());
        expect(await within(docs())).toBe(2);
      });

      it('ends with an error when its connection dies, on the query of Kysely too', async () => {
        const rows = connections
          .get<any>()
          .selectFrom('twin_users')
          .select([raw`connection_id()`.as('connection'), raw`sleep(0.2)`.as('nap'), raw`repeat('x', 20000)`.as('pad')])
          .stream();

        await killed(rows[Symbol.asyncIterator]() as AsyncIterator<{ connection: unknown }>);
        expect(await within(docs())).toBe(2);
      });
    });
  });
});

const asleep = (driver: string) => (driver === 'pgsql' ? sql`pg_sleep(0.3)` : sql`sleep(0.3)`);
