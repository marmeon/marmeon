import { outsideTransaction, TransactionFinishedError } from '@marmeon/core';
import { sql, type Kysely } from 'kysely';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshConnections, PGSQL_URL } from './__fixtures__/databases.ts';
import type { Connections } from './connections.ts';
import type { Transaction } from './builder.ts';

// The Postgres cases run in `pnpm test:pgsql`, which sets MARMEON_TEST_PGSQL_URL.

const PIN = `select pg_catalog.set_config('search_path', $1, true)`;
const PROBE = 'savepoint marmeon_catalog_probe';

const outcome = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

describe.runIf(PGSQL_URL !== undefined)('a catalog read of the driver inside an open transaction, on pgsql', () => {
  let connections: Connections;
  let close: () => Promise<void>;
  /** Every statement as it reaches the server, in order, across the connections. */
  let sent: string[];
  /** Runs once, when the first catalog read after a pinned path is about to be sent; what it returns is sent instead. */
  let onRead: ((text: string) => string) | undefined;

  const names = async () =>
    (await sql<{ name: string }>`select name from probe_rows order by name`.execute(connections.get())).rows.map(
      (row) => row.name,
    );
  /** A statement that needs the schema, so it loads the catalog when that is stale. */
  const needsSchema = (trx: Kysely<any>, name: string) =>
    trx
      .insertInto('probe_rows')
      .columns(['name'])
      .expression(trx.selectNoFrom(sql.lit(name).as('name')))
      .execute();
  const add = (trx: Kysely<any>, name: string) => sql`insert into probe_rows values (${sql.lit(name)})`.execute(trx);
  const path = async (trx: Kysely<any>) =>
    (await sql<{ path: string }>`select pg_catalog.current_setting('search_path') as path`.execute(trx)).rows[0]!.path;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections('pgsql', { managed: false }));
    await sql`create table probe_rows (name text primary key)`.execute(connections.get());
  });

  afterAll(() => close());

  beforeEach(async () => {
    await sql`delete from probe_rows`.execute(connections.get());
    sent = [];
    onRead = undefined;
    const query = Client.prototype.query as (this: Client, ...args: unknown[]) => unknown;

    vi.spyOn(Client.prototype, 'query').mockImplementation(function (this: Client, ...args: unknown[]) {
      const given = args[0] as string | { text: string };
      let text = typeof given === 'string' ? given : given.text;

      if (onRead && sent.at(-1) === PIN) {
        const answer = onRead;

        onRead = undefined;
        text = answer(text);
      }

      sent.push(text);

      return query.call(this, typeof given === 'string' ? text : { ...given, text }, ...args.slice(1));
    } as never);
  });

  afterEach(() => vi.restoreAllMocks());

  it('keeps a raw statement of the same transaction that is sent during a read that fails', async () => {
    let load: unknown;

    await connections.transaction(async (trx: Transaction<any>) => {
      // One handle sends its statements one after another, and a statement that joins the transaction waits for the load: this handle joined before it.
      await connections
        .get<any>()
        .connection()
        .execute(async (held) => {
          connections.metadata('default').invalidate();
          onRead = (text) => (text.includes('$1') ? 'select 1 / 0 where $1::pg_catalog.oid[] is not null' : 'select 1 / 0');
          const waiting = outcome(needsSchema(trx, 'resolved'));

          while (!sent.includes(PROBE)) await new Promise((resolve) => setImmediate(resolve));
          // Reports success: it was sent and ran.
          await add(held, 'raw');
          load = await waiting;
        });
    });

    expect(await names()).toEqual(['raw']);
    // The read did fail, and its savepoint was rolled back.
    expect((load as { code?: string }).code).toBe('22012');
    expect(sent).toContain(`rollback to ${PROBE}`);
  });

  it.each(['release', 'rollback'] as const)(
    'gives the search_path back and leaves the outer transaction usable when the savepoint of the statement ends by %s during a read',
    async (end) => {
      let late!: Promise<unknown>;
      let waiter!: Promise<unknown>;
      let before!: string;
      let after!: string;

      await connections.transaction(async (outer: Transaction<any>) => {
        before = await path(outer);
        await connections
          .transaction(async (inner: Transaction<any>) => {
            await add(inner, 'inner');
            const reading = new Promise<void>((resolve) => {
              onRead = (text) => {
                resolve();

                return text;
              };
            });

            const sent = Promise.withResolvers<void>();

            // Through a handle of the connection: the trx refuses a late statement in Kysely already, and the driver's refusal is the one
            // under test. The handle has its connection before the schema goes stale, so the statement starts the read on it.
            void outcome(
              connections
                .get<any>()
                .connection()
                .execute(async (held) => {
                  connections.metadata('default').invalidate();
                  late = outcome(needsSchema(held, 'late'));
                  sent.resolve();
                }),
            );
            await sent.promise;
            await reading;
            // Another connection's statement waits for the load under way.
            waiter = outcome(outsideTransaction(() => connections.get<any>().selectFrom('probe_rows').selectAll().execute()));
            if (end === 'rollback') throw new Error('rolled back');
          })
          .catch(() => undefined);
        after = await path(outer);
        await add(outer, 'outer');
      });

      expect(await late).toBeInstanceOf(TransactionFinishedError);
      expect(await waiter).toBeUndefined();
      expect(after).toBe(before);
      // The read under way took its savepoint back before the nested transaction ended.
      const probe = sent.indexOf(PROBE);
      const released = sent.indexOf(`release ${PROBE}`);
      const ended = sent.findIndex((text) => /^(?:release|rollback to) savepoint marmeon_savepoint_/.test(text));

      expect(probe).toBeGreaterThan(-1);
      expect(released).toBeGreaterThan(probe);
      expect(ended).toBeGreaterThan(released);
      expect(await names()).toEqual(end === 'release' ? ['inner', 'outer'] : ['outer']);
    },
  );

  it.each([
    ['release', ['inner', 'late', 'outer']],
    ['rollback', ['outer']],
  ] as const)(
    'runs a statement of the trx that is in its read when the savepoint ends by %s inside it, so that its row follows the savepoint',
    async (end, expected) => {
      let late!: Promise<unknown>;

      await connections.transaction(async (outer: Transaction<any>) => {
        await connections
          .transaction(async (inner: Transaction<any>) => {
            await add(inner, 'inner');
            connections.metadata('default').invalidate();
            const reading = new Promise<void>((resolve) => {
              onRead = (text) => {
                resolve();

                return text;
              };
            });

            late = outcome(needsSchema(inner, 'late'));
            await reading;
            if (end === 'rollback') throw new Error('rolled back');
          })
          .catch(() => undefined);
        await add(outer, 'outer');
      });

      expect(await late).toBeUndefined();
      expect(await names()).toEqual(expected);
    },
  );
});
