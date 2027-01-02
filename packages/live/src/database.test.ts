import { AsyncLocalStorage } from 'node:async_hooks';
import { rmSync } from 'node:fs';
import { InfrastructureTransactionError, sql } from '@marmeon/database';
import { Redactor, type Clock } from '@marmeon/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { parseMessage, type LiveMessage } from './backend.ts';
import { DatabaseLiveBackend, LIVE_HINTS_COLUMNS, LIVE_HINTS_TABLE, LIVE_TABLE_SHAPES } from './database.ts';
import {
  connectionsAt,
  freshMysql,
  silent,
  freshPostgres,
  managedMysql,
  migrate,
  migrator,
  insertRows,
  openBackend,
  PGSQL_URL,
  recorder,
  rows,
  sqliteTarget,
  stubTables,
  type LiveTarget,
} from './__fixtures__/database.ts';

// Nearly every test makes and migrates a database of its own, which takes seconds on a busy machine. The limit is also above the waits
// inside (10 s, one 20 s), so that a wait for something that never comes fails with what it saw and not on the clock.
vi.setConfig({ testTimeout: 30_000 });

const targets: readonly {
  name: string;
  run: boolean;
  fresh: () => Promise<{ target: LiveTarget; drop: () => Promise<void> }>;
}[] = [
  {
    name: 'SQLite',
    run: true,
    fresh: async () => {
      const directory = tempDir('marmeon-live-db-');
      const target = sqliteTarget(directory);
      const connections = connectionsAt(target);

      await migrate(connections);
      await connections.destroy();

      return { target, drop: async () => rmSync(directory, { recursive: true, force: true }) };
    },
  },
  { name: 'Postgres', run: PGSQL_URL !== undefined, fresh: freshPostgres },
  { name: 'MySQL', run: process.env.MARMEON_TEST_MYSQL_URL !== undefined, fresh: freshMysql },
];

