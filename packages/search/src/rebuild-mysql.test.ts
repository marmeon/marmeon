import { setTimeout as sleep } from 'node:timers/promises';
import { outsideTransaction } from '@marmeon/core';
import { sql, type Connection, type Connections, type Database, type TransactionOptions } from '@marmeon/database';
import { DEADLOCK_ATTEMPTS } from '@marmeon/database/internal';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { freshMysql, mysqlConnections, mysqlRebuilder, stubMigrator } from './__fixtures__/mysql.ts';
import { SearchIndexes, type IndexInfo } from './registry.ts';
import { MemoryDriver } from './test-helpers/memory-driver.ts';
import { LOCK_MILLISECONDS, hasRebuildsTable, rebuildTarget, rebuildTargets, type RebuildOptions } from './rebuild.ts';
import type { SearchKey, StoredDocument } from './driver.ts';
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

/** While set, `RereadFailingPageIndex` reads a table that does not exist: the real error of the server, after a write. */
const failing = { source: false };

class RereadFailingPageIndex extends PageIndex {
  override source(db: Database) {
    if (failing.source) return (db as unknown as Connection<any>).selectFrom('pages_missing').select(['id' as never]) as never;

    return super.source(db);
  }
}

/** What runs before the lock statement of each key of a batch of `HookedPageIndex`. */
let beforeLock: ((key: unknown) => Promise<void>) | undefined;

/** The select of a `PageIndex` with one more step: a statement for one key first runs `beforeLock`. */
function hooked(select: any, key?: { value: unknown }): any {
  return {
    where: (column: string, operator: string, value: unknown) =>
      hooked(select.where(column, operator, value), operator === '=' ? { value } : key),
    clearOrderBy: () => hooked(select.clearOrderBy(), key),
    orderBy: (column: string) => hooked(select.orderBy(column), key),
    limit: (count: number) => hooked(select.limit(count), key),
    forUpdate: () => hooked(select.forUpdate(), key),
    noWait: () => hooked(select.noWait(), key),
    execute: async () => {
      if (key !== undefined) await beforeLock?.(key.value);

      return select.execute();
    },
  };
}

class HookedPageIndex extends PageIndex {
  override source(db: Database) {
    return hooked(super.source(db)) as ReturnType<PageIndex['source']>;
  }
}

/** A select with a subquery in its select list, which InnoDB reads without a lock: it starts the snapshot of the transaction. */
class SubqueryPageIndex extends HookedPageIndex {
  override source(db: Database) {
    const select = (db as unknown as Connection<{ pages: PageRow }>)
      .selectFrom('pages')
      .select((eb) => [
        'pages.id',
        'pages.title',
        eb.selectFrom('pages as other').select('other.id').whereRef('other.id', '=', 'pages.id').as('probe'),
      ]);

    return hooked(select) as ReturnType<PageIndex['source']>;
  }
}

/** A started_at as a MySQL timestamp column takes it. */
const STARTED = '2027-01-15 08:00:00.000';

function run(batch: number, fresh = false): RebuildOptions & { readonly lines: string[] } {
  const lines: string[] = [];

  return { batch, fresh, lines, report: (line) => lines.push(line) };
}

