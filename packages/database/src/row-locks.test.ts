import { sql, type Generated, type Kysely } from 'kysely';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { freshConnections, MYSQL_URL } from './__fixtures__/databases.ts';
import { Repository, type Connections } from './index.ts';

interface Tables {
  seats: { id: Generated<number>; free: number };
}

class SeatRepository extends Repository<'seats', Tables> {
  static table = 'seats' as const;

  lockAll() {
    return this.query().select('id').forUpdate().execute();
  }

  lockViaDb() {
    return this.db.selectFrom('seats').select('id').forUpdate().execute();
  }

  /** Reads the free seats under the lock, waits for the other transaction to get in line, then writes one less. */
  async take() {
    return this.transaction(async (seats) => {
      const row = await seats.query().select('free').where('id', '=', 1).forUpdate().executeTakeFirstOrThrow();

      await new Promise((resolve) => setTimeout(resolve, 20));
      await seats.db
        .updateTable('seats')
        .set({ free: row.free - 1 })
        .where('id', '=', 1)
        .execute();
    });
  }
}

// One query for all drivers: Postgres and MySQL lock the rows, SQLite leaves the clause out (its transaction holds the only write lock).
// The MySQL cases run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.
describe.each([
  ['sqlite', true],
  ['pgsql', process.env.MARMEON_TEST_PGSQL_URL !== undefined],
  ['mysql', MYSQL_URL !== undefined],
] as const)('row locks — on %s', (driver, available) => {
  describe.runIf(available)('queries', () => {
    let connections: Connections;
    let close: () => Promise<void>;
    let seats: SeatRepository;

    beforeAll(async () => {
      ({ connections, close } = await freshConnections(driver, { managed: false }));
      await sql`create table seats (id integer primary key, free integer not null)`.execute(connections.get());
      await sql`insert into seats (id, free) values (1, 10)`.execute(connections.get());
      seats = new SeatRepository(connections);
    });
    afterAll(() => close());

    const sqlOf = (clause: 'forUpdate' | 'forShare' | 'forNoKeyUpdate' | 'forKeyShare') =>
      (connections.get<Tables>().selectFrom('seats').select('id') as any)[clause]().compile().sql as string;

    // MySQL has no `no key` and `key share` forms: it takes the stronger `for update` and `for share`.
    const spelled = {
      sqlite: { forUpdate: '', forShare: '', forNoKeyUpdate: '', forKeyShare: '' },
      pgsql: {
        forUpdate: ' for update',
        forShare: ' for share',
        forNoKeyUpdate: ' for no key update',
        forKeyShare: ' for key share',
      },
      mysql: { forUpdate: ' for update', forShare: ' for share', forNoKeyUpdate: ' for update', forKeyShare: ' for share' },
    }[driver];

    it('compiles the lock clause on Postgres and MySQL only', () => {
      const from = driver === 'mysql' ? 'from `seats`' : 'from "seats"';

      for (const clause of ['forUpdate', 'forShare', 'forNoKeyUpdate', 'forKeyShare'] as const)
        expect(sqlOf(clause), clause).toBe(`select ${driver === 'mysql' ? '`id`' : '"id"'} ${from}${spelled[clause]}`);
      const modifiers = connections.get<Tables>().selectFrom('seats').select('id').forUpdate().skipLocked().compile().sql;

      expect(modifiers.endsWith(driver === 'sqlite' ? from : 'for update skip locked')).toBe(true);
      const noWait = connections.get<Tables>().selectFrom('seats').select('id').forUpdate().noWait().compile().sql;

      expect(noWait.endsWith(driver === 'sqlite' ? from : 'for update nowait')).toBe(true);
      const keyShare = (connections.get<Tables>().selectFrom('seats').select('id') as any).forKeyShare().skipLocked().compile()
        .sql as string;

      expect(keyShare.endsWith(driver === 'sqlite' ? from : `${spelled.forKeyShare.trim()} skip locked`)).toBe(true);
    });

    it('runs through Repository.query(), the repository connection and connections.get()', async () => {
      expect(await seats.lockAll()).toEqual([{ id: 1 }]);
      expect(await seats.lockViaDb()).toEqual([{ id: 1 }]);
      expect(await connections.get<Tables>().selectFrom('seats').select('id').forUpdate().execute()).toEqual([{ id: 1 }]);
      expect(await connections.get<Tables>().selectFrom('seats').select('id').forUpdate().skipLocked().execute()).toEqual([
        { id: 1 },
      ]);
    });

    it('runs inside a transaction and in a subquery', async () => {
      await connections.transaction(async () => {
        const rows = await connections
          .get<Tables>()
          .selectFrom('seats')
          .select('id')
          .where('id', 'in', (eb) => eb.selectFrom('seats').select('id').forUpdate())
          .forUpdate()
          .execute();

        expect(rows).toEqual([{ id: 1 }]);
      });
    });

    // On SQLite the driver's own lock already serializes the transactions: this proves the lock on Postgres and that the stripped query
    // leaves SQLite's result right, the compile and run-through cases above are what fail without the compiler.
    it('serializes two transactions that read with forUpdate() and then write', async () => {
      await Promise.all([seats.take(), seats.take(), seats.take()]);
      const row = await connections
        .get<Tables>()
        .selectFrom('seats')
        .select('free')
        .where('id', '=', 1)
        .executeTakeFirstOrThrow();

      expect(row.free).toBe(7);
    });
  });
});

