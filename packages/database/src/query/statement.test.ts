import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { outsideTransaction, TransactionFinishedError } from '@marmeon/core';
import { channels, type DbQueryMessage } from '@marmeon/core/diagnostics';
import { CompiledQuery, sql, type Kysely, type KyselyPlugin } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { appOf, drivers, freshConnections, freshDatabase, silent } from '../__fixtures__/databases.ts';
import { Connections, type QueryEvent } from '../connections.ts';
import { Migrator } from '../migrations/migrator.ts';
import { emptyProjection, type SchemaProjection } from '../schema/projection.ts';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { runStatement, streamStatement, type StatementKind, type Writer } from './statement.ts';

// The cases on MySQL run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.

type Db = Kysely<any>;
type Row = Record<string, unknown>;

const same = (row: Row) => row;

describe.each(drivers)('a statement written on its connection, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Db;
  let log: QueryEvent[];
  let stop: () => void;
  let writes: number;

  const p = (position: number) => (driver === 'pgsql' ? `$${position}` : '?');
  const statement = (
    text: string,
    parameters: unknown[] = [],
    decode: (row: Row) => Row = same,
    decoded: string[] = [],
  ): Writer => {
    return () => {
      writes++;

      return { sql: text, parameters, decode, decoded: new Set(decoded), tables: ['things'], appText: false, askedSecret: false };
    };
  };
  const insert = (id: number, name: string) => statement(`insert into things (id, name) values (${p(1)}, ${p(2)})`, [id, name]);
  const run = (on: Db, kind: StatementKind, write: Writer, signal?: AbortSignal) =>
    runStatement(on, kind, write, { of: {}, ...(signal ? { signal } : {}) });
  const names = async () =>
    (await db.selectFrom('things').select('name').orderBy('id').execute()).map((row) => row.name as string);
  /** The statement waits for the schema: the next one that is sent loads it on its connection. */
  const stale = () => {
    connections.metadata().invalidate();
    expect(connections.metadata().fresh).toBe(false);
  };
  const sent = (text: string) => log.filter((event) => event.sql === text);

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver, { managed: false }));
    db = connections.get();
    await sql`create table things (id integer primary key, name varchar(40) not null)`.execute(db);
    await sql`create table typed (j json, b boolean, d numeric(10, 2))`.execute(db);
    await sql`insert into typed values ('[1]', true, 12.5)`.execute(db);
    // Only SQLite's adapter reads `decoded`.
    if (driver !== 'sqlite') return;
    await sql`create table narrow (id integer, small numeric(10, 2), flag boolean)`.execute(db);
    await sql`insert into narrow values (1, 0, true)`.execute(db);
    await sql`create table wide (wide numeric(20, 4))`.execute(db);
    await sql`insert into wide values (9.9999), (1.2345)`.execute(db);
  });
  afterAll(() => close());
  beforeEach(async () => {
    await db.deleteFrom('things').execute();
    stop?.();
    log = [];
    writes = 0;
    stop = connections.onQuery((event) => void log.push(event));
  });

  describe.each([
    ['fresh', false],
    ['stale', true],
  ] as const)('with the schema %s', (_, deferred) => {
    const prepared = () => {
      if (deferred) stale();
      else expect(connections.metadata().fresh).toBe(true);
    };

    beforeEach(async () => {
      await db.selectFrom('things').select('id').execute();
    });

    it('writes the text before the call returns only while the schema is fresh, and logs the real text once', async () => {
      const text = `select id from things where id = ${p(1)}`;

      prepared();
      const result = run(db, 'select', statement(text, [1]));
      const atCall = writes;

      await result;
      expect(atCall).toBe(deferred ? 0 : 1);
      expect(writes).toBe(1);
      expect(sent(text).map((event) => event.parameters)).toEqual([[1]]);
      expect(log.filter((event) => event.sql.includes('__marmeon'))).toEqual([]);
    });

    it('decodes each row once, with the query log on', async () => {
      await db
        .insertInto('things')
        .values([
          { id: 1, name: 'a' },
          { id: 2, name: 'b' },
        ])
        .execute();
      const seen: unknown[] = [];

      prepared();
      const { rows } = await run(
        db,
        'select',
        statement('select id from things order by id', [], (row) => (seen.push(row.id), { key: Number(row.id) })),
      );

      expect(rows).toEqual([{ key: 1 }, { key: 2 }]);
      expect(seen).toHaveLength(2);
    });

    // Postgres has no cursor, so it has no stream.
    it.runIf(driver !== 'pgsql')('decodes each row of a stream once', async () => {
      await db
        .insertInto('things')
        .values([
          { id: 1, name: 'a' },
          { id: 2, name: 'b' },
          { id: 3, name: 'c' },
        ])
        .execute();
      const seen: unknown[] = [];
      const rows: Row[] = [];
      const text = 'select id from things order by id';

      prepared();
      for await (const chunk of streamStatement(
        db,
        statement(text, [], (row) => (seen.push(row.id), { key: Number(row.id) })),
        1,
        { of: {} },
      ))
        rows.push(...chunk.rows);

      expect(rows).toEqual([{ key: 1 }, { key: 2 }, { key: 3 }]);
      expect(seen).toHaveLength(3);
      expect(writes).toBe(1);
      expect(sent(text)).toHaveLength(1);
    });

    it('keeps a text value that looks like JSON as text', async () => {
      await db.insertInto('things').values({ id: 1, name: '[1,2]' }).execute();
      const text = "select coalesce(name, '') as name from things";

      prepared();
      expect((await run(db, 'select', statement(text, [], same, ['name']))).rows).toEqual([{ name: '[1,2]' }]);
      // Only SQLite's adapter reads `decoded`.
      if (driver === 'sqlite') {
        // The control: the same text through Kysely is taken for JSON.
        expect((await sql.raw(text).execute(db)).rows).toEqual([{ name: [1, 2] }]);
        const streamed: Row[] = [];

        prepared();
        for await (const chunk of streamStatement(db, statement(text, [], same, ['name']), 1, { of: {} }))
          streamed.push(...chunk.rows);
        expect(streamed).toEqual([{ name: '[1,2]' }]);
      }
    });

    // Only SQLite's adapter reads `decoded`.
    it.runIf(driver === 'sqlite')(
      'leaves the columns the writer decodes as SQLite returns them, and converts the others of the row',
      async () => {
        const text =
          "select small as price, '[1]' as list, '[2]' as guessed, flag from narrow where id = 0 " +
          "union all select wide, '[1]', '[2]', 1 from wide order by price desc";
        const rows = async (decoded: string[]) => {
          const write = statement(text, [], same, decoded);

          prepared();
          const all = (await run(db, 'select', write)).rows;
          const streamed: Row[] = [];

          prepared();
          for await (const chunk of streamStatement(db, write, 1, { of: {} })) streamed.push(...chunk.rows);
          expect(streamed).toEqual(all);

          return all;
        };
        const others = { guessed: [2], flag: true };

        expect(await rows(['price', 'list'])).toEqual([
          { price: 9.9999, list: '[1]', ...others },
          { price: 1.2345, list: '[1]', ...others },
        ]);
        // The control: the declared type of the first branch rounds what the second one holds.
        expect(await rows([])).toEqual([
          { price: '10.00', list: [1], ...others },
          { price: '1.23', list: [1], ...others },
        ]);
      },
    );

    // Only SQLite's adapter reads `decoded`.
    it.runIf(driver === 'sqlite')('keeps the decoded columns to its own run, whoever sends its parameters again', async () => {
      const union = 'select small as price from narrow where id = 0 union all select wide from wide where wide > 2';
      const again = async (parameters: readonly unknown[], text = union) =>
        (await db.executeQuery(CompiledQuery.raw(text, parameters as unknown[]))).rows;
      const insert = `insert into things (id, name) values (${p(1)}, ${p(2)})`;
      const bound =
        `select ${p(1)} as id, ${p(2)} as name, small as price from narrow where id = 0 ` +
        "union all select 1, 'x', wide from wide where wide > 2";
      const write = (text: string, parameters: unknown[]) => statement(text, parameters, same, ['price']);
      const sentWith = (text: string) => log.findLast((event) => event.sql === text)!.parameters;
      const converted = [{ price: '10.00' }];

      prepared();
      expect((await run(db, 'select', write(union, []))).rows).toEqual([{ price: 9.9999 }]);
      expect(await again(sentWith(union))).toEqual(converted);

      prepared();
      const streamed: Row[] = [];

      for await (const chunk of streamStatement(db, write(union, []), 1, { of: {} })) streamed.push(...chunk.rows);
      expect(streamed).toEqual([{ price: 9.9999 }]);
      expect(await again(sentWith(union))).toEqual(converted);

      // A statement that returns no rows, and one that fails while it runs.
      prepared();
      await run(db, 'write', write(insert, [1, 'once']));
      expect(await again(sentWith(insert), bound)).toEqual([{ id: 1, name: 'x', price: '10.00' }]);
      prepared();
      await expect(run(db, 'write', write(insert, [1, 'once']))).rejects.toThrow('UNIQUE');
      expect(await again(sentWith(insert), bound)).toEqual([{ id: 1, name: 'x', price: '10.00' }]);

      // And one that SQLite refuses before it has a statement to run.
      const unknown = 'select nope from wide';

      prepared();
      await expect(run(db, 'select', write(unknown, []))).rejects.toThrow('no such column');
      expect(await again(sentWith(unknown))).toEqual(converted);
    });

    // Only SQLite's adapter reads `decoded`.
    it.runIf(driver === 'sqlite')('keeps its own copy of the decoded columns', async () => {
      const decoded = new Set(['price']);
      const write: Writer = () => ({
        sql: 'select wide as price from wide where wide > 2',
        parameters: [],
        decode: same,
        decoded,
        tables: ['wide'],
        appText: false,
        askedSecret: false,
      });

      prepared();
      const result = run(db, 'select', (metadata) => {
        const written = write(metadata);

        queueMicrotask(() => decoded.clear());

        return written;
      });

      expect((await result).rows).toEqual([{ price: 9.9999 }]);
    });

    it('converts declared json, boolean and numeric columns as for every query', async () => {
      const text = 'select j, b, d from typed';
      const row = { j: [1], b: true, d: '12.50' };

      prepared();
      expect((await run(db, 'select', statement(text))).rows).toEqual([row]);
      // Postgres has no cursor, so it has no stream.
      if (driver === 'pgsql') return;
      prepared();
      const streamed: Row[] = [];

      for await (const chunk of streamStatement(db, statement(text), 1, { of: {} })) streamed.push(...chunk.rows);
      expect(streamed).toEqual([row]);
    });

    it('sends nothing when the writer throws, and leaves the transaction usable', async () => {
      await connections.transaction(async () => {
        prepared();
        log = [];
        await expect(
          run(db, 'write', () => {
            throw new TypeError('refused while writing');
          }),
        ).rejects.toThrow('refused while writing');
        expect(log.filter((event) => event.sql.includes('things') || event.sql.includes('__marmeon'))).toEqual([]);
        await run(db, 'write', insert(1, 'after'));
      });

      expect(await names()).toEqual(['after']);
    });
  });

  it('writes at once as the first statement of a new process inside a transaction, which loaded the schema', async () => {
    const root = workspaceTempDir('marmeon-statement-process-');
    const fresh =
      driver === 'sqlite'
        ? { options: { driver: 'sqlite' as const, database: join(root, 'app.sqlite'), managed: false }, drop: async () => {} }
        : await freshDatabase(driver, { managed: false });
    const open = () => new Connections({ connections: { default: fresh.options }, root, logger: silent });
    const first = open();

    try {
      await sql`create table things (id integer primary key)`.execute(first.get());
    } finally {
      await first.destroy();
    }

    const other = open();
    const seen: boolean[] = [];

    try {
      await other.transaction(async () => {
        const result = runStatement(
          other.get(),
          'select',
          (metadata) => {
            seen.push(metadata.fresh);

            return {
              sql: 'select id from things',
              parameters: [],
              decode: same,
              decoded: new Set(),
              tables: ['things'],
              appText: false,
              askedSecret: false,
            };
          },
          { of: {} },
        );
        const atCall = seen.length;

        expect((await result).rows).toEqual([]);
        expect(atCall).toBe(1);
      });
      expect(seen).toEqual([true]);
    } finally {
      await other.destroy();
      await fresh.drop();
    }
  });

  it('runs as the first statement of a transaction while the schema is not known', async () => {
    await db.insertInto('things').values({ id: 1, name: 'a' }).execute();
    await connections.transaction(async () => {
      stale();
      const result = run(db, 'select', statement('select name from things'));
      const atCall = writes;

      expect((await result).rows).toEqual([{ name: 'a' }]);
      expect(atCall).toBe(0);
    });
  });

  it.each([false, true])('is taken back by a rollback, together with a Kysely query (schema stale: %s)', async (deferred) => {
    await expect(
      connections.transaction(async () => {
        if (deferred) stale();
        const before = writes;
        const sent = run(db, 'write', insert(1, 'ours'));

        expect(writes - before).toBe(deferred ? 0 : 1);
        await sent;
        await db.insertInto('things').values({ id: 2, name: 'kysely' }).execute();
        expect(await names()).toEqual(['ours', 'kysely']);
        throw new Error('undo');
      }),
    ).rejects.toThrow('undo');

    expect(await names()).toEqual([]);
  });

  it.each([false, true])(
    'is taken back by the rollback of a savepoint, and the outer work stays (schema stale: %s)',
    async (deferred) => {
      await connections.transaction(async () => {
        await db.insertInto('things').values({ id: 1, name: 'outer' }).execute();
        await expect(
          connections.transaction(async () => {
            if (deferred) stale();
            const before = writes;
            const sent = run(db, 'write', insert(2, 'inner'));

            expect(writes - before).toBe(deferred ? 0 : 1);
            await sent;
            await db.insertInto('things').values({ id: 3, name: 'kysely inner' }).execute();
            throw new Error('undo');
          }),
        ).rejects.toThrow('undo');
      });

      expect(await names()).toEqual(['outer']);
    },
  );

  it.each([false, true])(
    'is refused when the call chain of a finished transaction sends it (schema stale: %s)',
    async (deferred) => {
      const gate = Promise.withResolvers<void>();
      let late!: Promise<unknown>;

      await connections.transaction(async () => {
        late = gate.promise.then(() => {
          if (deferred) stale();

          return run(db, 'write', insert(1, 'late'));
        });
        late.catch(() => undefined);
      });
      gate.resolve();

      await expect(late).rejects.toBeInstanceOf(TransactionFinishedError);
      expect(log.filter((event) => event.sql.startsWith('insert'))).toEqual([]);
      expect(await names()).toEqual([]);
    },
  );

  it.each([false, true])('is refused on the handle of a finished transaction (schema stale: %s)', async (deferred) => {
    let handle!: Db;

    await connections.transaction(async (trx) => {
      handle = trx as Db;
      await run(handle, 'write', insert(1, 'in time'));
    });
    if (deferred) stale();

    await expect(run(handle, 'write', insert(2, 'late'))).rejects.toBeInstanceOf(TransactionFinishedError);
    await expect(streamStatement(handle, statement('select name from things'), 1, { of: {} }).next()).rejects.toBeInstanceOf(
      TransactionFinishedError,
    );
    expect(await names()).toEqual(['in time']);
  });

  describe.each(['commit', 'rollback'] as const)('left waiting for the schema at a %s', (end) => {
    /** Runs a transaction that starts `send` with the schema stale, and ends it without awaiting what that returns. */
    const leaving = async <T>(send: (trx: Db) => Promise<T>, first?: (trx: Db) => Promise<unknown>) => {
      let sent!: Promise<T>;
      let atReturn = -1;
      const transaction = connections.transaction(async (trx) => {
        await first?.(trx as Db);
        stale();
        sent = send(trx as Db);
        sent.catch(() => undefined);
        atReturn = writes;
        if (end === 'rollback') throw new Error('undo');
      });

      if (end === 'rollback') await expect(transaction).rejects.toThrow('undo');
      else await transaction;
      expect(atReturn).toBe(0);

      return sent;
    };

    it('refuses a write through the connection, and leaves no row', async () => {
      await expect(leaving(() => run(db, 'write', insert(1, 'left')))).rejects.toBeInstanceOf(TransactionFinishedError);
      expect(await names()).toEqual([]);
    });

    it('runs a write through the handle inside the transaction', async () => {
      await leaving((trx) => run(trx, 'write', insert(1, 'left')));
      expect(await names()).toEqual(end === 'commit' ? ['left'] : []);
    });

    // Postgres has no cursor, so it has no stream.
    it.runIf(driver !== 'pgsql')('refuses a stream through the connection', async () => {
      await expect(
        leaving(() => streamStatement(db, statement('select name from things'), 1, { of: {} }).next()),
      ).rejects.toBeInstanceOf(TransactionFinishedError);
    });

    // Postgres has no cursor, so it has no stream.
    it.runIf(driver !== 'pgsql')('runs a stream through the handle inside the transaction', async () => {
      // The row is the transaction's own, so a stream that ran after its end could not pass for one inside it.
      const first = await leaving(
        (trx) => streamStatement(trx, statement('select name from things'), 1, { of: {} }).next(),
        (trx) => trx.insertInto('things').values({ id: 1, name: 'there' }).execute(),
      );

      expect(first.value?.rows).toEqual([{ name: 'there' }]);
      expect(await names()).toEqual(end === 'commit' ? ['there'] : []);
    });
  });

  it('runs the same statement twice in one transaction, each run with its own query id', async () => {
    const write = insert(1, 'twice');
    const ids: unknown[] = [];
    const update = statement(`update things set name = ${p(1)}`, ['again']);

    await connections.transaction(async () => {
      await run(db, 'write', write);
      const executor = db.getExecutor();
      const capture = {
        getExecutor: () => executor,
        executeQuery: async (query: CompiledQuery) => (ids.push(query.queryId), db.executeQuery(query)),
      } as unknown as Db;

      await run(capture, 'write', update);
      await run(capture, 'write', update);
    });

    expect(new Set(ids).size).toBe(2);
    expect(await names()).toEqual(['again']);
    expect(sent(`update things set name = ${p(1)}`)).toHaveLength(2);
  });

  it('a statement without a foreign part is sent before the call returns', async () => {
    await db.transaction().execute(async (trx) => {
      const spy = vi.spyOn(trx, 'executeQuery');
      const first = runStatement(trx as Db, 'write', insert(1, 'first'), { of: {} });
      const second = runStatement(trx as Db, 'write', insert(2, 'second'), { of: {} });

      expect(spy).toHaveBeenCalledTimes(2);
      await Promise.all([first, second]);
    });
    expect(await names()).toEqual(['first', 'second']);
  });

  it('keeps the order of statements that are not awaited, beside a Kysely query', async () => {
    await db.insertInto('things').values({ id: 1, name: 'before' }).execute();
    await connections.transaction(async () => {
      expect(connections.metadata().fresh).toBe(true);
      const first = run(db, 'write', statement(`update things set name = ${p(1)}`, ['first']));
      const second = run(db, 'write', statement(`update things set name = ${p(1)}`, ['second']));
      const read = names();

      await Promise.all([first, second]);
      expect(await read).toEqual(['second']);
    });
  });

  it('sends nothing for an aborted signal', async () => {
    const stopped = AbortSignal.abort(new Error('stopped by the caller'));

    await expect(run(db, 'write', insert(1, 'aborted'), stopped)).rejects.toThrow('stopped by the caller');
    stale();
    await expect(run(db, 'write', insert(1, 'aborted'), stopped)).rejects.toThrow('stopped by the caller');
    expect(log.filter((event) => event.sql.startsWith('insert'))).toEqual([]);
    expect(await names()).toEqual([]);
  });

  // Postgres has no cursor, so it has no stream.
  it.runIf(driver !== 'pgsql')(
    'runs a stream that still waits for the schema when the callback returns inside the transaction',
    async () => {
      let first!: Promise<IteratorResult<{ rows: Row[] }>>;
      let atReturn = -1;

      await expect(
        connections.transaction(async (trx) => {
          await db.insertInto('things').values({ id: 1, name: 'uncommitted' }).execute();
          stale();
          const stream = streamStatement(trx as Db, statement('select name from things'), 1, { of: {} });

          first = stream.next();
          first.catch(() => undefined);
          atReturn = writes;
          throw new Error('undo');
        }),
      ).rejects.toThrow('undo');

      expect(atReturn).toBe(0);
      expect((await first).value?.rows).toEqual([{ name: 'uncommitted' }]);
      expect(await names()).toEqual([]);
    },
  );

  it.runIf(driver === 'pgsql')('refuses a stream, for which the dialect has no cursor', async () => {
    await expect(streamStatement(db, statement('select name from things'), 1, { of: {} }).next()).rejects.toThrow(
      '`cursor` is not present in your postgres dialect config',
    );
  });

  // Postgres has no cursor, so it has no stream.
  it.runIf(driver !== 'pgsql').each([false, true])(
    'sends nothing for a stream with an aborted signal (schema stale: %s)',
    async (deferred) => {
      if (deferred) stale();
      const signal = AbortSignal.abort(new Error('stopped by the caller'));

      await expect(streamStatement(db, statement('select name from things'), 1, { of: {}, signal }).next()).rejects.toThrow(
        'stopped by the caller',
      );
      expect(log.filter((event) => event.sql.includes('things'))).toEqual([]);
    },
  );

  it('sends nothing when the signal aborts while the statement waits for the schema', async () => {
    const controller = new AbortController();
    const metadata = connections.metadata();
    const settle = metadata.settle.bind(metadata);
    const waited = Promise.withResolvers<void>();

    await connections.transaction(async () => {
      stale();
      const spy = vi.spyOn(metadata, 'settle').mockImplementation(async (...passed) => {
        controller.abort(new Error('stopped while waiting'));
        await settle(...passed);
        waited.resolve();
      });

      try {
        await expect(run(db, 'write', insert(1, 'aborted'), controller.signal)).rejects.toThrow('stopped while waiting');
        await waited.promise;
      } finally {
        spy.mockRestore();
      }
    });

    expect(writes).toBe(0);
    expect(log.filter((event) => event.sql.startsWith('insert'))).toEqual([]);
    expect(await names()).toEqual([]);
  });

  /** A statement as it is while it waits for the schema: what `db.executeQuery` was handed. */
  const unsent = async (): Promise<CompiledQuery> => {
    let captured!: CompiledQuery;

    stale();
    await run(
      {
        getExecutor: () => db.getExecutor(),
        executeQuery: async (query: CompiledQuery) => ((captured = query), { rows: [] }),
      } as unknown as Db,
      'select',
      statement('select 1 as x'),
    );

    return captured;
  };

  it('refuses a statement whose text nobody writes', async () => {
    const refusal = "This statement has no text yet: the app's connection writes it";
    const captured = await unsent();

    await expect(db.executeQuery({ ...captured })).rejects.toThrow(refusal);
    // The servers' infrastructure has its own pool, which writes no statement.
    if (driver !== 'sqlite') await expect(connections.infrastructure().executeQuery(captured)).rejects.toThrow(refusal);
    expect(log.filter((event) => event.sql.includes('__marmeon'))).toEqual([]);
    expect(writes).toBe(0);
  });

  const passing: KyselyPlugin = {
    transformQuery: ({ node }) => node,
    transformResult: async ({ result }) => result,
  };

  it.each([
    ['withSchema()', (on: Db) => on.withSchema('elsewhere')],
    ['withPlugin()', (on: Db) => on.withPlugin(passing)],
    [
      'a plugin put in front',
      (on: Db) => {
        const executor = on.getExecutor().withPluginAtFront(passing);

        return { getExecutor: () => executor, executeQuery: (query: CompiledQuery) => executor.executeQuery(query) } as Db;
      },
    ],
  ])('sends nothing for a handle with %s, whose plugin would not be applied', async (_, scoped) => {
    await connections.transaction(async (trx) => {
      for (const on of [db, trx as Db]) {
        const handle = scoped(on);

        await expect(run(handle, 'write', insert(1, 'unguarded'))).rejects.toThrow(
          'so `@marmeon/database/query` sends nothing on it',
        );
        await expect(streamStatement(handle, statement('select name from things'), 1, { of: {} }).next()).rejects.toThrow(
          'so `@marmeon/database/query` sends nothing on it',
        );
      }
    });

    expect(writes).toBe(0);
    expect(log.filter((event) => event.sql.startsWith('insert'))).toEqual([]);
    expect(await names()).toEqual([]);
  });

  it('says that the plugin of a handle would not be applied', async () => {
    for (const handle of [db.withPlugin(passing), db.withSchema('elsewhere')]) {
      await expect(run(handle, 'write', insert(1, 'unguarded'))).rejects.toThrow('carries a plugin that would not be applied');
    }
  });

  it('refuses a handle without the plugins of the app', async () => {
    await expect(run(connections.infrastructure() as Db, 'select', statement('select 1 as x'))).rejects.toThrow(
      'has no Marmeon plugins',
    );
    await expect(run(db.withoutPlugins(), 'select', statement('select 1 as x'))).rejects.toThrow('has no Marmeon plugins');
    expect(writes).toBe(0);
  });
});

