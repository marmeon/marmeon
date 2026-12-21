import { AsyncLocalStorage } from 'node:async_hooks';
import { SystemClock, type Clock } from '@marmeon/core';
import type { Connection, Transaction } from '@marmeon/database';
import type { MysqlColumnShape, MysqlTableShape } from '@marmeon/database/internal';
import {
  applyBatchEvent,
  batchDueForPrune,
  type BatchEvent,
  type BatchState,
  isCompositionId,
  type MemberState,
  MemberStateError,
  type MemberWrite,
  newBatchProblem,
  readBatchState,
  refusalOf,
  settlementEvent,
  settlementProblem,
  startBatch,
  toStoredBatch,
  toStoredState,
  withAvailableAt,
} from '../composition.ts';
import type {
  FailedJob,
  FailedJobStore,
  NewBatch,
  PruneBatchesOptions,
  PushOptions,
  QueueComposition,
  QueueCounts,
  QueuedPush,
  QueueDriver,
  ReleaseOptions,
  ReservedJob,
  Settlement,
  StoredBatch,
  StoredBatchState,
  StoredMember,
  StoredPush,
  StoredResult,
} from '../driver.ts';
import { availableAtOf, BatchRefusedError, withReleaseFields } from '../driver.ts';
import { QueueError } from '../registry.ts';
import { priorityOf } from '../runner.ts';

/** The tables `marmeon make:queue-table` creates (the app owns the migration; the queue types them itself). */
export const JOBS_TABLE = 'jobs';
export const FAILED_JOBS_TABLE = 'failed_jobs';
/** The columns the drivers read and write; readiness is red while a table lacks one. */
export const JOBS_COLUMNS = ['id', 'queue', 'payload', 'attempts', 'reserved_at', 'available_at', 'created_at'];
/** The column of the migration that adds priorities: not part of {@link JOBS_COLUMNS}, so a table without it stays ready and claims in the order of a table without priorities. */
export const PRIORITY_COLUMN = 'priority';
export const FAILED_JOBS_COLUMNS = ['uuid', 'connection', 'queue', 'job', 'payload', 'exception', 'failed_at'];
/** The tables of job batches, flows and stored job results (their own migration): no part of readiness — the queue works and stays ready without them. */
export const JOB_BATCHES_TABLE = 'job_batches';
export const JOB_BATCH_MEMBERS_TABLE = 'job_batch_members';
export const JOB_RESULTS_TABLE = 'job_results';
export const JOB_BATCHES_COLUMNS = [
  'id',
  'kind',
  'name',
  'total_jobs',
  'pending_jobs',
  'failed_jobs',
  'options',
  'created_at',
  'cancelled_at',
  'finished_at',
];
export const JOB_BATCH_MEMBERS_COLUMNS = ['batch_id', 'member', 'position', 'job', 'state', 'failed_job_id'];
export const JOB_RESULTS_COLUMNS = ['uuid', 'batch_id', 'job', 'result', 'created_at', 'expires_at'];
/** Every table the composition store writes, with the columns it needs: a store is offered only when all of them exist. */
export const COMPOSITION_TABLES: Readonly<Record<string, readonly string[]>> = {
  [JOB_BATCHES_TABLE]: JOB_BATCHES_COLUMNS,
  [JOB_BATCH_MEMBERS_TABLE]: JOB_BATCH_MEMBERS_COLUMNS,
  [JOB_RESULTS_TABLE]: JOB_RESULTS_COLUMNS,
};

/**
 * Whether every column of {@link COMPOSITION_TABLES} exists, asking `has` (a `tableHasColumn` of the connection) for one column at a time.
 * `keep` is false when one answer may not be remembered.
 */
export async function tablesFound(
  has: (table: string, column: string) => Promise<{ readonly found: boolean; readonly keep: boolean }>,
): Promise<{ readonly found: boolean; readonly keep: boolean }> {
  let keep = true;

  for (const [table, columns] of Object.entries(COMPOSITION_TABLES)) {
    for (const column of columns) {
      const answer = await has(table, column);

      keep &&= answer.keep;
      if (!answer.found) return { found: false, keep };
    }
  }

  return { found: true, keep };
}

/** The database drivers the queue's and the failed-job store's SQL is written for: every caller that hands them a connection checks against this list. */
export const DATABASE_QUEUE_DRIVERS = ['sqlite', 'pgsql', 'mysql'] as const;

/** What `QUEUE_DRIVER=database` says of a connection on a driver the queue has no SQL for. */
export const QUEUE_DATABASE_DRIVER = { what: 'QUEUE_DRIVER=database', instead: 'use QUEUE_DRIVER=redis or sync' };
/** What `QUEUE_FAILED_DRIVER=database` says of a connection on a driver the store has no SQL for. */
export const FAILED_DATABASE_DRIVER = {
  what: 'QUEUE_FAILED_DRIVER=database',
  instead: 'set QUEUE_FAILED_DRIVER=null',
};

/**
 * The drivers the SQL of the database queue is written for: the gate ({@link DATABASE_QUEUE_DRIVERS}). See `docs/database.md#mysql`.
 */
export type QueueSqlDriver = 'sqlite' | 'pgsql' | 'mysql';

/** A connection of @marmeon/database — or a transaction of one (`queue.using(trx)`). */
export interface DatabaseQueueConnection {
  readonly db: Connection<any>;
  readonly driver: QueueSqlDriver;
  /** Whether the current call chain runs inside a `transaction()` of this connection — `db` then writes into it. */
  readonly inTransaction?: () => boolean;
  /**
   * Runs `work` in a transaction of its own on this connection (`connections.transaction()`: `db` joins it) — for
   * steps that must happen together, like acknowledging a job and queuing the next of its chain. Without it, Kysely's
   * `db.transaction()` with its `trx`. `isolationLevel` is for the outermost transaction only (inside another one it would be a savepoint, which has none).
   */
  readonly transaction?: <R>(work: () => Promise<R>, options?: { readonly isolationLevel?: 'read committed' }) => Promise<R>;
  /**
   * The key of the physical connection of the transaction the current call chain runs in on this connection (`ambientConnectionKey` of
   * `@marmeon/database/internal`), or `undefined` outside one. The driver and the `database` failed-job store order their writes inside that transaction by it, together with those
   * through `using(trx)` on the same connection. It throws like `inTransaction` once that transaction has finished. Without it, writes that join a
   * transaction of the app run unordered.
   */
  readonly transactionKey?: () => object | undefined;
  /**
   * The isolation level the outermost transaction the statements on `db` run in was begun with, as Marmeon's driver sent it (`'read committed'`, `'repeatable read'`, …):
   * `undefined` when it was begun without one, outside a transaction, or for a transaction no Marmeon driver owns. A claim on MySQL inside a transaction needs
   * `'read committed'` ({@link requireReadCommitted}); a connection without this member is refused there. A rejection (the transaction has ended) is passed on.
   */
  readonly isolationLevel?: () => Promise<string | undefined> | string | undefined;
  /**
   * Whether the jobs table has an integer column `priority` (the migration `marmeon make:queue-table` writes adds it), read exactly from the
   * connection's schema metadata. Without it the connection counts as a table without the column: the driver claims in the order of a
   * table without priorities and refuses a priority. A rejection is passed on, never taken for `false`. The answer may be `{ found, keep }`:
   * with `keep: false` (a transaction of this process is changing the schema) the driver does not remember it.
   */
  readonly hasPriority?: (through?: Connection<any>) => Promise<boolean | { readonly found: boolean; readonly keep: boolean }>;
  /**
   * Whether the tables of job batches and results exist with every column of {@link COMPOSITION_TABLES} (see {@link tablesFound}), read exactly like
   * `hasPriority`. Without it, or when it does not answer `true`, the driver offers no batches and results.
   */
  readonly hasTables?: (through?: Connection<any>) => Promise<boolean | { readonly found: boolean; readonly keep: boolean }>;
  /**
   * MySQL: resolves once the shape of the queue's tables has been checked (see `requireMysqlTables`): `jobs`, and the tables of batches and results when `hasTables` says they exist. The driver `using(trx)` hands its child sets it to the outer driver's memoised
   * check, which then runs through the child's own `db` (the transaction) and is remembered on the outer driver: a second connection would need a second lease of the pool, and
   * with a pool of one a transaction that holds it never gets it. Reading the schema inside a transaction is harmless. A connection without it is checked through its own `db`. It
   * resolves to the name of the unique index on `id` of `jobs` that the check accepted, which the lock of a picked job hints.
   */
  readonly keysChecked?: () => Promise<string>;
  /**
   * MySQL: resolves once the shape of the tables of batches and results has been checked, whatever `keysChecked` skipped (it skips them when the answer to "do they exist" may not stay).
   * The driver `using(trx)` hands its child sets it to the outer driver's memoised check, so that a child asks nothing the outer driver has been told already.
   */
  readonly compositionChecked?: () => Promise<void>;
}

/** What a settlement is told while the tables of job batches and results are missing columns that this process knows of. */
export const COMPOSITION_TABLES_MISSING =
  "of job batches and results (job_batches, job_batch_members, job_results) are missing or lack columns that this process knows of: run marmeon make:queue-table (or marmeon publish @marmeon/queue, if your app publishes the queue's migrations) and marmeon migrate, then restart the processes that dispatch or work jobs.";

/** What a dispatch with a priority is told while the jobs table has no integer column for it that this process knows of. */
export const PRIORITY_COLUMN_MISSING =
  "has no integer column `priority` that this process knows of: run marmeon make:queue-table (or marmeon publish @marmeon/queue, if your app publishes the queue's migrations) and marmeon migrate (rename a column `priority` of your own first), then restart the processes that dispatch or work jobs.";

const BATCHES = { what: 'Job batches, flows and stored results of the database queue' };

/** The most values one statement binds. */
const PARAMETERS = { sqlite: 32_766, pgsql: 65_535, mysql: 65_535 } satisfies Record<QueueSqlDriver, number>;

type Sql = (typeof import('@marmeon/database'))['sql'];

/** The drivers whose claims and picks share the statements of {@link claimAnyStatement}; MySQL claims through {@link claimOnMysql}, with statements of its own. */
type SharedClaimDriver = Exclude<QueueSqlDriver, 'mysql'>;

/** What the driver and the failed-job store take from the database package, loaded on first use. */
interface Modules {
  readonly sql: Sql;
  readonly isUniqueViolation: (error: unknown) => boolean;
  readonly requireDriver: (typeof import('@marmeon/database/internal'))['requireDriver'];
  readonly requireMysqlTables: (typeof import('@marmeon/database/internal'))['requireMysqlTableKeys'];
  readonly retryDeadlock: (typeof import('@marmeon/database/internal'))['retryDeadlock'];
  readonly transactionIsolation: (typeof import('@marmeon/database/internal'))['transactionIsolation'];
  readonly transactionConnectionKey: (typeof import('@marmeon/database/internal'))['transactionConnectionKey'];
  readonly withinTransactionLevel: (typeof import('@marmeon/database/internal'))['withinTransactionLevel'];
}
type ModuleCache = { modules?: Promise<Modules> };
type Used = DatabaseQueueConnection & Modules & { readonly idIndex?: string };

function modulesOf(cache: ModuleCache): Promise<Modules> {
  // Imported here, not at the top: @marmeon/database is an optional peer of the queue.
  return (cache.modules ??= Promise.all([import('@marmeon/database'), import('@marmeon/database/internal')]).then(
    ([module, internal]) => ({
      sql: module.sql,
      isUniqueViolation: module.isUniqueViolation,
      requireDriver: internal.requireDriver,
      requireMysqlTables: internal.requireMysqlTableKeys,
      retryDeadlock: internal.retryDeadlock,
      transactionIsolation: internal.transactionIsolation,
      transactionConnectionKey: internal.transactionConnectionKey,
      withinTransactionLevel: internal.withinTransactionLevel,
    }),
  ));
}

async function use(connection: () => Promise<DatabaseQueueConnection>, cache: ModuleCache): Promise<Used> {
  const [resolved, modules] = await Promise.all([connection(), modulesOf(cache)]);

  return { ...resolved, ...modules };
}

/** `cast(value as bigint)`; MySQL has no `bigint` to cast to, its `signed` is the 64-bit integer. */
function asBigint(sql: Sql, driver: QueueSqlDriver, value: number | null) {
  return driver === 'mysql' ? sql`cast(${value} as signed)` : sql`cast(${value} as bigint)`;
}

/** `cast(value as integer)`; `signed` on MySQL. */
function asInteger(sql: Sql, driver: QueueSqlDriver, value: number | null) {
  return driver === 'mysql' ? sql`cast(${value} as signed)` : sql`cast(${value} as integer)`;
}

/** Whether statements on `connection` run inside a transaction this code does not own: the app's (`inTransaction`), or a transaction handle (`using(trx)`). */
function joinsTransaction(connection: DatabaseQueueConnection): boolean {
  return (connection.inTransaction?.() ?? false) || (connection.db as { isTransaction?: boolean }).isTransaction === true;
}

/** What a claim of the database queue on MySQL inside a transaction is told when that transaction was not begun at READ COMMITTED. See `docs/queues.md#mysql`. */
export const CLAIM_ISOLATION =
  "A claim of the database queue on MySQL inside a transaction needs a transaction that was begun at READ COMMITTED: open it with connections.transaction(…, { isolationLevel: 'read committed' }) or db.transaction().setIsolationLevel('read committed'), or claim outside a transaction. At another level (or when none was given, even if your server's default is READ COMMITTED) InnoDB keeps jobs the claim did not take locked until the transaction ends. See docs/queues.md#mysql.";

/**
 * Refuses, before any statement, a claim inside a transaction of the app (or `using(trx)`) whose transaction was not begun through Marmeon's driver at READ COMMITTED.
 * Whether it is inside a transaction is {@link joinsTransaction}, never the level being `undefined` (a transaction begun without a level has none and is refused). A rejection of the reader (the transaction has ended) passes through.
 * Exported for the tests.
 */
export async function requireReadCommitted(connection: DatabaseQueueConnection): Promise<void> {
  if (!joinsTransaction(connection)) return;
  const level = await connection.isolationLevel?.();

  if (level !== 'read committed') throw new QueueError(CLAIM_ISOLATION);
}

/**
 * Runs `work` on MySQL in a transaction of its own at READ COMMITTED: InnoDB then locks only the rows a locking read matched (at its default,
 * REPEATABLE READ, the scan of an index range sets gap locks that block every push into the range for as long as the claim is open), and
 * a read sees the latest committed data. A deadlock victim lost the whole transaction: it runs again (at most three times in all).
 * Inside a transaction of the app (or `using(trx)`) no transaction is opened — a retry would run on a transaction that is gone — and
 * the claim runs only when that transaction was begun at READ COMMITTED ({@link requireReadCommitted}).
 */
function ownTransaction<R>(connection: Used, work: (db: Connection<any>) => Promise<R>): Promise<R> {
  if (joinsTransaction(connection)) return work(connection.db);

  return connection.retryDeadlock(() =>
    connection.transaction
      ? connection.transaction(() => work(connection.db), { isolationLevel: 'read committed' })
      : connection.db.transaction().setIsolationLevel('read committed').execute(work),
  );
}

/**
 * MySQL: a queue name or a uuid that is no string is refused at the accepting side. MySQL compares a number with text numerically, so `size(0)` would count every
 * queue (`'mail' = 0` is true) and `reserve([0])` would claim the mail job. The other databases compare a number with text by type, so `size(0)` counts no queue there.
 */
function onlyStrings(driver: QueueSqlDriver, values: readonly unknown[], what: string): void {
  if (driver !== 'mysql') return;
  for (const value of values) {
    if (typeof value !== 'string')
      throw new QueueError(
        `${what} must be a string, not ${value === null ? 'null' : typeof value}: MySQL compares a number with text as a number, and would match other rows.`,
      );
  }
}

/** `retryDeadlock` of the database package for a single statement of MySQL that is no part of a transaction: inside one the statement is not repeated. */
function retryStatement<R>(connection: Used, run: () => Promise<R>): Promise<R> {
  return connection.driver === 'mysql' && !joinsTransaction(connection) ? connection.retryDeadlock(run) : run();
}

/**
 * The id of a reserved job as MySQL may be asked for it, or `undefined` when the claim cannot be this one's: MySQL compares a number with text numerically and rounds
 * `cast(1.5 as signed)`, so only the plain digits of a positive whole number name a row, and only a whole number from 1 is an attempt count (`cast(0.6 as signed)` is 1).
 */
function mysqlJobId(job: ReservedJob): number | undefined {
  const id = Number(job.id);

  if (!Number.isSafeInteger(job.attempts) || job.attempts < 1) return undefined;

  return Number.isSafeInteger(id) && id > 0 && String(id) === job.id ? id : undefined;
}

/** The index the fair claim needs (`make:queue-table`'s migration creates it). */
export const FAIR_CLAIM_INDEX = 'jobs_reserved_at_available_at_id_index';
/** The index of the first migration: a queue's jobs by when they became due. */
export const QUEUE_DUE_INDEX = 'jobs_queue_reserved_at_available_at_index';
/** The index of every claim once `jobs` has a priority: a queue's priorities, and under each the jobs by when they became due. */
export const PRIORITY_HEAD_INDEX = 'jobs_queue_reserved_at_priority_available_at_id_index';

/**
 * MySQL: `force index (name)` for a seek the optimizer would plan another way (a scan, or another index and a sort); nothing on the other databases. Every name passed here is
 * declared by {@link JOBS_TABLE_SHAPE}, which the shape check holds the table to before any statement runs, so MySQL never meets a name that is not there (errno 1176). The one
 * exception is the unique index on `id` that {@link lockPickedStatement} hints: the shape does not name it, so the name is the one the shape check accepted for it.
 */
function indexHint(sql: Sql, driver: QueueSqlDriver, index: string) {
  return driver === 'mysql' ? sql`force index (${sql.id(index)})` : sql``;
}

/** `for update skip locked` where the database has it: one entry per driver the queue runs on. */
function skipLocked(sql: Sql, driver: QueueSqlDriver) {
  return (
    { pgsql: sql`for update skip locked`, mysql: sql`for update skip locked`, sqlite: sql`` } satisfies Record<
      QueueSqlDriver,
      unknown
    >
  )[driver];
}

