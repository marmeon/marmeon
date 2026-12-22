import { TransactionFinishedError } from '@marmeon/core';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { freshDatabase, MYSQL_URL, silent } from './__fixtures__/databases.ts';
import { Connections } from './connections.ts';
import type { Connection, Transaction } from './builder.ts';

// Runs in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL. Only MySQL streams a write: SQLite streams selects only, and Marmeon's Postgres
// dialect has no cursor.

const settle = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

describe.runIf(MYSQL_URL !== undefined)(
  'a stream that nobody awaits, when the transaction ends before its turn, on mysql',
  () => {
    let connections: Connections;
    let drop: () => Promise<void>;

    const marks = async () =>
      (await sql<{ id: number }>`select id from stream_marks`.execute(connections.get())).rows.map((row) => Number(row.id));

    beforeAll(async () => {
      const fresh = await freshDatabase('mysql', { managed: false });

      drop = fresh.drop;
      connections = new Connections({ connections: { default: fresh.options }, root: '/', logger: silent });
      await sql`create table stream_marks (id integer primary key)`.execute(connections.get());
      // The control: the table takes a write in a transaction, so an empty table later is not a broken table.
      await connections.transaction(async () => {
        await sql`insert into stream_marks values (0)`.execute(connections.get());
      });
      expect(await marks()).toEqual([0]);
      await sql`delete from stream_marks`.execute(connections.get());
    });

    afterAll(async () => {
      await connections.destroy();
      await drop();
    });

    beforeEach(async () => {
      await sql`delete from stream_marks`.execute(connections.get());
    });

    /** Streams an insert of `id` through `on` and reads it to its end. */
    const streamInsert = async (on: Connection<any> | Transaction<any>, id: number) => {
      for await (const _row of on
        .insertInto('stream_marks')
        .columns(['id'])
        .expression(on.selectNoFrom(sql.lit(id).as('id')))
        .stream())
        void _row;
    };

    it.each([
      ['rolled back', true],
      ['committed', false],
    ])('is refused on its turn after the transaction %s, and its insert never runs', async (state, fails) => {
      let streamed!: Promise<unknown>;
      const transaction = connections.transaction(async () => {
        // Through the connection: the trx refuses it in Kysely already, and the driver's refusal is the one under test. The statement before
        // it holds the connection, so the stream is admitted and waits for its turn when the end of the transaction is queued behind it.
        void settle(sql`select sleep(0.2)`.execute(connections.get()));
        streamed = settle(streamInsert(connections.get(), 1));
        await new Promise((resolve) => setImmediate(resolve));
        if (fails) throw new Error('the callback failed');
      });

      await settle(transaction);
      const error = await streamed;

      expect(error).toBeInstanceOf(TransactionFinishedError);
      expect((error as Error).message).toContain(`was ${state}`);
      expect(await marks()).toEqual([]);
    });

    it.each([
      ['rolled back', true, []],
      ['committed', false, [1]],
    ])(
      'runs a stream of the trx that was started before the transaction %s inside it, so that its row follows it',
      async (_state, fails, expected) => {
        let streamed!: Promise<unknown>;
        const transaction = connections.transaction(async (trx: Transaction<any>) => {
          streamed = settle(streamInsert(trx, 1));
          if (fails) throw new Error('the callback failed');
        });

        await settle(transaction);
        const error = await streamed;

        // It reads to its end, or its next read is told that the stream was ended.
        if (error !== undefined) expect((error as Error).message).toMatch(/\[marmeon:D33\]/);
        expect(await marks()).toEqual(expected);
      },
    );

    it('runs a stream that the callback awaits, inside the transaction', async () => {
      await connections.transaction(async (trx: Transaction<any>) => {
        await streamInsert(trx, 2);
      });

      expect(await marks()).toEqual([2]);
    });
  },
);
