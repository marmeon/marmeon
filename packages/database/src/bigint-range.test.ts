import { inspect } from 'node:util';
import { channels, type DbQueryMessage } from '@marmeon/core/diagnostics';
import { sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appOf, drivers, freshDatabase, silent } from './__fixtures__/databases.ts';
import { Connections, type QueryEvent } from './connections.ts';
import { readsOn } from './query/builder.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

const MESSAGE = 'A bigint value does not fit a JavaScript number; cast it to text in the query.';
// 2^53 + 1, and what is left of it in a number.
const VALUE = '9007199254740993';
const ROUNDED = '9007199254740992';

describe.each(drivers)('a bigint that no number holds, on %s', (driver) => {
  let connections: Connections;
  let drop: () => Promise<void>;
  let db: Kysely<any>;
  let events: QueryEvent[];
  let messages: DbQueryMessage[];
  let stop: () => void;
  const app = appOf([], '/');

  beforeAll(async () => {
    const fresh = await freshDatabase(driver, { managed: false });

    drop = fresh.drop;
    connections = new Connections({ connections: { default: fresh.options }, root: '/', logger: silent, app });
    db = connections.get();
    await sql`create table big_values (id integer, n bigint, doc json)`.execute(db);
    await sql.raw(`insert into big_values (id, n) values (1, ${VALUE})`).execute(db);
    // The schema is read before what a test counts.
    await db.selectFrom('big_values').select('id').execute();
  });
  afterAll(async () => {
    await connections.destroy();
    await drop();
  });
  beforeEach(() => {
    stop?.();
    events = [];
    messages = [];
    const offQuery = connections.onQuery((event) => void events.push(event));
    const offChannel = channels.subscribe(app, 'db.query', { end: (message) => void messages.push(message) });

    stop = () => {
      offQuery();
      offChannel();
    };
  });
  afterAll(() => stop());

  const failure = async (read: () => Promise<unknown>): Promise<Error> =>
    read().then(
      () => new Error('the rows were read'),
      (error: Error) => error,
    );

  function expectWithoutValue(error: Error): void {
    expect(error).toBeInstanceOf(RangeError);
    expect(error.message).toBe(MESSAGE);
    expect(error.cause).toBeUndefined();
    // Node's code for it, which only SQLite's error had.
    expect((error as { code?: unknown }).code).toBe(driver === 'sqlite' ? 'ERR_OUT_OF_RANGE' : undefined);
    for (const seen of [error.stack, inspect(error, { depth: 10 }), inspect([events, messages], { depth: 10 })])
      for (const part of [VALUE, ROUNDED]) expect(seen).not.toContain(part);
  }

  const table = () => readsOn<any>(() => connections.get()).from('big_values') as any;

  it.each([
    [
      'a plain column',
      () =>
        table()
          .select((t: any) => ({ n: t.n }))
          .rows(),
    ],
    [
      'a revealed column',
      () =>
        table()
          .select((t: any) => ({ n: t.n.reveal() }))
          .rows(),
    ],
    ['a query of Kysely', () => db.selectFrom('big_values').select('n').execute()],
  ] as [string, () => Promise<unknown>][])('is refused without the value for %s', async (_, read) => {
    expectWithoutValue(await failure(read));
    expect(events).toHaveLength(1);
    expect(messages).toHaveLength(1);
    expect((events[0]!.error as Error).message).toBe(MESSAGE);
  });

  describe.runIf(driver === 'sqlite')('read in chunks, which SQLite does row by row', () => {
    const streamed = (column: string) => async () => {
      for await (const row of db.selectFrom('big_values').select(column).stream()) void row;
    };

    it('is refused without the value', async () => {
      expectWithoutValue(await failure(streamed('n')));
    });

    it('closes the statement of a stream that failed, so that its table is not locked', async () => {
      await sql`create table gone (n bigint)`.execute(db);
      await sql.raw(`insert into gone values (${VALUE})`).execute(db);

      await expect(
        (async () => {
          for await (const row of db.selectFrom('gone').select('n').stream()) void row;
        })(),
      ).rejects.toThrow(MESSAGE);
      await sql`drop table gone`.execute(db);
    });

    it('leaves every other error as it is, of the database and of reading a row', async () => {
      const overflow = sql<number>`abs(-9223372036854775807 - 1)`;

      const inChunks = async () => void (await db.selectNoFrom(overflow.as('x')).stream()[Symbol.asyncIterator]().next());

      for (const read of [() => sql`select ${overflow} as x`.execute(db), inChunks])
        expect(await failure(read)).toMatchObject({ code: 'ERR_SQLITE_ERROR', message: 'integer overflow' });
      await sql`update big_values set doc = 'no json'`.execute(db);
      try {
        for (const read of [() => db.selectFrom('big_values').select('doc').execute(), streamed('doc')])
          expect(await failure(read)).toBeInstanceOf(SyntaxError);
      } finally {
        await sql`update big_values set doc = null`.execute(db);
      }
    });
  });
});