/**
 * The claim of `reserveAny` on a table without the column `priority`: one `UPDATE` whose row is the first of two subqueries — an expired
 * claim (a worker died), else the oldest due job — each `LIMIT 1` (`FOR UPDATE SKIP LOCKED` on Postgres), joined by `coalesce` (the second
 * runs only when the first found nothing). Not one `WHERE (reserved_at IS NULL AND available_at <= now) OR reserved_at <= expired`: an `OR`
 * over two ranges cannot walk one index in order, so both databases would read every due row and sort them. Both subqueries order
 * by all three columns of {@link FAIR_CLAIM_INDEX}: Postgres does not treat `reserved_at IS NULL` as an equality, so
 * `ORDER BY available_at, id` alone makes it sort again. Exported for the EXPLAIN test.
 */
export function claimAnyStatement(
  sql: Sql,
  driver: SharedClaimDriver,
  { now, expired, except }: { now: number; expired: number; except: readonly string[] },
) {
  const lock = skipLocked(sql, driver);
  const others = except.length === 0 ? sql`` : sql`and queue not in (${sql.join(except)})`;

  return sql<{ id: number | string; queue: string; payload: string; attempts: number | string }>`update jobs
      set reserved_at = cast(${now} as bigint), attempts = attempts + 1
      where id = coalesce(
        (select id from jobs where reserved_at <= cast(${expired} as bigint) ${others}
          order by reserved_at, available_at, id limit 1 ${lock}),
        (select id from jobs where reserved_at is null and available_at <= cast(${now} as bigint) ${others}
          order by reserved_at, available_at, id limit 1 ${lock})
      )
      returning id, queue, payload, attempts`;
}

/** How often a claim (on Postgres and on MySQL) picks again after the job it picked was taken, or locked, by another worker. Exported for the tests. */
export const PICK_ATTEMPTS = 4;

type Claimed = { id: number | string; queue: string; payload: string; attempts: number | string };

/**
 * The queues' heads for a table with the column `priority`, as common table expressions over a CTE `queues(name)` the caller defines.
 * Each queue that has a due job (its earliest unreserved job, a seek on the index of the first migration, is due) lists its priorities in order, from the lowest,
 * up to the first one that has a due job (`lanes`: one `priority > last … order by reserved_at, priority limit 1` seek each, never a scan of the queue's rows), and last a lane for
 * jobs whose priority is NULL (a column of the app's own may be nullable: they come after every number); the due job of that
 * lane with the lowest `(available_at, id)` is the queue's head (`heads`, `due`). The work is the queues times the distinct priorities
 * they hold up to the first due one, one seek each, whatever the number of jobs that are not due: {@link PRIORITY_HEAD_INDEX} serves every
 * seek. `excluded` are jobs a Postgres claim found taken or locked.
 */
function headsOf(
  sql: Sql,
  driver: SharedClaimDriver,
  { now, excluded, skipped }: { now: number; excluded: readonly number[]; skipped: ReturnType<Sql> },
) {
  // Postgres takes the index only when the order is the index's whole order (it does not see `reserved_at is null` as an equality); SQLite does so only without the equality column.
  // Postgres reads `priority = x` as a constant and would drop it from the order; as a range the priority stays part of the order, which only this index gives.
  const same =
    driver === 'pgsql' ? sql`priority >= lanes.priority and priority <= lanes.priority` : sql`priority = lanes.priority`;
  const order =
    driver === 'pgsql' ? sql`order by reserved_at, priority, available_at, id` : sql`order by reserved_at, available_at, id`;
  const out = excluded.length === 0 ? sql`` : sql`and id not in (${sql.join(excluded)})`;

  // The seeks below name no due time: the first job of a priority by due time is read, and it is due or no job of that priority is. Without
  // a bound on the due time no older index can answer a seek for one priority in order, so the planner has only this index to walk.
  return sql`lanes(name, nul, priority) as (
        select name, case when lowest is null then 1 else 0 end, lowest from (
          select name, (select priority from jobs where queue = queues.name and reserved_at is null and priority is not null order by reserved_at, priority limit 1) as lowest
            from queues
            where name is not null ${skipped}
              and (select available_at from jobs where queue = queues.name and reserved_at is null ${out} order by reserved_at, available_at limit 1) <= cast(${now} as bigint)
        )
        union all
        select name,
            case when (select priority from jobs where queue = lanes.name and reserved_at is null and priority > lanes.priority order by reserved_at, priority limit 1) is null then 1 else 0 end,
            (select priority from jobs where queue = lanes.name and reserved_at is null and priority > lanes.priority order by reserved_at, priority limit 1)
          from lanes
          where nul = 0
            and not coalesce((select available_at from jobs where queue = lanes.name and reserved_at is null and ${same} ${out} ${order} limit 1) <= cast(${now} as bigint), false)
      ),
      heads(name, nul, priority, id) as materialized (
        select name, 0, priority, (select id from jobs
            where queue = lanes.name and reserved_at is null and ${same} ${out}
            ${order} limit 1)
          from lanes where nul = 0
        union all
        select name, 1, null, (select id from jobs
            where queue = lanes.name and reserved_at is null and priority is null ${out}
            ${order} limit 1)
          from lanes where nul = 1
      ),
      due(name, nul, priority, id, available_at) as materialized (
        select name, nul, priority, id, available_at from (
          select name, nul, priority, id, (select available_at from jobs where jobs.id = heads.id) as available_at from heads where id is not null
        ) where available_at <= cast(${now} as bigint)
      )`;
}

/**
 * The id `reserveAny` picks from a table with the column `priority`, as a scalar: an expired claim first (the oldest claim, then the job
 * that became due first), else the head of every queue (but `except`) that became due first, by `(available_at, id)` — two aggregates, not a sort.
 * No step reads the jobs that are not due; see {@link headsOf}. `excluded` leaves out jobs a claim found taken or locked.
 */
function pickAny(
  sql: Sql,
  driver: SharedClaimDriver,
  { now, expired, except, excluded }: { now: number; expired: number; except: readonly string[]; excluded: readonly number[] },
) {
  const others = except.length === 0 ? sql`` : sql`and queue not in (${sql.join(except)})`;
  const skipped = except.length === 0 ? sql`` : sql`and name not in (${sql.join(except)})`;
  const out = excluded.length === 0 ? sql`` : sql`and id not in (${sql.join(excluded)})`;

  return sql`coalesce(
        (select id from jobs where reserved_at <= cast(${expired} as bigint) ${others} ${out} order by reserved_at, available_at, id limit 1),
        (with recursive queues(name) as (
            select min(queue) from jobs
            union all
            select (select min(queue) from jobs where queue > queues.name) from queues where name is not null
          ),
          ${headsOf(sql, driver, { now, excluded, skipped })}
          select min(id) from due where available_at = (select min(available_at) from due))
      )`;
}

/**
 * The id `reserve` picks from `queue` on a table with the column `priority`, as a scalar: the claimable job (due, or with an expired
 * claim, which competes with its own priority) with the lowest `(priority, available_at, id)`, a NULL priority after every number. The due
 * candidate is the head of {@link headsOf}; the expired one comes from aggregates over the queue's expired claims (a range of
 * {@link PRIORITY_HEAD_INDEX}, no sort: the work follows the number of claims that ran out); the lower of the two wins.
 */
function pickQueue(
  sql: Sql,
  driver: SharedClaimDriver,
  { queue, now, expired, excluded }: { queue: string; now: number; expired: number; excluded: readonly number[] },
) {
  const out = excluded.length === 0 ? sql`` : sql`and id not in (${sql.join(excluded)})`;
  const ran = sql`queue = ${queue} and reserved_at <= cast(${expired} as bigint) ${out}`;

  return sql`(with recursive queues(name) as (select cast(${queue} as text)),
        ${headsOf(sql, driver, { now, excluded, skipped: sql`` })},
        ep(priority) as (select min(priority) from jobs where ${ran}),
        ea(nul, priority, available_at) as (
          select 0, priority, (select min(available_at) from jobs where ${ran} and priority = ep.priority) from ep where priority is not null
          union all
          select 1, null, (select min(available_at) from jobs where ${ran} and priority is null) from ep where priority is null
        ),
        ex(nul, priority, available_at, id) as (
          select nul, priority, available_at,
              case when nul = 0 then (select min(id) from jobs where ${ran} and priority = ea.priority and available_at = ea.available_at)
                   else (select min(id) from jobs where ${ran} and priority is null and available_at = ea.available_at) end
            from ea where available_at is not null
        )
        select case
            when d.id is null then e.id
            when e.id is null then d.id
            when e.nul < d.nul then e.id
            when e.nul > d.nul then d.id
            when coalesce(e.priority, 0) < coalesce(d.priority, 0) then e.id
            when coalesce(e.priority, 0) > coalesce(d.priority, 0) then d.id
            when e.available_at < d.available_at or (e.available_at = d.available_at and e.id < d.id) then e.id
            else d.id
          end
          from (select 1 as one) o left join ex e on true left join due d on true)`;
}

/** What `reserveAny` picks on a table with the column `priority`: the id, or null. Exported for the EXPLAIN test. */
export function pickAnyStatement(
  sql: Sql,
  driver: SharedClaimDriver,
  args: { now: number; expired: number; except: readonly string[]; excluded?: readonly number[] },
) {
  return sql<{ id: number | string | null }>`select ${pickAny(sql, driver, { excluded: [], ...args })} as id`;
}

/** What `reserve` picks from one queue on a table with the column `priority`: the id, or null. Exported for the EXPLAIN test. */
export function pickQueueStatement(
  sql: Sql,
  driver: SharedClaimDriver,
  args: { queue: string; now: number; expired: number; excluded?: readonly number[] },
) {
  return sql<{ id: number | string | null }>`select ${pickQueue(sql, driver, { excluded: [], ...args })} as id`;
}

/**
 * The claim of one picked job on Postgres: the locking level repeats the whole condition of a claimable job, so a row another worker
 * claimed since the pick is dropped when it is locked, and a row that worker holds locked is skipped. Exported for the EXPLAIN test.
 */
export function claimByIdStatement(sql: Sql, { id, now, expired }: { id: number | string; now: number; expired: number }) {
  return sql<Claimed>`update jobs
      set reserved_at = cast(${now} as bigint), attempts = attempts + 1
      where id = (
        select id from jobs
        where id = cast(${id} as bigint) and ((reserved_at is null and available_at <= cast(${now} as bigint)) or reserved_at <= cast(${expired} as bigint))
        for update skip locked
      )
      returning id, queue, payload, attempts`;
}

/**
 * The claim a Postgres worker falls back on when its picks kept losing to other workers: it chooses and locks in one statement, one row,
 * through the index of the first migration — an expired claim first, then the job of `queue` (or of any queue, without one, but those in `except`)
 * that became due first (ties in any order: ordering by the id too would sort a group of jobs due at the same time). It ignores priorities: under such competition it takes what it can lock, so that a worker never finds nothing while
 * a claimable job that no one holds exists. Exported for the EXPLAIN test.
 */
export function claimFallbackStatement(
  sql: Sql,
  { queue, now, expired, except = [] }: { queue?: string; now: number; expired: number; except?: readonly string[] },
) {
  const where =
    queue === undefined ? (except.length === 0 ? sql`` : sql`and queue not in (${sql.join(except)})`) : sql`and queue = ${queue}`;
  const lock = skipLocked(sql, 'pgsql');

  return sql<Claimed>`update jobs
      set reserved_at = cast(${now} as bigint), attempts = attempts + 1
      where id = coalesce(
        (select id from jobs where reserved_at <= cast(${expired} as bigint) ${where}
          order by reserved_at, available_at limit 1 ${lock}),
        (select id from jobs where reserved_at is null and available_at <= cast(${now} as bigint) ${where}
          order by reserved_at, available_at limit 1 ${lock})
      )
      returning id, queue, payload, attempts`;
}

/**
 * Claims what `pick` chooses, on a table with the column `priority`. SQLite: one `UPDATE` under the write lock. Postgres: the pick takes no lock,
 * so overlapping workers do not lock every queue's head; the picked job is claimed with {@link claimByIdStatement}, and when another worker
 * got it first the pick runs again without it, at most {@link PICK_ATTEMPTS} times. Then {@link claimFallbackStatement} chooses and locks one
 * job itself, also when the pick found only jobs this claim excluded: the result is `undefined` only when no claimable job is free of other
 * workers' locks.
 */
async function claimPicked(
  db: Connection<any>,
  sql: Sql,
  driver: SharedClaimDriver,
  pick: (excluded: readonly number[]) => ReturnType<Sql>,
  { now, expired, queue, except }: { now: number; expired: number; queue?: string; except?: readonly string[] },
): Promise<Claimed | undefined> {
  if (driver === 'sqlite') {
    const { rows } =
      await sql<Claimed>`update jobs set reserved_at = cast(${now} as bigint), attempts = attempts + 1 where id = ${pick([])} returning id, queue, payload, attempts`.execute(
        db,
      );

    return rows[0];
  }

  const excluded: number[] = [];

  for (let attempt = 0; attempt < PICK_ATTEMPTS; attempt += 1) {
    const { rows } = await sql<{ id: number | string | null }>`select ${pick(excluded)} as id`.execute(db);
    const id = rows[0]?.id;

    if (id === null || id === undefined) {
      // Nothing is left but jobs this claim excluded: another worker may have let one go since (a claim that ended without taking it).
      if (excluded.length === 0) return undefined;
      break;
    }

    const claimed = await claimByIdStatement(sql, { id, now, expired }).execute(db);

    if (claimed.rows[0]) return claimed.rows[0];
    excluded.push(Number(id));
  }

  return (
    await claimFallbackStatement(sql, {
      ...(queue === undefined ? {} : { queue }),
      now,
      expired,
      ...(except === undefined ? {} : { except }),
    }).execute(db)
  ).rows[0];
}

/**
 * The locking reads of {@link claimLocking}, each `for update skip locked`: the expired claims first, then the due jobs. Exported for the EXPLAIN test.
 * For `reserve` they are the fallback after the picks: both walk {@link QUEUE_DUE_INDEX} in its order and filter only on its columns. A sort, or a filter outside the
 * index, would make `for update skip locked` lock rows the claim does not take, and other workers would skip free jobs.
 * Both reads of `reserveAny` name {@link FAIR_CLAIM_INDEX}: on a small table whose rows are all due MySQL would plan a scan and a sort, and the sort makes `for update skip locked`
 * lock every row it matched until the claim ends, so every other claim in that time finds nothing.
 * A locking read through an index also keeps locked the index entry of each row it skipped because another transaction holds it, until the claim ends. A write of such a row
 * waits for it, for example the claim of another worker that locked the row by id and has not written it yet. In a transaction of our own that takes milliseconds; inside a
 * transaction of the app it lasts until that transaction ends, at any isolation level.
 * With `except` these reads of `reserveAny` run only as the fallback after the picks: their `queue not in` filter lies outside the index, so they lock rows of the excluded queues they meet.
 */
export function claimSelectStatements(sql: Sql, { now, expired, queue, except = [] }: MysqlClaim) {
  const columns = sql`id, queue, payload, attempts, reserved_at`;

  if (queue !== undefined) {
    return [
      sql<
        Claimed & { reserved_at: number | string | null }
      >`select ${columns} from jobs ${indexHint(sql, 'mysql', QUEUE_DUE_INDEX)} where queue = ${queue} and reserved_at <= ${asBigint(sql, 'mysql', expired)}
      order by reserved_at, available_at limit 1 ${skipLocked(sql, 'mysql')}`,
      // Ordered by `available_at` alone, the read walks the index without a sort (as {@link queueDueStatement}); ties follow the index, which ends in the id.
      sql<
        Claimed & { reserved_at: number | string | null }
      >`select ${columns} from jobs ${indexHint(sql, 'mysql', QUEUE_DUE_INDEX)} where queue = ${queue} and reserved_at is null and available_at <= ${asBigint(sql, 'mysql', now)}
      order by available_at limit 1 ${skipLocked(sql, 'mysql')}`,
    ];
  }

  const others = except.length === 0 ? sql`` : sql`and queue not in (${sql.join(except)})`;

  return [
    sql<
      Claimed & { reserved_at: number | string | null }
    >`select ${columns} from jobs ${indexHint(sql, 'mysql', FAIR_CLAIM_INDEX)} where reserved_at <= ${asBigint(sql, 'mysql', expired)} ${others}
      order by reserved_at, available_at, id limit 1 ${skipLocked(sql, 'mysql')}`,
    // `reserved_at is null` is the same value for every row it matches: MySQL walks the index in order only when the order leaves that column out.
    sql<
      Claimed & { reserved_at: number | string | null }
    >`select ${columns} from jobs ${indexHint(sql, 'mysql', FAIR_CLAIM_INDEX)} where reserved_at is null and available_at <= ${asBigint(sql, 'mysql', now)} ${others}
      order by available_at, id limit 1 ${skipLocked(sql, 'mysql')}`,
  ];
}

/** How many times a claim on MySQL picks in all: a write that finds its row changed since the read picks again, never in an endless loop. */
const CLAIM_PICKS = 5;

type MysqlRow = Claimed & { reserved_at: number | string | null };
type MysqlClaim = {
  now: number;
  expired: number;
  queue?: string;
  except?: readonly string[];
  bounds?: PickBounds;
};

/**
 * A compare-and-swap on what the read saw. Row locks do not make it one by themselves: a table without them (another engine) locks nothing, and two claims in one
 * transaction of the app do not skip each other's locks, so both read the same job. The write matches only a row still in the state that was read (the same attempt count,
 * the same claim time or none); no matched row is a claim that was not made — the job is not answered. In a claim of this driver the write cannot miss: the row was just read
 * by a locking read on InnoDB (the shape check refuses other engines), which holds it, and what a claim of the same transaction wrote earlier fails that read's condition first.
 */
async function writeClaim(sql: Sql, db: Connection<any>, picked: MysqlRow, now: number): Promise<Claimed | undefined> {
  const seen =
    picked.reserved_at === null
      ? sql`reserved_at is null`
      : sql`reserved_at = ${asBigint(sql, 'mysql', Number(picked.reserved_at))}`;
  const written = await sql`update jobs set reserved_at = ${asBigint(sql, 'mysql', now)}, attempts = attempts + 1
    where id = ${asBigint(sql, 'mysql', Number(picked.id))} and attempts = ${asInteger(sql, 'mysql', Number(picked.attempts))} and ${seen}`.execute(
    db,
  );

  return written.numAffectedRows === 1n
    ? { id: picked.id, queue: picked.queue, payload: picked.payload, attempts: Number(picked.attempts) + 1 }
    : undefined;
}