describe.each(drivers)('the secret mark of a statement written on its connection, on %s', (driver) => {
  let drop: () => Promise<void>;
  let app: ReturnType<typeof appOf>;
  let open: () => Connections;

  beforeAll(async () => {
    const root = workspaceTempDir('marmeon-statement-secrets-');
    const fresh =
      driver === 'sqlite'
        ? { options: { driver: 'sqlite' as const, database: join(root, 'app.sqlite') }, drop: async () => {} }
        : await freshDatabase(driver);

    drop = fresh.drop;
    app = appOf(
      [
        { name: 'auth', migrations: new URL('../__fixtures__/migrations/auth/', import.meta.url) },
        { name: 'accounts', migrations: new URL('../__fixtures__/migrations/accounts/', import.meta.url) },
      ],
      root,
    );
    open = () => new Connections({ connections: { default: fresh.options }, root, logger: silent, app });
    const migrating = open();

    try {
      await new Migrator(app, migrating).migrate();
    } finally {
      await migrating.destroy();
    }
  });
  afterAll(() => drop());

  it.each([
    ['a table with secret columns', 'select', ['accounts'], false, 'select 1 as x', true],
    ['a table named in another case', 'write', ['Accounts'], false, 'update users set name = name', true],
    ['a table without secret columns', 'select', ['plain'], false, "select 1 as x, 'accounts' as y", false],
    ['text of the app that names one', 'select', ['plain'], true, "select 1 as x, 'accounts' as y", true],
    ['a write with a harmless text', 'write', ['plain'], false, 'update users set name = name', false],
    ['a write whose text names a secret table', 'write', ['plain'], false, "update users set name = 'accounts'", true],
    [
      'a statement of an unknown kind by its text',
      'merge' as string as StatementKind,
      ['plain'],
      false,
      "update users set name = 'accounts'",
      true,
    ],
  ] as const)('marks %s', async (_, kind, tables, appText, text, secret) => {
    // A new process: its first statement waits for the schema, the second is written at once.
    const connections = open();
    const seen: DbQueryMessage[] = [];
    const off = channels.subscribe(app, 'db.query', { end: (message) => void seen.push(message) });
    const write: Writer = () => ({
      sql: text,
      parameters: [],
      decode: same,
      decoded: new Set(),
      tables,
      appText,
      askedSecret: false,
    });

    try {
      expect(connections.metadata().fresh).toBe(false);
      await runStatement(connections.get(), kind, write, { of: {} });
      expect(connections.metadata().fresh).toBe(true);
      await runStatement(connections.get(), kind, write, { of: {} });
    } finally {
      off();
      await connections.destroy();
    }

    expect(seen.filter((message) => message.sql === text).map((message) => message.secret)).toEqual([secret, secret]);
  });
});