describe.runIf(MYSQL_URL !== undefined)('row locks on MySQL', () => {
  interface Rows {
    lockrows: { id: number };
  }
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<Rows>;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections('mysql', { managed: false }));
    db = connections.get<Rows>();
    await sql`create table lockrows (id integer primary key)`.execute(db);
    await sql`insert into lockrows (id) values (1), (2)`.execute(db);
  });
  afterAll(() => close());

  /**
   * A transaction on its own connection that takes the lock `take` names on row 1 and keeps it until `release()`. It lets go by itself
   * after 20 seconds, so a failed test cannot leave the suite waiting on it.
   */
  async function holding(take: (rows: Kysely<Rows>) => Promise<unknown>) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const stop = new AbortController();
    let ready!: () => void;
    const locked = new Promise<void>((resolve) => (ready = resolve));
    const holder = connections.transaction(async (trx) => {
      await take(trx as Kysely<Rows>);
      ready();
      await Promise.race([released, sleep(20_000, undefined, { signal: stop.signal }).catch(() => undefined)]);
    });
    const outcome = holder.then(
      () => undefined,
      (error: unknown) => error,
    );

    onTestFinished(async () => {
      release();
      stop.abort();
      await outcome;
    });
    // A holder whose lock failed holds nothing: the test would pass for the wrong reason.
    const failed = await Promise.race([
      locked.then(() => undefined),
      outcome.then((error) => error ?? new Error('The holder ended before it locked.')),
    ]);

    if (failed !== undefined) throw failed;

    return {
      release,
      finished: async () => {
        release();
        stop.abort();

        return outcome;
      },
    };
  }

  const attempt = (use: (rows: Kysely<Rows>) => Promise<unknown>) =>
    connections
      .transaction((trx) => use(trx as Kysely<Rows>))
      .then(
        () => undefined,
        (error: unknown) => error,
      );
  const lockOne = (rows: Kysely<Rows>) => rows.selectFrom('lockrows').select('id').where('id', '=', 1);

  it('lets forNoKeyUpdate() hold off a concurrent forUpdate(): the second one is refused at once while the first holds, and goes through after it', async () => {
    const holder = await holding((rows) => lockOne(rows).forNoKeyUpdate().execute());
    const refused = await attempt((rows) => lockOne(rows).forUpdate().noWait().execute());

    expect((refused as { errno?: number }).errno, 'the second lock was granted while the first was held').toBe(3572);
    await holder.finished();
    expect(await attempt((rows) => lockOne(rows).forUpdate().noWait().execute())).toBeUndefined();
  });

  it('makes a forUpdate() without nowait wait for the holder: the server counts the waiting lock until the first transaction ends', async () => {
    const holder = await holding((rows) => lockOne(rows).forNoKeyUpdate().execute());
    const order: string[] = [];
    const waiting = attempt((rows) => lockOne(rows).forUpdate().execute()).then(() => void order.push('second'));
    // The wait is read from the server, never guessed from a delay: a bounded number of looks at the waiting locks of this database.
    let waits = 0;

    for (let look = 0; look < 200 && waits === 0; look++) {
      const row = (
        await sql<{
          waits: string;
        }>`select count(*) as waits from performance_schema.data_lock_waits w join performance_schema.data_locks l on l.engine_lock_id = w.requesting_engine_lock_id where l.object_schema = database()`.execute(
          db,
        )
      ).rows[0]!;

      waits = Number(row.waits);
      if (waits === 0) await sleep(25);
    }

    expect(waits, 'the second forUpdate() did not wait').toBeGreaterThan(0);
    expect(order).toEqual([]);
    order.push('first');
    await holder.finished();
    await waiting;
    expect(order).toEqual(['first', 'second']);
  });

  it('lets forKeyShare() hold off a concurrent forUpdate() nowait, and lets another forKeyShare() read', async () => {
    const holder = await holding((rows) => (lockOne(rows) as any).forKeyShare().execute());
    const refused = await attempt((rows) => lockOne(rows).forUpdate().noWait().execute());

    expect((refused as { errno?: number }).errno, 'an exclusive lock was granted next to a share lock').toBe(3572);
    expect(await attempt((rows) => (lockOne(rows) as any).forKeyShare().noWait().execute())).toBeUndefined();
    await holder.finished();
  });

  // Postgres lets these pairs through; MySQL has the one exclusive and the one shared lock, so they keep each other out.
  it('refuses forShare() and forKeyShare() next to a forNoKeyUpdate() holder, and forNoKeyUpdate() next to a forKeyShare() holder: MySQL has no weaker lock', async () => {
    const noKeyUpdate = await holding((rows) => (lockOne(rows) as any).forNoKeyUpdate().execute());

    for (const clause of ['forShare', 'forKeyShare'] as const) {
      const refused = await attempt((rows) => (lockOne(rows) as any)[clause]().noWait().execute());

      expect((refused as { errno?: number }).errno, `${clause} next to forNoKeyUpdate`).toBe(3572);
    }

    await noKeyUpdate.finished();
    const keyShare = await holding((rows) => (lockOne(rows) as any).forKeyShare().execute());
    const refused = await attempt((rows) => (lockOne(rows) as any).forNoKeyUpdate().noWait().execute());

    expect((refused as { errno?: number }).errno, 'forNoKeyUpdate next to forKeyShare').toBe(3572);
    await keyShare.finished();
  });

  it('skips the row the other connection holds with skipLocked()', async () => {
    const holder = await holding((rows) => lockOne(rows).forUpdate().execute());
    const seen: number[] = [];

    expect(
      await attempt(
        async (rows) =>
          void seen.push(
            ...(await rows.selectFrom('lockrows').select('id').orderBy('id').forUpdate().skipLocked().execute()).map(
              (row) => row.id,
            ),
          ),
      ),
    ).toBeUndefined();
    expect(seen).toEqual([2]);
    await holder.finished();
  });

  it('locks the rows a derived table reads only with a lock of its own, and refuses the statement without one before it is sent', async () => {
    const holder = await holding((rows) => lockOne(rows).forUpdate().execute());
    const outer = (inner: (rows: Kysely<Rows>) => any) => (rows: Kysely<Rows>) =>
      rows.selectFrom(inner(rows).as('held')).select('held.id').forUpdate().noWait().execute();
    const plain = (rows: Kysely<Rows>) => rows.selectFrom('lockrows').select('id').where('id', '=', 1);
    const sent: string[] = [];
    const stop = connections.onQuery((query) => sent.push(query.sql));

    onTestFinished(stop);
    const refused = await attempt(outer((rows) => plain(rows)));

    expect((refused as Error).message).toMatch(/^\[marmeon:D29\] .*source "held"/);
    expect(
      sent.filter((text) => text.includes('held')),
      'the refused statement was sent',
    ).toEqual([]);
    const locked = await attempt(outer((rows) => plain(rows).forUpdate().noWait()));

    expect((locked as { errno?: number }).errno, 'the lock of the subquery did not reach the held row').toBe(3572);
    expect(
      sent.some((text) => text.includes('held')),
      'the listener saw no statement',
    ).toBe(true);
    await holder.finished();
  });
});