/**
 * The locking re-check of a picked job on MySQL: the row, when it is still claimable and no other worker holds it. Exported for the EXPLAIN test.
 *
 * The id is a range of one (`id >= X and id <= X`), not an equality. An equality on the primary key is a const-table read, and InnoDB keeps the lock on a row it
 * read even when the rest of the WHERE rejects it, at every level; a range is read by the range scan, which lets go of a rejected row at `READ COMMITTED`. So a pick
 * that lost to a worker which already committed locks nothing there. `idIndex`, the unique index on `id` that the shape check accepted (`PRIMARY`, or the one unique index of a table without a primary key, which InnoDB then clusters on), is hinted to keep the optimizer from a secondary index, whose locking scan would
 * lock other rows.
 */
export function lockPickedStatement(
  sql: Sql,
  {
    id,
    now,
    expired,
    queue,
    except = [],
    idIndex,
  }: { id: number | string; now: number; expired: number; queue?: string; except?: readonly string[]; idIndex: string },
) {
  // The claim refuses what its caller excluded, whichever path picked the job.
  const where = sql`${queue === undefined ? sql`` : sql`and queue = ${queue}`} ${except.length === 0 ? sql`` : sql`and queue not in (${sql.join(except)})`}`;

  return sql<MysqlRow>`select id, queue, payload, attempts, reserved_at from jobs ${indexHint(sql, 'mysql', idIndex)}
    where id >= ${asBigint(sql, 'mysql', Number(id))} and id <= ${asBigint(sql, 'mysql', Number(id))} ${where}
      and ((reserved_at is null and available_at <= ${asBigint(sql, 'mysql', now)}) or reserved_at <= ${asBigint(sql, 'mysql', expired)})
    for update skip locked`;
}

/**
 * The pick of a named queue's job on MySQL without the column `priority`: the due or expired job with the lowest id, leaving out `excluded`. A plain read: MySQL may
 * walk PRIMARY or read a range of {@link QUEUE_DUE_INDEX} and sort it, and both are harmless because it takes no lock (a claim runs only at READ COMMITTED, see {@link requireReadCommitted}). A lock here would cover every row the read meets, or every row it sorted, so other workers would skip free
 * jobs.
 */
function queuePickStatement(
  sql: Sql,
  { queue, now, expired, excluded = [] }: { queue: string; now: number; expired: number; excluded?: readonly number[] },
) {
  const out = excluded.length === 0 ? sql`` : sql`and id not in (${sql.join(excluded)})`;

  return sql<{
    id: number | string;
  }>`select id from jobs where queue = ${queue} ${out}
    and ((reserved_at is null and available_at <= ${asBigint(sql, 'mysql', now)}) or reserved_at <= ${asBigint(sql, 'mysql', expired)})
    order by id limit 1`;
}

/**
 * The bound of the pick by seeks on MySQL ({@link pickBySeeks}): `priorities`, how many priorities of one queue are walked without finding a due job. Beyond it the due head of the queue is one ordered
 * range read of {@link PRIORITY_HEAD_INDEX} ({@link beyondHeadsStatement}), which reads the not-due jobs of the better priorities once; `reserveAny` reads the queues that are open at the bound together, in chunks. The driver's
 * `pickBounds` option lowers it for the tests; there is no setting for an app.
 */
export interface PickBounds {
  readonly priorities: number;
  /** How many open queues one level statement answers for; the default is {@link LEVEL_QUEUES}. */
  readonly levelQueues?: number;
}
export const PICK_BOUNDS: PickBounds = { priorities: 16 };

type Head = { priority: number | null; available_at: number | string; id: number | string };

/** The earliest `available_at` of the unreserved jobs of a queue: a seek of {@link QUEUE_DUE_INDEX}, which says whether the queue has a due job at all. Exported for the EXPLAIN test. */
export function queueDueStatement(sql: Sql, { queue }: { queue: string }) {
  return sql<{
    available_at: number | string;
  }>`select available_at from jobs ${indexHint(sql, 'mysql', QUEUE_DUE_INDEX)} where queue = ${queue} and reserved_at is null order by available_at limit 1`;
}

/** The lowest priority of a queue's unreserved jobs above `after` (above every number when there is none): a range of {@link PRIORITY_HEAD_INDEX} with a constant bound. Exported for the EXPLAIN test. */
export function nextPriorityStatement(sql: Sql, { queue, after }: { queue: string; after?: number }) {
  const above = after === undefined ? sql`` : sql`and priority > ${asInteger(sql, 'mysql', after)}`;

  return sql<{
    priority: number;
  }>`select priority from jobs ${indexHint(sql, 'mysql', PRIORITY_HEAD_INDEX)} where queue = ${queue} and reserved_at is null and priority is not null ${above} order by priority limit 1`;
}

/** The first job of one priority of a queue (`null`: the lane of NULL) by `(available_at, id)`, leaving out `excluded`. Exported for the EXPLAIN test. */
export function laneHeadStatement(
  sql: Sql,
  { queue, priority, excluded = [] }: { queue: string; priority: number | null; excluded?: readonly number[] },
) {
  const lane = priority === null ? sql`priority is null` : sql`priority = ${asInteger(sql, 'mysql', priority)}`;
  const out = excluded.length === 0 ? sql`` : sql`and id not in (${sql.join(excluded)})`;

  return sql<Head>`select id, available_at, priority from jobs ${indexHint(sql, 'mysql', PRIORITY_HEAD_INDEX)} where queue = ${queue} and reserved_at is null and ${lane} ${out} order by available_at, id limit 1`;
}

/**
 * The expired claim of `queue` with the lowest `(priority, available_at, id)` (a NULL priority last), as aggregates over the claims that ran out: a range of {@link PRIORITY_HEAD_INDEX} that no
 * `limit 1` can order by priority, so no sort. Exported for the EXPLAIN test.
 */
export function expiredCandidateStatement(
  sql: Sql,
  { queue, expired, excluded = [] }: { queue: string; expired: number; excluded?: readonly number[] },
) {
  const out = excluded.length === 0 ? sql`` : sql`and id not in (${sql.join(excluded)})`;
  const ran = sql`queue = ${queue} and reserved_at <= ${asBigint(sql, 'mysql', expired)} ${out}`;

  return sql<Head>`select b.priority as priority, b.available_at as available_at,
      (select min(id) from jobs where ${ran} and priority <=> b.priority and available_at = b.available_at) as id
    from (
      select a.priority as priority, (select min(available_at) from jobs where ${ran} and priority <=> a.priority) as available_at
        from (select min(priority) as priority from jobs where ${ran}) as a
    ) as b
    where b.available_at is not null`;
}

/** The expired claim `reserveAny` takes first: the oldest claim, then the job that became due first. In a claim's own transaction it takes no locks, so it carries no index hint (a claim runs only at READ COMMITTED, see {@link requireReadCommitted}). Exported for the tests. */
export function expiredAnyStatement(
  sql: Sql,
  { expired, except, excluded = [] }: { expired: number; except: readonly string[]; excluded?: readonly number[] },
) {
  const others = except.length === 0 ? sql`` : sql`and queue not in (${sql.join(except)})`;
  const out = excluded.length === 0 ? sql`` : sql`and id not in (${sql.join(excluded)})`;

  return sql<{
    id: number | string;
  }>`select id from jobs where reserved_at <= ${asBigint(sql, 'mysql', expired)} ${others} ${out} order by reserved_at, available_at, id limit 1`;
}

/**
 * The due job `reserveAny` takes when no claim has expired, picked with `queue not in (…)`: the job due first, then the lowest id, leaving out `excluded`. A plain read, like
 * {@link expiredAnyStatement}: the queue is no column of {@link FAIR_CLAIM_INDEX}, so a locking read would lock every row of an excluded queue it meets before the server
 * drops it, and a claim running at that moment would skip it. Its plan is free, so no EXPLAIN test pins it.
 */
function duePickAnyStatement(
  sql: Sql,
  { now, except, excluded = [] }: { now: number; except: readonly string[]; excluded?: readonly number[] },
) {
  const others = except.length === 0 ? sql`` : sql`and queue not in (${sql.join(except)})`;
  const out = excluded.length === 0 ? sql`` : sql`and id not in (${sql.join(excluded)})`;

  return sql<{
    id: number | string;
  }>`select id from jobs where reserved_at is null and available_at <= ${asBigint(sql, 'mysql', now)} ${others} ${out} order by available_at, id limit 1`;
}

/** Whether `a` comes before `b`: a number before NULL, then the lower priority, the job that became due first, the lower id. */
function comesBefore(a: Head, b: Head): boolean {
  const rank = (row: Head) =>
    [row.priority === null ? 1 : 0, row.priority ?? 0, Number(row.available_at), Number(row.id)] as const;
  const [left, right] = [rank(a), rank(b)];

  for (const [index, value] of left.entries()) if (value !== right[index]) return value < right[index]!;

  return false;
}

/**
 * The queues that have a due job, each with its lowest lane and that lane's first job, in one statement (the first step of {@link dueHeadBySeeks} for every queue at once): a queue's earliest
 * job says whether any is due, the lowest priority is a seek with no bound, and the lane's first job is a seek of one priority; each is a correlated seek ordered by the columns the outer value
 * fixes, so MySQL reads one entry for each and sorts nothing. A queue whose answer has no job (the lane is empty but for `excluded`) comes back with a NULL id. Exported for the EXPLAIN test.
 */
export function queueHeadsStatement(
  sql: Sql,
  { now, except, excluded = [] }: { now: number; except: readonly string[]; excluded?: readonly number[] },
) {
  const skipped = except.length === 0 ? sql`` : sql`a.queue not in (${sql.join(except)}) and`;
  const out = excluded.length === 0 ? sql`` : sql`and id not in (${sql.join(excluded)})`;
  const head = indexHint(sql, 'mysql', PRIORITY_HEAD_INDEX);

  return sql<{
    queue: string;
    priority: number | null;
    id: number | string | null;
    available_at: number | string | null;
  }>`select d.queue as queue, d.priority as priority, d.id as id, (select available_at from jobs where jobs.id = d.id) as available_at from (
      select c.queue as queue, c.priority as priority, case
          when c.priority is null then (select id from jobs ${head} where queue = c.queue and reserved_at is null and priority is null ${out} order by queue, available_at, id limit 1)
          else (select id from jobs ${head} where queue = c.queue and reserved_at is null and priority = c.priority ${out} order by queue, priority, available_at, id limit 1) end as id
        from (
          select a.queue as queue, (select priority from jobs ${head} where queue = a.queue and reserved_at is null and priority is not null order by queue, priority limit 1) as priority
            from (select queue from jobs ${indexHint(sql, 'mysql', QUEUE_DUE_INDEX)} group by queue) as a
            where ${skipped} (select available_at from jobs ${indexHint(sql, 'mysql', QUEUE_DUE_INDEX)} where queue = a.queue and reserved_at is null order by queue, available_at limit 1) <= ${asBigint(sql, 'mysql', now)}
        ) as c
    ) as d`;
}

/**
 * The next level of the walk of `reserveAny` for the queues still open: for each, the lowest priority above the one already seen, and that lane's first job, with the constants of the queue
 * and of the priority written into one `union all` branch each, so that every seek has a constant bound (a bound taken from another row makes MySQL read every earlier row of the queue). A
 * queue whose answer has no priority is at the lane of NULL, the last one. The text has one branch for each queue, so MySQL parses it again on every call: {@link LEVEL_QUEUES} queues at most go into one statement
 * (a JSON list read with `json_table` into a lateral seek would keep the text constant, but MySQL 8.4 then reads every earlier row of the queue).
 * Reads follow the number of queues, not the jobs. Exported for the EXPLAIN test.
 */
export function queueLevelStatement(
  sql: Sql,
  { open, excluded = [] }: { open: readonly { queue: string; after: number }[]; excluded?: readonly number[] },
) {
  const out = excluded.length === 0 ? sql`` : sql`and id not in (${sql.join(excluded)})`;
  const head = indexHint(sql, 'mysql', PRIORITY_HEAD_INDEX);
  const branches = open.map(
    ({
      queue,
      after,
    }) => sql`select x.queue as queue, x.priority as priority, x.id as id, (select available_at from jobs where jobs.id = x.id) as available_at from (
      select ${queue} as queue, n.priority as priority, case
          when n.priority is null then (select id from jobs ${head} where queue = ${queue} and reserved_at is null and priority is null ${out} order by available_at, id limit 1)
          else (select id from jobs ${head} where queue = ${queue} and reserved_at is null and priority = n.priority ${out} order by priority, available_at, id limit 1) end as id
        from (select (select priority from jobs ${head} where queue = ${queue} and reserved_at is null and priority is not null and priority > ${asInteger(sql, 'mysql', after)} order by priority limit 1) as priority) as n
    ) as x`,
  );

  return sql<{
    queue: string;
    priority: number | null;
    id: number | string | null;
    available_at: number | string | null;
  }>`${sql.join(branches, sql` union all `)}`;
}

/**
 * The queues one level statement answers for. The text of the statement has one branch for each, so MySQL parses and plans it again on every call, and the cost grows with the open queues; a bound
 * of 100 keeps one statement fast and its text under 1 MB even with queue names of 255 characters. A pick sends one statement for each hundred open queues and each level.
 */
export const LEVEL_QUEUES = 100;

/**
 * The due head of one queue, by seeks with constant bounds, one priority at a time (the walk of `lanes` on Postgres, without a recursive statement): the earliest job of the queue says whether any
 * is due; then each priority from the lowest gives its first job by `(available_at, id)`, until one is due, and the lane of NULL comes after the numbers. `undefined` is a queue without a due job;
 * `'beyond'` says the walk met more than `bounds.priorities` priorities without a due job. None of the reads takes a lock.
 */
async function dueHeadBySeeks(
  sql: Sql,
  db: Connection<any>,
  { queue, now, excluded, bounds }: { queue: string; now: number; excluded: readonly number[]; bounds: PickBounds },
): Promise<Head | undefined | 'beyond'> {
  const earliest = (await queueDueStatement(sql, { queue }).execute(db)).rows[0];

  if (earliest === undefined || Number(earliest.available_at) > now) return undefined;
  let priority: number | null | undefined;

  for (let walked = 0; ; walked += 1) {
    if (walked >= bounds.priorities) return 'beyond';
    const next = (
      await nextPriorityStatement(sql, {
        queue,
        ...(priority === undefined || priority === null ? {} : { after: priority }),
      }).execute(db)
    ).rows[0];

    priority = next === undefined ? null : Number(next.priority);
    const head = (await laneHeadStatement(sql, { queue, priority, excluded }).execute(db)).rows[0];

    if (head !== undefined && Number(head.available_at) <= now) return head;
    if (priority === null) return undefined;
  }
}

/**
 * The due head of each of `queues` beyond the bound of priorities, by one ordered range read for each (two branches, the numbers and then the lane of NULL, which MySQL would sort first): the first
 * due job of the queue in the order of {@link PRIORITY_HEAD_INDEX}, `(priority, available_at, id)`. The read walks the index from the best priority and stops at the first due job, so it reads the not-due jobs
 * of the better priorities once, not once for each priority it passes. All queues go into one statement of `union all` branches. Exported for the EXPLAIN test.
 */
export function beyondHeadsStatement(
  sql: Sql,
  { queues, now, excluded = [] }: { queues: readonly string[]; now: number; excluded?: readonly number[] },
) {
  const out = excluded.length === 0 ? sql`` : sql`and id not in (${sql.join(excluded)})`;
  const head = indexHint(sql, 'mysql', PRIORITY_HEAD_INDEX);
  const at = asBigint(sql, 'mysql', now);
  const branches = queues.flatMap((queue) => [
    sql`(select ${queue} as queue, 0 as nul, id, priority, available_at from jobs ${head} where queue = ${queue} and reserved_at is null and priority is not null and available_at <= ${at} ${out} order by priority, available_at, id limit 1)`,
    sql`(select ${queue} as queue, 1 as nul, id, priority, available_at from jobs ${head} where queue = ${queue} and reserved_at is null and priority is null and available_at <= ${at} ${out} order by available_at, id limit 1)`,
  ]);

  return sql<{
    queue: string;
    nul: number | string;
    id: number | string;
    priority: number | null;
    available_at: number | string;
  }>`${sql.join(branches, sql` union all `)}`;
}

/** The due head of each queue of `queues` that has one, by {@link beyondHeadsStatement} in chunks of the size of a level statement. */
async function beyondHeads(
  sql: Sql,
  db: Connection<any>,
  queues: readonly string[],
  { now, excluded, size }: { now: number; excluded: readonly number[]; size: number },
): Promise<Head[]> {
  const heads = new Map<string, { nul: number; head: Head }>();

  for (let at = 0; at < queues.length; at += size) {
    for (const row of (await beyondHeadsStatement(sql, { queues: queues.slice(at, at + size), now, excluded }).execute(db))
      .rows) {
      const found = heads.get(row.queue);

      // A number comes before the lane of NULL.
      if (found === undefined || Number(row.nul) < found.nul)
        heads.set(row.queue, {
          nul: Number(row.nul),
          head: { id: row.id, priority: row.priority, available_at: row.available_at },
        });
    }
  }

  return [...heads.values()].map(({ head }) => head);
}

/**
 * The id a claim on MySQL with the column `priority` picks, without a lock (a claim runs only at READ COMMITTED, see {@link requireReadCommitted}), by the rule of Postgres. `reserve` (a queue): the due head ({@link dueHeadBySeeks}) and the expired claim of the queue compete,
 * the lower `(priority, available_at, id)` wins; beyond the bound of priorities the due head is {@link beyondHeadsStatement}'s. `reserveAny`: the oldest expired claim, else the due head of each queue
 * (but `except`) that became due first. The queues are walked one priority at a time, all of them together: {@link queueHeadsStatement} answers for the lowest priority of every queue with a due job, then
 * {@link queueLevelStatement} for the next priority of the queues that are still open (one statement for each {@link LEVEL_QUEUES} of them, at each priority up to the bound). The queues still open at the bound get their due head from {@link beyondHeadsStatement}, which reads only their own not-due jobs, once.
 */