describe.each(drivers)('a statement of a data step, on %s', (driver) => {
  it('is not sent: the guards of the step would not see it', async () => {
    const root = workspaceTempDir('marmeon-statement-data-');
    const { connections, close } = await freshConnections(driver);
    const log: string[] = [];
    const stop = connections.onQuery((event) => void log.push(event.sql));
    const refused: unknown[] = [];
    const probe: Writer = () => ({
      sql: 'insert into probe_things (id) values (1)',
      parameters: [],
      decode: same,
      decoded: new Set<string>(),
      tables: ['probe_things'],
      appText: false,
      askedSecret: false,
    });
    const hooks = globalThis as { marmeonStatementProbe?: (db: Db) => Promise<void> };

    hooks.marmeonStatementProbe = async (db) => {
      await runStatement(db, 'write', probe, { of: {} }).catch((error: unknown) => refused.push(error));
      await streamStatement(db, probe, 1, { of: {} })
        .next()
        .catch((error: unknown) => refused.push(error));
    };

    writeFileSync(
      join(root, '2026_01_01_000000_probe.ts'),
      `import { defineMigration } from ${JSON.stringify(new URL('../index.ts', import.meta.url).href)};\n` +
        "export default defineMigration({ up: (schema) => { schema.create('probe_things', (table) => table.id()); " +
        'schema.data((db) => (globalThis as any).marmeonStatementProbe(db)); }, ' +
        "down: (schema) => schema.drop('probe_things') });\n",
    );

    try {
      await new Migrator(appOf([{ name: 'probe', migrations: pathToFileURL(`${root}/`) }], root), connections).migrate();

      expect(refused.map((error) => (error as Error).message)).toEqual([
        expect.stringContaining('carries a plugin that would not be applied'),
        expect.stringContaining('carries a plugin that would not be applied'),
      ]);
      expect(log.filter((text) => text.startsWith('insert into probe_things'))).toEqual([]);
      expect((await sql`select id from probe_things`.execute(connections.get())).rows).toEqual([]);
    } finally {
      delete hooks.marmeonStatementProbe;
      stop();
      await close();
    }
  });
});

