import { TransactionFinishedError } from '@marmeon/core';
import { sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshDatabase, MYSQL_URL, silent } from './__fixtures__/databases.ts';
import { Connections } from './connections.ts';

// Runs in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL. Only MySQL streams a write: SQLite streams selects only, and Marmeon's Postgres
// dialect has no cursor.

const settle = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

describe.runIf(MYSQL_URL !== undefined)(
  'a stream on trx that nobody awaits, when the transaction ends before its turn, on mysql',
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

    it.each([
      ['rolled back', true],
      ['committed', false],
    ])('is refused on its turn after the transaction %s, and its insert never runs', async (state, fails) => {
      let streamed!: Promise<unknown>;
      const transaction = connections.transaction(async (trx: Kysely<any>) => {
        // No await between the start of the stream and the end of the callback: the stream is admitted, then the end queues before its turn.
        streamed = settle(
          (async () => {
            for await (const _row of trx
              .insertInto('stream_marks')
              .columns(['id'])
              .expression(trx.selectNoFrom(sql.lit(1).as('id')))
              .stream())
              void _row;
          })(),
        );
        if (fails) throw new Error('the callback failed');
      });

      await settle(transaction);
      const error = await streamed;

      expect(error).toBeInstanceOf(TransactionFinishedError);
      expect((error as Error).message).toContain(`was ${state}`);
      expect(await marks()).toEqual([]);
    });

    it('runs a stream that the callback awaits, inside the transaction', async () => {
      await connections.transaction(async (trx: Kysely<any>) => {
        for await (const _row of trx
          .insertInto('stream_marks')
          .columns(['id'])
          .expression(trx.selectNoFrom(sql.lit(2).as('id')))
          .stream())
          void _row;
      });

      expect(await marks()).toEqual([2]);
      await sql`delete from stream_marks`.execute(connections.get());
    });
  },
);