async function pickBySeeks(
  sql: Sql,
  db: Connection<any>,
  { now, expired, queue, except = [], excluded, bounds = PICK_BOUNDS }: MysqlClaim & { excluded: readonly number[] },
): Promise<number | string | null> {
  if (queue !== undefined) {
    const walked = await dueHeadBySeeks(sql, db, { queue, now, excluded, bounds });
    const due = walked === 'beyond' ? (await beyondHeads(sql, db, [queue], { now, excluded, size: 1 }))[0] : walked;
    const ran = (await expiredCandidateStatement(sql, { queue, expired, excluded }).execute(db)).rows[0];
    const best = due !== undefined && ran !== undefined ? (comesBefore(ran, due) ? ran : due) : (due ?? ran);

    return best?.id ?? null;
  }

  const lapsed = (await expiredAnyStatement(sql, { expired, except, excluded }).execute(db)).rows[0];

  if (lapsed) return lapsed.id;
  const winner: { head?: Head } = {};
  const take = (head: Head) => {
    const best = winner.head;

    if (
      best === undefined ||
      Number(head.available_at) < Number(best.available_at) ||
      (Number(head.available_at) === Number(best.available_at) && Number(head.id) < Number(best.id))
    )
      winner.head = head;
  };

  type Level = { queue: string; priority: number | null; id: number | string | null; available_at: number | string | null };
  // What a level answers for a queue: a due head (done), the lane of NULL without one (done: nothing due), or a numbered lane without a due job (open, from that priority on).
  const settle = (rows: readonly Level[], open: { queue: string; after: number }[]) => {
    for (const row of rows) {
      if (row.id !== null && row.available_at !== null && Number(row.available_at) <= now)
        take({ id: row.id, available_at: row.available_at, priority: row.priority });
      else if (row.priority !== null) open.push({ queue: row.queue, after: row.priority });
    }
  };
  let open: { queue: string; after: number }[] = [];

  settle((await queueHeadsStatement(sql, { now, except, excluded }).execute(db)).rows, open);
  for (let level = 1; open.length > 0 && level < bounds.priorities; level += 1) {
    const next: { queue: string; after: number }[] = [];
    const size = bounds.levelQueues ?? LEVEL_QUEUES;

    for (let at = 0; at < open.length; at += size)
      settle((await queueLevelStatement(sql, { open: open.slice(at, at + size), excluded }).execute(db)).rows, next);
    open = next;
  }

  // The queues still open went past the bound of priorities without a due job: one ordered read of the index each, which reads only their own backlog.
  for (const head of await beyondHeads(
    sql,
    db,
    open.map(({ queue: name }) => name),
    { now, excluded, size: bounds.levelQueues ?? LEVEL_QUEUES },
  ))
    take(head);

  return winner.head?.id ?? null;
}

/**
 * A claim on MySQL by pick, as {@link claimPicked} is on Postgres: `pick` chooses without a lock (a claim runs only at READ COMMITTED, see {@link requireReadCommitted}), the pick is locked by its id and written ({@link writeClaim}); a pick another
 * worker holds or took is left out of the next one, at most {@link PICK_ATTEMPTS} times. Then {@link claimLocking} takes what it can lock in the order of its locking reads,
 * not the pick's (with the column `priority`, whatever the priority), also when the picks found only jobs this claim left out, so that a claim finds nothing only when no
 * claimable job is free.
 */
async function claimPickedOnMysql(
  sql: Sql,
  db: Connection<any>,
  args: MysqlClaim & { idIndex: string },
  pick: (excluded: readonly number[]) => Promise<number | string | null>,
): Promise<Claimed | undefined> {
  const excluded: number[] = [];
  const { now, expired, queue } = args;

  for (let attempt = 0; attempt < PICK_ATTEMPTS; attempt += 1) {
    const id = await pick(excluded);

    if (id === null) {
      if (excluded.length === 0) return undefined;
      break;
    }

    const picked = (
      await lockPickedStatement(sql, {
        id,
        now,
        expired,
        idIndex: args.idIndex,
        ...(queue === undefined ? { except: args.except ?? [] } : { queue }),
      }).execute(db)
    ).rows[0];
    const claimed = picked ? await writeClaim(sql, db, picked, now) : undefined;

    if (claimed) return claimed;
    excluded.push(Number(id));
  }

  return claimLocking(sql, db, args);
}

/** A claim on MySQL with the column `priority`: {@link pickBySeeks} picks. */
async function claimByPriority(
  sql: Sql,
  db: Connection<any>,
  args: MysqlClaim & { idIndex: string },
): Promise<Claimed | undefined> {
  return claimPickedOnMysql(sql, db, args, (excluded) => pickBySeeks(sql, db, { ...args, excluded }));
}

/**
 * A claim on MySQL without the column `priority`: of a named queue by {@link queuePickStatement}, of `reserveAny` with `except` by {@link expiredAnyStatement} and then
 * {@link duePickAnyStatement} (the expired claims first, then the due job by `available_at` and id). `reserveAny` without `except` reads through {@link FAIR_CLAIM_INDEX}
 * with locking reads alone: they filter only on that index's columns and lock the row they take, and keep locked the index entries of the rows they skipped until the claim ends. The locking reads that follow lost picks ({@link claimLocking}) still
 * lock the rows of an excluded queue they meet. In a transaction of our own only until the read drops the row; inside a transaction of the app (always READ COMMITTED, see {@link requireReadCommitted})
 * they keep the index entries of the rows they skipped until the app's transaction ends.
 */
async function claimWithoutPriority(
  sql: Sql,
  db: Connection<any>,
  args: MysqlClaim & { idIndex: string },
): Promise<Claimed | undefined> {
  const { queue, now, expired } = args;

  const except = args.except ?? [];

  if (queue === undefined) {
    if (except.length === 0) return claimLocking(sql, db, args);

    return claimPickedOnMysql(sql, db, args, async (excluded) => {
      const lapsed = (await expiredAnyStatement(sql, { expired, except, excluded }).execute(db)).rows[0];

      return lapsed?.id ?? (await duePickAnyStatement(sql, { now, except, excluded }).execute(db)).rows[0]?.id ?? null;
    });
  }

  return claimPickedOnMysql(
    sql,
    db,
    args,
    async (excluded) => (await queuePickStatement(sql, { queue, now, expired, excluded }).execute(db)).rows[0]?.id ?? null,
  );
}

/** The locking reads a claim falls back on after its picks ({@link claimSelectStatements}), and the whole claim of `reserveAny` without the column `priority` and without `except`. */
async function claimLocking(sql: Sql, db: Connection<any>, args: MysqlClaim): Promise<Claimed | undefined> {
  for (let pick = 0; pick < CLAIM_PICKS; pick += 1) {
    let picked: MysqlRow | undefined;

    for (const select of claimSelectStatements(sql, args)) {
      picked = (await select.execute(db)).rows[0];
      if (picked) break;
    }

    if (!picked) return undefined;
    // No matched row is a claim that was not made: the next candidate is picked.
    const claimed = await writeClaim(sql, db, picked, args.now);

    if (claimed) return claimed;
  }

  return undefined;
}

/**
 * The claim of one job on MySQL: a read picks the job, and the write by its id follows in the same transaction, which {@link ownTransaction} opens at READ COMMITTED (inside a transaction of the app the claim runs only if that began at READ COMMITTED, {@link requireReadCommitted}). The row
 * the write takes was locked by a locking read (`for update skip locked`: a row another worker holds is not waited for, and not taken). MySQL
 * refuses `update … where id = (select … from jobs)` on the table it changes (errno 1093), and has no `returning`; the attempt count the write sets is the one
 * the locked row had plus one — a locking read is never served from a snapshot, so it is the latest committed value.
 * Without the column `priority`, `reserve` (a queue) takes the oldest claimable job by id, as the other databases do: a plain read picks it ({@link queuePickStatement}), and it is
 * locked by its id; after {@link PICK_ATTEMPTS} lost picks, the locking reads of {@link QUEUE_DUE_INDEX}
 * take what they can lock ({@link claimPickedOnMysql}). `reserveAny` takes an expired claim first, then the job due first: with `except` by plain picks locked by id like a queue ({@link duePickAnyStatement}; the fallback locking
 * reads lock the rows of an excluded queue they meet until they drop them, or in a transaction of the app, which a claim joins only at READ COMMITTED, they keep the index entries of the rows they skipped until that transaction ends), without it by locking reads through {@link FAIR_CLAIM_INDEX} in its order. With the column, every claim follows the priority rules of Postgres: {@link claimByPriority}.
 * A claim that deadlocks was rolled back whole and runs again (at most three times
 * when this code owns the transaction); a claim that found nothing answers `undefined`, and so does one whose write matched no row once the picks are used up — never a job it did not take.
 */
async function claimOnMysql(connection: Used, args: MysqlClaim & { priority: boolean }): Promise<Claimed | undefined> {
  const { sql, idIndex } = connection;

  // Only the shape check of `jobs` sets it, and every MySQL connection went through it ({@link DatabaseQueueDriver}); without it the lock by id has no index to name.
  if (idIndex === undefined) throw new Error('The shape check of jobs named no unique index on its id.');
  // `reserve` and `reserveAny` refused already, before their shape check; asked again here so the guard holds for every caller. It sends no statement.
  await requireReadCommitted(connection);

  const joined = joinsTransaction(connection);

  return ownTransaction(connection, async (db) => {
    // A transaction this code opened on a `db` that runs inside a transaction of the app (a driver built without `inTransaction`) is a savepoint, which has no level of its own:
    // the driver records none for it, and the claim would run at the level of the app's transaction. Fail closed; the refusal rolls the savepoint back.
    if (!joined && isTransaction(db) && (await connection.transactionIsolation(db)) !== 'read committed')
      throw new QueueError(CLAIM_ISOLATION);

    if (!args.priority) return claimWithoutPriority(sql, db, { ...args, idIndex });

    return claimByPriority(sql, db, { ...args, idIndex });
  });
}

const queueColumn = (
  name: string,
  type: string,
  extra: { text?: boolean; nullable?: boolean; default?: string; autoIncrement?: boolean } = {},
): MysqlColumnShape => ({
  name,
  type,
  nullable: extra.nullable === true,
  text: extra.text === true,
  ...(extra.default === undefined ? {} : { default: extra.default }),
  ...(extra.autoIncrement ? { autoIncrement: true } : {}),
});

/**
 * `jobs` as the migrations of `marmeon make:queue-table` create it on MySQL: the first migration, and with `added` what the priority migration adds, the column and its index
 * together. The queue refuses a table that differs, on first use (D6, see `requireMysqlTables`): its claims, counts and failed-job records rest on the exact shape. The tests of the stub
 * migrations on MySQL compare this with the database.
 */
export const JOBS_TABLE_SHAPE: MysqlTableShape = {
  table: JOBS_TABLE,
  columns: [
    queueColumn('id', 'bigint', { autoIncrement: true }),
    queueColumn('queue', 'varchar(255)', { text: true }),
    queueColumn('payload', 'longtext', { text: true }),
    queueColumn('attempts', 'int'),
    queueColumn('reserved_at', 'bigint', { nullable: true }),
    queueColumn('available_at', 'bigint'),
    queueColumn('created_at', 'bigint'),
  ],
  unique: ['id'],
  // The indexes that statements hint by name carry it (the third is in `added`): the shape check refuses another name before any statement runs ({@link indexHint}).
  indexes: [
    { columns: ['queue', 'reserved_at', 'available_at'], name: QUEUE_DUE_INDEX },
    { columns: ['reserved_at', 'available_at', 'id'], name: FAIR_CLAIM_INDEX },
  ],
  added: {
    columns: [queueColumn('priority', 'int', { default: '0' })],
    indexes: [{ columns: ['queue', 'reserved_at', 'priority', 'available_at', 'id'], name: PRIORITY_HEAD_INDEX }],
  },
};

/** `failed_jobs` as the first migration of `marmeon make:queue-table` creates it on MySQL; see {@link JOBS_TABLE_SHAPE}. */
export const FAILED_JOBS_TABLE_SHAPE: MysqlTableShape = {
  table: FAILED_JOBS_TABLE,
  columns: [
    queueColumn('uuid', 'varchar(64)', { text: true }),
    queueColumn('connection', 'varchar(255)', { text: true }),
    queueColumn('queue', 'varchar(255)', { text: true }),
    queueColumn('job', 'varchar(255)', { text: true }),
    queueColumn('payload', 'longtext', { text: true }),
    queueColumn('exception', 'longtext', { text: true }),
    queueColumn('failed_at', 'bigint'),
  ],
  unique: ['uuid'],
  indexes: [['failed_at']],
};

/**
 * The tables of job batches, flows and results as the batch migration of `marmeon make:queue-table` creates them on MySQL; see {@link JOBS_TABLE_SHAPE}. The member table has exactly one unique
 * index, `(batch_id, member)`, and the results table one on `uuid`: the upserts of the store (`on duplicate key update`) rest on there being no other key a row could collide on.
 */
export const COMPOSITION_TABLE_SHAPES: readonly MysqlTableShape[] = [
  {
    table: JOB_BATCHES_TABLE,
    columns: [
      queueColumn('id', 'varchar(36)', { text: true }),
      queueColumn('kind', 'varchar(8)', { text: true }),
      queueColumn('name', 'varchar(255)', { text: true, nullable: true }),
      queueColumn('total_jobs', 'int'),
      queueColumn('pending_jobs', 'int'),
      queueColumn('failed_jobs', 'int'),
      queueColumn('options', 'longtext', { text: true }),
      queueColumn('created_at', 'bigint'),
      queueColumn('cancelled_at', 'bigint', { nullable: true }),
      queueColumn('finished_at', 'bigint', { nullable: true }),
    ],
    unique: ['id'],
    indexes: [['finished_at', 'created_at']],
  },
  {
    table: JOB_BATCH_MEMBERS_TABLE,
    columns: [
      queueColumn('batch_id', 'varchar(36)', { text: true }),
      queueColumn('member', 'varchar(36)', { text: true }),
      queueColumn('position', 'int'),
      queueColumn('job', 'varchar(255)', { text: true }),
      queueColumn('state', 'varchar(8)', { text: true }),
      queueColumn('failed_job_id', 'varchar(36)', { text: true, nullable: true }),
    ],
    unique: ['batch_id', 'member'],
    indexes: [['state', 'batch_id']],
    // The migration declares no primary key: MySQL 8.4 with generated keys adds the invisible `my_row_id` to this table; MySQL 9 adds none for it (a unique key on NOT NULL columns). Both pass.
    generatedKey: true,
  },
  {
    table: JOB_RESULTS_TABLE,
    columns: [
      queueColumn('uuid', 'varchar(64)', { text: true }),
      queueColumn('batch_id', 'varchar(36)', { text: true, nullable: true }),
      queueColumn('job', 'varchar(255)', { text: true }),
      queueColumn('result', 'longtext', { text: true }),
      queueColumn('created_at', 'bigint'),
      queueColumn('expires_at', 'bigint'),
    ],
    unique: ['uuid'],
    indexes: [['batch_id'], ['expires_at']],
  },
];

/**
 * The last write of the `database` driver on each physical connection of a transaction of an app, keyed by `transactionConnectionKey` of
 * `@marmeon/database/internal` (`trx`, every handle derived from it and a savepoint transaction on it share one turn) or, for a write that joins
 * `connections.transaction()` without a handle, by `ambientConnectionKey` (the same key): the writes run one after the other, since a savepoint takes
 * back every statement sent on the connection while it is open, whatever handle sent it. A run sends SQL only. The queue driver and the `database` failed-job store order their
 * writes (a worker's claims are not part of it): a savepoint of the app's own `connections.transaction()` is not part of the turn.
 *
 * A write that starts in the call chain of a running write on the same connection (from a plugin of a handle, say), with or without `await`, belongs
 * to that write: {@link running} knows the writes in progress in the current context, so it runs at once, inside the savepoint of the write, and the
 * write waits for it (a {@link Hold} keeps it as a child) before it releases or rolls back its savepoint; `serially` waits again before the chain goes
 * on, as a precaution. A batch or flow is a child from the moment it is started, also while its connection is still being looked up. A child that
 * turns out to run on another connection, or on no transaction, is waited for until that is known. A refusal of
 * the write takes the child back with it, even when the child had resolved, unless the child starts after the savepoint is over (from the result
 * of its release or rollback). A child that itself waits for the promise of the write it belongs to would
 * wait for ever, as would one that the write waits for but that was started elsewhere (a timer that was already running): neither is recognised.
 * Children of one write run one after the other, each behind the one before it on the innermost write that is still going; through one handle in the
 * order they were started. A child that waits for a child the same write started after it waits for ever. A child that nobody awaits sends statements beside those of its write, which cannot be ordered: a refusal of its unit takes back what the write
 * sent meanwhile.
 */
const units = new WeakMap<object, Promise<unknown>>();

/**
 * A write in progress on a connection. `ended` is set when it is over, so that a context that outlives it (a timer) goes through the chain again;
 * `children` are the writes started in its call chain that it has not yet waited for.
 */
interface Hold {
  readonly key: object;
  readonly children: Set<Promise<unknown>>;
  /** The last child started in its call chain: the next one waits for it, so that children run one after the other too. */
  tail?: Promise<unknown>;
  ended: boolean;
}

/** The writes of {@link serially} in progress in the current asynchronous context. */
const running = new AsyncLocalStorage<readonly Hold[]>();

/** Waits for the children of `hold`, also for those that start while it waits; a child's own failure is its caller's to handle. */
async function settleChildren(hold: Hold): Promise<void> {
  while (hold.children.size > 0) {
    const pending = [...hold.children];

    await Promise.allSettled(pending);
    for (const child of pending) hold.children.delete(child);
  }
}

/** Whether `db` is a transaction: the one a driver writes through is ordered by its connection. */
function isTransaction(db: Connection<any>): db is Transaction<any> {
  return (db as { isTransaction?: boolean }).isTransaction === true;
}

/** Savepoint names are unique in the process. */
let savepoints = 0;

function serially<R>(key: object, run: (hold: Hold) => Promise<R>): Promise<R> {
  const holds = running.getStore() ?? [];
  const hold: Hold = { key, children: new Set(), ended: false };
  const inside = async (): Promise<R> => {
    try {
      const done = await run(hold);

      await settleChildren(hold);

      return done;
    } catch (error) {
      await settleChildren(hold);
      throw error;
    } finally {
      hold.ended = true;
    }
  };

  // Started by a write on this connection that is still going: it belongs to the innermost one, and runs inside it, after the child that came before it.
  const outer = holds.findLast((candidate) => candidate.key === key && !candidate.ended);

  if (outer !== undefined) {
    const child =
      outer.tail === undefined
        ? running.run([...holds, hold], inside)
        : outer.tail.then(() => running.run([...holds, hold], inside));

    outer.tail = child.catch(() => {});

    return child;
  }

  const result = (units.get(key) ?? Promise.resolve()).then(() => running.run([...holds, hold], inside));

  units.set(
    key,
    result.catch(() => {}),
  );

  return result;
}