describe.each(drivers)('a text written before the schema was replaced, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Db;
  let migrated: SchemaProjection;
  let log: string[] = [];
  let stop: () => void;

  /** What the text says tells which schema it was written from: with `users`, or without. */
  const bySchema = (old: string, next: string | Error): Writer => {
    return (metadata) => {
      const known = metadata.columns.has('users');

      if (!known && next instanceof Error) throw next;

      return {
        sql: known ? old : (next as string),
        parameters: [],
        decode: same,
        decoded: new Set(),
        tables: ['users'],
        appText: false,
        askedSecret: false,
      };
    };
  };

  beforeAll(async () => {
    const root = workspaceTempDir('marmeon-statement-replaced-');

    ({ connections, close } = await freshConnections(driver));
    const auth = { name: 'auth', migrations: new URL('../__fixtures__/migrations/auth/', import.meta.url) };

    await new Migrator(appOf([auth], root), connections).migrate();
    migrated = connections.projection();
    db = connections.get();
    stop = connections.onQuery((event) => void log.push(event.sql));
  });
  afterAll(async () => {
    stop();
    await close();
  });
  beforeEach(async () => {
    connections.publish(migrated);
    await sql`delete from users`.execute(db);
    log = [];
  });

  /** Takes every connection of the pool, so that the next statement waits for one. */
  const holdAll = async () => {
    const gate = Promise.withResolvers<void>();
    const held: Promise<unknown>[] = [];

    for (let taken = 0; taken < (driver === 'sqlite' ? 1 : 3); taken++) {
      const ready = Promise.withResolvers<void>();

      held.push(
        outsideTransaction(() =>
          db.connection().execute(async () => {
            ready.resolve();
            await gate.promise;
          }),
        ),
      );
      await ready.promise;
    }

    return async () => {
      gate.resolve();
      await Promise.all(held);
    };
  };

  it.each([
    ['while the schema is known', false],
    ['while a migration sees a schema of its own, from the published one', true],
  ])('is written again for a statement that waited, %s', async (_, stale) => {
    const release = await holdAll();
    const owner = {};
    const result = runStatement(db, 'select', bySchema('select 1 as old_schema', 'select 2 as new_schema'), { of: {} });

    connections.publish(emptyProjection);
    if (stale) connections.metadata().during(owner, migrated);
    try {
      await release();
      expect(Object.keys((await result).rows[0]!)).toEqual(['new_schema']);
    } finally {
      connections.metadata().after(owner);
    }

    expect(log.filter((text) => text.includes('_schema'))).toEqual(['select 2 as new_schema']);
  });

  it('sends nothing when the writer refuses under the new schema', async () => {
    const release = await holdAll();
    const result = runStatement(db, 'select', bySchema('select 1 as old_schema', new TypeError('refused under this schema')), {
      of: {},
    });

    result.catch(() => undefined);
    connections.publish(emptyProjection);
    await release();

    await expect(result).rejects.toThrow('refused under this schema');
    expect(log.filter((text) => text.includes('_schema'))).toEqual([]);
  });

  const drained = async (stream: AsyncIterable<{ rows: Row[] }>) => {
    const rows: Row[] = [];

    for await (const chunk of stream) rows.push(...chunk.rows);

    return rows;
  };

  // Postgres has no cursor, so it has no stream.
  it.runIf(driver !== 'pgsql')('writes a stream that waited again, from the new schema', async () => {
    const release = await holdAll();
    // Read to its end: the log names a stream only then, and it holds its connection until it.
    const rows = drained(streamStatement(db, bySchema('select 1 as old_schema', 'select 2 as new_schema'), 1, { of: {} }));

    connections.publish(emptyProjection);
    await release();

    expect((await rows).map((row) => Object.keys(row))).toEqual([['new_schema']]);
    expect(log.filter((text) => text.includes('_schema'))).toEqual(['select 2 as new_schema']);
  });

  // Postgres has no cursor, so it has no stream.
  it.runIf(driver !== 'pgsql')('sends no stream when the writer refuses under the new schema', async () => {
    const release = await holdAll();
    const writer = bySchema('select 1 as old_schema', new TypeError('refused under this schema'));
    const rows = drained(streamStatement(db, writer, 1, { of: {} }));

    rows.catch(() => undefined);
    connections.publish(emptyProjection);
    await release();

    await expect(rows).rejects.toThrow('refused under this schema');
    expect(log.filter((text) => text.includes('_schema'))).toEqual([]);
  });

  // Postgres has no cursor, so it has no stream.
  it.runIf(driver !== 'pgsql')('logs the text a stream ran with, when the schema is replaced as it starts', async () => {
    const metadata = connections.metadata();
    const columns = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(metadata) as object, 'columns')!.get!;
    const rows = drained(streamStatement(db, bySchema('select 1 as old_schema', 'select 2 as new_schema'), 1, { of: {} }));
    let replaced = false;
    // The first reading after the call is the check the statement passes on its connection, before the query log takes it.
    const spy = vi.spyOn(metadata, 'columns', 'get').mockImplementation(() => {
      const view = columns.call(metadata) as typeof metadata.columns;

      if (!replaced) {
        replaced = true;
        queueMicrotask(() => connections.publish(emptyProjection));
      }

      return view;
    });

    try {
      const ran = Object.keys((await rows)[0]!);

      expect(replaced).toBe(true);
      expect(metadata.columns.has('users')).toBe(false);
      expect(log.filter((text) => text.includes('_schema'))).toEqual([expect.stringContaining(` as ${ran[0]!}`)]);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps the order of statements when a migration begins to see a schema of its own before they reach the connection', async () => {
    await sql`insert into users (name, email) values ('start', 'a@example.com')`.execute(db);
    const owner = {};

    try {
      await connections.transaction(async () => {
        const first = runStatement(db, 'write', bySchema("update users set name = 'first'", 'not written'), { of: {} });
        const second = sql`update users set name = 'second'`.execute(db);

        connections.metadata().during(owner, migrated);
        expect(connections.metadata().fresh).toBe(false);
        await Promise.all([first, second]);
      });
    } finally {
      connections.metadata().after(owner);
    }

    expect((await sql<{ name: string }>`select name from users`.execute(db)).rows).toEqual([{ name: 'second' }]);
  });

  it('waits for the schema when it was forgotten while the statement waited for its turn', async () => {
    await connections.transaction(async (trx) => {
      const first = sql`select 1`.execute(trx);
      const result = runStatement(trx as Db, 'select', bySchema('select 1 as old_schema', 'select 2 as new_schema'), { of: {} });

      // No app behind these connections: what is read again is a schema without `users`.
      connections.metadata().reload();
      await first;

      expect(Object.keys((await result).rows[0]!)).toEqual(['new_schema']);
    });
  });

  it('keeps the order of statements that are not awaited', async () => {
    await sql`insert into users (name, email) values ('start', 'a@example.com')`.execute(db);
    // Through the connection: each statement takes its place on it only after the call returned.
    await connections.transaction(async () => {
      const first = runStatement(db, 'write', bySchema("update users set name = 'old'", "update users set name = 'first'"), {
        of: {},
      });

      connections.publish(emptyProjection);
      const second = sql`update users set name = 'second'`.execute(db);

      await Promise.all([first, second]);
    });

    expect((await sql<{ name: string }>`select name from users`.execute(db)).rows).toEqual([{ name: 'second' }]);
    expect(log.filter((text) => text.startsWith('update users'))).toEqual([
      "update users set name = 'first'",
      "update users set name = 'second'",
    ]);
  });
});