for (const { name, run, fresh } of targets) {
  describe.runIf(run)(`the database backend on ${name}`, () => {
    const cleanups: (() => Promise<void>)[] = [];

    afterEach(async () => {
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    });

    async function open() {
      const { target, drop } = await fresh();
      const connections = connectionsAt(target);
      const backend = openBackend(connections, target.driver);

      cleanups.push(
        drop,
        () => connections.destroy(),
        () => backend.close(),
      );

      return { connections, backend };
    }

    it('names the table and its columns', () => {
      expect(LIVE_HINTS_TABLE).toBe('live_hints');
      expect(LIVE_HINTS_COLUMNS).toEqual(['id', 'channel', 'message', 'created_at']);
    });

    it('counts one sequence across channels: ids rise and are the seq of the hint', async () => {
      const { backend, connections } = await open();
      const first = await backend.refresh('orders.1', null, undefined);
      const second = await backend.refresh('users.1', ['posts'], undefined);
      const third = await backend.refresh('orders.1', null, 'tab');

      expect(typeof first).toBe('number');
      expect(second).toBeGreaterThan(first);
      expect(third).toBeGreaterThan(second);
      expect((await rows(connections)).map((row) => row.id)).toEqual([first, second, third]);
    });

    it('reports the last id of each channel, and 0 for one without a hint', async () => {
      const { backend } = await open();
      const first = await backend.refresh('orders.1', null, undefined);

      await backend.refresh('users.1', null, undefined);
      const last = await backend.refresh('orders.1', null, undefined);
      const users = (await backend.seqs(['users.1']))[0]!;

      expect(await backend.seqs(['orders.1', 'nothing.9', 'users.1'])).toEqual([last, 0, users]);
      expect(last).toBeGreaterThan(first);
      expect(await backend.seqs([])).toEqual([]);
    });

    it('writes an end as a row without a channel', async () => {
      const { backend, connections } = await open();

      await backend.end('scope-of-ada');
      const [row, ...more] = await rows(connections);

      expect(more).toEqual([]);
      expect(row!.channel).toBeNull();
      expect(parseMessage(row!.message)).toEqual({ kind: 'end', scope: 'scope-of-ada' });
    });

    it('stores the message without a seq; with the id added it is a message', async () => {
      const { backend, connections } = await open();
      const id = await backend.refresh('orders.1', ['status'], 'tab');
      const [row] = await rows(connections);

      expect(row!.channel).toBe('orders.1');
      expect(JSON.parse(row!.message)).toEqual({ v: 1, kind: 'refresh', channel: 'orders.1', only: ['status'], except: 'tab' });
      expect(parseMessage(row!.message)).toBeUndefined();
      expect(parseMessage(`${row!.message.slice(0, -1)},"seq":${id}}`)).toEqual({
        kind: 'refresh',
        channel: 'orders.1',
        only: ['status'],
        seq: id,
        except: 'tab',
      });
    });

    it('never hands out an id again: after the newest row is deleted, the next one is higher', async () => {
      const { backend, connections } = await open();

      await backend.refresh('orders.1', null, undefined);
      const b = await backend.refresh('orders.1', null, undefined);

      await sql`delete from live_hints where id = ${b}`.execute(connections.get());
      const c = await backend.refresh('orders.1', null, undefined);

      expect(c).toBeGreaterThan(b);
    });

    describe('pruning', () => {
      const MINUTE = 60_000;
      const HOUR = 60 * MINUTE;
      /** A clock that travels: tests move `time`. */
      const travelling = () => ({
        time: 1_700_000_000_000,
        now() {
          return this.time;
        },
      });
      const count = async (connections: Awaited<ReturnType<typeof open>>['connections']) => (await rows(connections)).length;

      async function pruner() {
        const { target, drop } = await fresh();
        const clock = travelling();
        const connections = connectionsAt(target);
        const backend = openBackend(connections, target.driver, { clock });

        cleanups.push(
          drop,
          () => connections.destroy(),
          () => backend.close(),
        );

        return { clock, connections, backend };
      }

      it('removes end rows after five minutes and keeps younger ones', async () => {
        const { clock, connections, backend } = await pruner();

        await backend.end('old');
        clock.time += 4 * MINUTE;
        await backend.end('young');
        clock.time += 2 * MINUTE;
        expect(await backend.prune()).toBe(1);
        expect((await rows(connections)).map((row) => parseMessage(row.message))).toEqual([{ kind: 'end', scope: 'young' }]);
      });

      it('removes the refresh rows a newer one of their channel replaced, and keeps the newest of every channel', async () => {
        const { clock, connections, backend } = await pruner();

        await backend.refresh('orders.1', null, undefined);
        await backend.refresh('orders.1', null, undefined);
        const newest = await backend.refresh('orders.1', null, undefined);
        const lone = await backend.refresh('orders.2', null, undefined);

        clock.time += 6 * MINUTE;
        expect(await backend.prune()).toBe(2);
        expect((await rows(connections)).map((row) => row.id)).toEqual([newest, lone]);
        expect(await backend.seqs(['orders.1', 'orders.2'])).toEqual([newest, lone]);
      });

      it.runIf(name === 'MySQL')(
        'runs the delete by id again when InnoDB picked it as a deadlock victim, and still removes the row',
        async () => {
          const { target, drop } = await fresh();
          const clock = travelling();
          const connections = connectionsAt(target);
          const real = connections.infrastructure('default');
          const byId = /where id in \(\?/;
          const deletes: string[] = [];
          let deadlocked = false;
          // The executor of the connection answers the first delete by id with the error InnoDB gives a victim, before the statement runs.
          const db = new Proxy(real, {
            get: (kysely, key) => {
              if (key !== 'getExecutor')
                return typeof (kysely as any)[key] === 'function' ? (kysely as any)[key].bind(kysely) : (kysely as any)[key];
              const executor = kysely.getExecutor();

              return () =>
                new Proxy(executor, {
                  get: (target, member) =>
                    member === 'executeQuery'
                      ? (query: any, ...rest: any[]) => {
                          if (!byId.test(query.sql)) return target.executeQuery(query, ...rest);
                          deletes.push(query.sql);
                          if (deadlocked) return target.executeQuery(query, ...rest);
                          deadlocked = true;

                          return Promise.reject(Object.assign(new Error('Deadlock'), { errno: 1213, sqlState: '40001' }));
                        }
                      : typeof (target as any)[member] === 'function'
                        ? (target as any)[member].bind(target)
                        : (target as any)[member],
                }) as never;
            },
          });
          const backend = new DatabaseLiveBackend(async () => ({ db, driver: 'mysql' }), {
            pollMs: 500,
            logger: silent,
            redactor: new Redactor(),
            clock,
          });

          cleanups.push(
            drop,
            () => connections.destroy(),
            () => backend.close(),
          );
          await backend.end('old');
          clock.time += 6 * MINUTE;
          expect(await backend.prune()).toBe(1);
          expect(deletes).toHaveLength(2);
          expect(await count(connections)).toBe(0);
        },
      );

      it('never prunes a row younger than five minutes, even when a newer one replaced it', async () => {
        const { clock, connections, backend } = await pruner();

        await backend.refresh('orders.1', null, undefined);
        await backend.refresh('orders.1', null, undefined);
        clock.time += 4 * MINUTE;
        expect(await backend.prune()).toBe(0);
        expect(await count(connections)).toBe(2);
      });

      it('keeps a lone refresh row for a day', async () => {
        const { clock, connections, backend } = await pruner();

        await backend.refresh('orders.1', null, undefined);
        clock.time += 23 * HOUR;
        expect(await backend.prune()).toBe(0);
        clock.time += 2 * HOUR;
        expect(await backend.prune()).toBe(1);
        expect(await count(connections)).toBe(0);
      });

      it('removes a bounded batch per rule and run', async () => {
        const { clock, connections, backend } = await pruner();

        await insertRows(
          connections,
          Array.from({ length: 2500 }, () => ({
            channel: null,
            message: '{"v":1,"kind":"end","scope":"x"}',
            createdAt: clock.time,
          })),
        );
        clock.time += 6 * MINUTE;
        expect(await backend.prune()).toBe(1000);
        expect(await backend.prune()).toBe(1000);
        expect(await backend.prune()).toBe(500);
        expect(await count(connections)).toBe(0);
      });

      it('removes at most a batch of superseded refresh rows per run, and the newest of the channel stays', async () => {
        const { clock, connections, backend } = await pruner();

        await insertRows(
          connections,
          Array.from({ length: 1101 }, () => ({
            channel: 'orders.1',
            message: '{"v":1,"kind":"refresh","channel":"orders.1","only":null}',
            createdAt: clock.time,
          })),
        );
        clock.time += 6 * MINUTE;
        expect(await backend.prune()).toBe(1000);
        expect(await backend.prune()).toBe(100);
        expect(await backend.prune()).toBe(0);
        expect((await rows(connections)).map((row) => row.channel)).toEqual(['orders.1']);
      });

      it('removes at most a batch of rows older than a day per run, whatever they are', async () => {
        const { clock, connections, backend } = await pruner();

        await insertRows(
          connections,
          Array.from({ length: 1100 }, (_, i) => ({
            channel: `orders.${i}`,
            message: `{"v":1,"kind":"refresh","channel":"orders.${i}","only":null}`,
            createdAt: clock.time,
          })),
        );
        clock.time += 25 * HOUR;
        expect(await backend.prune()).toBe(1000);
        expect(await backend.prune()).toBe(100);
        expect(await backend.prune()).toBe(0);
        expect(await count(connections)).toBe(0);
      });

      it('never hands out an id again after real prunes, even when the newest row went', async () => {
        const { clock, connections, backend } = await pruner();

        await backend.refresh('orders.1', null, undefined);
        const newest = await backend.refresh('orders.2', null, undefined);

        clock.time += 25 * HOUR;
        expect(await backend.prune()).toBe(2);
        expect(await count(connections)).toBe(0);
        expect(await backend.refresh('orders.1', null, undefined)).toBeGreaterThan(newest);
      });

      it('prunes by itself about once a minute, in the root context', async () => {
        const { target, drop } = await fresh();
        const clock = travelling();
        const connections = connectionsAt(target);
        const backend = openBackend(connections, target.driver, { clock, pollMs: 20 });

        cleanups.push(
          drop,
          () => connections.destroy(),
          () => backend.close(),
        );
        await backend.end('old');
        clock.time += 6 * MINUTE;
        const store = new AsyncLocalStorage<string>();
        const deletes: (string | undefined)[] = [];
        const stop = connections.onQuery((query) => void (query.sql.startsWith('delete') && deletes.push(store.getStore())));

        await store.run('request', () => backend.listen(() => {}));
        // The deletes of one run (the last rule runs after the table is already empty; on MySQL a rule that finds no id sends no delete, so only the first does).
        await vi.waitFor(() => expect(deletes).toHaveLength(target.driver === 'mysql' ? 1 : 3));
        expect(await count(connections)).toBe(0);
        expect(deletes).toEqual(deletes.map(() => undefined));
        // Another old row: not before a minute (at most 72 s with the jitter) has passed.
        await sql`insert into live_hints (channel, message, created_at) values (null, '{"v":1,"kind":"end","scope":"x"}', 0)`.execute(
          connections.get(),
        );
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(await count(connections)).toBe(1);
        clock.time += 73_000;
        await vi.waitFor(async () => expect(await count(connections)).toBe(0));
        stop();
      });

      // A busy CI runner needs seconds for the 350 writes and 25 prunes, so the wait for `heard` is a long one.
      it('loses and doubles no hint when it prunes while the poller reads', async () => {
        const { target, drop } = await fresh();
        const clock = travelling();
        const connectionsA = connectionsAt(target);
        const connectionsB = connectionsAt(target);
        const a = openBackend(connectionsA, target.driver, { clock, pollMs: 1 });
        const b = openBackend(connectionsB, target.driver, { clock });

        cleanups.push(
          drop,
          () => connectionsA.destroy(),
          () => connectionsB.destroy(),
          () => a.close(),
          () => b.close(),
        );
        const heard: LiveMessage[] = [];

        await a.listen((message) => heard.push(message));
        const sent: number[] = [];

        for (let index = 0; index < 30; index++) sent.push(await b.refresh(`orders.${index % 3}`, null, undefined));
        await vi.waitFor(() => expect(heard).toHaveLength(30));
        // Everything so far is old: the prunes below remove what was superseded while new hints come in.
        clock.time += 6 * MINUTE;
        let pruning = true;
        const prunes = (async () => {
          for (let run = 0; run < 25 && pruning; run++) {
            await a.prune();
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
        })();

        // Runs first: a test that failed or timed out stops its prunes before the connections close under them.
        cleanups.push(async () => {
          pruning = false;
          await prunes.catch(() => undefined);
        });
        await Promise.all(
          Array.from({ length: 8 }, async () => {
            for (let index = 0; index < 40; index++) sent.push(await b.refresh(`orders.${index % 3}`, null, undefined));
          }),
        );
        await vi.waitFor(() => expect(heard).toHaveLength(sent.length), { timeout: 20_000 });
        await prunes;
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(heard.map((message) => (message as { seq: number }).seq).sort((x, y) => x - y)).toEqual(
          [...sent].sort((x, y) => x - y),
        );
      });

      /** A listening process A (cursor above 0) and a B, on a database whose table is then dropped and made again. */
      async function recreating({ info, onLost }: { info?: (message: string) => void; onLost?: () => void } = {}) {
        const { target, drop } = await fresh();
        const connectionsA = connectionsAt(target);
        const connectionsB = connectionsAt(target);
        const a = recorder();
        // With a throwing `info`, `error` also keeps its context, so a throw that reaches the poll loop shows by its text.
        const logger = info
          ? {
              ...a.logger,
              info,
              error: (message: string, context?: unknown) =>
                void a.logs.push({ level: 'error', message: `${message} ${JSON.stringify(context)}` }),
            }
          : a.logger;
        // A clock the test can move: the loop logs a failure once a minute at most, and the test must see the one it provokes.
        const clock = {
          time: Date.now(),
          now() {
            return this.time;
          },
        };
        const backendA = openBackend(connectionsA, target.driver, { pollMs: 20, logger, ...(info ? { clock } : {}) });
        const backendB = openBackend(connectionsB, target.driver);

        cleanups.push(
          drop,
          () => connectionsA.destroy(),
          () => connectionsB.destroy(),
          () => backendA.close(),
          () => backendB.close(),
        );
        for (let index = 0; index < 3; index++) await backendB.refresh('orders.1', null, undefined);
        const heard: LiveMessage[] = [];

        await backendA.listen((message) => heard.push(message), onLost);
        const recreate = async () => {
          if (target.driver === 'mysql') {
            // `migrate:fresh`: MySQL commits at every schema change, so the Migrator runs it, not a transaction.
            await stubTables(target.url, 'fresh');

            return;
          }

          await sql`drop table live_hints`.execute(connectionsB.get());
          await migrate(connectionsB);
        };

        return { backendA, backendB, connectionsB, heard, logs: a.logs, recreate, target, clock };
      }

      const restarted = (logs: { level: string; message: string }[]) =>
        logs.filter((log) => log.message.includes('started again')).length;

      it('hears the first hint after the table started again, although its id is below the old cursor', async () => {
        const { backendB, heard, logs, recreate } = await recreating();

        await new Promise((resolve) => setTimeout(resolve, 100));
        await recreate();
        const first = await backendB.refresh('orders.1', null, undefined);

        expect(first).toBeLessThan(3);
        await vi.waitFor(() => expect(heard).toEqual([{ kind: 'refresh', channel: 'orders.1', only: null, seq: first }]));
        const second = await backendB.refresh('orders.1', null, undefined);

        await vi.waitFor(() => expect(heard).toHaveLength(2));
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(heard.map((message) => (message as { seq: number }).seq)).toEqual([first, second]);
        expect(restarted(logs)).toBe(1);
      });

      it('a logger that throws on the restart line does not keep the streams from hearing of the gap, or the poll loop from going on', async () => {
        const onLost = vi.fn();
        let moveClock = () => {};
        // Only the restart line throws: the line that a failing poll's recovery logs would be a second throw.
        const info = vi.fn((message: string) => {
          if (!message.includes('started again')) return;
          // Past the budget of the failure line, so a throw that reached the poll loop would be logged as a failed poll.
          moveClock();
          throw new Error('logger down');
        });
        const { backendB, heard, recreate, logs, clock } = await recreating({ info, onLost });

        moveClock = () => (clock.time += 90_000);

        await new Promise((resolve) => setTimeout(resolve, 100));
        await recreate();
        const first = await backendB.refresh('orders.1', null, undefined);

        await vi.waitFor(() => expect(heard).toEqual([{ kind: 'refresh', channel: 'orders.1', only: null, seq: first }]), {
          timeout: 10_000,
        });
        expect(info.mock.calls.some(([message]) => message.includes('started again'))).toBe(true);
        expect(onLost).toHaveBeenCalledTimes(1);
        await new Promise((resolve) => setTimeout(resolve, 100));
        // The throw is swallowed where it happens: no line, not even a failed poll, carries its text.
        expect(logs.filter((log) => log.level === 'error' && log.message.includes('logger down'))).toEqual([]);
      });

      it('hears the first row of a table that started again, and says once that it started again', async () => {
        const { backendB, heard, logs, recreate, target } = await recreating();

        await recreate();
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(heard).toEqual([]);
        // MySQL's counter of a table made anew reads 0 at once, below the cursor; the others have no counter to read before the first row.
        expect(restarted(logs)).toBe(target.driver === 'mysql' ? 1 : 0);
        expect(logs.some((log) => log.message.includes('cannot be read'))).toBe(false);
        const first = await backendB.refresh('orders.1', null, undefined);

        await vi.waitFor(() => expect(heard).toEqual([{ kind: 'refresh', channel: 'orders.1', only: null, seq: first }]));
        expect(restarted(logs)).toBe(1);
      });

      describe.runIf(name === 'MySQL')('when the id counter cannot be read on MySQL', () => {
        // The counter is read with one statement on a pinned connection; here that read fails, finds no row or finds none that is a number.
        // `answer` is what the select of the counter returns: the real callback of the backend runs on a connection that says so.
        const asked = (answer: { next: number | string | null }[]) => (real: any) =>
          new Proxy(real, {
            get: (kysely, key) => {
              if (key !== 'getExecutor') return typeof kysely[key] === 'function' ? kysely[key].bind(kysely) : kysely[key];
              const executor = kysely.getExecutor();

              return () =>
                new Proxy(executor, {
                  get: (target, member) =>
                    member === 'executeQuery'
                      ? (query: { sql: string }, ...rest: unknown[]) =>
                          query.sql.includes('information_schema.tables')
                            ? Promise.resolve({ rows: answer })
                            : target.executeQuery(query, ...rest)
                      : typeof target[member] === 'function'
                        ? target[member].bind(target)
                        : target[member],
                }) as never;
            },
          });

        it.each([
          ['fails', undefined, false],
          ['finds no row', asked([])],
          ['reads null', asked([{ next: null }])],
          ['fails and the logger throws on its line', undefined, true],
        ] as const)(
          'does not take the table for a new one when the read %s: nothing is delivered twice while it idles',
          async (_, intercept, infoThrows = false) => {
            const { target, drop } = await fresh();
            const producerConnections = connectionsAt(target);
            const readerConnections = connectionsAt(target);
            const logs = recorder();
            // The line is kept, then it throws: a throw that reached the loop would show as a failed poll.
            const logger = infoThrows
              ? {
                  ...logs.logger,
                  info: (message: string) => {
                    logs.logs.push({ level: 'info', message });
                    throw new Error('logger down');
                  },
                }
              : logs.logger;
            const db = readerConnections.infrastructure('default');
            const blind = new Proxy(db, {
              get: (kysely, key) =>
                key === 'connection'
                  ? () =>
                      intercept
                        ? {
                            execute: (callback: (connection: unknown) => Promise<unknown>) =>
                              (kysely as any).connection().execute((real: unknown) => callback(intercept(real))),
                          }
                        : {
                            execute: () => {
                              throw new Error('no counter for you');
                            },
                          }
                  : typeof (kysely as any)[key] === 'function'
                    ? (kysely as any)[key].bind(kysely)
                    : (kysely as any)[key],
            });
            const producer = openBackend(producerConnections, 'mysql');
            const backend = new DatabaseLiveBackend(async () => ({ db: blind, driver: 'mysql' }), {
              pollMs: 20,
              logger,
              redactor: new Redactor(),
            });

            try {
              for (let index = 0; index < 3; index++) await producer.refresh('orders.1', null, undefined);
              const heard: LiveMessage[] = [];

              await backend.listen((message) => heard.push(message));
              await new Promise((resolve) => setTimeout(resolve, 300));
              expect(heard).toEqual([]);
              expect(logs.logs.filter((log) => log.message.includes('started again'))).toEqual([]);
              expect(logs.logs.filter((log) => log.message.includes('cannot be read'))).toHaveLength(1);
              expect(logs.logs.filter((log) => log.level === 'error')).toEqual([]);
              const id = await producer.refresh('orders.1', null, undefined);

              await vi.waitFor(() => expect(heard).toEqual([{ kind: 'refresh', channel: 'orders.1', only: null, seq: id }]));
            } finally {
              await backend.close();
              await producer.close();
              await readerConnections.destroy();
              await producerConnections.destroy();
              await drop();
            }
          },
        );
      });

      it('prunes an old end row that is the newest row without taking the table for a new one', async () => {
        const { target, drop } = await fresh();
        const clock = travelling();
        const connections = connectionsAt(target);
        const logs = recorder();
        const backend = openBackend(connections, target.driver, { clock, pollMs: 20, logger: logs.logger });
        const other = openBackend(connections, target.driver, { clock });

        cleanups.push(
          drop,
          () => connections.destroy(),
          () => backend.close(),
          () => other.close(),
        );
        const heard: LiveMessage[] = [];

        await backend.listen((message) => heard.push(message));
        await other.end('scope');
        await vi.waitFor(() => expect(heard).toHaveLength(1));
        clock.time += 6 * MINUTE;
        // The loop's own prune may get there first.
        await backend.prune();
        expect(await count(connections)).toBe(0);
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(restarted(logs.logs)).toBe(0);
        const id = await other.refresh('orders.1', null, undefined);

        await vi.waitFor(() => expect(heard).toHaveLength(2));
        expect(heard[1]).toMatchObject({ seq: id });
        expect(restarted(logs.logs)).toBe(0);
      });
    });

    describe('polling', () => {
      const MINUTE = 60_000;

      /** Two processes on one database: each its own connections and backend. */
      async function two(options: { pollMs?: number; clock?: Clock } = {}) {
        const { target, drop } = await fresh();
        const a = recorder();
        const b = recorder();
        const connectionsA = connectionsAt(target);
        const connectionsB = connectionsAt(target);
        const backendA = openBackend(connectionsA, target.driver, { pollMs: 50, ...options, logger: a.logger });
        const backendB = openBackend(connectionsB, target.driver, { pollMs: 50, ...options, logger: b.logger });

        cleanups.push(
          drop,
          () => connectionsA.destroy(),
          () => connectionsB.destroy(),
          () => backendA.close(),
          () => backendB.close(),
        );
        const heard: LiveMessage[] = [];

        return {
          target,
          connectionsA,
          connectionsB,
          backendA,
          backendB,
          heard,
          logsA: a.logs,
          listenA: () => backendA.listen((message) => heard.push(message)),
        };
      }

      it('delivers a hint of another process to the listener', async () => {
        const { backendB, heard, listenA } = await two();

        await listenA();
        const id = await backendB.refresh('orders.7', ['status'], undefined);

        await vi.waitFor(() => expect(heard).toEqual([{ kind: 'refresh', channel: 'orders.7', only: ['status'], seq: id }]));
      });

      it('delivers an end of another process', async () => {
        const { backendB, heard, listenA } = await two();

        await listenA();
        await backendB.end('scope-of-ada');
        await vi.waitFor(() => expect(heard).toEqual([{ kind: 'end', scope: 'scope-of-ada' }]));
      });

      it('starts at the newest row: what was written before listen() is not delivered', async () => {
        const { backendB, heard, listenA } = await two();

        await backendB.refresh('orders.7', null, undefined);
        await listenA();
        const after = await backendB.refresh('orders.8', null, undefined);

        await vi.waitFor(() => expect(heard.map((message) => (message as { seq: number }).seq)).toEqual([after]));
      });

      it('delivers what the process itself sent at once, and exactly once', async () => {
        const { backendA, heard, listenA } = await two({ pollMs: 5_000 });

        await listenA();
        const id = await backendA.refresh('orders.7', null, 'tab-1');

        // No poll has run (the interval is 5 s): the listener already heard it.
        expect(heard).toEqual([{ kind: 'refresh', channel: 'orders.7', only: null, seq: id, except: 'tab-1' }]);
      });

      it('delivers its own hint once even when the poller reads the row', async () => {
        const { backendA, backendB, heard, listenA } = await two();

        await listenA();
        const own = await backendA.refresh('orders.7', null, undefined);
        const foreign = await backendB.refresh('orders.7', null, undefined);

        await vi.waitFor(() => expect(heard).toHaveLength(2));
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(heard.map((message) => (message as { seq: number }).seq)).toEqual([own, foreign]);
      });

      // The poll comes three seconds in.
      it('says in hello what the process delivered: a row of another process counts after the poll, its own at once', async () => {
        const { backendA, backendB, heard, listenA } = await two({ pollMs: 3_000 });

        // Both sides warm (connections open, modules loaded), so the poll cannot come between the insert and the first seqs().
        await backendB.refresh('warm.1', null, undefined);
        await backendA.seqs(['warm.1']);
        await listenA();
        const before = await backendB.refresh('orders.7', null, undefined);

        // Not polled yet: the process has not delivered it.
        expect(await backendA.seqs(['orders.7'])).toEqual([0]);
        await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });
        expect(await backendA.seqs(['orders.7'])).toEqual([before]);
        const own = await backendA.refresh('orders.8', null, undefined);

        expect(await backendA.seqs(['orders.7', 'orders.8'])).toEqual([before, own]);
      });

      it('hears each of its own hints exactly once while the poller reads concurrently', async () => {
        const { backendA, heard, listenA } = await two({ pollMs: 1 });

        await listenA();
        const sent: number[] = [];

        await Promise.all(
          Array.from({ length: 16 }, async () => {
            for (let index = 0; index < 200; index++) sent.push(await backendA.refresh(`orders.${index % 3}`, null, undefined));
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 300));
        const ids = heard.map((message) => (message as { seq: number }).seq);

        expect([...ids].sort((x, y) => x - y)).toEqual([...sent].sort((x, y) => x - y));
      });

      it('logs a flapping database once per minute, and the recovery only of a streak it logged', async () => {
        const { target, drop } = await fresh();
        const connections = connectionsAt(target);
        const { logger, logs } = recorder();
        let failing = false;
        let calls = 0;
        let time = 1_000_000;
        const backend = new DatabaseLiveBackend(
          async () => {
            calls++;
            if (failing) throw new Error('database down');

            return { db: connections.infrastructure('default'), driver: target.driver };
          },
          { pollMs: 5, logger, redactor: new Redactor(), clock: { now: () => time } },
        );

        cleanups.push(
          drop,
          () => connections.destroy(),
          () => backend.close(),
        );
        // This is about the log of polls; a prune that fails with the database logs on its own budget.
        vi.spyOn(backend, 'prune').mockResolvedValue(0);
        await backend.listen(() => {});
        const polls = async (count: number) => {
          const until = calls + count;

          await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(until), { timeout: 10_000 });
        };
        const levels = () => logs.map((log) => log.level);

        failing = true;
        await polls(3);
        expect(levels()).toEqual(['error']);
        failing = false;
        // A round that works asks for the connection twice (the read, then the id counter) and logs after both: wait for the line itself.
        await vi.waitFor(() => expect(levels()).toEqual(['error', 'info']), { timeout: 10_000 });
        // Down again within the minute: not logged, and its recovery is not announced.
        failing = true;
        await polls(3);
        failing = false;
        // The third call comes after the first good round has read, so whatever that round logs is logged by then.
        await polls(3);
        expect(levels()).toEqual(['error', 'info']);
        time += 60_000;
        failing = true;
        await polls(3);
        failing = false;
        await vi.waitFor(() => expect(levels()).toEqual(['error', 'info', 'error', 'info']), { timeout: 10_000 });
      });

      it('a failing prune is logged, and does not make the next poll announce a recovery', async () => {
        const { backendA, logsA, listenA } = await two({ pollMs: 10 });
        const prune = vi.spyOn(backendA, 'prune').mockRejectedValue(new Error('cannot delete'));

        await listenA();
        await vi.waitFor(() => expect(prune).toHaveBeenCalled());
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(logsA.map((log) => log.level)).toEqual(['error']);
        expect(logsA[0]!.message).toContain('Pruning');
      });

      it('a failed prune does not use the log budget of a failed poll', async () => {
        const { backendA, backendB, connectionsB, logsA, listenA } = await two({ pollMs: 10 });
        const prune = vi.spyOn(backendA, 'prune').mockRejectedValue(new Error('cannot delete'));

        await listenA();
        await vi.waitFor(() => expect(logsA.some((log) => log.message.includes('Pruning'))).toBe(true));
        expect(prune).toHaveBeenCalledTimes(1);
        await backendB.refresh('orders.7', null, undefined);
        await sql`drop table live_hints`.execute(connectionsB.get());
        await vi.waitFor(
          () =>
            expect(logsA.filter((log) => log.level === 'error').map((log) => log.message.split(' ')[0])).toEqual([
              'Pruning',
              'Polling',
            ]),
          { timeout: 10_000 },
        );
      });

      describe('after polls failed, or ids went unseen', () => {
        /** A reads through a connection that can be made to fail; B writes; both share one clock that travels. */
        async function stalled() {
          const { target, drop } = await fresh();
          const clock = {
            time: 1_700_000_000_000,
            now() {
              return this.time;
            },
          };
          const connectionsA = connectionsAt(target);
          const connectionsB = connectionsAt(target);
          let failing = false;
          const backendA = new DatabaseLiveBackend(
            async () => {
              if (failing) throw new Error('database down');

              return { db: connectionsA.infrastructure('default'), driver: target.driver };
            },
            { pollMs: 10, logger: recorder().logger, redactor: new Redactor(), clock },
          );
          const backendB = openBackend(connectionsB, target.driver, { clock });

          cleanups.push(
            drop,
            () => connectionsA.destroy(),
            () => connectionsB.destroy(),
            () => backendA.close(),
            () => backendB.close(),
          );
          const heard: LiveMessage[] = [];
          const onLost = vi.fn();

          await backendA.listen((message) => heard.push(message), onLost);
          const fail = async (on: boolean) => {
            failing = on;
            await new Promise((resolve) => setTimeout(resolve, 80));
          };

          return { clock, connectionsB, backendB, heard, fail, onLost };
        }

        const only = (message: LiveMessage | undefined) => (message as { only: unknown }).only;

        it('a short stall keeps the props a hint names', async () => {
          const { clock, backendB, heard, fail } = await stalled();

          await fail(true);
          await backendB.refresh('orders.1', ['status'], undefined);
          clock.time += MINUTE;
          await fail(false);
          await vi.waitFor(() => expect(heard).toHaveLength(1));
          expect(only(heard[0])).toEqual(['status']);
        });

        it('after a stall longer than rows are kept, the first hints tell every prop to reload; later ones are as sent', async () => {
          const { clock, backendB, heard, fail } = await stalled();

          await fail(true);
          await backendB.refresh('orders.1', ['status'], undefined);
          clock.time += 6 * MINUTE;
          await fail(false);
          await vi.waitFor(() => expect(heard).toHaveLength(1));
          expect(only(heard[0])).toBeNull();
          await backendB.refresh('orders.1', ['status'], undefined);
          await vi.waitFor(() => expect(heard).toHaveLength(2));
          expect(only(heard[1])).toEqual(['status']);
        });

        it('keeps telling every prop to reload while the backlog of the stall comes in batches', async () => {
          const { clock, connectionsB, heard, fail } = await stalled();

          await fail(true);
          await insertRows(
            connectionsB,
            Array.from({ length: 1500 }, (_, i) => ({
              channel: `orders.${i + 1}`,
              message: `{"v":1,"kind":"refresh","channel":"orders.${i + 1}","only":["status"]}`,
              createdAt: clock.time,
            })),
          );
          clock.time += 6 * MINUTE;
          await fail(false);
          await vi.waitFor(() => expect(heard).toHaveLength(1500), { timeout: 10_000 });
          expect(heard.every((message) => only(message) === null)).toBe(true);
        });

        it('after an id never showed up, the next hint tells every prop to reload', async () => {
          const { clock, connectionsB, backendB, heard, fail, onLost } = await stalled();

          await fail(true);
          const first = await backendB.refresh('orders.1', ['a'], undefined);
          const gone = await backendB.refresh('orders.1', ['b'], undefined);

          await backendB.refresh('orders.2', ['c'], undefined);
          await sql`delete from live_hints where id = ${gone}`.execute(connectionsB.get());
          await fail(false);
          await vi.waitFor(() => expect(heard).toHaveLength(2));
          expect(heard.map((message) => only(message))).toEqual([['a'], ['c']]);
          expect(first).toBeLessThan(gone);
          // Ten seconds pass without the id: it is given up, and what comes next is widened.
          clock.time += 11_000;
          await new Promise((resolve) => setTimeout(resolve, 80));
          await backendB.refresh('orders.1', ['d'], undefined);
          await vi.waitFor(() => expect(heard).toHaveLength(3));
          expect(only(heard[2])).toBeNull();
          // Most such ids are rollbacks: widening is all it does.
          expect(onLost).not.toHaveBeenCalled();
        });
      });

      it('skips a row that is no message and delivers the next one', async () => {
        const { connectionsB, backendB, heard, logsA, listenA } = await two();

        await listenA();
        const now = Date.now();

        await sql`insert into live_hints (channel, message, created_at) values ('orders.7', 'not json', ${now}), ('orders.7', '{"v":2}', ${now})`.execute(
          connectionsB.get(),
        );
        // A's first round prunes, possibly before it reads these rows; pruned here too, so that window is tested every run: young rows survive it.
        await backendB.prune();
        expect((await rows(connectionsB)).map((row) => row.message)).toEqual(['not json', '{"v":2}']);
        const id = await backendB.refresh('orders.9', null, undefined);

        await vi.waitFor(() => expect(heard).toEqual([{ kind: 'refresh', channel: 'orders.9', only: null, seq: id }]), {
          timeout: 10_000,
        });
        expect(logsA.filter((log) => log.level === 'warn')).toHaveLength(1);
      });

      it('a removed listener hears nothing more, and neither does one after close', async () => {
        const { backendA, backendB, listenA, heard } = await two();
        const second: LiveMessage[] = [];
        const stop = await listenA();

        await backendA.listen((message) => second.push(message));
        await stop();
        await backendB.refresh('orders.7', null, undefined);
        await vi.waitFor(() => expect(second).toHaveLength(1));
        expect(heard).toEqual([]);
        await backendA.refresh('orders.7', null, undefined);
        expect(second).toHaveLength(2);
        expect(heard).toEqual([]);
        await backendA.close();
        await backendB.refresh('orders.7', null, undefined);
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(second).toHaveLength(2);
      });

      it('logs a failing poll once, says when it works again, and delivers afterwards without a restart', async () => {
        const { connectionsB, backendB, heard, logsA, backendA, target } = await two();
        const onLost = vi.fn();

        await backendA.listen((message) => heard.push(message), onLost);
        // One whole round (read and the prune of the first one) finishes before the table goes, so the failure is the poll's.
        await backendB.refresh('orders.7', null, undefined);
        await backendB.refresh('orders.7', null, undefined);
        await vi.waitFor(() => expect(heard).toHaveLength(2), { timeout: 10_000 });
        await new Promise((resolve) => setTimeout(resolve, 150));
        heard.length = 0;
        await sql`drop table live_hints`.execute(connectionsB.get());
        await vi.waitFor(() => expect(logsA.filter((log) => log.level === 'error')).toHaveLength(1), { timeout: 10_000 });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(logsA.filter((log) => log.level === 'error')).toHaveLength(1);
        const recreated = connectionsAt(target);

        try {
          // MySQL commits at a schema change: the Migrator makes the table there, not a transaction.
          await (target.driver === 'mysql' ? stubTables(target.url, 'migrate') : migrate(recreated));
        } finally {
          await recreated.destroy();
        }

        // MySQL's counter of the table made anew is read at once, so it also says that the table started again.
        await vi.waitFor(
          () => expect(logsA.filter((log) => log.level === 'info')).toHaveLength(target.driver === 'mysql' ? 2 : 1),
          { timeout: 10_000 },
        );
        const id = await backendB.refresh('orders.7', null, undefined);

        await vi.waitFor(() => expect(heard).toEqual([{ kind: 'refresh', channel: 'orders.7', only: null, seq: id }]), {
          timeout: 10_000,
        });
        // The table made anew has lost the rows a stream may wait for: told once, whichever driver notices it first.
        expect(onLost).toHaveBeenCalledTimes(1);
      });

      it('logs a poll failure that came right behind a logged prune failure, and announces its recovery', async () => {
        const { target, drop } = await fresh();
        const connections = connectionsAt(target);
        const { logger, logs } = recorder();
        let failing = false;
        let calls = 0;
        const backend = new DatabaseLiveBackend(
          async () => {
            calls++;
            if (failing) throw new Error('database down');

            return { db: connections.infrastructure('default'), driver: target.driver };
          },
          { pollMs: 5, logger, redactor: new Redactor(), clock: { now: () => 1_000_000 } },
        );

        cleanups.push(
          drop,
          () => connections.destroy(),
          () => backend.close(),
        );
        // The database goes down in the very prune that fails, so the next round's read fails right behind the logged error.
        vi.spyOn(backend, 'prune').mockImplementationOnce(async () => {
          failing = true;
          throw new Error('cannot delete');
        });
        await backend.listen(() => {});
        // The failed poll has a log budget of its own: the prune failure does not hide it.
        await vi.waitFor(() => expect(logs.map((log) => log.level)).toEqual(['error', 'error']), { timeout: 10_000 });
        expect(logs[0]!.message).toContain('Pruning');
        expect(logs[1]!.message).toContain('Polling');
        const until = calls + 3;

        await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(until), { timeout: 10_000 });
        failing = false;
        await vi.waitFor(() => expect(logs.map((log) => log.level)).toEqual(['error', 'error', 'info']), { timeout: 10_000 });
      });

      describe('rows lost to a gap', () => {
        /** The gap that tells listeners (`LOST_AFTER_MS` of the backend): a minute less than rows are kept. */
        const LOST_AFTER_MS = 4 * MINUTE;
        const POLL = 'from live_hints where id >';
        const BEGIN = 'select max(id) as id from live_hints';

        /** A reads through a connection that can fail or hang (as a whole, or in one query); B writes; both share one clock that travels. */
        async function watched() {
          const { target, drop } = await fresh();
          const clock = {
            time: 1_700_000_000_000,
            now() {
              return this.time;
            },
          };
          const connectionsA = connectionsAt(target);
          const connectionsB = connectionsAt(target);
          const { logger: base, logs } = recorder();
          const gate = {
            failing: false,
            calls: 0,
            hold: undefined as Promise<void> | undefined,
            failStarts: 0,
            /** Fails the one call that waited in `hold()`, after it is released. */
            failHeld: false,
            loggerThrows: false,
            loggerRejects: false,
            /** Levels whose lines throw, and how often each level was called. */
            throwing: new Set<string>(),
            called: { debug: 0, info: 0, warn: 0 },
          };
          const errorLines: { message: string; context: unknown }[] = [];
          const logger: typeof base = {
            ...base,
            debug: (...args) => {
              gate.called.debug++;
              if (gate.throwing.has('debug')) throw new Error('logger down');
              base.debug(...args);
            },
            info: (...args) => {
              gate.called.info++;
              if (gate.throwing.has('info')) throw new Error('logger down');
              base.info(...args);
            },
            warn: (...args) => {
              gate.called.warn++;
              if (gate.throwing.has('warn')) throw new Error('logger down');
              base.warn(...args);
            },
            error: (...args) => {
              if (gate.loggerRejects) return Promise.reject(new Error('logger down')) as never;
              if (gate.loggerThrows) throw new Error('logger down');
              errorLines.push({ message: args[0], context: args[1] });
              base.error(...args);
            },
            child: () => logger,
          };
          const hangs: { match: string; reached: number; open: Promise<void> }[] = [];
          const slow = (real: any) =>
            new Proxy(real, {
              get: (kysely, key) => {
                if (key !== 'getExecutor') return typeof kysely[key] === 'function' ? kysely[key].bind(kysely) : kysely[key];
                const executor = kysely.getExecutor();

                return () =>
                  new Proxy(executor, {
                    get: (inner, member) =>
                      member === 'executeQuery'
                        ? async (query: { sql: string }, ...rest: unknown[]) => {
                            for (const hang of hangs) {
                              if (!query.sql.includes(hang.match)) continue;
                              hang.reached++;
                              await hang.open;
                            }

                            return inner.executeQuery(query, ...rest);
                          }
                        : typeof inner[member] === 'function'
                          ? inner[member].bind(inner)
                          : inner[member],
                  }) as never;
              },
            });
          const backendA = new DatabaseLiveBackend(
            async () => {
              gate.calls++;
              if (gate.failStarts > 0) {
                gate.failStarts--;
                throw new Error('database down');
              }

              await gate.hold;
              if (gate.failHeld) {
                gate.failHeld = false;
                throw new Error('database down');
              }

              if (gate.failing) throw new Error('database down');

              return { db: slow(connectionsA.infrastructure('default')), driver: target.driver };
            },
            { pollMs: 5, logger, redactor: new Redactor(), clock },
          );
          const backendB = openBackend(connectionsB, target.driver, { clock });

          cleanups.push(
            drop,
            () => connectionsA.destroy(),
            () => connectionsB.destroy(),
            () => backendA.close(),
            () => backendB.close(),
          );
          const prune = vi.spyOn(backendA, 'prune');
          /**
           * Takes the connection down once the first round has pruned: before that the prune fails too and logs an error of its own. `rounds()`
           * does not say so, because a round asks for the connection up to three times.
           */
          const goDown = async () => {
            await vi.waitFor(() => expect(prune.mock.settledResults[0]?.type).toBe('fulfilled'), { timeout: 10_000 });
            gate.failing = true;
          };
          /** Waits until the loop has asked for the connection a few more times (counted, not timed). */
          const rounds = async (more: number) => {
            const until = gate.calls + more;

            await vi.waitFor(() => expect(gate.calls).toBeGreaterThanOrEqual(until), { timeout: 10_000 });
          };
          /** Holds the whole connection (a hang before any query). */
          const hold = () => {
            let release!: () => void;

            gate.hold = new Promise<void>((resolve) => (release = resolve));

            return () => {
              gate.hold = undefined;
              release();
            };
          };
          /** Holds every query that contains `match` until released; `reached()` says whether one waits. */
          const hang = (match: string) => {
            let release!: () => void;
            const entry = { match, reached: 0, open: new Promise<void>((resolve) => (release = resolve)) };

            hangs.push(entry);

            return {
              reached: () => vi.waitFor(() => expect(entry.reached).toBeGreaterThan(0), { timeout: 10_000 }),
              /** How many queries with `match` have started. */
              count: () => entry.reached,
              release,
            };
          };
          const levels = (level: string) => logs.filter((log) => log.level === level);

          return { clock, backendA, backendB, connectionsB, gate, logs, errorLines, levels, rounds, goDown, hold, hang };
        }

        it('a pause of the connection between two good polls tells the listener that rows may be gone, once, before the next message', async () => {
          const { clock, backendA, backendB, rounds, hold } = await watched();
          const events: string[] = [];

          await backendA.listen(
            () => events.push('message'),
            () => events.push('lost'),
          );
          await rounds(2);
          const release = hold();

          await rounds(1);
          await backendB.refresh('orders.1', null, undefined);
          clock.time += LOST_AFTER_MS;
          release();
          await vi.waitFor(() => expect(events).toEqual(['lost', 'message']), { timeout: 10_000 });
          await rounds(5);
          expect(events).toEqual(['lost', 'message']);
        });

        it('a query that hangs for the gap tells the listener once, before the message it then reads', async () => {
          const { clock, backendA, backendB, rounds, hang } = await watched();
          const events: string[] = [];

          await backendA.listen(
            () => events.push('message'),
            () => events.push('lost'),
          );
          await rounds(2);
          const poll = hang(POLL);

          await poll.reached();
          // While the poll hangs, a hint lands and another process prunes: the poll reads the table as it is after the hang.
          await backendB.refresh('orders.1', null, undefined);
          await backendB.prune();
          clock.time += LOST_AFTER_MS;
          poll.release();
          await vi.waitFor(() => expect(events).toEqual(['lost', 'message']), { timeout: 10_000 });
          await rounds(5);
          expect(events).toEqual(['lost', 'message']);
        });

        it('a query that hangs for less than the gap tells nothing', async () => {
          const { clock, backendA, backendB, rounds, hang } = await watched();
          const onLost = vi.fn();
          const heard: LiveMessage[] = [];

          await backendA.listen((message) => heard.push(message), onLost);
          await rounds(2);
          const poll = hang(POLL);

          await poll.reached();
          await backendB.refresh('orders.1', null, undefined);
          clock.time += LOST_AFTER_MS - 1;
          poll.release();
          await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });
          await rounds(5);
          expect(onLost).not.toHaveBeenCalled();
        });

        it('a hang below the threshold still counts toward the next gap', async () => {
          const { clock, backendA, rounds, hang, hold } = await watched();
          const onLost = vi.fn();

          await backendA.listen(() => {}, onLost);
          await rounds(2);
          const poll = hang(POLL);

          await poll.reached();
          clock.time += LOST_AFTER_MS - MINUTE;
          // The next poll waits at the connection, so the gap runs on from the last read that began before the hang.
          const release = hold();

          poll.release();
          await rounds(1);
          expect(onLost).not.toHaveBeenCalled();
          clock.time += 2 * MINUTE;
          release();
          await vi.waitFor(() => expect(onLost).toHaveBeenCalledTimes(1), { timeout: 10_000 });
          await rounds(5);
          expect(onLost).toHaveBeenCalledTimes(1);
        });

        it('a start whose first query hangs counts as the start of the gap', async () => {
          const { clock, backendA, rounds, hang } = await watched();
          const onLost = vi.fn();
          const begin = hang(BEGIN);
          const starting = backendA.listen(() => {}, onLost);

          await begin.reached();
          clock.time += MINUTE;
          // The first poll is held too, so the clock moves on before any poll can read it.
          const poll = hang(POLL);

          begin.release();
          await starting;
          await poll.reached();
          clock.time += LOST_AFTER_MS - MINUTE / 2;
          poll.release();
          await vi.waitFor(() => expect(onLost).toHaveBeenCalledTimes(1), { timeout: 10_000 });
          await rounds(5);
          expect(onLost).toHaveBeenCalledTimes(1);
        });

        it('a run of failed polls of the gap tells the listener that rows may be gone, once', async () => {
          const { clock, backendA, gate, levels, rounds, goDown } = await watched();
          const onLost = vi.fn();

          await backendA.listen(() => {}, onLost);
          await goDown();
          await vi.waitFor(() => expect(levels('error')).toHaveLength(1), { timeout: 10_000 });
          clock.time += LOST_AFTER_MS;
          gate.failing = false;
          await vi.waitFor(() => expect(levels('info')).toHaveLength(1), { timeout: 10_000 });
          expect(onLost).toHaveBeenCalledTimes(1);
          await rounds(5);
          expect(onLost).toHaveBeenCalledTimes(1);
        });

        /** A gap that tells: the connection fails, the clock travels past the limit, the connection works again. */
        async function gapped(watch: Awaited<ReturnType<typeof watched>>, beforeReturn?: () => void) {
          const { clock, gate, levels, rounds, goDown } = watch;

          await goDown();
          await vi.waitFor(() => expect(levels('error')).toHaveLength(1), { timeout: 10_000 });
          clock.time += LOST_AFTER_MS;
          beforeReturn?.();
          gate.failing = false;
          await vi.waitFor(() => expect(levels('info')).toHaveLength(1), { timeout: 10_000 });
          await rounds(3);
        }

        it('an onLost that stops a later listener means that listener is not told', async () => {
          const watch = await watched();
          let stopB!: () => Promise<void>;
          const lostB = vi.fn();

          await watch.backendA.listen(
            () => {},
            () => void stopB(),
          );
          stopB = await watch.backendA.listen(() => {}, lostB);
          await gapped(watch);
          expect(lostB).not.toHaveBeenCalled();
        });

        it('an onLost that closes the backend means the later listener is not told', async () => {
          const watch = await watched();
          const lostB = vi.fn();
          const lostA = vi.fn(() => void watch.backendA.close());

          await watch.backendA.listen(() => {}, lostA);
          await watch.backendA.listen(() => {}, lostB);
          // The close ends the loop, so there is no recovery line to wait for.
          const { clock, gate, levels, goDown } = watch;

          await goDown();
          await vi.waitFor(() => expect(levels('error')).toHaveLength(1), { timeout: 10_000 });
          clock.time += LOST_AFTER_MS;
          gate.failing = false;
          await vi.waitFor(() => expect(lostA).toHaveBeenCalledTimes(1), { timeout: 10_000 });
          expect(lostB).not.toHaveBeenCalled();
        });

        it('an onLost that replaces the onLost of a later listener: the new one is told, the old one is not', async () => {
          const watch = await watched();
          const heardB = () => {};
          const replaced = vi.fn();
          const later = vi.fn();

          await watch.backendA.listen(
            () => {},
            () => void watch.backendA.listen(heardB, later),
          );
          await watch.backendA.listen(heardB, replaced);
          await gapped(watch);
          expect(replaced).not.toHaveBeenCalled();
          expect(later).toHaveBeenCalledTimes(1);
        });

        it('an onLost that throws is logged on level error with the text masked, whatever it throws', async () => {
          const watch = await watched();

          await watch.backendA.listen(
            () => {},
            () => {
              throw new Error('failed with password=x');
            },
          );
          await watch.backendA.listen(
            () => {},
            () => {
              throw {
                toString() {
                  throw new Error('no');
                },
              };
            },
          );
          await gapped(watch);
          const failed = watch.errorLines.filter((line) => line.message === 'A listener of the live backend failed to catch up');

          expect(failed).toHaveLength(2);
          const texts = failed.map((line) => (line.context as { exception: string }).exception);

          expect(texts[0]).toContain('[redacted]');
          expect(texts[0]).not.toContain('password=x');
          expect(texts[1]).toBe('[object Object]');
        });

        it('a throwing onLost and a throwing logger do not hold back the next onLost, and the round delivers', async () => {
          const watch = await watched();
          const lostB = vi.fn();
          const heard: LiveMessage[] = [];

          await watch.backendA.listen(
            (message) => heard.push(message),
            () => {
              throw new Error('onLost failed');
            },
          );
          await watch.backendA.listen(() => {}, lostB);
          await gapped(watch, () => {
            watch.gate.loggerThrows = true;
          });
          expect(lostB).toHaveBeenCalledTimes(1);
          await watch.backendB.refresh('orders.1', null, undefined);
          await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });
        });

        it('a logger that throws on the recovery line does not leave the stall standing: the second hint after it keeps its props, and no failure is logged again', async () => {
          const { clock, backendA, backendB, gate, levels, rounds, goDown } = await watched();
          const heard: LiveMessage[] = [];

          await backendA.listen((message) => heard.push(message));
          await goDown();
          await vi.waitFor(() => expect(levels('error')).toHaveLength(1), { timeout: 10_000 });
          // Past the time rows are kept, so the poll that fails has been logged as a streak.
          clock.time += 6 * MINUTE;
          gate.throwing.add('info');
          gate.failing = false;
          await vi.waitFor(() => expect(gate.called.info).toBeGreaterThan(0), { timeout: 10_000 });
          // The first hint after the stall is widened, as after any stall; the one behind it is not, once the recovery has reset it.
          await backendB.refresh('orders.1', ['status'], undefined);
          await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });
          expect((heard[0] as { only: unknown }).only).toBeNull();
          await backendB.refresh('orders.1', ['status'], undefined);
          await vi.waitFor(() => expect(heard).toHaveLength(2), { timeout: 10_000 });
          expect((heard[1] as { only: unknown }).only).toEqual(['status']);
          clock.time += 2 * MINUTE;
          await rounds(5);
          expect(levels('error')).toHaveLength(1);
        });

        it('a logger that throws on the failure line does not stop the poll loop, and leaves no rejection behind', async () => {
          const { backendA, backendB, gate, rounds } = await watched();
          const heard: LiveMessage[] = [];
          const rejected: unknown[] = [];
          const onRejected = (reason: unknown) => rejected.push(reason);

          process.on('unhandledRejection', onRejected);
          try {
            await backendA.listen((message) => heard.push(message));
            await rounds(2);
            gate.loggerThrows = true;
            gate.failing = true;
            await rounds(3);
            gate.failing = false;
            await backendB.refresh('orders.1', null, undefined);
            await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(rejected).toEqual([]);
          } finally {
            process.off('unhandledRejection', onRejected);
          }
        });

        it('a listener that throws while the logger throws too does not keep the listeners after it from the message, or the loop from going on', async () => {
          const { backendA, backendB, gate } = await watched();
          const heard: LiveMessage[] = [];

          await backendA.listen(() => {
            throw new Error('listener failed');
          });
          await backendA.listen((message) => heard.push(message));
          gate.loggerThrows = true;
          await backendB.refresh('orders.1', null, undefined);
          await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });
          await backendB.refresh('orders.2', null, undefined);
          await vi.waitFor(() => expect(heard).toHaveLength(2), { timeout: 10_000 });
          // The publisher's own listeners are told on the spot, and a failing sink does not turn into its error.
          await expect(backendA.refresh('orders.3', null, undefined)).resolves.toEqual(expect.any(Number));
          expect(heard).toHaveLength(3);
        });

        it('a logger that throws on the line about a gap too large to wait for does not keep the cursor from passing it', async () => {
          const { backendA, connectionsB, gate } = await watched();
          const heard: LiveMessage[] = [];

          await backendA.listen((message) => heard.push(message));
          gate.throwing.add('debug');
          // More ids that never showed up than the backend waits for.
          await sql`insert into live_hints (id, channel, message, created_at) values (2500, 'orders.1', '{"v":1,"kind":"refresh","channel":"orders.1","only":null}', 1700000000000)`.execute(
            connectionsB.get(),
          );
          await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });
          expect(gate.called.debug).toBeGreaterThan(0);
          await sql`insert into live_hints (id, channel, message, created_at) values (2501, 'orders.2', '{"v":1,"kind":"refresh","channel":"orders.2","only":null}', 1700000000000)`.execute(
            connectionsB.get(),
          );
          await vi.waitFor(() => expect(heard).toHaveLength(2), { timeout: 10_000 });
        });

        it('a logger whose error line rejects does not stop the poll loop, and leaves no rejection behind', async () => {
          const { backendA, backendB, gate, rounds } = await watched();
          const heard: LiveMessage[] = [];
          const rejected: unknown[] = [];
          const onRejected = (reason: unknown) => rejected.push(reason);

          process.on('unhandledRejection', onRejected);
          try {
            await backendA.listen((message) => heard.push(message));
            await rounds(2);
            gate.loggerRejects = true;
            gate.failing = true;
            await rounds(3);
            gate.failing = false;
            await backendB.refresh('orders.1', null, undefined);
            await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(rejected).toEqual([]);
          } finally {
            process.off('unhandledRejection', onRejected);
          }
        });

        it('a logger that throws on the failure line of a prune does not stop the poll loop', async () => {
          const { backendA, backendB, gate } = await watched();
          const heard: LiveMessage[] = [];
          const prune = vi.spyOn(backendA, 'prune').mockRejectedValue(new Error('cannot delete'));

          gate.loggerThrows = true;
          await backendA.listen((message) => heard.push(message));
          await vi.waitFor(() => expect(prune).toHaveBeenCalled(), { timeout: 10_000 });
          await backendB.refresh('orders.1', null, undefined);
          await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });
        });

        it('a logger that throws on the warn line of a row that is no message does not keep the next row from being delivered, or fail a poll', async () => {
          const { backendA, connectionsB, gate, errorLines } = await watched();
          const heard: LiveMessage[] = [];

          await backendA.listen((message) => heard.push(message));
          gate.throwing.add('warn');
          const now = Date.now();

          await sql`insert into live_hints (channel, message, created_at) values ('orders.7', 'not json', ${now}), ('orders.8', '{"v":1,"kind":"refresh","channel":"orders.8","only":null}', ${now})`.execute(
            connectionsB.get(),
          );
          await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });
          expect(gate.called.warn).toBeGreaterThan(0);
          expect(errorLines.filter((line) => line.message.startsWith('Polling'))).toEqual([]);
        });

        it('a listener that throws something whose text cannot be made is still logged, with the text of its kind', async () => {
          const { backendB, errorLines, backendA } = await watched();
          const heard: LiveMessage[] = [];

          await backendA.listen(() => {
            throw {
              toString() {
                throw new Error('no');
              },
            };
          });
          await backendA.listen((message) => heard.push(message));
          await backendB.refresh('orders.1', null, undefined);
          await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });
          const failed = errorLines.filter((line) => line.message === 'A listener of the live backend failed');

          expect(failed).toHaveLength(1);
          expect((failed[0]!.context as { exception: string }).exception).toBe('[object Object]');
        });

        it('a listener that stops a later one while a message is delivered: the later one does not get that message', async () => {
          const { backendA, backendB, rounds } = await watched();
          let stopB!: () => Promise<void>;
          const heardB = vi.fn();
          const heardA = vi.fn(() => void stopB());

          await backendA.listen(heardA);
          stopB = await backendA.listen(heardB);
          await rounds(2);
          await backendB.refresh('orders.1', null, undefined);
          await vi.waitFor(() => expect(heardA).toHaveBeenCalledTimes(1), { timeout: 10_000 });
          expect(heardB).not.toHaveBeenCalled();
        });

        it('a shorter outage tells nothing', async () => {
          const { clock, backendA, gate, levels, rounds, goDown } = await watched();
          const onLost = vi.fn();

          await backendA.listen(() => {}, onLost);
          await goDown();
          await vi.waitFor(() => expect(levels('error')).toHaveLength(1), { timeout: 10_000 });
          clock.time += LOST_AFTER_MS - 1;
          gate.failing = false;
          await vi.waitFor(() => expect(levels('info')).toHaveLength(1), { timeout: 10_000 });
          await rounds(5);
          expect(onLost).not.toHaveBeenCalled();
        });

        it('a backlog of more than one batch after a gap tells once, before the first message', async () => {
          const { clock, backendA, connectionsB, rounds, hang } = await watched();
          const events: string[] = [];

          await backendA.listen(
            () => events.push('message'),
            () => events.push('lost'),
          );
          await rounds(2);
          const poll = hang(POLL);

          await poll.reached();
          await insertRows(
            connectionsB,
            Array.from({ length: 1500 }, (_, i) => ({
              channel: `orders.${i + 1}`,
              message: `{"v":1,"kind":"refresh","channel":"orders.${i + 1}","only":["status"]}`,
              createdAt: clock.time,
            })),
          );
          clock.time += LOST_AFTER_MS;
          poll.release();
          await vi.waitFor(() => expect(events).toHaveLength(1501), { timeout: 10_000 });
          // The poll that follows a full batch comes at once: it must not tell again.
          await rounds(5);
          expect(events[0]).toBe('lost');
          expect(events.filter((event) => event === 'lost')).toHaveLength(1);
          expect(events).toHaveLength(1501);
        });

        it('a listener without onLost does not stop the one with it', async () => {
          const { clock, backendA, levels, rounds } = await watched();
          const kept = vi.fn();

          await backendA.listen(() => {});
          await backendA.listen(() => {}, kept);
          await rounds(2);
          clock.time += LOST_AFTER_MS;
          await vi.waitFor(() => expect(kept).toHaveBeenCalledTimes(1), { timeout: 10_000 });
          await rounds(3);
          expect(kept).toHaveBeenCalledTimes(1);
          expect(levels('error')).toEqual([]);
        });

        it('a removed listener and a closed backend hear nothing of a gap', async () => {
          const { clock, backendA, rounds, hold } = await watched();
          const stopped = vi.fn();
          const kept = vi.fn();
          const stop = await backendA.listen(() => {}, stopped);

          await backendA.listen(() => {}, kept);
          await stop();
          await rounds(2);
          const release = hold();

          await rounds(1);
          clock.time += LOST_AFTER_MS;
          release();
          await vi.waitFor(() => expect(kept).toHaveBeenCalledTimes(1), { timeout: 10_000 });
          expect(stopped).not.toHaveBeenCalled();
          const release2 = hold();

          await rounds(1);
          clock.time += LOST_AFTER_MS;
          const closing = backendA.close();

          release2();
          await closing;
          expect(kept).toHaveBeenCalledTimes(1);
          expect(stopped).not.toHaveBeenCalled();
        });

        it('a listener of a closed backend hears nothing of a gap after the backend started again', async () => {
          const { clock, backendA, rounds } = await watched();
          const before = vi.fn();
          const after = vi.fn();

          await backendA.listen(() => {}, before);
          await backendA.close();
          await backendA.listen(() => {}, after);
          await rounds(2);
          clock.time += LOST_AFTER_MS;
          await vi.waitFor(() => expect(after).toHaveBeenCalledTimes(1), { timeout: 10_000 });
          expect(before).not.toHaveBeenCalled();
        });

        it('a listener whose start failed hears nothing of a gap', async () => {
          const { clock, backendA, gate, rounds } = await watched();
          const failed = vi.fn();
          const kept = vi.fn();

          gate.failStarts = 1;
          await expect(backendA.listen(() => {}, failed)).rejects.toThrow('database down');
          await backendA.listen(() => {}, kept);
          await rounds(2);
          clock.time += LOST_AFTER_MS;
          await vi.waitFor(() => expect(kept).toHaveBeenCalledTimes(1), { timeout: 10_000 });
          await rounds(3);
          expect(failed).not.toHaveBeenCalled();
        });

        it('close() while the start reads the table rejects the listen, keeps no listener and leaves no loop', async () => {
          const { backendA, hang } = await watched();
          const heard: LiveMessage[] = [];
          const begin = hang(BEGIN);
          const polls = hang(POLL);

          polls.release();
          const listening = backendA.listen((message) => heard.push(message));
          const rejected = expect(listening).rejects.toThrow('closed while it started');

          await begin.reached();
          const closing = backendA.close();

          begin.release();
          await rejected;
          await closing;
          await backendA.refresh('orders.1', null, undefined);
          await new Promise((resolve) => setTimeout(resolve, 100));
          expect(heard).toEqual([]);
          expect(polls.count()).toBe(0);
        });

        it('a listen that comes in while close() still waits starts one loop of its own, from the table’s end', async () => {
          const { backendA, backendB, hang } = await watched();
          const heard: LiveMessage[] = [];
          const existing = await backendB.refresh('orders.1', null, undefined);
          const begin = hang(BEGIN);
          const polls = hang(POLL);

          polls.release();
          const first = backendA.listen(() => {});
          const firstRejected = expect(first).rejects.toThrow('closed while it started');

          await begin.reached();
          const closing = backendA.close();
          const second = backendA.listen((message) => heard.push(message));

          begin.release();
          await firstRejected;
          const stop = await second;
          const fresh = await backendB.refresh('orders.1', null, undefined);

          await vi.waitFor(() => expect(heard).toEqual([{ kind: 'refresh', channel: 'orders.1', only: null, seq: fresh }]), {
            timeout: 10_000,
          });
          expect(heard.map((message) => (message as { seq: number }).seq)).not.toContain(existing);
          // One start for each listen that began a loop; a second loop would have read the table's end again.
          expect(begin.count()).toBe(2);
          await closing;
          await stop();
          await backendA.close();
          const after = polls.count();

          await new Promise((resolve) => setTimeout(resolve, 100));
          expect(polls.count()).toBe(after);
        });

        it('a start that fails after close() does not take down the start of the listen that came in meanwhile', async () => {
          const { backendA, backendB, gate, hold, hang } = await watched();
          const heard: LiveMessage[] = [];
          const hear = (message: LiveMessage) => heard.push(message);
          const begin = hang(BEGIN);
          const polls = hang(POLL);
          const release = hold();

          begin.release();
          polls.release();
          gate.failHeld = true;
          const first = backendA.listen(hear);
          const firstRejected = expect(first).rejects.toThrow('database down');

          await vi.waitFor(() => expect(gate.calls).toBe(1));
          const closing = backendA.close();
          const second = backendA.listen(hear);

          release();
          await firstRejected;
          // The failed start is over; this listen joins the one that stands instead of starting another loop.
          const third = backendA.listen(() => {});
          const stop = await second;

          await third;
          const id = await backendB.refresh('orders.1', null, undefined);

          await vi.waitFor(() => expect(heard).toEqual([{ kind: 'refresh', channel: 'orders.1', only: null, seq: id }]), {
            timeout: 10_000,
          });
          expect(begin.count()).toBe(1);
          await closing;
          await stop();
          await backendA.close();
          const after = polls.count();

          await new Promise((resolve) => setTimeout(resolve, 100));
          expect(polls.count()).toBe(after);
        });

        it('a listen that comes in while close() waits for a round that is still reading hears what is written after it', async () => {
          const { backendA, backendB, hang } = await watched();
          const heard: LiveMessage[] = [];
          const polls = hang(POLL);

          await backendA.listen(() => {});
          await polls.reached();
          const closing = backendA.close();
          const second = backendA.listen((message) => heard.push(message));

          polls.release();
          await closing;
          await second;
          const id = await backendB.refresh('orders.1', null, undefined);

          await vi.waitFor(() => expect(heard).toEqual([{ kind: 'refresh', channel: 'orders.1', only: null, seq: id }]), {
            timeout: 10_000,
          });
          const seen = polls.count();

          await vi.waitFor(() => expect(polls.count()).toBeGreaterThan(seen + 2), { timeout: 10_000 });
        });

        it('two close() calls while the start reads the table both end, and a listen after them runs one loop', async () => {
          const { backendA, backendB, hang } = await watched();
          const heard: LiveMessage[] = [];
          const begin = hang(BEGIN);
          const polls = hang(POLL);

          polls.release();
          const first = backendA.listen(() => {});
          const firstRejected = expect(first).rejects.toThrow('closed while it started');

          await begin.reached();
          const closeOne = backendA.close();
          const closeTwo = backendA.close();
          const second = backendA.listen((message) => heard.push(message));

          begin.release();
          await firstRejected;
          await Promise.all([closeOne, closeTwo]);
          const stop = await second;
          const id = await backendB.refresh('orders.1', null, undefined);

          await vi.waitFor(() => expect(heard).toEqual([{ kind: 'refresh', channel: 'orders.1', only: null, seq: id }]), {
            timeout: 10_000,
          });
          expect(begin.count()).toBe(2);
          await stop();
          await backendA.close();
          const after = polls.count();

          await new Promise((resolve) => setTimeout(resolve, 100));
          expect(polls.count()).toBe(after);
        });

        it('a listen that waits for close() while a second close() comes rejects and starts nothing', async () => {
          const { backendA, hang } = await watched();
          const begin = hang(BEGIN);

          const first = backendA.listen(() => {});
          const firstRejected = expect(first).rejects.toThrow('closed while it started');

          await begin.reached();
          const closeOne = backendA.close();
          const second = backendA.listen(() => {});
          const secondRejected = expect(second).rejects.toThrow('closed while it started');
          const closeTwo = backendA.close();

          begin.release();
          await firstRejected;
          await secondRejected;
          await Promise.all([closeOne, closeTwo]);
          expect(begin.count()).toBe(1);
        });

        it('the same function listened again while close() waits does not make the first listen of it succeed', async () => {
          const { backendA, backendB, hang } = await watched();
          const heard: LiveMessage[] = [];
          const hear = (message: LiveMessage) => heard.push(message);
          const begin = hang(BEGIN);
          const first = backendA.listen(hear);
          const firstRejected = expect(first).rejects.toThrow('closed while it started');

          await begin.reached();
          const closing = backendA.close();
          const second = backendA.listen(hear);

          begin.release();
          await firstRejected;
          await closing;
          const stop = await second;
          const id = await backendB.refresh('orders.1', null, undefined);

          await vi.waitFor(() => expect(heard).toEqual([{ kind: 'refresh', channel: 'orders.1', only: null, seq: id }]), {
            timeout: 10_000,
          });
          await stop();
        });

        // MySQL reads its id counter through `db.connection()`, which the query hook of `watched()` does not see.
        it.runIf(name !== 'MySQL')(
          'a round that checks for a restarted table when close() comes tells the listener of the next start nothing',
          async () => {
            const { backendA, backendB, connectionsB, levels, rounds, hang } = await watched();

            for (let index = 0; index < 3; index++) await backendB.refresh('orders.1', null, undefined);
            await backendA.listen(() => {});
            const check = hang(name === 'SQLite' ? 'sqlite_master' : 'pg_sequence_last_value');

            await check.reached();
            const closing = backendA.close();
            const lost = vi.fn();
            const second = backendA.listen(() => {}, lost);

            // The table starts again with an id below the cursor the held round read.
            await sql`drop table live_hints`.execute(connectionsB.get());
            await migrate(connectionsB);
            await backendB.refresh('orders.1', null, undefined);
            check.release();
            await closing;
            await second;
            await rounds(3);
            expect(lost).not.toHaveBeenCalled();
            expect(levels('info').filter((log) => log.message.includes('started again'))).toEqual([]);
          },
        );

        it('an onLost that throws is logged and neither stops the loop nor the other listeners', async () => {
          const { clock, backendA, backendB, levels, rounds } = await watched();
          const heard: LiveMessage[] = [];
          const other = vi.fn();

          await backendA.listen(
            () => {},
            () => {
              throw new Error('logger broke');
            },
          );
          await backendA.listen((message) => heard.push(message), other);
          await rounds(2);
          clock.time += LOST_AFTER_MS;
          await vi.waitFor(() => expect(other).toHaveBeenCalledTimes(1), { timeout: 10_000 });
          expect(levels('error')).toHaveLength(1);
          const id = await backendB.refresh('orders.1', null, undefined);

          await vi.waitFor(() => expect(heard).toEqual([{ kind: 'refresh', channel: 'orders.1', only: null, seq: id }]), {
            timeout: 10_000,
          });
        });
      });

      it('runs its queries outside the context of the request that started it', async () => {
        const { connectionsA, backendB, heard, listenA } = await two();
        const store = new AsyncLocalStorage<string>();
        const seen: (string | undefined)[] = [];
        const stop = connectionsA.onQuery(() => seen.push(store.getStore()));

        await store.run('request', listenA);
        await backendB.refresh('orders.7', null, undefined);
        await vi.waitFor(() => expect(heard).toHaveLength(1));
        await new Promise((resolve) => setTimeout(resolve, 200));
        stop();
        expect(seen.length).toBeGreaterThan(2);
        expect(seen).toEqual(seen.map(() => undefined));
      });

      it('stops cleanly: its timers do not keep the process alive, and nothing is queried after close()', async () => {
        const timers: NodeJS.Timeout[] = [];
        const original = globalThis.setTimeout;
        const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((...args: Parameters<typeof setTimeout>) => {
          const timer = original(...args);

          if (args[1] === 137) timers.push(timer);

          return timer;
        }) as typeof setTimeout);

        try {
          const { connectionsA, backendA, listenA } = await two({ pollMs: 137 });
          let queries = 0;

          connectionsA.onQuery(() => queries++);
          await listenA();
          await new Promise((resolve) => original(resolve, 400));
          expect(timers.length).toBeGreaterThan(1);
          for (const timer of timers) expect(timer.hasRef()).toBe(false);
          await backendA.close();
          const after = queries;

          await new Promise((resolve) => original(resolve, 400));
          expect(queries).toBe(after);
        } finally {
          spy.mockRestore();
        }
      });
    });
  });
}