/** A write's place among the children of a write in progress (see {@link linkHere}): `end` lets the parent stop waiting for it. */
interface Link {
  readonly parent: Hold;
  readonly end: () => void;
}

/**
 * Makes the write that starts here a child of every write in progress in the current context, before its first await, while the context is still
 * the caller's: a write whose connection takes a while to be known still belongs to the write it started in, and that write waits for it until
 * {@link endLinks}, or until {@link ordered} knows the connection is another one. Inside {@link asChildWrite}, the first write takes over the links
 * made when the dispatch started.
 */
function linkHere(): readonly Link[] {
  const dispatch = dispatching.getStore();

  if (dispatch !== undefined && !dispatch.taken) {
    dispatch.taken = true;

    return dispatch.links;
  }

  return freshLinks();
}

function freshLinks(): readonly Link[] {
  return (running.getStore() ?? [])
    .filter((hold) => !hold.ended)
    .map((parent) => {
      const { promise, resolve } = Promise.withResolvers<void>();

      parent.children.add(promise);

      return { parent, end: () => resolve() };
    });
}

/** The links of a dispatch in progress ({@link asChildWrite}) that no write has taken over yet. */
interface Dispatching {
  readonly links: readonly Link[];
  taken: boolean;
}

const dispatching = new AsyncLocalStorage<Dispatching>();

/**
 * @internal For the queue: the dispatch in progress ({@link asChildWrite}) writes into no transaction of the app (a `sync` job outside one, say), so
 * nothing of it can be taken back with the writes it was started in: they stop waiting for it, since it may need the connection they hold.
 */
export function leaveWrites(): void {
  const dispatch = dispatching.getStore();

  if (dispatch === undefined || dispatch.taken) return;
  dispatch.taken = true;
  endLinks(dispatch.links);
}

/**
 * @internal For the queue: runs `dispatch`, from its first step, as a child of the writes of this driver in progress in the current context (a
 * plugin of a unit starts it, say), so that the steps before its write (the checks of the payload, the lock of a unique job) do not let it miss a
 * unit that ends meanwhile: the unit waits for it, and its write runs inside the unit's savepoint. Its first write takes the links over; whatever
 * else happens, they end when `dispatch` settles. A dispatch that another one starts before its write (from a check of its payload) has links of its own,
 * so it cannot end those of the other one.
 */
export async function asChildWrite<R>(dispatch: () => Promise<R>): Promise<R> {
  const links = freshLinks();

  if (links.length === 0) return dispatch();
  try {
    return await dispatching.run({ links, taken: false }, dispatch);
  } finally {
    endLinks(links);
  }
}

/** Lets the parents of a write stop waiting for it: it is over, it failed before it started, or it runs on no transaction they hold. */
function endLinks(links: readonly Link[]): void {
  for (const link of links) link.end();
}

/**
 * Runs `run` in its turn on the physical connection that `find` names, the one of a transaction: whichever handle of it a write goes through (`trx`
 * or one derived from it), or none (a write that joins the transaction of the call chain), it waits for the write that runs on that connection, unless
 * it starts in the call chain of that write, with or without `await`: then it belongs to that write, runs at once inside it (inside the savepoint, if
 * that write is a unit), and the write waits for it before it ends (see {@link serially}). `find` answers `undefined` outside a transaction: `run`
 * then starts at once, with no hold. A refusal to find the connection rejects, and `run` does not start.
 * Calls through one finder take the same awaits, with no shortcut once the key is known, so they keep the order they started in. Calls through
 * different finders (`#turn` and `#within`, a handle and none) promise no order between them, only that they never overlap.
 */
function ordered<R>(find: () => Promise<object>, run: (hold: Hold) => Promise<R>, links?: readonly Link[]): Promise<R>;
function ordered<R>(
  find: () => Promise<object | undefined>,
  run: (hold: Hold | undefined) => Promise<R>,
  links?: readonly Link[],
): Promise<R>;
function ordered<R>(
  find: () => Promise<object | undefined>,
  run: (hold: Hold) => Promise<R>,
  links: readonly Link[] = linkHere(),
): Promise<R> {
  const result = (async () => {
    const key = await find();

    // A write on another connection is none of the parent's business: the parent waits for it no longer, now that the connection is known.
    for (const link of links) if (link.parent.key !== key) link.end();
    // Only the second overload's finder answers undefined, and its `run` takes undefined.
    if (key === undefined) return (run as (hold: Hold | undefined) => Promise<R>)(undefined);

    return serially(key, run);
  })();
  const end = () => endLinks(links);

  // Its failure is the caller's to handle: the parent only waits for it to be over.
  void result.then(end, end);

  return result;
}

/** What applying an event to a stored batch gives: see {@link applyBatchEvent}. */
interface Applied {
  readonly state: BatchState;
  readonly push: StoredPush[];
  readonly changed: boolean;
  readonly member?: MemberWrite;
}

/** How many batches one pruning transaction deletes. */
const PRUNE_CHUNK = 500;

/** The longest job name the tables keep: the columns `job` of `job_batch_members` and `job_results`. */
const MAX_JOB_NAME = 255;

interface ResultRow {
  uuid: string;
  batch_id: string | null;
  job: string;
  result: string;
  expires_at: number | string;
}

function resultOf(row: ResultRow): StoredResult {
  return {
    id: row.uuid,
    job: row.job,
    value: row.result,
    expiresAt: Number(row.expires_at),
    ...(row.batch_id === null ? {} : { batch: row.batch_id }),
  };
}

/** The state in a stored `options` text, or `undefined` when it is no JSON or no structure this release reads. */
function readStoredState(options: string): BatchState | undefined {
  try {
    return readBatchState(JSON.parse(options)).state;
  } catch {
    return undefined;
  }
}

/** The state of the stored batch `id`, or a `QueueError` that says why it is not read: a structure of another version is never read or written. */
function batchStateOf(id: string, options: string | object): BatchState {
  let json: unknown;

  try {
    json = typeof options === 'string' ? JSON.parse(options) : options;
  } catch {
    throw new QueueError(`The stored batch ${id} cannot be read: it is not JSON. Nothing was changed.`);
  }

  const read = readBatchState(json);

  if (read.state === undefined)
    throw new QueueError(`The stored batch ${id} cannot be read: ${read.reason}. Nothing was changed.`);
  if (read.state.id !== id)
    throw new QueueError(`The stored batch ${id} cannot be read: its structure belongs to another batch. Nothing was changed.`);

  return read.state;
}

interface PartRow {
  part: number;
  /** The text of `options`; the SQLite reader of `@marmeon/database` parses a column of a union that no table column leads, so it may arrive parsed. */
  options: string | object | null;
  member: string | null;
  job: string | null;
  state: string | null;
  failed_job_id: string | null;
  uuid: string | null;
  batch_id: string | null;
  result: string | null;
  expires_at: number | string | null;
}

// The two statements below read the batch and its rows in one statement, so they are one snapshot. The rows of the members come first in
// the union: the SQLite reader takes the declared type of a column from the first branch, and a column that has none is parsed when it looks
// like JSON, which would change a stored result.

/**
 * The members of the stored batch `id` in the order `create` gave them (part 1: all of them for a flow, only the failed ones for a batch)
 * and the batch itself (part 0). The flow branch reads no member of a plain batch: SQLite walks the tables in the order a `cross join` names
 * them, so the batch row decides before a member is read; Postgres may reorder a join, so there the kind comes from a subquery it answers
 * once, before it reads a member (MySQL likewise). The failed members of a batch are read through the index on `(state, batch_id)`: a batch may hold many
 * members that are done, and none of them is read. Exported for the EXPLAIN test.
 */
export function findStatement(sql: Sql, id: string, driver: QueueSqlDriver) {
  const flowMembers =
    driver === 'sqlite'
      ? sql`from job_batches k cross join job_batch_members m where k.id = ${id} and k.kind = 'flow' and m.batch_id = k.id`
      : sql`from job_batch_members m where m.batch_id = ${id} and (select k.kind from job_batches k where k.id = ${id}) = 'flow'`;

  return sql<PartRow>`select 1 as part, null as options, m.member, m.job, m.state, m.failed_job_id, null as uuid, null as batch_id, null as result, null as expires_at, m."position" as pos
      ${flowMembers}
    union all
    select 1, null, m.member, m.job, m.state, m.failed_job_id, null, null, null, null, m."position"
      from job_batch_members m
      where m.state = 'failed' and m.batch_id = ${id} and m.failed_job_id is not null and (select k.kind from job_batches k where k.id = ${id}) <> 'flow'
    union all
    select 0, b.options, null, null, null, null, null, null, null, null, 0 from job_batches b where b.id = ${id}
    order by part, pos, member`;
}

/** The batch `id` alone (its `options` record), not one of its member rows: what `state` reads. Exported for the EXPLAIN test. */
export function stateStatement(sql: Sql, id: string) {
  return sql<Pick<PartRow, 'options'>>`select b.options from job_batches b where b.id = ${id}`;
}

/** The results of the jobs that are members of the flow `id`, in the order of the members (part 1), and the batch itself (part 0). Exported for the EXPLAIN test. */
export function resultsStatement(sql: Sql, id: string) {
  return sql<PartRow>`select 1 as part, null as options, m.member, r.job, null as state, null as failed_job_id, r.uuid, r.batch_id, r.result, r.expires_at, m."position" as pos
      from job_results r join job_batch_members m on m.batch_id = r.batch_id and m.member = r.uuid
      join job_batches b on b.id = m.batch_id
      where r.batch_id = ${id} and b.kind = 'flow'
    union all
    select 0, b.options, null, null, null, null, null, null, null, null, 0 from job_batches b where b.id = ${id}
    order by part, pos, member`;
}

/** The result of the job `id` while it has not expired. Exported for the EXPLAIN test. */
export function resultStatement(sql: Sql, { id, now }: { id: string; now: number }, driver: QueueSqlDriver) {
  return sql<ResultRow>`select uuid, batch_id, job, result, expires_at from job_results where uuid = ${id} and expires_at > ${asBigint(sql, driver, now)}`;
}

/**
 * The ids of the batches a pruning kind names (the caller judges each one again under a lock, see `batchDueForPrune`): `finished` ones
 * that finished before `before`, `cancelled` ones that did not finish and were cancelled before it, `unfinished` ones that did not finish and
 * began before it, `flows` the finished flows created before it. Each reads through the index on `(finished_at, created_at)`. Exported for the EXPLAIN test.
 * The kinds together must stay a superset of what `batchDueForPrune` judges due for the cutoffs the prune passes: a batch they do not read is never pruned.
 */
export function pruneBatchesStatement(
  sql: Sql,
  kind: 'finished' | 'cancelled' | 'unfinished' | 'flows',
  before: number,
  driver: QueueSqlDriver,
) {
  const cutoff = asBigint(sql, driver, before);
  const where = {
    finished: sql`finished_at < ${cutoff}`,
    cancelled: sql`finished_at is null and cancelled_at is not null and cancelled_at < ${cutoff}`,
    unfinished: sql`finished_at is null and created_at < ${cutoff}`,
    // A flow goes with its parent, which ends after the flow was created: whether or not the flow finished.
    flows: sql`finished_at >= 0 and kind = 'flow' and created_at < ${cutoff}`,
  }[kind];

  return sql<{ id: string }>`select id from job_batches where ${where}`;
}

/**
 * Deletes the results that expired by `now`, except those of a job that is a member of a stored flow: its parent reads them. The members
 * are found through the unique key `(batch_id, member)`, the expired results through the index on `expires_at`. Exported for the EXPLAIN test.
 */
export function pruneResultsStatement(sql: Sql, now: number, driver: QueueSqlDriver) {
  return sql`delete from job_results where expires_at <= ${asBigint(sql, driver, now)} and not exists (
      select 1 from job_batch_members m join job_batches b on b.id = m.batch_id
      where m.batch_id = job_results.batch_id and m.member = job_results.uuid and b.kind = 'flow')`;
}

/**
 * Jobs in the app's database (`QUEUE_DRIVER=database`) — the table `jobs`.
 *
 * **The claim is atomic across any number of workers:** one statement `UPDATE jobs … WHERE id = (SELECT id … LIMIT 1)` — on Postgres with
 * `FOR UPDATE SKIP LOCKED` (a row another worker claims is skipped, never taken twice), on SQLite under the write
 * lock the statement takes before it reads (a `BEGIN` + `SELECT` + `UPDATE` would read before the lock). With the column `priority` that
 * holds on SQLite; on Postgres a claim picks a job without a lock and then claims that job with `FOR UPDATE SKIP LOCKED` ({@link claimPicked}),
 * and a claim that kept losing falls back on one statement that chooses and locks a single row. Either way a job goes to one worker. A
 * claim counts the attempt; `ack` and `release` act only while the claim is still this worker's (`attempts` unchanged), so
 * a worker whose claim expired cannot touch the job another worker holds now. A worker without `--queue` claims with
 * `reserveAny` ({@link claimAnyStatement}). A dispatch inside `connections.transaction()` on the same connection is part
 * of that transaction.
 *
 * **Priorities need the column `priority`** (the migration `marmeon make:queue-table` writes): {@link priorities} says whether the table
 * has it, found once per driver in the connection's schema metadata and then kept (not while a transaction or migration of this process changes the schema) — a process notices a migration that ran after its
 * start when it restarts. With the column every claim takes the lowest `(priority, …)` first, within a queue only: see {@link pickQueueStatement}
 * and {@link pickAnyStatement}. Without it every statement is the one of a table that never had priorities, and a priority is refused.
 *
 * **MySQL** claims in a transaction of its own at READ COMMITTED
 * ({@link claimOnMysql}; for a named queue, `reserveAny` with `except`, and every claim with the column `priority`: a plain read picks the job ({@link queuePickStatement}, with the column {@link pickBySeeks}), which is then locked by its id and written by a compare-and-set, and after {@link PICK_ATTEMPTS} lost picks the claim takes what it can lock) and answers an InnoDB deadlock per path: a claim, and a single `ack`/`fail`/`release`/`extend` outside a transaction of the app, run again (at most
 * three times in all, nothing of a victim applied); a `push`, a `pushMany` and the hand-off of an `ack` without a settlement (the delete and the inserts are one transaction) run once and throw — the
 * caller is told that nothing was queued, never answered with success; inside a transaction of the app nothing is repeated, since InnoDB took the whole transaction back.
 * A settlement of batches, flows and results, and every other write of their store, runs in a transaction of its own at READ COMMITTED outside a transaction of the app, and again after a deadlock (its reads are locking reads, so they see what the settlement before it committed).
 */
export class DatabaseQueueDriver implements QueueDriver {
  readonly #connection: () => Promise<DatabaseQueueConnection>;
  readonly #clock: Clock;
  readonly #retryAfterSeconds: number;
  readonly #pickBounds: PickBounds;
  readonly #cache: ModuleCache = {};
  #column: Promise<boolean> | undefined;
  #tables: Promise<boolean> | undefined;
  /** MySQL: the check of the shape of `jobs`, kept once it passed. */
  #shapeChecked: Promise<string> | undefined;
  /** MySQL: the check of the shape of the tables of batches and results, kept once it passed. */
  #compositionChecked: Promise<void> | undefined;
  /** The transaction of the app this driver writes through (`using(trx)`), if it is one. */
  #transaction: Transaction<any> | undefined;

  /**
   * `connection`: resolved on first use (the driver is built before the database package boots).
   * `retryAfterSeconds`: seconds after which a claimed job counts as abandoned (its worker died) and is claimed again.
   * `pickBounds`: the bound of the pick by seeks on MySQL ({@link PickBounds}); the tests lower it, an app has no setting for it.
   */
  constructor(
    connection: DatabaseQueueConnection | (() => Promise<DatabaseQueueConnection>),
    options: { retryAfterSeconds: number; clock?: Clock; pickBounds?: PickBounds },
  ) {
    this.#connection = typeof connection === 'function' ? connection : async () => connection;
    this.#clock = options.clock ?? new SystemClock();
    this.#retryAfterSeconds = options.retryAfterSeconds;
    this.#pickBounds = options.pickBounds ?? PICK_BOUNDS;
  }

