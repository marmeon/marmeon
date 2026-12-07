import { setTimeout as sleep } from 'node:timers/promises';
import { sql, type Connection, type Database } from '@marmeon/database';
import { DEADLOCK_ATTEMPTS } from '@marmeon/database/internal';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { freshMysql, mysqlConnections, mysqlRebuilder, stubMigrator } from './__fixtures__/mysql.ts';
import { SearchIndexes, type IndexInfo } from './registry.ts';
import { MemoryDriver } from './test-helpers/memory-driver.ts';
import { hasRebuildsTable, rebuildTarget, rebuildTargets, type RebuildOptions } from './rebuild.ts';
import { SearchIndex, type SearchDocument } from './search-index.ts';

// The state of a rebuild on MySQL: the lock, the checkpoint and the stub migration that makes the table, against the server of
// MARMEON_TEST_MYSQL_URL (`docker compose up -d --wait mysql`, then `pnpm test:mysql`).

interface PageRow {
  id: number;
  title: string;
}

class PageIndex extends SearchIndex<PageRow> {
  static readonly index = 'pages';
  static readonly key = 'id';
  static readonly fields = { title: 'highest' } as const;

  source(db: Database) {
    return (db as unknown as Connection<{ pages: PageRow }>).selectFrom('pages').select(['id', 'title']);
  }

  toDocument(row: PageRow): SearchDocument<typeof PageIndex> {
    return { fields: { title: row.title } };
  }
}

/** A started_at as a MySQL timestamp column takes it. */
const STARTED = '2027-01-15 08:00:00.000';

function run(batch: number, fresh = false): RebuildOptions & { readonly lines: string[] } {
  const lines: string[] = [];
  return { batch, fresh, lines, report: (line) => lines.push(line) };
}

const rowsOf = async (db: Connection<any>) => (await sql<{ index_name: string; phase: string; after: string | null; holder: string | null }>`select index_name, phase, after, holder from search_rebuilds`.execute(db)).rows;