describe('the database backend never joins the app’s transaction', () => {
  it('SQLite: a refresh inside an open transaction throws InfrastructureTransactionError', async () => {
    const directory = tempDir('marmeon-live-db-');
    const target = sqliteTarget(directory);
    const connections = connectionsAt(target);

    try {
      await migrate(connections);
      const backend = openBackend(connections, 'sqlite');

      class Rollback extends Error {}
      await expect(
        connections.transaction(async () => {
          await expect(backend.refresh('orders.1', null, undefined)).rejects.toThrow(InfrastructureTransactionError);
          await expect(backend.end('scope')).rejects.toThrow(InfrastructureTransactionError);
          throw new Rollback();
        }),
      ).rejects.toBeInstanceOf(Rollback);
      expect(await rows(connections)).toEqual([]);
      await backend.refresh('orders.1', null, undefined);
      expect(await rows(connections)).toHaveLength(1);
    } finally {
      await connections.destroy();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe.each([
  { name: 'Postgres', run: PGSQL_URL !== undefined, fresh: freshPostgres },
  // InnoDB hands out an id when the insert runs, not when it commits (innodb_autoinc_lock_mode=2), so a lower id can become visible after a higher one.
  { name: 'MySQL', run: process.env.MARMEON_TEST_MYSQL_URL !== undefined, fresh: freshMysql },
])('the database backend on $name: ids that commit late', ({ run, fresh }) => {
  it.runIf(run)('asks again for an id that became visible after a newer one', async () => {
    const { target, drop } = await fresh();
    const slow = connectionsAt(target);
    const other = connectionsAt(target);
    const reader = connectionsAt(target);
    const heard: LiveMessage[] = [];
    const a = openBackend(reader, target.driver, { pollMs: 50 });
    const b = openBackend(other, target.driver);
    const prune = a.prune.bind(a);
    let pruned!: () => void;
    const firstPrune = new Promise<void>((resolve) => (pruned = resolve));

    vi.spyOn(a, 'prune').mockImplementationOnce(() => prune().finally(pruned));
    try {
      await a.listen((message) => heard.push(message));
      // The first prune of the reader runs right after listen: it must be over before the slow insert holds a row, or it would wait for it.
      await firstPrune;
      let commit!: () => void;
      const held = new Promise<void>((resolve) => (commit = resolve));
      let inserted!: () => void;
      const hasInserted = new Promise<void>((resolve) => (inserted = resolve));
      const message = '{"v":1,"kind":"refresh","channel":"orders.1","only":null}';
      // Takes id N inside a transaction it does not commit yet.
      const slowTransaction = slow.transaction(async () => {
        await sql`insert into live_hints (channel, message, created_at) values ('orders.1', ${message}, ${Date.now()})`.execute(
          slow.get(),
        );
        inserted();
        await held;
      });

      await hasInserted;
      // N + 1 commits first and is polled.
      const newer = await b.refresh('orders.2', null, undefined);

      await vi.waitFor(() => expect(heard).toHaveLength(1));
      expect(heard[0]).toMatchObject({ channel: 'orders.2', seq: newer });
      commit();
      await slowTransaction;
      // A prune of the reader may come first: N is young, so it stays.
      await b.prune();
      expect((await rows(other)).map((row) => row.id)).toEqual([newer - 1, newer]);
      // N is visible now, below the cursor: the poller asks for it again.
      await vi.waitFor(() => expect(heard).toHaveLength(2));
      expect(heard[1]).toMatchObject({ channel: 'orders.1', seq: newer - 1 });
    } finally {
      await a.close();
      await b.close();
      await slow.destroy();
      await other.destroy();
      await reader.destroy();
      await drop();
    }
  });
});

describe.runIf(PGSQL_URL !== undefined)('the database backend on Postgres as a role that cannot read the id counter', () => {
  it('does not take the table for a new one: nothing is delivered twice while it idles', async () => {
    const { target, drop } = await freshPostgres();
    const owner = connectionsAt(target);
    const role = `marmeon_live_${crypto.randomUUID().replaceAll('-', '').slice(0, 10)}`;
    const admin = connectionsAt({ driver: 'pgsql', url: PGSQL_URL! });
    let restricted: ReturnType<typeof connectionsAt> | undefined;
    let backend: ReturnType<typeof openBackend> | undefined;
    const producer = openBackend(owner, 'pgsql');

    try {
      await sql`create role ${sql.id(role)} login password 'secret'`.execute(admin.get());
      await sql`grant select, insert, delete on live_hints to ${sql.id(role)}`.execute(owner.get());
      const url = new URL((target as { url: string }).url);

      url.username = role;
      url.password = 'secret';
      restricted = connectionsAt({ driver: 'pgsql', url: url.href });
      const logs = recorder();

      backend = openBackend(restricted, 'pgsql', { pollMs: 20, logger: logs.logger });
      for (let index = 0; index < 3; index++) await producer.refresh('orders.1', null, undefined);
      const heard: LiveMessage[] = [];

      await backend.listen((message) => heard.push(message));
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(heard).toEqual([]);
      expect(logs.logs.filter((log) => log.message.includes('started again'))).toEqual([]);
      expect(logs.logs.filter((log) => log.message.includes('cannot be read'))).toHaveLength(1);
      const id = await producer.refresh('orders.1', null, undefined);

      await vi.waitFor(() => expect(heard).toEqual([{ kind: 'refresh', channel: 'orders.1', only: null, seq: id }]));
    } finally {
      await backend?.close();
      await producer.close();
      await restricted?.destroy();
      await owner.destroy();
      // The role goes after the database (its grant lives there), and goes even when dropping the database fails.
      try {
        await drop();
      } finally {
        await sql`drop role if exists ${sql.id(role)}`.execute(admin.get());
        await admin.destroy();
      }
    }
  });
});

describe('the database backend on a SQLite table without AUTOINCREMENT', () => {
  it('does not take the table for a new one: nothing is delivered twice while it idles', async () => {
    const directory = tempDir('marmeon-live-db-');
    const connections = connectionsAt(sqliteTarget(directory));
    const logs = recorder();
    const backend = openBackend(connections, 'sqlite', { pollMs: 20, logger: logs.logger });

    try {
      await sql`create table live_hints (id integer primary key, channel varchar(200), message text not null, created_at bigint not null)`.execute(
        connections.get(),
      );
      for (let index = 0; index < 3; index++) await backend.refresh('orders.1', null, undefined);
      const heard: LiveMessage[] = [];

      await backend.listen((message) => heard.push(message));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(heard).toEqual([]);
      expect(logs.logs.filter((log) => log.message.includes('started again'))).toEqual([]);
      expect(logs.logs.filter((log) => log.message.includes('cannot be read'))).toHaveLength(1);
    } finally {
      await backend.close();
      await connections.destroy();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe.runIf(process.env.MARMEON_TEST_MYSQL_URL !== undefined)('the live_hints stub migration on MySQL', () => {
  it('runs up and down through the Migrator, and creates exactly the shape the backend asks for', async () => {
    const { target, drop } = await freshMysql({ record: true });
    const connections = managedMysql((target as { url: string }).url);

    try {
      const tables = async () =>
        (
          await sql<{
            name: string;
          }>`select table_name as name from information_schema.tables where table_schema = database() and table_name = 'live_hints'`.execute(
            connections.get<any>(),
          )
        ).rows.map((row) => row.name);

      expect(await tables()).toEqual(['live_hints']);
      const { requireMysqlTables } = await import('@marmeon/database/internal');

      // The golden shape equals what the migration made: any difference is refused.
      await requireMysqlTables(connections.get<any>(), LIVE_TABLE_SHAPES, {
        what: 'LIVE_DRIVER=database',
        command: 'marmeon make:live-table',
      });
      const migrations = await migrator(connections);

      await migrations.rollback();
      expect(await tables()).toEqual([]);
      await migrations.migrate();
      expect(await tables()).toEqual(['live_hints']);
    } finally {
      await connections.destroy();
      await drop();
    }
  }, 60_000);

  const withoutAutoIncrement =
    'create table live_hints (id bigint not null primary key, channel varchar(200) collate utf8mb4_0900_bin null, message longtext not null, created_at bigint not null)';

  it('refuses a table whose id counts without AUTO_INCREMENT at every entry point, writes and reads nothing, and works once the table is made right', async () => {
    const { target, drop } = await freshMysql();
    const connections = connectionsAt(target);
    const backend = openBackend(connections, 'mysql');

    try {
      await sql`drop table live_hints`.execute(connections.get());
      await sql.raw(withoutAutoIncrement).execute(connections.get());
      await sql`insert into live_hints (id, channel, message, created_at) values (1, 'orders.1', '{}', 0)`.execute(
        connections.get(),
      );
      const d6 = /^\[marmeon:D6\] .*AUTO_INCREMENT/;

      await expect(backend.refresh('orders.1', null, undefined)).rejects.toThrow(d6);
      await expect(backend.end('scope')).rejects.toThrow(d6);
      await expect(backend.prune()).rejects.toThrow(d6);
      await expect(backend.seqs(['orders.1'])).rejects.toThrow(d6);
      await expect(backend.listen(() => {})).rejects.toThrow(d6);
      expect((await rows(connections)).map((row) => row.id)).toEqual([1]);
      // The check is made again after a failure.
      await stubTables((target as { url: string }).url, 'fresh');
      expect(await backend.refresh('orders.1', null, undefined)).toBeGreaterThan(0);
    } finally {
      await backend.close();
      await connections.destroy();
      await drop();
    }
  });

  it('checks the shape once, not before every statement', async () => {
    const { target, drop } = await freshMysql();
    const connections = connectionsAt(target);
    const backend = openBackend(connections, 'mysql');
    const checks: string[] = [];

    connections.onQuery((query) => void (query.sql.includes('information_schema.tables') && checks.push(query.sql)));
    try {
      await backend.refresh('orders.1', null, undefined);
      await backend.refresh('orders.1', null, undefined);
      await backend.seqs(['orders.1']);
      expect(checks).toHaveLength(1);
    } finally {
      await backend.close();
      await connections.destroy();
      await drop();
    }
  });

  it('prunes in two processes at once without a lost row or a failure: the newest row of every channel stays', async () => {
    const { target, drop } = await freshMysql();
    const clock = {
      time: 1_700_000_000_000,
      now() {
        return this.time;
      },
    };
    const [a, b] = [connectionsAt(target), connectionsAt(target)];
    const [first, second] = [openBackend(a, 'mysql', { clock }), openBackend(b, 'mysql', { clock })];

    try {
      const refresh = (channel: string) => `{"v":1,"kind":"refresh","channel":"${channel}","only":null}`;

      // Older than a day, then superseded rows of 40 channels and end rows, all a few minutes old at the time of the prune.
      await insertRows(
        a,
        Array.from({ length: 1200 }, (_, i) => ({ channel: `old.${i}`, message: refresh(`old.${i}`), createdAt: clock.time })),
      );
      clock.time += 2 * 86_400_000;
      await insertRows(
        a,
        Array.from({ length: 1000 }, (_, i) => ({
          channel: `orders.${i % 40}`,
          message: refresh(`orders.${i % 40}`),
          createdAt: clock.time,
        })),
      );
      await insertRows(
        a,
        Array.from({ length: 300 }, () => ({
          channel: null,
          message: '{"v":1,"kind":"end","scope":"x"}',
          createdAt: clock.time,
        })),
      );
      clock.time += 6 * 60_000;
      for (let round = 0; round < 20; round++) {
        const removed = await Promise.all([first.prune(), second.prune()]);

        if (removed.every((count) => count === 0)) break;
      }

      const left = await rows(a);

      expect(left.map((row) => row.channel).sort()).toEqual(Array.from({ length: 40 }, (_, i) => `orders.${i}`).sort());
      // The newest row of each of the 40 channels: ids 961 to 1000 of the second batch.
      expect(left.every((row) => row.id > 1200 + 960)).toBe(true);
    } finally {
      await first.close();
      await second.close();
      await a.destroy();
      await b.destroy();
      await drop();
    }
  }, 60_000);

  it('locks about the rows it deletes, not the backlog behind them: other processes can still insert', async () => {
    const { target, drop } = await freshMysql();
    const clock = {
      time: 1_700_000_000_000,
      now() {
        return this.time;
      },
    };
    const connections = connectionsAt(target);

    try {
      // 20 000 hints and 10 000 end rows, all older than a day (and than five minutes): far more than the 1000 each rule deletes.
      const hint = (i: number) => ({
        channel: `orders.${i}`,
        message: `{"v":1,"kind":"refresh","channel":"orders.${i}","only":null}`,
        createdAt: clock.time,
      });
      const end = () => ({ channel: null, message: '{"v":1,"kind":"end","scope":"x"}', createdAt: clock.time });

      for (let chunk = 0; chunk < 6; chunk++) {
        await insertRows(
          connections,
          Array.from({ length: 5000 }, (_, i) => (chunk < 4 ? hint(chunk * 5000 + i) : end())),
        );
      }

      clock.time += 2 * 86_400_000;
      const locked = await connections
        .get<any>()
        .connection()
        .execute(async (pinned) => {
          // Every statement of the prune runs inside one REPEATABLE READ transaction of this connection, so that the locks it takes are still there to count.
          await sql`start transaction`.execute(pinned);
          const backend = new DatabaseLiveBackend(async () => ({ db: pinned, driver: 'mysql' }), {
            pollMs: 1000,
            logger: silent,
            redactor: new Redactor(),
            clock,
          });
          const removed = await backend.prune();
          const { rows } = await sql<{
            n: number | string;
          }>`select count(*) as n from performance_schema.data_locks where object_name = 'live_hints' and lock_type = 'RECORD'`.execute(
            pinned,
          );

          await sql`rollback`.execute(pinned);

          return { removed, locks: Number(rows[0]!.n) };
        });

      expect(locked.removed).toBe(2000);
      // About one record lock per deleted row (its secondary index entries carry implicit locks), and no more: a scan of the backlog would lock 30 000 rows.
      expect(locked.locks).toBeLessThan(locked.removed * 4);
    } finally {
      await connections.destroy();
      await drop();
    }
  }, 60_000);

  it.each([
    ['end rows', () => Array.from({ length: 3 }, () => ({ channel: null, message: '{"v":1,"kind":"end","scope":"x"}' }))],
    [
      'superseded refresh rows',
      () =>
        Array.from({ length: 3 }, () => ({
          channel: 'orders.1',
          message: '{"v":1,"kind":"refresh","channel":"orders.1","only":null}',
        })),
    ],
    [
      'rows older than a day',
      () =>
        Array.from({ length: 3 }, (_, i) => ({
          channel: `orders.${i}`,
          message: `{"v":1,"kind":"refresh","channel":"orders.${i}","only":null}`,
        })),
    ],
  ])('keeps a row that is fresh again when the delete of the prune comes: %s', async (_, hints) => {
    const { target, drop } = await freshMysql();
    const clock = {
      time: 1_700_000_000_000,
      now() {
        return this.time;
      },
    };
    const reader = connectionsAt(target);
    const writer = connectionsAt(target);

    try {
      await insertRows(
        writer,
        hints().map((hint) => ({ ...hint, createdAt: clock.time })),
      );
      clock.time += 2 * 86_400_000;
      const db = reader.infrastructure('default');
      let moved = false;
      // After the select of the first rule that finds ids, and before its delete, another process makes every row young: the delete must leave them.
      const racing = new Proxy(db, {
        get: (kysely, key) => {
          if (key !== 'getExecutor')
            return typeof (kysely as any)[key] === 'function' ? (kysely as any)[key].bind(kysely) : (kysely as any)[key];
          const executor = (kysely as any).getExecutor();

          return () =>
            new Proxy(executor, {
              get: (target, member) =>
                member === 'executeQuery'
                  ? async (query: { sql: string }, ...rest: unknown[]) => {
                      const result = await target.executeQuery(query, ...rest);

                      if (
                        !moved &&
                        query.sql.startsWith('select') &&
                        !query.sql.includes('information_schema') &&
                        result.rows.length > 0
                      ) {
                        moved = true;
                        await sql`update live_hints set created_at = ${clock.time}`.execute(writer.get());
                      }

                      return result;
                    }
                  : typeof target[member] === 'function'
                    ? target[member].bind(target)
                    : target[member],
            }) as never;
        },
      });
      const backend = new DatabaseLiveBackend(async () => ({ db: racing, driver: 'mysql' }), {
        pollMs: 1000,
        logger: silent,
        redactor: new Redactor(),
        clock,
      });

      expect(await backend.prune()).toBe(0);
      expect(moved).toBe(true);
      expect(await rows(writer)).toHaveLength(3);
    } finally {
      await reader.destroy();
      await writer.destroy();
      await drop();
    }
  });
});