  /** The same driver, writing through `db` — a transaction: its dispatches commit or roll back with it. It knows about the column and the tables from this driver. */
  using(db: Connection<any>): DatabaseQueueDriver {
    const outer = this.#connection;
    const driver = new DatabaseQueueDriver(
      async () => ({
        db,
        driver: (await outer()).driver,
        inTransaction: () => (db as { isTransaction?: boolean }).isTransaction === true,
        isolationLevel: async () => (await use(outer, this.#cache)).transactionIsolation(db as Transaction<any>),
        hasPriority: (through) => this.priorities(through ?? db),
        hasTables: (through) => this.#hasTables(through ?? db),
        keysChecked: async () => {
          const parent = await use(outer, this.#cache);

          // Asked for MySQL connections only.
          if (parent.driver !== 'mysql') throw new Error('Only a MySQL connection has a shape check of jobs.');

          return this.#checkMysql(db, parent.requireMysqlTables);
        },
        compositionChecked: async () => {
          const parent = await use(outer, this.#cache);

          if (parent.driver === 'mysql') await this.#requireCompositionShape(db, parent.requireMysqlTables);
        },
      }),
      {
        retryAfterSeconds: this.#retryAfterSeconds,
        clock: this.#clock,
        pickBounds: this.#pickBounds,
      },
    );

    if (isTransaction(db)) driver.#transaction = db;

    return driver;
  }

  /**
   * Whether the jobs table has the column `priority`: exactly what the connection's schema metadata says, asked once and kept (a failing
   * load is not kept, it throws like any other operation; an answer taken while a transaction or migration of this process changes the
   * schema is not kept either, and counts as no column). A connection that cannot tell counts as a table without it.
   */
  priorities(through?: Connection<any>): Promise<boolean> {
    if (this.#column) return this.#column;
    const asked = this.#connection()
      .then(async (connection) => {
        const answer = await connection.hasPriority?.(through);

        // An answer taken while a transaction of this process changes the schema cannot be kept: the change may roll back. It counts as
        // `false` for everyone who shares the question, a priority is refused until the first answer that can be kept, and the statements
        // of a table without the column run on either outcome.
        if (typeof answer === 'object' && !answer.keep) {
          if (this.#column === asked) this.#column = undefined;

          return false;
        }

        return typeof answer === 'object' ? answer.found : answer === true;
      })
      .catch((error: unknown) => {
        if (this.#column === asked) this.#column = undefined;
        throw error;
      });

    return (this.#column = asked);
  }

  /**
   * Whether the tables of job batches and results exist with every column the store writes: asked and remembered like {@link priorities}
   * (not while a transaction or migration of this process changes the schema). A connection that cannot tell counts as without them.
   */
  #hasTables(through?: Connection<any>): Promise<boolean> {
    if (this.#tables) return this.#tables;
    const asked = this.#connection()
      .then(async (connection) => {
        const answer = await connection.hasTables?.(through);

        if (typeof answer === 'object' && !answer.keep) {
          if (this.#tables === asked) this.#tables = undefined;

          return false;
        }

        return typeof answer === 'object' ? answer.found : answer === true;
      })
      .catch((error: unknown) => {
        if (this.#tables === asked) this.#tables = undefined;
        throw error;
      });

    return (this.#tables = asked);
  }

  /**
   * The store of batches and results, or `undefined` while a table or column it needs is missing. On MySQL the three tables are held to
   * {@link COMPOSITION_TABLE_SHAPES} at the first use of the driver, by every operation, so a table that differs is refused with D6 before any job is
   * pushed, claimed or run, not when the store is first asked for. While the answer to "do the tables exist" may not be kept (a transaction of this process is changing the schema)
   * it counts as no, the check at first use skips the tables and no store is offered; the answer is taken again afterwards, and a "yes" is followed by the check of the shapes
   * before the store is handed out.
   */
  async composition(): Promise<QueueComposition | undefined> {
    const connection = await this.#plain();

    return (await this.#tablesChecked(connection)) ? this.#store : undefined;
  }

  /**
   * Whether the tables exist, and on MySQL, when they do, the shape check of them (kept once it passed): the first question of an operation may have got an answer that may not stay and
   * skipped the check of the tables, so a later "yes" must not hand out the store, or write, before they were checked.
   */
  async #tablesChecked(connection: Used, through?: Connection<any>): Promise<boolean> {
    if (!(await this.#hasTables(through))) return false;
    if (connection.driver === 'mysql')
      await (
        connection.compositionChecked ??
        (() => this.#requireCompositionShape(through ?? connection.db, connection.requireMysqlTables))
      )();

    return true;
  }

  /**
   * The connection and the database package's helpers. On MySQL the shape of `jobs` has been checked, and, once the tables of batches and results exist, the shape of
   * those: asked first by every operation, so a drifted table stops every job on the connection, as a drifted `jobs` table does. A failing question whether the tables exist is passed on, never taken for "no tables".
   */
  async #plain(): Promise<Used> {
    const connection = await use(this.#connection, this.#cache);

    if (connection.driver !== 'mysql') return connection;

    return {
      ...connection,
      idIndex: await (connection.keysChecked ?? (() => this.#checkMysql(connection.db, connection.requireMysqlTables)))(),
    };
  }

  /** MySQL: the shape of `jobs`, and of the tables of batches and results when they exist; each check is kept once it passed. */
  async #checkMysql(db: Connection<any>, check: Modules['requireMysqlTables']): Promise<string> {
    const idIndex = await this.#requireShape(db, check);

    if (await this.#hasTables(db)) await this.#requireCompositionShape(db, check);

    return idIndex;
  }

  /** MySQL: the shape check of the tables of batches and results; kept once it passed, a refusal is checked again by the next call. */
  #requireCompositionShape(db: Connection<any>, check: Modules['requireMysqlTables']): Promise<void> {
    return (this.#compositionChecked ??= check(db, COMPOSITION_TABLE_SHAPES, {
      what: 'QUEUE_DRIVER=database',
      command: 'marmeon make:queue-table',
    })
      .then(() => undefined)
      .catch((error: unknown) => {
        this.#compositionChecked = undefined;
        throw error;
      }));
  }

  /** The connection, and whether `jobs` has the column — asked first by every operation that writes or claims. */
  async #use(): Promise<Used & { column: boolean }> {
    const connection = await this.#plain();

    return { ...connection, column: await this.priorities(connection.db) };
  }

  /** MySQL: the shape check of `jobs` (`requireMysqlTables`); kept once it passed, a refusal is checked again by the next call. */
  #requireShape(db: Connection<any>, check: Modules['requireMysqlTables']): Promise<string> {
    return (this.#shapeChecked ??= check(db, [JOBS_TABLE_SHAPE], {
      what: 'QUEUE_DRIVER=database',
      command: 'marmeon make:queue-table',
    })
      .then((keys) => {
        const idIndex = keys.get(JOBS_TABLE);

        // Fail closed: a check that names no index is no proof of the index the lock hints.
        if (idIndex === undefined) throw new Error(`The shape check of ${JOBS_TABLE} named no unique index on its id.`);

        return idIndex;
      })
      .catch((error: unknown) => {
        this.#shapeChecked = undefined;
        throw error;
      }));
  }

  /** A priority as the table takes it: a whole number from -1000 to 1000, and other than 0 only with the column. Throws a `QueueError` before any SQL. */
  #priority(priority: number | undefined, column: boolean): number {
    const checked = priorityOf(priority);

    if (checked !== 0 && !column) throw new QueueError(`The jobs table ${PRIORITY_COLUMN_MISSING}`);

    return checked;
  }

  /** MySQL: a claim inside a transaction not begun at READ COMMITTED is refused before the driver sends anything, the shape check included ({@link requireReadCommitted}). */
  async #refuseUnlessReadCommitted(): Promise<void> {
    const connection = await this.#connection();

    if (connection.driver === 'mysql') await requireReadCommitted(connection);
  }

  async joinsTransaction(): Promise<boolean> {
    return (await this.#connection()).inTransaction?.() ?? false;
  }

  push(queue: string, payload: string, delaySeconds: number, options: PushOptions = {}): Promise<string> {
    return this.#turn(async () => {
      const connection = await this.#use();

      onlyStrings(connection.driver, [queue], 'A queue name');
      const priority = this.#priority(options.priority, connection.column);

      // A push is not repeated after a deadlock: inside a transaction of the app InnoDB rolled all of it back, and outside one the caller is told and decides (the job was not queued).
      return this.#insert(connection, connection.db, {
        queue,
        payload,
        delaySeconds,
        ...(connection.column ? { priority } : {}),
      });
    });
  }

  /**
   * The jobs in multi-row inserts, as many rows each as the database's limit of bound parameters allows. Inside a transaction (the
   * app's, or `using(trx)`) the chunks are part of it; otherwise they run in one of their own — all jobs or none. One chunk is one
   * statement and needs none.
   */
  pushMany(entries: readonly QueuedPush[]): Promise<void> {
    return this.#turn(async () => {
      if (entries.length === 0) return;
      const connection = await this.#use();

      onlyStrings(
        connection.driver,
        entries.map(({ queue }) => queue),
        'A queue name',
      );
      const now = this.#clock.now();
      // Every delay and priority is checked before the first statement, so a refused entry leaves no part of the batch behind.
      const available = entries.map(({ delaySeconds }) => availableAtOf(now, delaySeconds));
      const priorities = entries.map(({ priority }) => this.#priority(priority, connection.column));
      const insert = (db: Connection<any>) => this.#insertRows(connection, db, entries, available, priorities, now);
      // Four bound values per row (five with the priority); the attempts and the claim are literals.
      const size = Math.floor(PARAMETERS[connection.driver] / (connection.column ? 5 : 4));

      if (connection.inTransaction?.() || entries.length <= size) return insert(connection.db);
      if (connection.transaction) return connection.transaction(() => insert(connection.db));

      return connection.db.transaction().execute(insert);
    });
  }

  /** The jobs in multi-row inserts, as many rows each as the bound parameters allow; the caller owns the transaction. */
  async #insertRows(
    connection: Used & { column: boolean },
    db: Connection<any>,
    entries: readonly QueuedPush[],
    available: readonly number[],
    priorities: readonly number[],
    now: number,
  ): Promise<void> {
    const { driver } = connection;
    const size = Math.floor(PARAMETERS[connection.driver] / (connection.column ? 5 : 4));

    for (let at = 0; at < entries.length; at += size) {
      const rows = entries
        .slice(at, at + size)
        .map(({ queue, payload }, index) =>
          connection.column
            ? connection.sql`(${queue}, ${payload}, ${asInteger(connection.sql, driver, priorities[at + index]!)}, 0, null, ${asBigint(connection.sql, driver, available[at + index]!)}, ${asBigint(connection.sql, driver, now)})`
            : connection.sql`(${queue}, ${payload}, 0, null, ${asBigint(connection.sql, driver, available[at + index]!)}, ${asBigint(connection.sql, driver, now)})`,
        );
      const columns = connection.column
        ? connection.sql`queue, payload, priority, attempts, reserved_at, available_at, created_at`
        : connection.sql`queue, payload, attempts, reserved_at, available_at, created_at`;

      await connection.sql`insert into jobs (${columns}) values ${connection.sql.join(rows)}`.execute(db);
    }
  }

  async #insert(
    connection: Used & { column: boolean },
    db: Connection<any>,
    { queue, payload, delaySeconds, priority }: QueuedPush,
  ): Promise<string> {
    const { sql, column, driver } = connection;
    const now = this.#clock.now();
    const availableAt = availableAtOf(now, delaySeconds);

    if (driver === 'mysql') {
      // No RETURNING: the id of the new row is the insert's own `insertId`.
      const result = column
        ? await sql`insert into jobs (queue, payload, priority, attempts, reserved_at, available_at, created_at)
          values (${queue}, ${payload}, ${asInteger(sql, driver, priority ?? 0)}, 0, null, ${asBigint(sql, driver, availableAt)}, ${asBigint(sql, driver, now)})`.execute(
            db,
          )
        : await sql`insert into jobs (queue, payload, attempts, reserved_at, available_at, created_at)
          values (${queue}, ${payload}, 0, null, ${asBigint(sql, driver, availableAt)}, ${asBigint(sql, driver, now)})`.execute(
            db,
          );

      // An invariant, not a case: an insert into `jobs` has an auto-increment id; never answer a push without the id of its job.
      if (result.insertId === undefined)
        throw new QueueError(
          'The database did not say which id the new job got. The job may be queued; nothing else was changed.',
        );

      return String(result.insertId);
    }

    if (column) {
      const { rows } = await sql<{
        id: number | string;
      }>`insert into jobs (queue, payload, priority, attempts, reserved_at, available_at, created_at)
        values (${queue}, ${payload}, cast(${priority ?? 0} as integer), 0, null, cast(${availableAt} as bigint), cast(${now} as bigint)) returning id`.execute(
        db,
      );

      return String(rows[0]!.id);
    }

    const { rows } = await sql<{
      id: number | string;
    }>`insert into jobs (queue, payload, attempts, reserved_at, available_at, created_at)
      values (${queue}, ${payload}, 0, null, cast(${availableAt} as bigint), cast(${now} as bigint)) returning id`.execute(db);

    return String(rows[0]!.id);
  }

  async reserve(queues: readonly string[]): Promise<ReservedJob | undefined> {
    await this.#refuseUnlessReadCommitted();
    const connection = await this.#use();
    const { db, sql, driver, column } = connection;

    onlyStrings(driver, queues, 'A queue name');
    for (const queue of queues) {
      const now = this.#clock.now();
      const expired = now - this.#retryAfterSeconds * 1000;

      if (driver === 'mysql') {
        const row = await claimOnMysql(connection, {
          now,
          expired,
          queue,
          priority: column,
          bounds: this.#pickBounds,
        });

        if (row)
          return { id: String(row.id), queue: row.queue, payload: row.payload, attempts: Number(row.attempts), reservedAt: now };
        continue;
      }

      const row = column
        ? await claimPicked(db, sql, driver, (excluded) => pickQueue(sql, driver, { queue, now, expired, excluded }), {
            now,
            expired,
            queue,
          })
        : (
            await sql<Claimed>`update jobs
          set reserved_at = cast(${now} as bigint), attempts = attempts + 1
          where id = (
            select id from jobs
            where queue = ${queue} and ((reserved_at is null and available_at <= cast(${now} as bigint)) or reserved_at <= cast(${expired} as bigint))
            order by id
            limit 1 ${skipLocked(sql, driver)}
          )
          returning id, queue, payload, attempts`.execute(db)
          ).rows[0];

      if (row)
        return { id: String(row.id), queue: row.queue, payload: row.payload, attempts: Number(row.attempts), reservedAt: now };
    }

    return undefined;
  }

  /**
   * The oldest due job of every queue (but `except`) — an idle round is one statement, whatever
   * the number of queues (on Postgres with the column a pick and a claim by id; on MySQL with the column the expired claim, the heads of all queues and one statement for each further priority up to the bound — see {@link pickBySeeks}), and a queue that appears later is taken at once. Expired claims (a worker died) come first, then
   * jobs by when they became due; with the column `priority` each queue offers its head, its lowest priority first, and the head that
   * became due first goes out (on Postgres a claim that lost its job to another worker picks again, see {@link claimPicked}).
   * See {@link claimAnyStatement} and {@link pickAnyStatement} for why the statements look the way they do.
   */
  async reserveAny(except: readonly string[] = []): Promise<ReservedJob | undefined> {
    await this.#refuseUnlessReadCommitted();
    const connection = await this.#use();
    const { db, sql, driver, column } = connection;

    onlyStrings(driver, except, 'A queue name');
    const now = this.#clock.now();
    const expired = now - this.#retryAfterSeconds * 1000;

    if (driver === 'mysql') {
      const row = await claimOnMysql(connection, {
        now,
        expired,
        except,
        priority: column,
        bounds: this.#pickBounds,
      });

      return row
        ? { id: String(row.id), queue: row.queue, payload: row.payload, attempts: Number(row.attempts), reservedAt: now }
        : undefined;
    }

    const row = column
      ? await claimPicked(db, sql, driver, (excluded) => pickAny(sql, driver, { now, expired, except, excluded }), {
          now,
          expired,
          except,
        })
      : (await claimAnyStatement(sql, driver, { now, expired, except }).execute(db)).rows[0];

    return row
      ? { id: String(row.id), queue: row.queue, payload: row.payload, attempts: Number(row.attempts), reservedAt: now }
      : undefined;
  }

  ack(job: ReservedJob, next: readonly QueuedPush[] = [], settlement?: Settlement): Promise<boolean> {
    if (settlement !== undefined) return this.#settle(job, next, settlement, 'parentSettled');

    return this.#turn(async () => {
      if (next.length === 0) return this.#delete(job);
      const connection = await this.#use();
      // Every delay and priority is checked before the delete: inside an app's transaction a refused insert would not undo it. A table this
      // process counts as one without the column takes the successor without its priority, instead of refusing it: another process, which
      // saw the column, accepted the dispatch, and the claim must still end.
      const checked = next.map(({ delaySeconds, priority }) => {
        availableAtOf(this.#clock.now(), delaySeconds);

        return priorityOf(priority);
      });
      // The acknowledgement and the next job of the chain in ONE transaction: a crash (or a failed insert) between the two
      // would otherwise lose the rest of the chain; this way the job stays claimed and runs again after retryAfterSeconds.
      const handOff = async (db: Connection<any>) => {
        if (!(await this.#delete(job, db))) return false;
        for (const [index, push] of next.entries()) await this.#insert(connection, db, { ...push, priority: checked[index]! });

        return true;
      };

      if (connection.inTransaction?.()) return handOff(connection.db);
      if (connection.transaction) return connection.transaction(() => handOff(connection.db));

      return connection.db.transaction().execute((trx) => handOff(trx));
    });
  }

  release(job: ReservedJob, delaySeconds: number, options: ReleaseOptions = {}): Promise<boolean> {
    return this.#turn(async () => {
      const connection = await this.#plain();
      const { db, sql, driver } = connection;
      const availableAt = availableAtOf(this.#clock.now(), delaySeconds);
      const attempts = options.refund ? job.attempts - 1 : job.attempts;

      if (driver === 'mysql') {
        const id = mysqlJobId(job);

        if (id === undefined) return false;
        // Matched rows count (CLIENT_FOUND_ROWS), and `attempts` is the claim's token: a claim that expired and was taken over matches nothing. One statement, repeated only when InnoDB made it a deadlock victim and nothing applied.
        const result = await retryStatement(connection, () =>
          sql`update jobs set reserved_at = null, available_at = ${asBigint(sql, driver, availableAt)},
      attempts = ${asInteger(sql, driver, attempts)}, payload = ${withReleaseFields(job.payload, options)}
      where id = ${asBigint(sql, driver, id)} and attempts = ${asInteger(sql, driver, job.attempts)} and reserved_at is not null`.execute(
            db,
          ),
        );

        return result.numAffectedRows === 1n;
      }

      const result = await sql`update jobs set reserved_at = null, available_at = cast(${availableAt} as bigint),
      attempts = cast(${attempts} as integer), payload = ${withReleaseFields(job.payload, options)}
      where id = cast(${Number(job.id)} as bigint) and attempts = cast(${job.attempts} as integer) and reserved_at is not null`.execute(
        db,
      );

      return result.numAffectedRows === 1n;
    });
  }

  fail(job: ReservedJob, settlement?: Settlement): Promise<boolean> {
    if (settlement !== undefined) return this.#settle(job, [], settlement, 'parentFailed');

    return this.#turn(() => this.#delete(job));
  }

  /** The key of the connection of `handle`, a transaction: the finder of a write through `using(trx)`. */
  #handleKey(handle: Transaction<any>): () => Promise<object> {
    return async () => {
      const { transactionConnectionKey } = await modulesOf(this.#cache);

      return await transactionConnectionKey(handle);
    };
  }

  /** The key of the connection of the transaction the call chain runs in, `undefined` outside one: the finder of a write that joins it. */
  #ambientKey(connection?: DatabaseQueueConnection): () => Promise<object | undefined> {
    return async () => (connection ?? (await this.#connection())).transactionKey?.();
  }

  /**
   * Runs a write in its turn on the connection of the transaction it writes in: the one of `using(trx)` (with `trx` or a handle derived from it), or, for
   * a driver that was not made by `using()`, the one of the `connections.transaction()` of the call chain. A unit that runs in a savepoint (see
   * {@link #within}) would take back a write that lands inside it, so the writes and units on one connection run one after the other. Outside a
   * transaction, and for `reserve`, `run` starts at once.
   */
  #turn<R>(run: () => Promise<R>): Promise<R> {
    return ordered(this.#transaction === undefined ? this.#ambientKey() : this.#handleKey(this.#transaction), () => run());
  }

  /**
   * Runs `work` in a transaction of its own, or, inside the transaction of the app, in a savepoint of it: a statement the database refuses
   * (a trigger, a constraint) or a `QueueError` after the first write takes back that work only, and the app's transaction stays usable.
   * Inside a transaction of the app, the units and writes on its connection run one after the other, whether they go through `using(trx)` (with `trx` or a
   * handle derived from it) or join the transaction of the call chain. Through `using(trx)`, a statement the app sends on that transaction while a unit runs is
   * inside its savepoint, so a refusal of the unit takes it back too; a unit without `using()` is a nested transaction() of the connection, and a statement of the
   * app that queues beside it, outside it, is refused. A connection that is no transaction gets one of its own.
   * What a plugin starts in the call chain of the unit while the savepoint is open, on this connection, ends inside the savepoint, or is taken
   * back with it. Statements the unit sends while a child that nobody awaited is still sending are not ordered with it: a refusal of the child's unit
   * takes them back.
   * Through `using(trx)` the savepoint is the database connection's own level (`marmeon_savepoint_<n>`, set and ended by the driver, not seen by plugins).
   * A commit of the transaction around it (or of a nested level) while the unit runs sends nothing, rolls the transaction back and throws D24, and the unit
   * keeps nothing; a rollback ends silently, and what the unit sends afterwards is refused. If the transaction ended before the savepoint was set, the unit is
   * refused and writes nothing. A transaction opened beside the unit, or a unit started beside a nested transaction() it is not inside, is refused too.
   * A transaction of no Marmeon driver gets a savepoint of the queue's own, which Marmeon cannot guard.
   * `links` are those a caller made before its first await ({@link linkHere}); the caller ends them, and a path that takes no turn ends them before it writes.
   * Without them, the unit links itself when it asks for its turn.
   */
  async #within<R>(
    connection: DatabaseQueueConnection,
    work: (db: Connection<any>) => Promise<R>,
    links?: readonly Link[],
  ): Promise<R> {
    // Every write of batches, flows and results goes through here.
    const used = await use(async () => connection, this.#cache);

    used.requireDriver(connection.driver, DATABASE_QUEUE_DRIVERS, BATCHES);
    // MySQL, outside a transaction of the app: the transaction is this code's own, at READ COMMITTED (no gap locks between the batches that settle at once), and a deadlock victim runs again whole.
    if (connection.driver === 'mysql' && !joinsTransaction(connection)) {
      // No parent waits for a transaction of this code's own: it may need a connection the parent holds.
      endLinks(links ?? []);

      return ownTransaction(used, work);
    }

    // `connections.transaction()` inside another transaction of its connection is a savepoint, and the unit waits for the others on that connection.
    if (connection.transaction) {
      const transaction = connection.transaction;

      return ordered(
        this.#ambientKey(connection),
        (hold) =>
          transaction(async () => {
            if (hold === undefined) return work(connection.db);

            try {
              const done = await work(connection.db);

              // What a plugin started in the call chain without waiting for it ends inside this savepoint, or is taken back with it.
              await settleChildren(hold);

              return done;
            } catch (error) {
              await settleChildren(hold);
              throw error;
            }
          }),
        links,
      );
    }

    const { db: handle } = connection;

    if (!connection.inTransaction?.() || !isTransaction(handle)) {
      endLinks(links ?? []);

      return handle.transaction().execute((trx) => work(trx));
    }

    const { sql, db, withinTransactionLevel } = await use(async () => connection, this.#cache);

    return ordered(
      this.#handleKey(handle),
      async (hold) => {
        const inside = async (): Promise<R> => {
          try {
            const done = await work(db);

            // What a plugin started in the call chain without waiting for it ends inside this level, or is taken back with it.
            await settleChildren(hold);

            return done;
          } catch (error) {
            await settleChildren(hold);
            throw error;
          }
        };
        // A transaction of no Marmeon driver: Marmeon cannot see or refuse its commit, so the unit gets a savepoint of the queue's own.
        const raw = async (): Promise<R> => {
          const name = sql.id(`queue_savepoint_${(savepoints += 1)}`);

          await sql`savepoint ${name}`.execute(db);
          try {
            const done = await inside();

            await sql`release savepoint ${name}`.execute(db);

            return done;
          } catch (error) {
            // The outer transaction goes on, so the work is taken back; a failure of the rollback itself leaves the original error the one that is thrown.
            await sql`rollback to savepoint ${name}`.execute(db).catch(() => {});
            throw error;
          }
        };

        return withinTransactionLevel(handle, inside, raw);
      },
      links,
    );
  }

  /**
   * Ends the claim of `job` and settles it in the same transaction: the claim-guarded delete first (a lost claim writes nothing, and on
   * SQLite the delete takes the write lock before anything is read), then the batch row, its member row and the result, and the successors
   * and continuations that became due. Everything that can refuse (an invalid settlement, a stored batch or member state this release
   * cannot read, or a missing table of batches) throws a `BatchRefusedError` (an invalid settlement a `QueueError`), which rolls the delete back; inside a transaction of the app the work runs in a savepoint.
   */
  async #settle(
    job: ReservedJob,
    next: readonly QueuedPush[],
    settlement: Settlement,
    parentEvent: 'parentSettled' | 'parentFailed',
  ): Promise<boolean> {
    const problem = settlementProblem(settlement);

    if (problem !== undefined) throw new QueueError(`${problem} The job stays claimed.`);
    const connection = await this.#use();

    connection.requireDriver(connection.driver, DATABASE_QUEUE_DRIVERS, BATCHES);
    if (!(await this.#tablesChecked(connection, connection.db)))
      throw new BatchRefusedError(`The tables ${COMPOSITION_TABLES_MISSING} The job stays claimed.`);
    const now = this.#clock.now();
    const checked = next.map(({ delaySeconds, priority }) => {
      availableAtOf(now, delaySeconds);

      return priorityOf(priority);
    });
    const { batch, result, parentOf } = settlement;

    if (result !== undefined && result.job.length > MAX_JOB_NAME)
      throw new QueueError(`The job name of a result is at most ${MAX_JOB_NAME} characters. The job stays claimed.`);
    const work = async (db: Connection<any>): Promise<boolean> => {
      if (!(await this.#delete(job, db))) return false;
      for (const [index, push] of next.entries()) await this.#insert(connection, db, { ...push, priority: checked[index]! });
      // The batch rows are taken in the order of their ids, as a prune takes them: the parent of a nested flow settles its outer flow and ends its inner one.
      const events = [
        ...(batch === undefined ? [] : [{ id: batch.id, event: settlementEvent(batch), own: true }]),
        ...(parentOf === undefined ? [] : [{ id: parentOf, event: { type: parentEvent } as BatchEvent, own: false }]),
      ].sort((a, b) => (a.id < b.id ? -1 : 1));
      let applied: Applied | undefined;

      for (const { id, event, own } of events) {
        const result = await this.#apply(connection, db, id, event, now, { takeLock: false }).catch((error: unknown) =>
          Promise.reject(refusalOf(error)),
        );

        if (result !== undefined) await this.#write(connection, db, result, now);
        if (own) applied = result;
      }

      if (result !== undefined) {
        const owner = result.batch ?? (applied?.state.kind === 'flow' ? batch?.id : undefined);
        const { sql, driver } = connection;
        const values = sql`(${result.id}, ${owner ?? null}, ${result.job}, ${result.value}, ${asBigint(sql, driver, now)}, ${asBigint(sql, driver, result.expiresAt)})`;

        // The upsert is the whole write: its affected rows decide nothing (on MySQL a no-op update counts as a write), and the uuid is the table's only unique key ({@link COMPOSITION_TABLE_SHAPES}).
        if (driver === 'mysql') {
          await sql`insert into job_results (uuid, batch_id, job, result, created_at, expires_at) values ${values} as new
            on duplicate key update batch_id = new.batch_id, job = new.job, result = new.result, created_at = new.created_at, expires_at = new.expires_at`.execute(
            db,
          );
        } else {
          await sql`insert into job_results (uuid, batch_id, job, result, created_at, expires_at)
            values ${values}
            on conflict (uuid) do update set batch_id = excluded.batch_id, job = excluded.job, result = excluded.result,
              created_at = excluded.created_at, expires_at = excluded.expires_at`.execute(db);
        }
      }

      return true;
    };

    return this.#within(connection, work);
  }

  /** The claim holds from now on: `reserved_at` is what an expired claim is measured from. Only for this claim's token (`attempts`). */
  extend(job: ReservedJob): Promise<boolean> {
    return this.#turn(async () => {
      const connection = await this.#plain();
      const { db, sql, driver } = connection;

      if (driver === 'mysql') {
        const id = mysqlJobId(job);

        if (id === undefined) return false;
        // Matched rows count, so a heartbeat in the very millisecond of the claim (the same `reserved_at`) still answers true; a claim taken over has another `attempts` and matches nothing.
        const result = await retryStatement(connection, () =>
          sql`update jobs set reserved_at = ${asBigint(sql, driver, this.#clock.now())}
      where id = ${asBigint(sql, driver, id)} and attempts = ${asInteger(sql, driver, job.attempts)} and reserved_at is not null`.execute(
            db,
          ),
        );

        return result.numAffectedRows === 1n;
      }

      const result = await sql`update jobs set reserved_at = cast(${this.#clock.now()} as bigint)
      where id = cast(${Number(job.id)} as bigint) and attempts = cast(${job.attempts} as integer) and reserved_at is not null`.execute(
        db,
      );

      return result.numAffectedRows === 1n;
    });
  }

  async size(queue: string): Promise<number> {
    const { db, sql, driver } = await this.#plain();

    onlyStrings(driver, [queue], 'A queue name');
    const { rows } = await sql<{ count: number | string }>`select count(*) as count from jobs where queue = ${queue}`.execute(db);

    return Number(rows[0]?.count ?? 0);
  }

  clear(queue: string): Promise<number> {
    return this.#turn(async () => {
      const { db, sql, driver } = await this.#plain();

      onlyStrings(driver, [queue], 'A queue name');
      // Never a claimed row, also not an expired claim: judging expiry here would use this process's clock and retryAfterSeconds, and could
      // delete a job a worker still runs for good.
      const result = await sql`delete from jobs where queue = ${queue} and reserved_at is null`.execute(db);

      return Number(result.numAffectedRows ?? 0n);
    });
  }

  async counts(queue: string): Promise<QueueCounts> {
    const { db, sql, driver } = await this.#plain();

    onlyStrings(driver, [queue], 'A queue name');
    const now = this.#clock.now();
    // DELAYED is a reserved word on MySQL: the alias is quoted there (and nowhere else, so the statements of the other databases stay as they were).
    const delayed = driver === 'mysql' ? sql`"delayed"` : sql`delayed`;
    const { rows } = await sql<{
      ready: number | string | null;
      delayed: number | string | null;
      reserved: number | string | null;
    }>`select
        sum(case when reserved_at is null and available_at <= ${asBigint(sql, driver, now)} then 1 else 0 end) as ready,
        sum(case when reserved_at is null and available_at > ${asBigint(sql, driver, now)} then 1 else 0 end) as ${delayed},
        sum(case when reserved_at is not null then 1 else 0 end) as reserved
      from jobs where queue = ${queue}`.execute(db);
    const row = rows[0];

    return { ready: Number(row?.ready ?? 0), delayed: Number(row?.delayed ?? 0), reserved: Number(row?.reserved ?? 0) };
  }

  async queues(): Promise<string[]> {
    const { db, sql } = await this.#plain();
    const { rows } = await sql<{ queue: string }>`select distinct queue from jobs order by queue`.execute(db);

    return rows.map((row) => row.queue);
  }

  /**
   * The state of batch `id` after `event`, read in the transaction `db` — nothing written; `undefined` for a batch that is not stored. On
   * Postgres and MySQL the batch row and the member row are locked (`for update`) until the transaction ends; on SQLite `takeLock` takes the write lock
   * first, since a read that comes before the first write could be overtaken. Throws a `QueueError` for a batch or member state this
   * release cannot read.
   *
   * **One rule for a settlement on MySQL: every read that a write rests on is a locking read.** A locking read sees the latest committed row at any isolation level, so
   * in the transaction this driver opens (READ COMMITTED) as in one of the app (`using(trx)`, a settlement inside `connections.transaction()`, REPEATABLE READ by default),
   * a settlement that waited for the lock of the batch row reads what the settlement before it committed. A plain read would show the snapshot the transaction took
   * before the wait: two workers that end the last two members at once would each count one, and neither would queue `then` or `finally`.
   */
  async #apply(
    connection: Used,
    db: Connection<any>,
    id: string,
    event: BatchEvent,
    now: number,
    { takeLock }: { takeLock: boolean },
  ): Promise<Applied | undefined> {
    const { sql } = connection;
    const driver = connection.requireDriver(connection.driver, DATABASE_QUEUE_DRIVERS, BATCHES);
    const lock = driver === 'sqlite' ? sql`` : sql`for update`;

    if (takeLock && driver === 'sqlite') await sql`update job_batches set id = id where id = ${id}`.execute(db);
    const { rows } = await sql<{ options: string }>`select options from job_batches where id = ${id} ${lock}`.execute(db);

    if (rows[0] === undefined) return undefined;
    const state = batchStateOf(id, rows[0].options);
    let member: MemberState | undefined;

    if ('member' in event) {
      const found = (
        await sql<{
          state: string;
          failed_job_id: string | null;
        }>`select state, failed_job_id from job_batch_members where batch_id = ${id} and member = ${event.member} ${lock}`.execute(
          db,
        )
      ).rows[0];

      if (found !== undefined) {
        // A failed member without the job that failed is no state this release wrote: it is passed on as unknown and refused.
        member = (
          found.state === 'failed' && found.failed_job_id !== null
            ? { state: 'failed', job: found.failed_job_id }
            : found.state === 'pending' || found.state === 'done'
              ? { state: found.state }
              : { state: 'unknown' }
        ) as MemberState;
      }
    }

    try {
      return applyBatchEvent(state, event, now, member);
    } catch (error) {
      if (error instanceof MemberStateError)
        throw new QueueError(`A member of the batch ${id} has a state this release does not know. Nothing was changed.`);
      throw error;
    }
  }

