import { TransactionFinishedError } from '@marmeon/core';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drivers, freshDatabase, silent } from './__fixtures__/databases.ts';
import { Connections, type QueryEvent } from './connections.ts';

// The cases on MySQL run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.
// Through the public API a transaction() on `default` begins at once, so every case here holds what the driver does for a frame that owns a level.

const settle = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

describe.each(drivers)('late work from a transaction on another connection after a transaction ended, on %s', (driver) => {
  let connections: Connections;
  let drop: () => Promise<void>;
  let log: QueryEvent[];
  let stop: () => void;

  const verbs = () =>
    log.filter((event) => event.connection === 'default').map((event) => event.sql.split(' ')[0]!.toLowerCase());
  const marks = async () =>
    (await sql<{ id: number }>`select id from late_marks`.execute(connections.get())).rows.map((row) => row.id);

  beforeAll(async () => {
    const fresh = await freshDatabase(driver, { managed: false });

    drop = fresh.drop;
    connections = new Connections({ connections: { default: fresh.options, other: fresh.options }, root: '/', logger: silent });
    await sql`create table late_marks (id integer primary key)`.execute(connections.get());
    // The control: the table takes a write in a transaction, so an empty table later is not a broken table.
    await connections.transaction(async () => {
      await sql`insert into late_marks values (0)`.execute(connections.get());
    });
    await sql`delete from late_marks`.execute(connections.get());
    log = [];
    stop = connections.onQuery((event) => void log.push(event));
  });

  afterAll(async () => {
    stop();
    await connections.destroy();
    await drop();
  });

  it.each([
    ['committed', false],
    ['rolled back', true],
  ])('refuses the insert that comes after the outer transaction %s, and sends nothing after its end', async (state, fails) => {
    log = [];
    const gate = Promise.withResolvers<void>();
    let late!: Promise<unknown>;
    const outer = connections.transaction(async () => {
      late = connections.transaction(
        async () => {
          await gate.promise;
          await sql`insert into late_marks values (1)`.execute(connections.get());
        },
        { connection: 'other' },
      );
      late.catch(() => undefined);
      if (fails) throw new Error('outer failed');
    });

    await settle(outer);
    gate.resolve();
    const error = await settle(late);

    expect(error).toBeInstanceOf(TransactionFinishedError);
    expect((error as Error).message).toContain(`was ${state}`);
    const seen = verbs();

    expect(seen).toContain('begin');
    expect(seen).not.toContain('insert');
    expect(seen.at(-1)).toBe(fails ? 'rollback' : 'commit');
    expect(await marks()).toEqual([]);
  });

  it('refuses the insert that comes while the outer transaction is open, after a nested transaction without a statement of its own ended', async () => {
    const gate = Promise.withResolvers<void>();
    let late!: Promise<unknown>;

    await connections.transaction(async () => {
      await connections.transaction(async () => {
        late = connections.transaction(
          async () => {
            await gate.promise;
            await sql`insert into late_marks values (2)`.execute(connections.get());
          },
          { connection: 'other' },
        );
        late.catch(() => undefined);
      });
      gate.resolve();
      const error = await settle(late);

      expect(error).toBeInstanceOf(TransactionFinishedError);
      expect((error as Error).message).toContain('was committed');
    });
    expect(await marks()).toEqual([]);
  });

  it('refuses a new transaction() on default from the transaction on another connection after the outer ended, and never runs its callback', async () => {
    const gate = Promise.withResolvers<void>();
    let late!: Promise<unknown>;
    let calls = 0;

    await connections.transaction(async () => {
      late = connections.transaction(
        async () => {
          await gate.promise;
          await connections.transaction(async () => void calls++);
        },
        { connection: 'other' },
      );
      late.catch(() => undefined);
    });
    gate.resolve();
    const error = await settle(late);

    expect(error).toBeInstanceOf(TransactionFinishedError);
    expect(calls).toBe(0);
  });
});