const rowsOf = async (db: Connection<any>) =>
  (
    await sql<{
      index_name: string;
      phase: string;
      after: string | null;
      holder: string | null;
    }>`select index_name, phase, after, holder from search_rebuilds`.execute(db)
  ).rows;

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
    await expect(mysqlRebuilder(database.connections, [PageIndex]).rebuilder.rebuild(PageIndex, run(10))).rejects.toThrow(
      'search_rebuilds',
    );
  });

  it('runs the stub migration up and down through the Migrator, and makes keys and counters of the kinds the rebuild compares', async () => {
    const migrator = stubMigrator(database.connections);

    await migrator.migrate();
    expect(await hasRebuildsTable(database.connections)).toBe(true);
    const columns = (
      await sql<{
        name: string;
        type: string;
        collation: string | null;
      }>`select column_name as name, column_type as type, collation_name as collation from information_schema.columns
        where table_schema = database() and table_name = 'search_rebuilds'`.execute(db())
    ).rows;
    const byName = new Map(columns.map((column) => [column.name, column]));

    // The key and the holder compare byte by byte; the lock's expiry is a number, not a text or a date.
    expect(byName.get('index_name')).toMatchObject({ type: 'varchar(64)', collation: 'utf8mb4_0900_bin' });
    expect(byName.get('holder')).toMatchObject({ type: 'varchar(64)', collation: 'utf8mb4_0900_bin' });
    expect(byName.get('held_until')).toMatchObject({ type: 'bigint', collation: null });
    const { rows: tables } = await sql<{
      name: string;
    }>`select table_name as name from information_schema.tables where table_schema = database() and table_name in ('search_documents', 'search_rebuilds') order by table_name`.execute(
      db(),
    );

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
    const holding = await mysqlRebuilder(database.connections, [PageIndex], { clock: fake(now) }).rebuilder.rebuild(
      PageIndex,
      run(10),
    );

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
      hooks: {
        afterBatch: async () =>
          void (await sql`update search_rebuilds set holder = 'thief' where index_name = 'pages'`.execute(db())),
      },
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
    await sql`insert into search_rebuilds (index_name, run, phase, holder, held_until, started_at) values ('pages', 'a-run', 'copy', 'another-holder', ${Date.now() + 60_000}, ${STARTED})`.execute(
      db(),
    );
    expect(await info.rebuilder.flush(index)).toMatchObject({ status: 'held' });
  });

  it('reads the target of a rebuild on the infrastructure connection, so an app transaction with an old snapshot sees it', async () => {
    expect(await rebuildTarget(database.connections, 'pages')).toBeUndefined();
    await database.connections.transaction(async () => {
      // The snapshot of this transaction starts at its first read.
      expect(await rebuildTarget(database.connections, 'pages')).toBeUndefined();
      expect(await sql`select count(*) as n from pages`.execute(database.connections.get<any>())).toBeDefined();
      await sql`insert into search_rebuilds (index_name, run, phase, target, holder, held_until, started_at) values ('pages', '0a1b2c3d-run', 'copy', 'pages__rebuild_0a1b2c3d', 'x', 1, ${STARTED})`.execute(
        database.connections.infrastructure('default'),
      );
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
      await expect(rebuilder.flush(new SearchIndexes().add([PageIndex], 'test').info(PageIndex))).rejects.toThrow(
        'outside a transaction',
      );
    });
    expect(await rowsOf(db())).toEqual([]);
  });

  it('rejects an insert that fails for another reason than a duplicate, and does not call the index held', async () => {
    const { rebuilder } = mysqlRebuilder(database.connections, [PageIndex]);
    const error = await rebuilder
      .flush({ ...new SearchIndexes().add([PageIndex], 'test').info(PageIndex), name: 'x'.repeat(70) })
      .then(
        () => undefined,
        (e: unknown) => e as Error,
      );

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
          const [row] = (
            await sql<{ phase: string; target: string | null }>`select phase, target from search_rebuilds`.execute(db())
          ).rows;

          seen.push(row!);
        },
      },
    });

    expect(await rebuilder.rebuild(PageIndex, run(2))).toEqual({ status: 'done', indexed: 5, removed: 0 });
    expect(seen).toHaveLength(3);
    for (const row of seen) expect(row).toEqual({ phase: 'copy', target: expect.stringMatching(/^pages__rebuild_[0-9a-f]{8}$/) });
    expect(swapped).toEqual([seen[0]!.target]);
    expect(new Set(driver.calls.filter((call) => call.method === 'upsert').map((call) => call.index))).toEqual(
      new Set([seen[0]!.target]),
    );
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
   * The attempts are counted by the AUTO_INCREMENT of an InnoDB table: the failed statement rolls back the row the trigger inserted,
   * but never the number it took. A non-transactional table would do the same, but a server with enforce_gtid_consistency (MySQL 9's
   * default) refuses to write one inside a transaction.
   */
  const withDeadlockingClaims = async (failures: number, body: () => Promise<void>) => {
    await sql`create table claim_attempts (n int not null auto_increment primary key) engine = innodb`.execute(db());
    await sql`create trigger search_rebuilds_deadlock before insert on search_rebuilds for each row begin
      insert into claim_attempts () values ();
      if last_insert_id() <= ${sql.raw(String(failures))} then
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
  /**
   * The attempts so far: one less than the next number the table hands out (taking it makes no attempt, the table has no trigger).
   * Taking the number uses it up, so a test reads this once, after the claims.
   */
  const attempts = () =>
    db()
      .connection()
      .execute(async (connection) => {
        await sql`insert into claim_attempts () values ()`.execute(connection);

        return Number((await sql<{ n: unknown }>`select last_insert_id() as n`.execute(connection)).rows[0]!.n) - 1;
      });

  it('runs the claim insert again when InnoDB picks it as a deadlock victim, and the run goes through', async () => {
    await insertPages(2);
    await withDeadlockingClaims(DEADLOCK_ATTEMPTS - 1, async () => {
      expect(await mysqlRebuilder(database.connections, [PageIndex]).rebuilder.rebuild(PageIndex, run(10))).toEqual({
        status: 'done',
        indexed: 2,
        removed: 0,
      });
      expect(await attempts()).toBe(DEADLOCK_ATTEMPTS);
    });
  });

  it('throws the deadlock when every attempt of the claim insert is a victim, and takes no lock', async () => {
    await insertPages(1);
    await withDeadlockingClaims(DEADLOCK_ATTEMPTS, async () => {
      await expect(mysqlRebuilder(database.connections, [PageIndex]).rebuilder.rebuild(PageIndex, run(10))).rejects.toMatchObject(
        { errno: 1213, sqlState: '40001' },
      );
      expect(await attempts()).toBe(DEADLOCK_ATTEMPTS);
    });
    expect(await rowsOf(db())).toEqual([]);
  });

  it('answers held, not a deadlock, when two claims wait on the row of a third session that goes', async () => {
    await insertPages(2);
    const other = mysqlConnections(database.url);
    let rollBack!: () => void;
    const ended = new Promise<void>((resolve) => (rollBack = resolve));
    let blocker: string | undefined;
    let insert!: () => void;
    const inserted = new Promise<void>((resolve) => (insert = resolve));
    // A third session inserts the row and keeps it uncommitted: both claims then wait on its key. When it rolls back, both take a
    // shared lock and want an exclusive one, and InnoDB rolls one of them back (MySQL's manual, "An InnoDB Deadlock Example").
    const session = other
      .get<any>()
      .connection()
      .execute(async (connection: Connection<any>) => {
        await sql`start transaction`.execute(connection);
        await sql`insert into search_rebuilds (index_name, run, phase, holder, held_until, started_at) values ('pages', 'third', 'copy', 'third', ${Date.now() + 60_000}, ${STARTED})`.execute(
          connection,
        );
        // The transaction id of this session, which the waits are read against: innodb_trx is a cached copy, so it may not list the transaction at once.
        for (const deadline = Date.now() + 10_000; blocker === undefined; await sleep(20)) {
          blocker = (
            await sql<{
              id: string;
            }>`select cast(trx_id as char) as id from information_schema.innodb_trx where trx_mysql_thread_id = connection_id()`.execute(
              connection,
            )
          ).rows[0]?.id;
          if (blocker === undefined && Date.now() > deadline)
            throw new Error('the transaction of the third session is not listed in innodb_trx');
        }

        insert();
        await ended;
        await sql`rollback`.execute(connection);
      });

    try {
      await inserted;
      const { rebuilder } = mysqlRebuilder(database.connections, [PageIndex]);
      const first = rebuilder.rebuild(PageIndex, run(10));
      const second = rebuilder.rebuild(PageIndex, run(10));
      // The claims that wait on the transaction of the third session, as the lock manager has them: performance_schema reads the live state of the server, where information_schema.innodb_trx
      // is a cached copy of it (at most every tenth of a second), and a LIKE over trx_query would count the statements of every database of a shared server.
      const waiting = async () =>
        Number(
          (
            await sql<{
              n: unknown;
            }>`select count(distinct waits.requesting_engine_transaction_id) as n from performance_schema.data_lock_waits waits
              join performance_schema.data_locks requesting on requesting.engine_lock_id = waits.requesting_engine_lock_id
              where requesting.object_schema = database() and requesting.object_name = 'search_rebuilds' and waits.blocking_engine_transaction_id = ${blocker}`.execute(
              other.get(),
            )
          ).rows[0]!.n,
        );
      /** What the server shows when the claims do not wait, for the message of the failure. */
      const diagnostics = async () => {
        const rows = async (query: ReturnType<typeof sql>) => JSON.stringify((await query.execute(other.get())).rows);

        return [
          await rows(
            sql`select trx_mysql_thread_id, trx_state, left(trx_query, 60) as trx_query from information_schema.innodb_trx`,
          ),
          await rows(
            sql`select processlist_id, processlist_command, processlist_state, left(processlist_info, 60) as info from performance_schema.threads where processlist_db = database()`,
          ),
          await rows(
            sql`select requesting.thread_id, requesting.object_name, requesting.lock_mode from performance_schema.data_lock_waits waits join performance_schema.data_locks requesting on requesting.engine_lock_id = waits.requesting_engine_lock_id where requesting.object_schema = database()`,
          ),
        ].join('\n');
      };

      for (const deadline = Date.now() + 30_000; (await waiting()) < 2;) {
        if (Date.now() > deadline)
          throw new Error(`the two claims never waited on the row of the third session\n${await diagnostics()}`);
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

  it('deletes the documents of a batch whose read after the write fails with the error of the server, and keeps the checkpoint before it', async () => {
    await insertPages(2);
    const driver = new MemoryDriver('queue');
    const upsert = driver.upsert.bind(driver);

    driver.upsert = async (index, documents) => {
      await upsert(index, documents);
      failing.source = true;
    };

    try {
      const { rebuilder } = mysqlRebuilder(database.connections, [RereadFailingPageIndex], { driver });

      await expect(rebuilder.rebuild(RereadFailingPageIndex, run(10))).rejects.toThrow(/pages_missing/);
    } finally {
      failing.source = false;
    }

    expect(await driver.documents('pages')).toEqual([]);
    expect(driver.calls.map((call) => call.method)).toEqual(['upsert', 'delete']);
    expect((await rowsOf(db())).map((row) => row.after)).toEqual([null]);
  });

  describe('a driver that writes in the transaction', () => {
    // A test double that keeps its documents in memory and says it writes in the transaction, which is what makes a batch lock.
    class TransactionDriver extends MemoryDriver {
      override readonly writes = 'transaction' as const;
      beforeUpsert: ((documents: readonly StoredDocument[]) => Promise<void>) | undefined;
      beforeDelete: (() => Promise<void>) | undefined;

      constructor() {
        super('queue');
      }

      override async delete(index: IndexInfo, keys: readonly SearchKey[]): Promise<void> {
        await this.beforeDelete?.();
        await super.delete(index, keys);
      }

      override async upsert(index: IndexInfo, documents: readonly StoredDocument[]): Promise<void> {
        await this.beforeUpsert?.(documents);
        await super.upsert(index, documents);
      }
    }

    const titles = async (driver: MemoryDriver) =>
      Object.fromEntries((await driver.documents('pages')).map((document) => [String(document.key), document.fields.title]));
    const upserts = (driver: MemoryDriver) => driver.calls.filter((call) => call.method === 'upsert');
    const victim = () =>
      Object.assign(new Error('Deadlock found when trying to get lock; try restarting transaction'), {
        errno: 1213,
        sqlState: '40001',
      });
    const held = () =>
      Object.assign(new Error('Statement aborted because lock(s) could not be acquired immediately and NOWAIT is set.'), {
        errno: 3572,
        sqlState: 'HY000',
      });
    const timedOut = () =>
      Object.assign(new Error('Lock wait timeout exceeded; try restarting transaction'), { errno: 1205, sqlState: 'HY000' });

    /** The lock waits on the table `pages` of this test's own database: the server is shared. */
    const lockWaits = async (connections: Connections) =>
      Number(
        (
          await sql<{ n: unknown }>`select count(*) as n from performance_schema.data_lock_waits waits
            join performance_schema.data_locks requesting on requesting.engine_lock_id = waits.requesting_engine_lock_id
            where requesting.object_schema = database() and requesting.object_name = 'pages'`.execute(connections.get<any>())
        ).rows[0]!.n,
      );
    /** Resolves true once a lock wait on `pages` shows, and false when `stop()` says the wait is no longer needed. */
    const lockWaitSeen = (connections: Connections) => {
      let stopped = false;
      const seen = (async () => {
        for (const deadline = Date.now() + 30_000; !stopped && (await lockWaits(connections)) < 1;) {
          if (Date.now() > deadline) throw new Error('no lock wait on pages showed');
          await sleep(10);
        }

        return !stopped;
      })();

      return { seen, stop: () => void (stopped = true) };
    };
    /** The rebuild, failing at once when its batch waits for a row (a lock without nowait) instead of giving way. */
    const rebuildWithoutWaiting = async <T>(connections: Connections, rebuild: Promise<T>): Promise<T> => {
      const waiting = lockWaitSeen(connections);

      try {
        return await Promise.race([
          rebuild,
          waiting.seen.then((waited) => {
            if (waited) throw new Error('the batch waited for a row instead of giving way');

            return rebuild;
          }),
        ]);
      } finally {
        waiting.stop();
        await waiting.seen.catch(() => undefined);
      }
    };

    /** A session of another connection that runs `body` in a transaction it ends when `body` returns; `commit()` is then up to `body`. */
    const session = (connections: Connections, body: (connection: Connection<any>) => Promise<void>) =>
      connections
        .get<any>()
        .connection()
        .execute(async (connection: Connection<any>) => {
          await sql`start transaction`.execute(connection);
          try {
            await body(connection);
            await sql`commit`.execute(connection);
          } catch (error) {
            await sql`rollback`.execute(connection);
            throw error;
          }
        });

    it('never writes a document of an older row over a newer one: an app write between the batch read and its write waits for the batch', async () => {
      await insertPages(2);
      const other = mysqlConnections(database.url);
      const driver = new TransactionDriver();
      let job: Promise<void> | undefined;
      const waiting = lockWaitSeen(other);

      driver.beforeUpsert = async (documents) => {
        // The job of the app: it changes the row, commits, and then writes the document of the new state.
        job = outsideTransaction(async () => {
          await sql`update pages set title = 'Newer 1' where id = 1`.execute(other.get<any>());
          await TransactionDriver.prototype.upsert.call(driver, { name: 'pages' } as IndexInfo, [
            { ...documents.find((document) => document.key === 1)!, fields: { title: 'Newer 1' } },
          ]);
        });
        driver.beforeUpsert = undefined;
        // Locked, the job waits for the batch and the wait shows; unlocked, the job is done at once and the batch then overwrites it.
        await Promise.race([job, waiting.seen]);
      };

      try {
        const { rebuilder } = mysqlRebuilder(database.connections, [PageIndex], { driver });

        expect(await rebuilder.rebuild(PageIndex, run(10))).toEqual({ status: 'done', indexed: 2, removed: 0 });
        await job;
        expect(await titles(driver)).toEqual({ '1': 'Newer 1', '2': 'Title 2' });
      } finally {
        waiting.stop();
        await job?.catch(() => undefined);
        await waiting.seen.catch(() => undefined);
        await other.destroy();
      }
    }, 60_000);

    it('gives way to an app transaction that holds the row first, and writes the newer row when it tries again', async () => {
      await insertPages(2);
      const other = mysqlConnections(database.url);
      const driver = new TransactionDriver();
      let commit!: () => void;
      const committing = new Promise<void>((resolve) => (commit = resolve));
      let holding!: () => void;
      const ready = new Promise<void>((resolve) => (holding = resolve));
      const app = session(other, async (connection) => {
        await sql`update pages set title = 'Newer 1' where id = 1`.execute(connection);
        holding();
        await committing;
      });
      let retries = 0;

      try {
        await ready;
        const { rebuilder } = mysqlRebuilder(database.connections, [PageIndex], {
          driver,
          hooks: {
            beforeRetry: async () => {
              retries++;
              commit();
              await app;
            },
          },
        });

        expect(await rebuildWithoutWaiting(other, rebuilder.rebuild(PageIndex, run(10)))).toEqual({
          status: 'done',
          indexed: 2,
          removed: 0,
        });
        expect(retries).toBe(1);
        expect(upserts(driver)).toHaveLength(1);
        expect(await titles(driver)).toEqual({ '1': 'Newer 1', '2': 'Title 2' });
      } finally {
        commit();
        await app.catch(() => undefined);
        await other.destroy();
      }
    }, 60_000);

    it('lets the later update of row 1 of an app transaction that holds row 2 go through once the batch gave way, and neither side gets a deadlock error', async () => {
      await insertPages(2);
      const other = mysqlConnections(database.url);
      const driver = new TransactionDriver();
      let wantsRowOne!: () => void;
      const second = new Promise<void>((resolve) => (wantsRowOne = resolve));
      let holding!: () => void;
      const ready = new Promise<void>((resolve) => (holding = resolve));
      // The app holds row 2 and then wants row 1; the batch has locked row 1 by then and waits for row 2 - without nowait, a deadlock.
      const app = session(other, async (connection) => {
        await sql`update pages set title = 'App 2' where id = 2`.execute(connection);
        holding();
        await second;
        await sql`update pages set title = 'App 1' where id = 1`.execute(connection);
      });
      let retries = 0;

      try {
        await ready;
        const { rebuilder } = mysqlRebuilder(database.connections, [PageIndex], {
          driver,
          hooks: {
            beforeRetry: async () => {
              retries++;
              // The batch rolled back and released row 1: the app's second update goes through, and its transaction commits.
              wantsRowOne();
              await app;
            },
          },
        });

        expect(await rebuildWithoutWaiting(other, rebuilder.rebuild(PageIndex, run(10)))).toEqual({
          status: 'done',
          indexed: 2,
          removed: 0,
        });
        expect(retries).toBe(1);
        expect(await titles(driver)).toEqual({ '1': 'App 1', '2': 'App 2' });
      } finally {
        wantsRowOne();
        await app.catch(() => undefined);
        await other.destroy();
      }
    }, 60_000);

    it('locks the rows of its keys and no others: a row of the table that another session holds does not stop it', async () => {
      await sql`delete from pages`.execute(db());
      await sql`insert into pages (id, title) with recursive n (i) as (select 1 union all select i + 1 from n where i < 1000) select i, concat('Title ', i) from n`.execute(
        db(),
      );
      const other = mysqlConnections(database.url);
      let release!: () => void;
      const releasing = new Promise<void>((resolve) => (release = resolve));
      let holding!: () => void;
      const ready = new Promise<void>((resolve) => (holding = resolve));
      const app = session(other, async (connection) => {
        await sql`update pages set title = 'Held' where id = 1000`.execute(connection);
        holding();
        await releasing;
      });

      try {
        await ready;
        const driver = new TransactionDriver();
        const { rebuilder } = mysqlRebuilder(database.connections, [PageIndex], {
          driver,
          hooks: {
            lockAttempts: 2,
            afterBatch: () => {
              throw new Error('stopped');
            },
          },
        });

        // The run stops after its first batch of 500 keys, which does not hold the row 1000 of the table.
        await expect(rebuilder.rebuild(PageIndex, run(500))).rejects.toThrow('stopped');
        expect(upserts(driver).map((call) => call.keys.length)).toEqual([500]);
      } finally {
        release();
        await app.catch(() => undefined);
        await other.destroy();
      }
    }, 60_000);

    it('stops the run with the resume message when a row of a batch stays held for every try, and writes nothing', async () => {
      await insertPages(2);
      const other = mysqlConnections(database.url);
      const driver = new TransactionDriver();
      let release!: () => void;
      const releasing = new Promise<void>((resolve) => (release = resolve));
      let holding!: () => void;
      const ready = new Promise<void>((resolve) => (holding = resolve));
      const app = session(other, async (connection) => {
        await sql`update pages set title = 'Held' where id = 2`.execute(connection);
        holding();
        await releasing;
      });
      let retries = 0;

      try {
        await ready;
        const { rebuilder } = mysqlRebuilder(database.connections, [PageIndex], {
          driver,
          hooks: { lockAttempts: 2, beforeRetry: () => void retries++ },
        });

        await expect(rebuildWithoutWaiting(other, rebuilder.rebuild(PageIndex, run(10)))).rejects.toThrow(
          'Other writes of search held rows of a batch of "pages" at each of 2 tries; run marmeon search:rebuild pages again to resume.',
        );
        expect(retries).toBe(1);
        expect(upserts(driver)).toHaveLength(0);
        expect(await rowsOf(db())).toEqual([{ index_name: 'pages', phase: 'copy', after: null, holder: null }]);
      } finally {
        release();
        await app.catch(() => undefined);
        await other.destroy();
      }
    }, 60_000);

    /**
     * Gives way once: another session holds row 1 until the first `beforeRetry`, where it commits and row 2 is deleted. The keys of the
     * batch are fixed by then, so the retry locks a key that has no row.
     */
    const withMissingRow2 = async (
      body: (other: Connections, driver: TransactionDriver, hooks: { beforeRetry: () => Promise<void> }) => Promise<void>,
    ) => {
      await insertPages(2);
      const other = mysqlConnections(database.url);
      const driver = new TransactionDriver();
      let commit!: () => void;
      const committing = new Promise<void>((resolve) => (commit = resolve));
      let holding!: () => void;
      const ready = new Promise<void>((resolve) => (holding = resolve));
      const app = session(other, async (connection) => {
        await sql`update pages set title = 'Newer 1' where id = 1`.execute(connection);
        holding();
        await committing;
      });

      try {
        await ready;
        await body(other, driver, {
          beforeRetry: async () => {
            commit();
            await app;
            await sql`delete from pages where id = 2`.execute(other.get<any>());
          },
        });
      } finally {
        commit();
        await app.catch(() => undefined);
        await other.destroy();
      }
    };

    it('keeps the document of a row an app inserts again after the batch read it as gone: the insert of the missing key waits for the batch', async () => {
      await withMissingRow2(async (other, driver, hooks) => {
        const waiting = lockWaitSeen(other);
        let job: Promise<void> | undefined;

        driver.beforeDelete = async () => {
          driver.beforeDelete = undefined;
          // The batch is about to delete the document of key 2. The app inserts the row and writes its document meanwhile.
          job = outsideTransaction(async () => {
            await sql`insert into pages (id, title) values (2, 'Again 2')`.execute(other.get<any>());
            await TransactionDriver.prototype.upsert.call(driver, { name: 'pages' } as IndexInfo, [
              { key: 2, locale: null, fields: { title: 'Again 2' }, filters: {} },
            ]);
          });
          await Promise.race([job, waiting.seen]);
        };

        try {
          const { rebuilder } = mysqlRebuilder(database.connections, [PageIndex], { driver, hooks });

          expect(await rebuilder.rebuild(PageIndex, run(10))).toMatchObject({ status: 'done' });
          await job;
          expect(await titles(driver)).toEqual({ '1': 'Newer 1', '2': 'Again 2' });
        } finally {
          waiting.stop();
          await job?.catch(() => undefined);
          await waiting.seen.catch(() => undefined);
        }
      });
    }, 60_000);

    it('lets an app insert a key outside the keys of the batch while the batch runs, without waiting', async () => {
      await insertPages(3);
      const other = mysqlConnections(database.url);
      const driver = new TransactionDriver();
      const waiting = lockWaitSeen(other);

      driver.beforeUpsert = async () => {
        driver.beforeUpsert = undefined;
        const insert = outsideTransaction(() => sql`insert into pages (id, title) values (10, 'Ten')`.execute(other.get<any>()));

        expect(await Promise.race([insert.then(() => 'inserted'), waiting.seen.then(() => 'waited')])).toBe('inserted');
      };

      try {
        const { rebuilder } = mysqlRebuilder(database.connections, [PageIndex], { driver });

        expect(await rebuilder.rebuild(PageIndex, run(2))).toMatchObject({ status: 'done' });
      } finally {
        waiting.stop();
        await waiting.seen.catch(() => undefined);
        await other.destroy();
      }
    }, 60_000);

    it('writes the newest committed state of each row it locked, though a subquery in the select list started the snapshot at the first lock', async () => {
      await insertPages(2);
      const other = mysqlConnections(database.url);
      const driver = new TransactionDriver();

      // The app commits row 2 after the batch locked row 1 and before it locks row 2.
      beforeLock = async (key) => {
        if (key !== 2) return;
        beforeLock = undefined;
        await sql`update pages set title = 'Two NEW' where id = 2`.execute(other.get<any>());
      };

      try {
        const { rebuilder } = mysqlRebuilder(database.connections, [SubqueryPageIndex], { driver });

        expect(await rebuilder.rebuild(SubqueryPageIndex, run(10))).toEqual({ status: 'done', indexed: 2, removed: 0 });
        expect(await titles(driver)).toEqual({ '1': 'Title 1', '2': 'Two NEW' });
      } finally {
        beforeLock = undefined;
        await other.destroy();
      }
    }, 60_000);

    it('runs each batch at REPEATABLE READ, which the gap lock of a missing key needs: the transaction is asked for that level whatever the server defaults to', async () => {
      await withMissingRow2(async (other, driver, hooks) => {
        const asked: unknown[] = [];
        // A session cannot be set to another level here: the pool resets it after every lease. So the call is watched, and the level read inside.
        const watched = new Proxy(database.connections, {
          get(target, property) {
            const value = Reflect.get(target, property, target) as unknown;

            if (property !== 'transaction') return typeof value === 'function' ? value.bind(target) : value;

            return (callback: never, options?: TransactionOptions) => (
              asked.push(options?.isolationLevel),
              target.transaction(callback, options)
            );
          },
        });
        const waiting = lockWaitSeen(other);
        let job: Promise<void> | undefined;
        let level: string | undefined;

        driver.beforeDelete = async () => {
          driver.beforeDelete = undefined;
          level = String(
            (await sql<{ level: string }>`select @@transaction_isolation as level`.execute(database.connections.get<any>()))
              .rows[0]!.level,
          );
          job = outsideTransaction(async () => {
            await sql`insert into pages (id, title) values (2, 'Again 2')`.execute(other.get<any>());
            await TransactionDriver.prototype.upsert.call(driver, { name: 'pages' } as IndexInfo, [
              { key: 2, locale: null, fields: { title: 'Again 2' }, filters: {} },
            ]);
          });
          await Promise.race([job, waiting.seen]);
        };

        try {
          const { rebuilder } = mysqlRebuilder(watched, [PageIndex], { driver, hooks });

          expect(await rebuilder.rebuild(PageIndex, run(10))).toMatchObject({ status: 'done' });
          await job;
          expect(asked).toEqual(['repeatable read', 'repeatable read']);
          expect(level).toBe('REPEATABLE-READ');
          expect(await titles(driver)).toEqual({ '1': 'Newer 1', '2': 'Again 2' });
        } finally {
          waiting.stop();
          await job?.catch(() => undefined);
          await waiting.seen.catch(() => undefined);
        }
      });
    }, 60_000);

    it('runs a batch again when InnoDB picks it as a deadlock victim, and writes it once', async () => {
      await insertPages(2);
      const driver = new TransactionDriver();
      let failures = DEADLOCK_ATTEMPTS - 1;

      driver.beforeUpsert = async () => {
        if (failures-- > 0) throw victim();
      };

      const { rebuilder } = mysqlRebuilder(database.connections, [PageIndex], { driver });

      expect(await rebuilder.rebuild(PageIndex, run(10))).toEqual({ status: 'done', indexed: 2, removed: 0 });
      expect(upserts(driver)).toHaveLength(1);
      expect(await titles(driver)).toEqual({ '1': 'Title 1', '2': 'Title 2' });
    });

    it('throws the deadlock when every attempt of a batch is a victim, and keeps the checkpoint where it was', async () => {
      await insertPages(2);
      const driver = new TransactionDriver();
      let attempts = 0;

      driver.beforeUpsert = async () => {
        attempts++;
        throw victim();
      };

      const { rebuilder } = mysqlRebuilder(database.connections, [PageIndex], { driver });

      await expect(rebuilder.rebuild(PageIndex, run(10))).rejects.toMatchObject({ errno: 1213, sqlState: '40001' });
      expect(attempts).toBe(DEADLOCK_ATTEMPTS);
      expect(await rowsOf(db())).toEqual([{ index_name: 'pages', phase: 'copy', after: null, holder: null }]);
    });

    it.each([
      ['a row held with nowait (3572)', held],
      ['a lock wait that ran out (1205)', timedOut],
    ])('gives way on %s inside the batch, and tries again', async (_name, failure) => {
      await insertPages(2);
      const driver = new TransactionDriver();
      let failures = 1;

      driver.beforeUpsert = async () => {
        if (failures-- > 0) throw failure();
      };

      let retries = 0;
      const { rebuilder } = mysqlRebuilder(database.connections, [PageIndex], {
        driver,
        hooks: { beforeRetry: () => void retries++ },
      });

      expect(await rebuilder.rebuild(PageIndex, run(10))).toEqual({ status: 'done', indexed: 2, removed: 0 });
      expect(retries).toBe(1);
      expect(upserts(driver)).toHaveLength(1);
    });

    it.each([
      ['a row held with nowait (3572)', held],
      ['a lock wait that ran out (1205)', timedOut],
      ['a deadlock victim (1213)', victim],
    ])(
      'does not try again once another run took the lock over or it ran out during the failed try, on %s',
      async (_name, failure) => {
        for (const loss of ['taken over', 'ran out'] as const) {
          await sql`delete from search_rebuilds`.execute(db());
          await insertPages(2);
          const driver = new TransactionDriver();
          let attempts = 0;
          let time = Date.now();

          driver.beforeUpsert = async () => {
            attempts++;
            // On the infrastructure connection: through the batch's own transaction the takeover would roll back with the try.
            if (loss === 'taken over')
              await sql`update search_rebuilds set holder = 'thief' where index_name = 'pages'`.execute(
                database.connections.infrastructure('default'),
              );
            else time += LOCK_MILLISECONDS + 1;
            throw failure();
          };

          const { rebuilder } = mysqlRebuilder(database.connections, [PageIndex], {
            driver,
            hooks: { lockAttempts: 2 },
            clock: { now: () => time },
          });
          const outcome = rebuilder.rebuild(PageIndex, run(10));

          if (loss === 'taken over') {
            await expect(outcome, loss).resolves.toEqual({ status: 'lost' });
            expect((await rowsOf(db()))[0]!.holder, loss).toBe('thief');
          } else {
            await expect(outcome, loss).rejects.toThrow(/ran out before the next try of a batch/);
            expect(await rowsOf(db()), loss).toEqual([{ index_name: 'pages', phase: 'copy', after: null, holder: null }]);
          }

          expect(attempts, loss).toBe(1);
          expect(upserts(driver), loss).toHaveLength(0);
        }
      },
    );

    it.each([
      ['another error', () => new Error('disk full')],
      ['3572 with another SQLSTATE', () => Object.assign(held(), { sqlState: '40001' })],
    ])('does not give way on %s: it passes through unchanged', async (_name, failure) => {
      await insertPages(2);
      const driver = new TransactionDriver();
      const error = failure();

      driver.beforeUpsert = async () => {
        throw error;
      };

      let retries = 0;
      const { rebuilder } = mysqlRebuilder(database.connections, [PageIndex], {
        driver,
        hooks: { beforeRetry: () => void retries++ },
      });

      await expect(rebuilder.rebuild(PageIndex, run(10))).rejects.toBe(error);
      expect(retries).toBe(0);
    });
  });
});