  /**
   * Writes what `#apply` returned: the member first, as the gate (a member that counted already changes nothing else), then the batch row and the
   * continuations that became due, queued with `availableAt` set to `now`.
   */
  async #write(connection: Used & { column: boolean }, db: Connection<any>, applied: Applied, now: number): Promise<void> {
    if (!applied.changed) return;
    const { sql, driver } = connection;
    const { state, member } = applied;

    if (member !== undefined) {
      // The rows of a flow exist from `create`; a batch gets one when its member ends, with no job name to keep. The batch row lock already keeps two
      // settlements of one batch apart; a member that is `done` is not written again even without the lock, and then nothing else is written either.
      if (connection.driver === 'mysql') {
        // The write rests on what `#apply` read under the lock (a member that is `done` yields no write), so its affected rows are not read: on MySQL a no-op update counts as a write.
        await sql`insert into job_batch_members (batch_id, member, job, "position", state, failed_job_id)
          values (${state.id}, ${member.member}, '', 0, ${member.state}, ${member.state === 'failed' ? member.job : null}) as new
          on duplicate key update state = new.state, failed_job_id = new.failed_job_id`.execute(db);
      } else {
        const written = await sql`insert into job_batch_members (batch_id, member, job, "position", state, failed_job_id)
          values (${state.id}, ${member.member}, '', 0, ${member.state}, ${member.state === 'failed' ? member.job : null})
          on conflict (batch_id, member) do update set state = excluded.state, failed_job_id = excluded.failed_job_id
          where job_batch_members.state <> 'done'`.execute(db);

        if (written.numAffectedRows !== 1n) return;
      }
    }