describe.runIf(process.env.MARMEON_TEST_MYSQL_URL !== undefined)('the state of a rebuild on MySQL', () => {
  let database: Awaited<ReturnType<typeof freshMysql>>;
  const db = () => database.connections.get<any>();

  beforeAll(async () => {
    database = await freshMysql();
    await sql`create table pages (id bigint not null primary key, title varchar(255) not null)`.execute(db());
  }, 60_000);

  afterAll(async () => {
    await database?.drop();
  });

  // Each test starts without the state row of an earlier one, whatever its assertions did.
  afterEach(async () => {
    if (await hasRebuildsTable(database.connections)) await sql`delete from search_rebuilds`.execute(db());
  });

  const insertPages = async (count: number) => {
    await sql`delete from pages`.execute(db());
    for (let id = 1; id <= count; id++) await sql`insert into pages (id, title) values (${id}, ${`Title ${id}`})`.execute(db());
  };

  it('has no rebuilds table before the stub migration, and the rebuild says which commands make it', async () => {
    expect(await hasRebuildsTable(database.connections)).toBe(false);
    expect(await rebuildTargets(database.connections)).toBeUndefined();
    await expect(mysqlRebuilder(database.connections, [PageIndex]).rebuilder.rebuild(PageIndex, run(10))).rejects.toThrow('search_rebuilds');
  });

  it('runs the stub migration up and down through the Migrator, and makes keys and counters of the kinds the rebuild compares', async () => {
    const migrator = stubMigrator(database.connections);
    await migrator.migrate();
    expect(await hasRebuildsTable(database.connections)).toBe(true);
    const columns = (
      await sql<{ name: string; type: string; collation: string | null }>`select column_name as name, column_type as type, collation_name as collation from information_schema.columns
        where table_schema = database() and table_name = 'search_rebuilds'`.execute(db())
    ).rows;
    const byName = new Map(columns.map((column) => [column.name, column]));
    // The key and the holder compare byte by byte; the lock's expiry is a number, not a text or a date.
    expect(byName.get('index_name')).toMatchObject({ type: 'varchar(64)', collation: 'utf8mb4_0900_bin' });
    expect(byName.get('holder')).toMatchObject({ type: 'varchar(64)', collation: 'utf8mb4_0900_bin' });
    expect(byName.get('held_until')).toMatchObject({ type: 'bigint', collation: null });
    const { rows: tables } = await sql<{ name: string }>`select table_name as name from information_schema.tables where table_schema = database() and table_name in ('search_documents', 'search_rebuilds') order by table_name`.execute(db());
    expect(tables.map((table) => table.name)).toEqual(['search_documents', 'search_rebuilds']);
    await migrator.rollback();
    expect(await hasRebuildsTable(database.connections)).toBe(false);
    await migrator.migrate();
    expect(await hasRebuildsTable(database.connections)).toBe(true);
  }, 60_000);

  it('copies the rows in batches with a checkpoint, and the state row is gone at the end', async () => {
    await insertPages(5);
    const { rebuilder, driver } = mysqlRebuilder(database.connections, [PageIndex]);
    const options = run(2);
    expect(await rebuilder.rebuild(PageIndex, options)).toEqual({ status: 'done', indexed: 5, removed: 0 });
    expect(driver.calls.filter((call) => call.method === 'upsert').map((call) => call.keys.length)).toEqual([2, 2, 1]);
    expect(await rowsOf(db())).toEqual([]);
  });

  it('resumes a run that stopped from its checkpoint, and releases the lock when it stops', async () => {
    await insertPages(5);
    const stopped = mysqlRebuilder(database.connections, [PageIndex], {
      hooks: {
        afterBatch: () => {
          throw new Error('stopped');
        },
      },
    });
    await expect(stopped.rebuilder.rebuild(PageIndex, run(2))).rejects.toThrow('stopped');
    expect(await rowsOf(db())).toEqual([{ index_name: 'pages', phase: 'copy', after: '2', holder: null }]);
    const resumed = mysqlRebuilder(database.connections, [PageIndex]);
    const options = run(2);
    expect(await resumed.rebuilder.rebuild(PageIndex, options)).toEqual({ status: 'done', indexed: 3, removed: 0 });
    expect(resumed.driver.calls.filter((call) => call.method === 'upsert').map((call) => call.keys)).toEqual([[3, 4], [5]]);
    expect(options.lines[0]).toMatch(/^pages: resuming the unfinished run started at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\./);
    expect(await rowsOf(db())).toEqual([]);
  });

  it('lets exactly one of two rebuilds of an index that start at once run: the other finds the lock', async () => {
    await insertPages(3);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { rebuilder, driver } = mysqlRebuilder(database.connections, [PageIndex], { hooks: { afterBatch: () => gate } });
    const first = rebuilder.rebuild(PageIndex, run(10));
    const second = rebuilder.rebuild(PageIndex, run(10));
    // The run that holds the lock waits at its batch, so the first answer is the other one's.
    try {
      // The run that holds the lock waits at its batch, so the first answer is the other one's.
      const answer = await Promise.race([first, second]);
      expect(answer.status).toBe('held');
      expect((await rowsOf(db()))[0]!.holder).not.toBeNull();
    } finally {
      release();
    }
    const outcomes = [await first, await second];
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['done', 'held']);
    expect(driver.calls.filter((call) => call.method === 'upsert')).toHaveLength(1);
    expect(await rowsOf(db())).toEqual([]);
  });

  it('answers held with the time the lock runs out while a lock holds, and takes over a lock that ran out', async () => {
    await insertPages(2);
    const now = 1_800_000_000_000;
    const until = now + 5_000;
    const fake = (value: number) => ({ now: () => value });
    await sql`insert into search_rebuilds (index_name, run, phase, after, target, holder, held_until, started_at, fingerprint)
      values ('pages', 'a-run', 'copy', null, null, 'another-holder', ${until}, ${STARTED}, null)`.execute(db());
    const holding = await mysqlRebuilder(database.connections, [PageIndex], { clock: fake(now) }).rebuilder.rebuild(PageIndex, run(10));
    expect(holding).toEqual({ status: 'held', until: new Date(until).toISOString() });
    expect(await rowsOf(db())).toEqual([{ index_name: 'pages', phase: 'copy', after: null, holder: 'another-holder' }]);
    // The same lock one millisecond after it ran out: taken over, and the run goes through.
    const expired = mysqlRebuilder(database.connections, [PageIndex], { clock: fake(until + 1) });
    expect(await expired.rebuilder.rebuild(PageIndex, run(10))).toEqual({ status: 'done', indexed: 2, removed: 0 });
    expect(expired.driver.calls.filter((call) => call.method === 'upsert')).toHaveLength(1);
    expect(await rowsOf(db())).toEqual([]);
  });

  it('stops a run whose lock another run took over at its next checkpoint', async () => {
    await insertPages(4);
    const { rebuilder } = mysqlRebuilder(database.connections, [PageIndex], {
      hooks: { afterBatch: async () => void (await sql`update search_rebuilds set holder = 'thief' where index_name = 'pages'`.execute(db())) },
    });
    expect(await rebuilder.rebuild(PageIndex, run(2))).toEqual({ status: 'lost' });
    expect((await rowsOf(db()))[0]!.holder).toBe('thief');
  });

  it('flushes under the lock, and answers held while another run holds it', async () => {
    await insertPages(1);
    const info = mysqlRebuilder(database.connections, [PageIndex]);
    const index = new SearchIndexes().add([PageIndex], 'test').info(PageIndex);
    expect(await info.rebuilder.flush(index)).toEqual({ status: 'done', leftover: undefined });
    expect(await rowsOf(db())).toEqual([]);
    await sql`insert into search_rebuilds (index_name, run, phase, holder, held_until, started_at) values ('pages', 'a-run', 'copy', 'another-holder', ${Date.now() + 60_000}, ${STARTED})`.execute(db());
    expect(await info.rebuilder.flush(index)).toMatchObject({ status: 'held' });
  });

  it('reads the target of a rebuild on the infrastructure connection, so an app transaction with an old snapshot sees it', async () => {
    expect(await rebuildTarget(database.connections, 'pages')).toBeUndefined();
    await database.connections.transaction(async () => {
      // The snapshot of this transaction starts at its first read.
      expect(await rebuildTarget(database.connections, 'pages')).toBeUndefined();
      expect(await sql`select count(*) as n from pages`.execute(database.connections.get<any>())).toBeDefined();
      await sql`insert into search_rebuilds (index_name, run, phase, target, holder, held_until, started_at) values ('pages', '0a1b2c3d-run', 'copy', 'pages__rebuild_0a1b2c3d', 'x', 1, ${STARTED})`.execute(database.connections.infrastructure('default'));
      expect(await rebuildTarget(database.connections, 'pages')).toBe('pages__rebuild_0a1b2c3d');
      expect(await rebuildTargets(database.connections)).toEqual(new Map([['pages', 'pages__rebuild_0a1b2c3d']]));
      expect(await hasRebuildsTable(database.connections)).toBe(true);
    });
  });

  it('refuses to run or flush inside a transaction of the app, and writes no state', async () => {
    await insertPages(1);
    const { rebuilder } = mysqlRebuilder(database.connections, [PageIndex]);
    await database.connections.transaction(async () => {
      await expect(rebuilder.rebuild(PageIndex, run(10))).rejects.toThrow('outside a transaction');
      await expect(rebuilder.flush(new SearchIndexes().add([PageIndex], 'test').info(PageIndex))).rejects.toThrow('outside a transaction');
    });
    expect(await rowsOf(db())).toEqual([]);
  });

  it('rejects an insert that fails for another reason than a duplicate, and does not call the index held', async () => {
    const { rebuilder } = mysqlRebuilder(database.connections, [PageIndex]);
    const error = await rebuilder.flush({ ...new SearchIndexes().add([PageIndex], 'test').info(PageIndex), name: 'x'.repeat(70) }).then(() => undefined, (e: unknown) => e as Error);
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toMatch(/too long/i);
    expect(await rowsOf(db())).toEqual([]);
  });

  it('fills the target of a driver with swap(): the target and the phase are in the row while it runs, and the row is gone after the swap', async () => {
    await insertPages(5);
    const swapped: string[] = [];
    class SwapDriver extends MemoryDriver {
      async prepare(): Promise<void> {}
      async swap(_index: IndexInfo, target: string): Promise<void> {
        swapped.push(target);
        expect(await rowsOf(db())).toMatchObject([{ phase: 'sweep', holder: expect.any(String) }]);
      }
    }
    const seen: { phase: string; target: string | null }[] = [];
    const { rebuilder, driver } = mysqlRebuilder(database.connections, [PageIndex], {
      driver: new SwapDriver('queue'),
      hooks: {
        afterBatch: async () => {
          const [row] = (await sql<{ phase: string; target: string | null }>`select phase, target from search_rebuilds`.execute(db())).rows;
          seen.push(row!);
        },
      },
    });
    expect(await rebuilder.rebuild(PageIndex, run(2))).toEqual({ status: 'done', indexed: 5, removed: 0 });
    expect(seen).toHaveLength(3);
    for (const row of seen) expect(row).toEqual({ phase: 'copy', target: expect.stringMatching(/^pages__rebuild_[0-9a-f]{8}$/) });
    expect(swapped).toEqual([seen[0]!.target]);
    expect(new Set(driver.calls.filter((call) => call.method === 'upsert').map((call) => call.index))).toEqual(new Set([seen[0]!.target]));
    expect(await rowsOf(db())).toEqual([]);
  });

  it('discards an unfinished run with --fresh, says so, and starts over', async () => {
    await insertPages(5);
    const stopped = mysqlRebuilder(database.connections, [PageIndex], {
      hooks: {
        afterBatch: () => {
          throw new Error('stopped');
        },
      },
    });
    await expect(stopped.rebuilder.rebuild(PageIndex, run(2))).rejects.toThrow('stopped');
    const fresh = mysqlRebuilder(database.connections, [PageIndex]);
    const options = run(2, true);
    expect(await fresh.rebuilder.rebuild(PageIndex, options)).toEqual({ status: 'done', indexed: 5, removed: 0 });
    expect(options.lines[0]).toMatch(/^pages: --fresh discards the unfinished run started at \d{4}-\d\d-\d\dT/);
    expect(fresh.driver.calls.filter((call) => call.method === 'upsert').map((call) => call.keys)).toEqual([[1, 2], [3, 4], [5]]);
    expect(await rowsOf(db())).toEqual([]);
  });

  /**
   * Makes the claim insert fail as InnoDB's deadlock victim (errno 1213, SQLSTATE 40001) while fewer than `failures` attempts were made.
   * The attempts are counted in a MEMORY table, which keeps its rows when the failed statement rolls back.
   */
  const withDeadlockingClaims = async (failures: number, body: () => Promise<void>) => {
    await sql`create table claim_attempts (n int not null) engine = memory`.execute(db());
    await sql`create trigger search_rebuilds_deadlock before insert on search_rebuilds for each row begin
      insert into claim_attempts (n) values (1);
      if (select count(*) from claim_attempts) <= ${sql.raw(String(failures))} then
        signal sqlstate '40001' set mysql_errno = 1213, message_text = 'Deadlock found when trying to get lock; try restarting transaction';
      end if;
    end`.execute(db());
    try {
      await body();
    } finally {
      await sql`drop trigger search_rebuilds_deadlock`.execute(db());
      await sql`drop table claim_attempts`.execute(db());
    }
  };
  const attempts = async () => Number((await sql<{ n: unknown }>`select count(*) as n from claim_attempts`.execute(db())).rows[0]!.n);

  it('runs the claim insert again when InnoDB picks it as a deadlock victim, and the run goes through', async () => {
    await insertPages(2);
    await withDeadlockingClaims(DEADLOCK_ATTEMPTS - 1, async () => {
      expect(await mysqlRebuilder(database.connections, [PageIndex]).rebuilder.rebuild(PageIndex, run(10))).toEqual({ status: 'done', indexed: 2, removed: 0 });
      expect(await attempts()).toBe(DEADLOCK_ATTEMPTS);
    });
  });

  it('throws the deadlock when every attempt of the claim insert is a victim, and takes no lock', async () => {
    await insertPages(1);
    await withDeadlockingClaims(DEADLOCK_ATTEMPTS, async () => {
      await expect(mysqlRebuilder(database.connections, [PageIndex]).rebuilder.rebuild(PageIndex, run(10))).rejects.toMatchObject({ errno: 1213, sqlState: '40001' });
      expect(await attempts()).toBe(DEADLOCK_ATTEMPTS);
    });
    expect(await rowsOf(db())).toEqual([]);
  });

  it('answers held, not a deadlock, when two claims wait on the row of a third session that goes', async () => {
    await insertPages(2);
    const other = mysqlConnections(database.url);
    let rollBack!: () => void;
    const ended = new Promise<void>((resolve) => (rollBack = resolve));
    let insert!: () => void;
    const inserted = new Promise<void>((resolve) => (insert = resolve));
    // A third session inserts the row and keeps it uncommitted: both claims then wait on its key. When it rolls back, both take a
    // shared lock and want an exclusive one, and InnoDB rolls one of them back (MySQL's manual, "An InnoDB Deadlock Example").
    const session = other.get<any>().connection().execute(async (connection: Connection<any>) => {
      await sql`start transaction`.execute(connection);
      await sql`insert into search_rebuilds (index_name, run, phase, holder, held_until, started_at) values ('pages', 'third', 'copy', 'third', ${Date.now() + 60_000}, ${STARTED})`.execute(connection);
      insert();
      await ended;
      await sql`rollback`.execute(connection);
    });
    try {
      await inserted;
      const { rebuilder } = mysqlRebuilder(database.connections, [PageIndex]);
      const first = rebuilder.rebuild(PageIndex, run(10));
      const second = rebuilder.rebuild(PageIndex, run(10));
      const waiting = async () =>
        Number((await sql<{ n: unknown }>`select count(*) as n from information_schema.innodb_trx where trx_state = 'LOCK WAIT' and trx_query like 'insert into search_rebuilds%'`.execute(other.get())).rows[0]!.n);
      for (const deadline = Date.now() + 30_000; (await waiting()) < 2; ) {
        if (Date.now() > deadline) throw new Error('the two claims never waited on the row of the third session');
        await sleep(20);
      }
      rollBack();
      await session;
      const outcomes = await Promise.all([first, second]);
      expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['done', 'held']);
      // The deadlock happened, and on this test's table: the server is shared, and its last deadlock names the database and table.
      const status = (await sql<{ Status: string }>`show engine innodb status`.execute(db())).rows[0]!.Status;
      const latest = status.split('LATEST DETECTED DEADLOCK')[1]?.split('TRANSACTIONS')[0] ?? '';
      // The quote character follows the session's sql_mode; the database name is letters, digits and underscores.
      expect(latest).toMatch(new RegExp(`of table ([\`"])${new URL(database.url).pathname.slice(1)}\\1\\.\\1search_rebuilds\\1`));
    } finally {
      rollBack();
      await session.catch(() => undefined);
      await other.destroy();
    }
  }, 60_000);
});