describe.each(drivers)('a text written before a catalog change on its own connection, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Db;
  let table: string;
  let tables = 0;
  let writes: number;
  let log: string[] = [];
  let stop: () => void;

  /** Selects every column the schema knows, so the rows tell which schema the text was written from. */
  const everything: Writer = (metadata) => {
    writes++;

    return {
      sql: `select ${metadata.columns.get(table)!.join(', ')} from ${table}`,
      parameters: [],
      decode: same,
      decoded: new Set<string>(),
      tables: [table],
      appText: false,
      askedSecret: false,
    };
  };
  const change = (on: Db) => sql`alter table ${sql.table(table)} add column extra integer`.execute(on);
  const read = async (stream: AsyncIterable<{ rows: Row[] }>) => {
    const rows: Row[] = [];

    for await (const chunk of stream) rows.push(...chunk.rows);

    return rows;
  };
  const sends = {
    'a statement': async (on: Db) => (await runStatement(on, 'select', everything, { of: {} })).rows,
    'a stream': (on: Db) => read(streamStatement(on, everything, 1, { of: {} })),
  };
  // Postgres has no cursor, so it has no stream.
  const kinds = (driver === 'pgsql' ? ['a statement'] : ['a statement', 'a stream']) as (keyof typeof sends)[];

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver, { managed: false }));
    db = connections.get();
    stop = connections.onQuery((event) => void log.push(event.sql));
  });
  afterAll(async () => {
    stop();
    await close();
  });
  beforeEach(async () => {
    table = `changed_${tables++}`;
    await sql`create table ${sql.table(table)} (id integer)`.execute(db);
    await sql`insert into ${sql.table(table)} values (1)`.execute(db);
    await sql`select 1`.execute(db);
    expect(connections.metadata().fresh).toBe(true);
    writes = 0;
    log = [];
  });

  /** Sends the change and, without awaiting it, the statement, both on the connection `on` holds already. */
  const behind = async (on: Db, send: (on: Db) => Promise<Row[]>) => {
    // A statement under way, so the change waits for its turn and nothing is invalidated while the statement is written.
    const first = sql`select 1`.execute(on);
    const changed = change(on);

    expect(connections.metadata().fresh).toBe(true);
    const rows = send(on);

    // Written at once, from the schema without the column.
    expect(writes).toBe(1);
    await first;
    await changed;

    return rows;
  };
  const written = () => {
    const texts = log.filter((text) => text.startsWith('select id'));

    expect(texts).toEqual([`select id, extra from ${table}`]);
  };

  describe.each(kinds)('for %s', (kind) => {
    // MySQL refuses a schema change inside transaction(), so its case is the one of connection() below.
    it.runIf(driver !== 'mysql')('is written again behind the change on a transaction handle', async () => {
      let rows!: Row[];

      await connections.transaction(async (trx) => {
        rows = await behind(trx as Db, sends[kind]);
      });

      expect(rows).toEqual([{ id: 1, extra: null }]);
      written();
    });

    it.runIf(driver !== 'mysql')('is written again behind the change on a nested transaction handle', async () => {
      let rows!: Row[];

      await connections.transaction(() =>
        connections.transaction(async (inner) => {
          rows = await behind(inner as Db, sends[kind]);
        }),
      );

      expect(rows).toEqual([{ id: 1, extra: null }]);
      written();
    });

    it('is written again behind the change on a connection() handle', async () => {
      const rows = await db.connection().execute((on) => behind(on, sends[kind]));

      expect(rows).toEqual([{ id: 1, extra: null }]);
      written();
    });

    it('is written again when the change is made while it waits for a connection of the pool', async () => {
      const gate = Promise.withResolvers<void>();
      const altered = Promise.withResolvers<unknown>();
      const held: Promise<unknown>[] = [];

      for (let taken = 0; taken < (driver === 'sqlite' ? 1 : 3); taken++) {
        const ready = Promise.withResolvers<void>();

        held.push(
          outsideTransaction(() =>
            db.connection().execute(async (on) => {
              ready.resolve();
              await gate.promise;
              // Every connection is held until the change is through: on one freed earlier, the statement could run before it.
              if (taken === 0) altered.resolve(change(on));
              await altered.promise;
            }),
          ),
        );
        await ready.promise;
      }

      const rows = sends[kind](db);

      expect(connections.metadata().fresh).toBe(true);
      gate.resolve();
      await Promise.all(held);

      expect(await rows).toEqual([{ id: 1, extra: null }]);
      written();
    });
  });
});