    await sql`update job_batches set total_jobs = ${asInteger(sql, driver, state.totalJobs)}, pending_jobs = ${asInteger(sql, driver, state.pendingJobs)}, failed_jobs = ${asInteger(sql, driver, state.failedJobs)},
        options = ${JSON.stringify(state)}, cancelled_at = ${asBigint(sql, driver, state.cancelledAt ?? null)}, finished_at = ${asBigint(sql, driver, state.finishedAt ?? null)}
      where id = ${state.id}`.execute(db);
    for (const push of applied.push) await this.#queueContinuation(connection, db, push, now);
  }

  /** A continuation as a job, due now. A priority is dropped on a table without the column: the continuation must still be queued. */
  async #queueContinuation(
    connection: Used & { column: boolean },
    db: Connection<any>,
    push: StoredPush,
    now: number,
  ): Promise<void> {
    await this.#insert(connection, db, {
      queue: push.queue,
      payload: withAvailableAt(push.payload, now),
      delaySeconds: 0,
      ...(connection.column && push.priority !== undefined ? { priority: push.priority } : {}),
    });
  }

  /** Writes `batches` and `jobs` in one unit (see {@link #within}); `links` make it a child of the writes in progress where it started. */
  async #create(batches: readonly NewBatch[], jobs: readonly QueuedPush[], links: readonly Link[]): Promise<void> {
    const connection = await this.#use();
    const now = this.#clock.now();
    const seen = new Set<string>();

    for (const batch of batches) {
      const problem = newBatchProblem(batch);

      if (problem !== undefined) throw new QueueError(problem);
      if (seen.has(batch.id)) throw new QueueError(`The batch ${batch.id} exists already.`);
      seen.add(batch.id);
      if (batch.members?.some(({ job }) => job.length > MAX_JOB_NAME))
        throw new QueueError(`The job name of a member of a flow is at most ${MAX_JOB_NAME} characters.`);
    }

    // Every delay and priority is checked before the first statement.
    const available = jobs.map(({ delaySeconds }) => availableAtOf(now, delaySeconds));
    const priorities = jobs.map(({ priority }) => this.#priority(priority, connection.column));
    const started = batches.map((batch) => startBatch(batch, now));
    const { sql, driver } = connection;
    const size = Math.floor(PARAMETERS[driver] / 4);

    await this.#within(
      connection,
      async (db) => {
        if (started.length > 0) {
          const { rows } = await sql<{
            id: string;
          }>`select id from job_batches where id in (${sql.join(started.map(({ state }) => state.id))})`.execute(db);

          if (rows[0] !== undefined) throw new QueueError(`The batch ${rows[0].id} exists already.`);
        }

        for (const { state, push, members } of started) {
          await sql`insert into job_batches (id, kind, name, total_jobs, pending_jobs, failed_jobs, options, created_at, cancelled_at, finished_at)
          values (${state.id}, ${state.kind}, ${state.name ?? null}, ${asInteger(sql, driver, state.totalJobs)}, ${asInteger(sql, driver, state.pendingJobs)}, ${asInteger(sql, driver, state.failedJobs)}, ${JSON.stringify(state)},
            ${asBigint(sql, driver, state.createdAt)}, ${asBigint(sql, driver, state.cancelledAt ?? null)}, ${asBigint(sql, driver, state.finishedAt ?? null)})`.execute(
            db,
          );
          for (let at = 0; at < members.length; at += size) {
            const rows = members
              .slice(at, at + size)
              .map(
                ({ member, job }, index) =>
                  sql`(${state.id}, ${member}, ${job}, ${asInteger(sql, driver, at + index)}, 'pending', null)`,
              );

            await sql`insert into job_batch_members (batch_id, member, job, "position", state, failed_job_id) values ${sql.join(rows)}`.execute(
              db,
            );
          }

          for (const continuation of push) await this.#queueContinuation(connection, db, continuation, now);
        }

        await this.#insertRows(connection, db, jobs, available, priorities, now);
      },
      links,
    );
  }

  readonly #store: QueueComposition = {
    create: async (batches: readonly NewBatch[], jobs: readonly QueuedPush[]) => {
      // Before the first await: started in the call chain of a unit, the batch belongs to it, however long its connection takes to be known.
      const links = linkHere();

      try {
        await this.#create(batches, jobs, links);
      } finally {
        endLinks(links);
      }
    },

    find: async (id: string): Promise<StoredBatch | undefined> => {
      if (!isCompositionId(id)) return undefined;
      const { db, sql, driver: stored, requireDriver } = await this.#plain();
      const driver = requireDriver(stored, DATABASE_QUEUE_DRIVERS, BATCHES);
      // One statement, so the counters and the members are one snapshot.
      const { rows } = await findStatement(sql, id, driver).execute(db);
      const head = rows[0];

      if (head?.part !== 0 || head.options === null) return undefined;
      const state = batchStateOf(id, head.options);
      const entries = rows
        .slice(1)
        .flatMap((row) =>
          row.member === null || row.job === null
            ? []
            : [{ member: row.member, job: row.job, state: row.state, failed: row.state === 'failed' ? row.failed_job_id : null }],
        );
      const failed = entries.flatMap(({ failed: job }) => (job === null ? [] : [job]));

      return toStoredBatch(
        state,
        failed,
        state.kind === 'flow'
          ? entries.map(({ member, job, state: stored, failed: failedJob }): StoredMember => ({
              id: member,
              job,
              state: stored === 'done' ? 'done' : stored === 'failed' && failedJob !== null ? 'failed' : 'pending',
            }))
          : undefined,
      );
    },

    state: async (id: string): Promise<StoredBatchState | undefined> => {
      if (!isCompositionId(id)) return undefined;
      const { db, sql, driver, requireDriver } = await this.#plain();

      requireDriver(driver, DATABASE_QUEUE_DRIVERS, BATCHES);
      const { rows } = await stateStatement(sql, id).execute(db);
      const head = rows[0];

      if (head === undefined || head.options === null) return undefined;
      try {
        return toStoredState(batchStateOf(id, head.options));
      } catch (error) {
        throw refusalOf(error);
      }
    },

    cancel: async (id: string): Promise<boolean> => {
      if (!isCompositionId(id)) return false;
      const connection = await this.#use();
      const now = this.#clock.now();

      return this.#within(connection, async (db) => {
        const applied = await this.#apply(connection, db, id, { type: 'cancelled' }, now, { takeLock: true });

        if (applied?.changed !== true) return false;
        await this.#write(connection, db, applied, now);

        return true;
      });
    },

    reopenParent: async (id: string): Promise<boolean> => {
      if (!isCompositionId(id)) return false;
      const connection = await this.#use();
      const now = this.#clock.now();

      return this.#within(connection, async (db) => {
        const applied = await this.#apply(connection, db, id, { type: 'parentReopened' }, now, { takeLock: true }).catch(
          (error: unknown) => Promise.reject(refusalOf(error)),
        );

        if (applied === undefined || applied.state.kind !== 'flow') return false;
        await this.#write(connection, db, applied, now);

        return true;
      });
    },

    add: async (id: string, jobs: readonly QueuedPush[]): Promise<boolean> => {
      if (!isCompositionId(id)) return false;
      const connection = await this.#use();
      const now = this.#clock.now();
      const available = jobs.map(({ delaySeconds }) => availableAtOf(now, delaySeconds));
      const priorities = jobs.map(({ priority }) => this.#priority(priority, connection.column));

      return this.#within(connection, async (db) => {
        const applied = await this.#apply(connection, db, id, { type: 'added', count: jobs.length }, now, { takeLock: true });

        if (applied?.changed !== true) return false;
        await this.#write(connection, db, applied, now);
        await this.#insertRows(connection, db, jobs, available, priorities, now);

        return true;
      });
    },

    result: async (id: string): Promise<StoredResult | undefined> => {
      if (!isCompositionId(id)) return undefined;
      const { db, sql, driver, requireDriver } = await this.#plain();

      requireDriver(driver, DATABASE_QUEUE_DRIVERS, BATCHES);
      const { rows } = await resultStatement(sql, { id, now: this.#clock.now() }, driver).execute(db);

      return rows[0] === undefined ? undefined : resultOf(rows[0]);
    },

    results: async (batch: string): Promise<StoredResult[]> => {
      if (!isCompositionId(batch)) return [];
      const { db, sql, driver, requireDriver } = await this.#plain();

      requireDriver(driver, DATABASE_QUEUE_DRIVERS, BATCHES);
      // One statement, so the flow and its results are one snapshot.
      const { rows } = await resultsStatement(sql, batch).execute(db);
      const head = rows[0];

      if (head?.part !== 0 || head.options === null || batchStateOf(batch, head.options).kind !== 'flow') return [];

      return rows
        .slice(1)
        .map((row) =>
          resultOf({ uuid: row.uuid!, batch_id: row.batch_id, job: row.job!, result: row.result!, expires_at: row.expires_at! }),
        );
    },

    prune: async (options: PruneBatchesOptions): Promise<{ batches: number; results: number }> => {
      const cutoffs = [options.finishedBefore, options.failedBefore, options.cancelledBefore, options.unfinishedBefore];

      if (
        ![options.now, ...cutoffs].every(
          (time, at) => (time === undefined && at > 0) || (Number.isSafeInteger(time) && time! >= 0),
        )
      )
        throw new QueueError('Pruning takes whole epoch milliseconds of 0 or more.');
      const connection = await this.#use();
      const { sql } = connection;
      const driver = connection.requireDriver(connection.driver, DATABASE_QUEUE_DRIVERS, BATCHES);
      let batches = 0;
      // The statements read a superset, and `batchDueForPrune` judges each batch under the lock: finished batches before the later of `finishedBefore` and `failedBefore`,
      // cancelled ones before `cancelledBefore`, unfinished ones before the latest of `unfinishedBefore`, `failedBefore` and `finishedBefore` (the parent of a cancelled flow may end or fail
      // before its children end, and the flow then goes by `finishedBefore` or `failedBefore`), and finished flows before the latest cutoff, because a flow is judged by its parent, which ends after the flow.
      const latest = (...times: (number | undefined)[]) =>
        times.every((time) => time === undefined)
          ? undefined
          : Math.max(...times.map((time) => time ?? Number.NEGATIVE_INFINITY));
      const all = latest(options.finishedBefore, options.failedBefore, options.cancelledBefore, options.unfinishedBefore);

      for (const [kind, before] of [
        ['finished', latest(options.finishedBefore, options.failedBefore)],
        ['cancelled', options.cancelledBefore],
        ['unfinished', latest(options.unfinishedBefore, options.failedBefore, options.finishedBefore)],
        ['flows', all],
      ] as const) {
        if (before === undefined) continue;
        const { rows } = await pruneBatchesStatement(sql, kind, before, driver).execute(connection.db);
        const ids = rows.map((row) => row.id).filter(isCompositionId);

        for (let at = 0; at < ids.length; at += PRUNE_CHUNK) {
          const chunk = ids.slice(at, at + PRUNE_CHUNK);

          batches += await this.#within(connection, async (db) => {
            // The batch rows are locked first, in the order everything else locks them (batch, then member), and judged under the lock: a batch another release
            // rewrote since the ids were read belongs to that release, one a worker is settling is waited for, and one that finished since is due only by what it is now.
            if (driver === 'sqlite') await sql`update job_batches set id = id where id in (${sql.join(chunk)})`.execute(db);
            const locked = await sql<{
              id: string;
              options: string;
            }>`select id, options from job_batches where id in (${sql.join(chunk)}) order by id ${driver === 'sqlite' ? sql`` : sql`for update`}`.execute(
              db,
            );
            const kept = locked.rows
              .filter((row) => {
                const state = readStoredState(row.options);

                return state?.id === row.id && batchDueForPrune(state, options);
              })
              .map((row) => row.id);

            if (kept.length === 0) return 0;
            const removed = await sql`delete from job_batches where id in (${sql.join(kept)})`.execute(db);

            await sql`delete from job_batch_members where batch_id in (${sql.join(kept)})`.execute(db);

            return Number(removed.numAffectedRows ?? 0n);
          });
        }
      }

      // MySQL: a statement of its own, in a transaction at READ COMMITTED (REPEATABLE READ would share-lock the member and batch rows its `not exists` reads, and block the settlements that write them); a deadlock victim runs again.
      const run = (db: Connection<any>) => pruneResultsStatement(sql, options.now, driver).execute(db);
      const results = await this.#turn(async () =>
        Number((driver === 'mysql' ? await ownTransaction(connection, run) : await run(connection.db)).numAffectedRows ?? 0n),
      );

      return { batches, results };
    },
  };

  async #delete(job: ReservedJob, through?: Connection<any>): Promise<boolean> {
    const connection = await this.#plain();
    const { sql, driver } = connection;
    const db = through ?? connection.db;

    if (driver === 'mysql') {
      const id = mysqlJobId(job);

      if (id === undefined) return false;
      const run = () =>
        sql`delete from jobs where id = ${asBigint(sql, driver, id)} and attempts = ${asInteger(sql, driver, job.attempts)} and reserved_at is not null`.execute(
          db,
        );
      // Repeated after a deadlock only as a statement of its own: inside the transaction `through` (the acknowledgement and the next jobs) a victim lost all of it, and the caller is told.
      const result = await (through === undefined ? retryStatement(connection, run) : run());

      return result.numAffectedRows === 1n;
    }

    const result =
      await sql`delete from jobs where id = cast(${Number(job.id)} as bigint) and attempts = cast(${job.attempts} as integer) and reserved_at is not null`.execute(
        db,
      );

    return result.numAffectedRows === 1n;
  }
}

/**
 * What a driver that offers no store of batches, flows and results says about it: the missing tables of a database driver (what to run), or a driver without a store. For the texts of the worker and the queue.
 */
export async function noStoreReason(driver: unknown): Promise<string> {
  if (!(driver instanceof DatabaseQueueDriver)) return 'its driver has no store for them.';

  return `the tables ${COMPOSITION_TABLES_MISSING}`;
}

/** Failed jobs in `failed_jobs` (from `marmeon make:queue-table`). */
export class DatabaseFailedJobStore implements FailedJobStore {
  readonly #connection: () => Promise<DatabaseQueueConnection>;
  readonly #cache: ModuleCache = {};
  /** MySQL: the check of the shape of `failed_jobs`, kept once it passed. */
  #shapeChecked: Promise<void> | undefined;

  constructor(connection: DatabaseQueueConnection | (() => Promise<DatabaseQueueConnection>)) {
    this.#connection = typeof connection === 'function' ? connection : async () => connection;
  }

  /** The connection; on MySQL the shape of `failed_jobs` has been checked — a refusal is checked again by the next call. */
  async #use(): Promise<Used> {
    const connection = await use(this.#connection, this.#cache);

    if (connection.driver === 'mysql') {
      this.#shapeChecked ??= connection
        .requireMysqlTables(connection.db, [FAILED_JOBS_TABLE_SHAPE], {
          what: 'QUEUE_FAILED_DRIVER=database',
          command: 'marmeon make:queue-table',
        })
        .then(() => undefined)
        .catch((error: unknown) => {
          this.#shapeChecked = undefined;
          throw error;
        });
      await this.#shapeChecked;
    }

    return connection;
  }

  /** Runs a write in its turn on the connection of the transaction of the call chain (see {@link ordered}); outside one it starts at once. */
  #turn<R>(run: () => Promise<R>): Promise<R> {
    return ordered(
      async () => (await this.#connection()).transactionKey?.(),
      () => run(),
    );
  }

  record(job: FailedJob): Promise<void> {
    return this.#turn(() => this.#record(job));
  }

  async #record(job: FailedJob): Promise<void> {
    const connection = await this.#use();
    const { db, sql, driver } = connection;

    onlyStrings(driver, [job.uuid], 'The uuid of a failed job');
    if (driver === 'mysql') {
      // A plain insert; a row of this uuid already there (a job that failed again) is updated in the same transaction — never decided on the
      // affected rows of an upsert. The failed insert leaves a shared lock on the row, so no delete takes it away before the update; two
      // recordings of one uuid then both want the exclusive lock, and InnoDB makes one of them a deadlock victim: its transaction is rolled back
      // whole and runs again, up to the limit, then the error is thrown. Inside a transaction of the app nothing is repeated (the victim lost all of it).
      await ownTransaction(connection, async (trx) => {
        try {
          await sql`insert into failed_jobs (uuid, connection, queue, job, payload, exception, failed_at)
            values (${job.uuid}, ${job.connection}, ${job.queue}, ${job.job}, ${job.payload}, ${job.exception}, ${asBigint(sql, driver, job.failedAt)})`.execute(
            trx,
          );
        } catch (error) {
          if (!connection.isUniqueViolation(error)) throw error;
          const updated = await sql`update failed_jobs set connection = ${job.connection}, queue = ${job.queue}, job = ${job.job},
            payload = ${job.payload}, exception = ${job.exception}, failed_at = ${asBigint(sql, driver, job.failedAt)} where uuid = ${job.uuid}`.execute(
            trx,
          );

          // An invariant, not a case: the failed insert holds a shared lock on the row, so the update matches it; never answer a recording that wrote nothing.
          if (updated.numAffectedRows !== 1n)
            throw new QueueError(`The failed job ${job.uuid} exists but could not be updated. Nothing was changed.`);
        }
      });

      return;
    }

    await sql`insert into failed_jobs (uuid, connection, queue, job, payload, exception, failed_at)
      values (${job.uuid}, ${job.connection}, ${job.queue}, ${job.job}, ${job.payload}, ${job.exception}, cast(${job.failedAt} as bigint))
      on conflict (uuid) do update set connection = excluded.connection, queue = excluded.queue, job = excluded.job,
        payload = excluded.payload, exception = excluded.exception, failed_at = excluded.failed_at`.execute(db);
  }

  async all(): Promise<FailedJob[]> {
    const { db, sql } = await this.#use();
    const { rows } = await sql<Row>`select * from failed_jobs order by failed_at desc, uuid`.execute(db);

    return rows.map(fromRow);
  }

  async find(uuid: string): Promise<FailedJob | undefined> {
    const { db, sql, driver } = await this.#use();

    onlyStrings(driver, [uuid], 'The uuid of a failed job');
    const { rows } = await sql<Row>`select * from failed_jobs where uuid = ${uuid}`.execute(db);

    return rows[0] ? fromRow(rows[0]) : undefined;
  }

  forget(uuid: string): Promise<boolean> {
    return this.#turn(() => this.#forget(uuid));
  }

  async #forget(uuid: string): Promise<boolean> {
    const { db, sql, driver } = await this.#use();

    onlyStrings(driver, [uuid], 'The uuid of a failed job');
    const result = await sql`delete from failed_jobs where uuid = ${uuid}`.execute(db);

    return result.numAffectedRows === 1n;
  }

  /** Removes the row of `job.uuid` only while it is still `job`: same `failedAt`, `payload` and `exception`. Not on `FailedJobStore`: `queue:retry` uses it for the built-in stores. */
  forgetIfUnchanged(job: FailedJob): Promise<boolean> {
    return this.#turn(() => this.#forgetIfUnchanged(job));
  }

  async #forgetIfUnchanged(job: FailedJob): Promise<boolean> {
    const { db, sql, driver } = await this.#use();

    onlyStrings(driver, [job.uuid], 'The uuid of a failed job');
    onlyStrings(driver, [job.payload, job.exception], 'The payload and the exception of a failed job');
    // `cast(5.4 as signed)` rounds to 5: only a whole number can be the time a job failed at.
    if (driver === 'mysql' && !Number.isSafeInteger(job.failedAt))
      throw new QueueError(
        'The time a failed job failed at must be a whole number of milliseconds: MySQL would round it and match another row.',
      );
    const result =
      await sql`delete from failed_jobs where uuid = ${job.uuid} and failed_at = ${asBigint(sql, driver, job.failedAt)} and payload = ${job.payload} and exception = ${job.exception}`.execute(
        db,
      );

    return result.numAffectedRows === 1n;
  }

  flush(): Promise<number> {
    return this.#turn(() => this.#flush());
  }

  async #flush(): Promise<number> {
    const { db, sql } = await this.#use();
    const result = await sql`delete from failed_jobs`.execute(db);

    return Number(result.numAffectedRows ?? 0n);
  }

  prune(before: number): Promise<number> {
    return this.#turn(() => this.#prune(before));
  }

  async #prune(before: number): Promise<number> {
    const { db, sql, driver } = await this.#use();
    const result = await sql`delete from failed_jobs where failed_at < ${asBigint(sql, driver, before)}`.execute(db);

    return Number(result.numAffectedRows ?? 0n);
  }
}

interface Row {
  uuid: string;
  connection: string;
  queue: string;
  job: string;
  payload: string;
  exception: string;
  failed_at: number | string;
}

function fromRow(row: Row): FailedJob {
  return {
    uuid: row.uuid,
    connection: row.connection,
    queue: row.queue,
    job: row.job,
    payload: row.payload,
    exception: row.exception,
    failedAt: Number(row.failed_at),
  };
}
