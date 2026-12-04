import { SystemClock, type Clock } from '@marmeon/core';
import { withCode } from '@marmeon/core/internal';
import type { Connection } from '@marmeon/database';
import { applyBatchEvent, batchDueForPrune, type BatchEvent, type BatchState, isCompositionId, type MemberState, MemberStateError, type MemberWrite, newBatchProblem, readBatchState, refusalOf, settlementEvent, settlementProblem, startBatch, toStoredBatch, toStoredState, withAvailableAt } from '../composition.ts';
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
export const JOB_BATCHES_COLUMNS = ['id', 'kind', 'name', 'total_jobs', 'pending_jobs', 'failed_jobs', 'options', 'created_at', 'cancelled_at', 'finished_at'];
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
export async function tablesFound(has: (table: string, column: string) => Promise<{ readonly found: boolean; readonly keep: boolean }>): Promise<{ readonly found: boolean; readonly keep: boolean }> {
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
export const DATABASE_QUEUE_DRIVERS = ['sqlite', 'pgsql'] as const;

/** What `QUEUE_DRIVER=database` says of a connection on a driver the queue has no SQL for. */
export const QUEUE_DATABASE_DRIVER = { what: 'QUEUE_DRIVER=database', instead: 'use QUEUE_DRIVER=redis or sync' };
/** What `QUEUE_FAILED_DRIVER=database` says of a connection on a driver the store has no SQL for. */
export const FAILED_DATABASE_DRIVER = {
  what: 'QUEUE_FAILED_DRIVER=database',
  instead: 'set QUEUE_FAILED_DRIVER=null, or QUEUE_FAILED_CONNECTION to a sqlite or pgsql connection',
};

/**
 * The drivers the SQL of the database queue is written for. The gate ({@link DATABASE_QUEUE_DRIVERS}) is narrower: MySQL runs jobs without priorities
 * and without batches here, and an app cannot select it yet.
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
   * MySQL: resolves once the shape of the queue's table has been checked (see `shapeProblem`). The driver `using(trx)` hands its child sets it to the outer driver's memoised
   * check, which then runs through the child's own `db` (the transaction) and is remembered on the outer driver: a second connection would need a second lease of the pool, and
   * with a pool of one a transaction that holds it never gets it. Reading the schema inside a transaction is harmless. A connection without it is checked through its own `db`.
   */
  readonly keysChecked?: () => Promise<void>;
}

/** What a settlement is told while the tables of job batches and results are missing columns that this process knows of. */
export const COMPOSITION_TABLES_MISSING =
  'of job batches and results (job_batches, job_batch_members, job_results) are missing or lack columns that this process knows of: run marmeon make:queue-table (or marmeon publish @marmeon/queue, if your app publishes the queue\'s migrations) and marmeon migrate, then restart the processes that dispatch or work jobs.';

/** What a dispatch with a priority is told while the jobs table has no integer column for it that this process knows of. */
export const PRIORITY_COLUMN_MISSING =
  'has no integer column `priority` that this process knows of: run marmeon make:queue-table (or marmeon publish @marmeon/queue, if your app publishes the queue\'s migrations) and marmeon migrate (rename a column `priority` of your own first), then restart the processes that dispatch or work jobs.';

/** What a database that has no SQL for priorities and batches yet is told: the drivers it runs on. */
const PORTED = ['sqlite', 'pgsql'] as const;
const PRIORITIES = { what: 'Job priorities of the database queue', instead: 'use a jobs table without the column `priority`' };
const BATCHES = { what: 'Job batches, flows and stored results of the database queue' };

/** The most values one statement binds. */
const PARAMETERS = { sqlite: 32_766, pgsql: 65_535, mysql: 65_535 } satisfies Record<QueueSqlDriver, number>;

type Sql = (typeof import('@marmeon/database'))['sql'];

/** The drivers whose SQL for priorities and batches exists; on MySQL those paths refuse with `UnsupportedDriverError` (D29) until they are ported. */
type PortedDriver = Exclude<QueueSqlDriver, 'mysql'>;

/** What the driver and the failed-job store take from the database package, loaded on first use. */
interface Modules {
  readonly sql: Sql;
  readonly isUniqueViolation: (error: unknown) => boolean;
  readonly requireDriver: (typeof import('@marmeon/database/internal'))['requireDriver'];
}
type ModuleCache = { modules?: Promise<Modules> };
type Used = DatabaseQueueConnection & Modules;

async function use(connection: () => Promise<DatabaseQueueConnection>, cache: ModuleCache): Promise<Used> {
  // Imported here, not at the top: @marmeon/database is an optional peer of the queue.
  cache.modules ??= Promise.all([import('@marmeon/database'), import('@marmeon/database/internal')]).then(([module, internal]) => ({ sql: module.sql, isUniqueViolation: module.isUniqueViolation, requireDriver: internal.requireDriver }));
  const [resolved, modules] = await Promise.all([connection(), cache.modules]);
  return { ...resolved, ...modules };
}

/** `cast(value as bigint)`; MySQL has no `bigint` to cast to, its `signed` is the 64-bit integer. */
function asBigint(sql: Sql, driver: QueueSqlDriver, value: number) {
  return driver === 'mysql' ? sql`cast(${value} as signed)` : sql`cast(${value} as bigint)`;
}

/** `cast(value as integer)`; `signed` on MySQL. */
function asInteger(sql: Sql, driver: QueueSqlDriver, value: number) {
  return driver === 'mysql' ? sql`cast(${value} as signed)` : sql`cast(${value} as integer)`;
}

/** How many times in all an operation that InnoDB picked as a deadlock victim runs (a claim, a statement) before the error is thrown. */
export const DEADLOCK_ATTEMPTS = 3;

/** Whether `error` is InnoDB's deadlock error (errno 1213, SQLSTATE 40001): the transaction, or the single statement, was rolled back, and nothing of it applied. */
export function isDeadlock(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { errno, sqlState } = error as { errno?: unknown; sqlState?: unknown };
  return errno === 1213 && sqlState === '40001';
}

/**
 * Runs `run` again, at most {@link DEADLOCK_ATTEMPTS} times in all, while InnoDB picks it as a deadlock victim; any other error, and the
 * last deadlock, is thrown. Only for work that owns its transaction (or is one statement outside any): InnoDB rolls the whole transaction
 * back for a victim, so inside a transaction of the app a retry of the one statement would run on a transaction that no longer exists.
 */
export async function retryDeadlock<R>(run: () => Promise<R>): Promise<R> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (!isDeadlock(error) || attempt >= DEADLOCK_ATTEMPTS) throw error;
    }
  }
}

/** Whether statements on `connection` run inside a transaction this code does not own: the app's (`inTransaction`), or a transaction handle (`using(trx)`). */
function joinsTransaction(connection: DatabaseQueueConnection): boolean {
  return (connection.inTransaction?.() ?? false) || (connection.db as { isTransaction?: boolean }).isTransaction === true;
}

/**
 * Runs `work` on MySQL in a transaction of its own at READ COMMITTED: InnoDB then locks only the rows a locking read matched (at its default,
 * REPEATABLE READ, the scan of an index range sets gap locks that block every push into the range for as long as the claim is open), and
 * a read sees the latest committed data. A deadlock victim lost the whole transaction: it runs again (see {@link retryDeadlock}).
 * Inside a transaction of the app (or `using(trx)`) no transaction is opened — the level is the app's to choose, and a retry would run
 * on a transaction that is gone — and `work` runs on it with locking reads only, which read the latest data at any level.
 */
function ownTransaction<R>(connection: DatabaseQueueConnection, work: (db: Connection<any>) => Promise<R>): Promise<R> {
  if (joinsTransaction(connection)) return work(connection.db);
  return retryDeadlock(() =>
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
    if (typeof value !== 'string') throw new QueueError(`${what} must be a string, not ${value === null ? 'null' : typeof value}: MySQL compares a number with text as a number, and would match other rows.`);
  }
}

/** `retryDeadlock` for a single statement of MySQL that is no part of a transaction: inside one the statement is not repeated. */
function retryStatement<R>(connection: DatabaseQueueConnection, run: () => Promise<R>): Promise<R> {
  return connection.driver === 'mysql' && !joinsTransaction(connection) ? retryDeadlock(run) : run();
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
/** The index of every claim once `jobs` has a priority: a queue's priorities, and under each the jobs by when they became due. */
export const PRIORITY_HEAD_INDEX = 'jobs_queue_reserved_at_priority_available_at_id_index';

/** `for update skip locked` where the database has it: one entry per driver the queue runs on. */
function skipLocked(sql: Sql, driver: QueueSqlDriver) {
  return ({ pgsql: sql`for update skip locked`, mysql: sql`for update skip locked`, sqlite: sql`` } satisfies Record<QueueSqlDriver, unknown>)[driver];
}

/**
 * The claim of `reserveAny` on a table without the column `priority`: one `UPDATE` whose row is the first of two subqueries — an expired
 * claim (a worker died), else the oldest due job — each `LIMIT 1` (`FOR UPDATE SKIP LOCKED` on Postgres), joined by `coalesce` (the second
 * runs only when the first found nothing). Not one `WHERE (reserved_at IS NULL AND available_at <= now) OR reserved_at <= expired`: an `OR`
 * over two ranges cannot walk one index in order, so both databases would read every due row and sort them. Both subqueries order
 * by all three columns of {@link FAIR_CLAIM_INDEX}: Postgres does not treat `reserved_at IS NULL` as an equality, so
 * `ORDER BY available_at, id` alone makes it sort again. Exported for the EXPLAIN test.
 */
export function claimAnyStatement(sql: Sql, driver: PortedDriver, { now, expired, except }: { now: number; expired: number; except: readonly string[] }) {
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

/** How often a Postgres claim picks again after the job it picked was taken, or locked, by another worker. Exported for the tests. */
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
function headsOf(sql: Sql, driver: PortedDriver, { now, excluded, skipped }: { now: number; excluded: readonly number[]; skipped: ReturnType<Sql> }) {
  // Postgres takes the index only when the order is the index's whole order (it does not see `reserved_at is null` as an equality); SQLite does so only without the equality column.
  // Postgres reads `priority = x` as a constant and would drop it from the order; as a range the priority stays part of the order, which only this index gives.
  const same = driver === 'pgsql' ? sql`priority >= lanes.priority and priority <= lanes.priority` : sql`priority = lanes.priority`;
  const order = driver === 'pgsql' ? sql`order by reserved_at, priority, available_at, id` : sql`order by reserved_at, available_at, id`;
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
function pickAny(sql: Sql, driver: PortedDriver, { now, expired, except, excluded }: { now: number; expired: number; except: readonly string[]; excluded: readonly number[] }) {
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
function pickQueue(sql: Sql, driver: PortedDriver, { queue, now, expired, excluded }: { queue: string; now: number; expired: number; excluded: readonly number[] }) {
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
export function pickAnyStatement(sql: Sql, driver: PortedDriver, args: { now: number; expired: number; except: readonly string[]; excluded?: readonly number[] }) {
  return sql<{ id: number | string | null }>`select ${pickAny(sql, driver, { excluded: [], ...args })} as id`;
}

/** What `reserve` picks from one queue on a table with the column `priority`: the id, or null. Exported for the EXPLAIN test. */
export function pickQueueStatement(sql: Sql, driver: PortedDriver, args: { queue: string; now: number; expired: number; excluded?: readonly number[] }) {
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
export function claimFallbackStatement(sql: Sql, { queue, now, expired, except = [] }: { queue?: string; now: number; expired: number; except?: readonly string[] }) {
  const where = queue === undefined ? (except.length === 0 ? sql`` : sql`and queue not in (${sql.join(except)})`) : sql`and queue = ${queue}`;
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
  driver: PortedDriver,
  pick: (excluded: readonly number[]) => ReturnType<Sql>,
  { now, expired, queue, except }: { now: number; expired: number; queue?: string; except?: readonly string[] },
): Promise<Claimed | undefined> {
  if (driver === 'sqlite') {
    const { rows } = await sql<Claimed>`update jobs set reserved_at = cast(${now} as bigint), attempts = attempts + 1 where id = ${pick([])} returning id, queue, payload, attempts`.execute(db);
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
  return (await claimFallbackStatement(sql, { ...(queue === undefined ? {} : { queue }), now, expired, ...(except === undefined ? {} : { except }) }).execute(db)).rows[0];
}

/** The locking reads of {@link claimOnMysql}: for `reserve` the one of a queue, for `reserveAny` the expired claims, then the due jobs. Exported for the EXPLAIN test. */
export function claimSelectStatements(sql: Sql, { now, expired, queue, except = [] }: { now: number; expired: number; queue?: string; except?: readonly string[] }) {
  const columns = sql`id, queue, payload, attempts, reserved_at`;
  if (queue !== undefined) {
    return [sql<Claimed & { reserved_at: number | string | null }>`select ${columns} from jobs
      where queue = ${queue} and ((reserved_at is null and available_at <= ${asBigint(sql, 'mysql', now)}) or reserved_at <= ${asBigint(sql, 'mysql', expired)})
      order by id limit 1 ${skipLocked(sql, 'mysql')}`];
  }
  const others = except.length === 0 ? sql`` : sql`and queue not in (${sql.join(except)})`;
  return [
    sql<Claimed & { reserved_at: number | string | null }>`select ${columns} from jobs where reserved_at <= ${asBigint(sql, 'mysql', expired)} ${others}
      order by reserved_at, available_at, id limit 1 ${skipLocked(sql, 'mysql')}`,
    // `reserved_at is null` is the same value for every row it matches: MySQL walks the index in order only when the order leaves that column out.
    sql<Claimed & { reserved_at: number | string | null }>`select ${columns} from jobs where reserved_at is null and available_at <= ${asBigint(sql, 'mysql', now)} ${others}
      order by available_at, id limit 1 ${skipLocked(sql, 'mysql')}`,
  ];
}

/** How many times a claim on MySQL picks in all: a write that finds its row changed since the read picks again, never in an endless loop. */
const CLAIM_PICKS = 5;

/**
 * The claim of one job on MySQL, without priorities: a locking read picks the job (`for update skip locked`: a row another worker holds is not
 * waited for, and not taken), and the write by its id follows in the same transaction, which {@link ownTransaction} opens at READ COMMITTED. MySQL
 * refuses `update … where id = (select … from jobs)` on the table it changes (errno 1093), and has no `returning`; the attempt count the write sets is the one
 * the locked row had plus one — a locking read is never served from a snapshot, so it is the latest committed value.
 * `reserve` (a queue) takes the oldest claimable job by id, as the other databases do; `reserveAny` takes an expired claim first, then the job due first,
 * both through {@link FAIR_CLAIM_INDEX} in its order. A claim that deadlocks was rolled back whole and runs again (at most {@link DEADLOCK_ATTEMPTS} times
 * when this code owns the transaction); a claim that found nothing answers `undefined`, and so does one whose write matched no row once the picks are used up — never a job it did not take.
 */
async function claimOnMysql(connection: Used, args: { now: number; expired: number; queue?: string; except?: readonly string[] }): Promise<Claimed | undefined> {
  const { sql, driver } = connection;
  return ownTransaction(connection, async (db) => {
    for (let pick = 0; pick < CLAIM_PICKS; pick += 1) {
      let picked: (Claimed & { reserved_at: number | string | null }) | undefined;
      for (const select of claimSelectStatements(sql, args)) {
        picked = (await select.execute(db)).rows[0];
        if (picked) break;
      }
      if (!picked) return undefined;
      // A compare-and-swap on what the read saw. Row locks do not make it one by themselves: a table without them (another engine) locks nothing, and two claims in one
      // transaction of the app do not skip each other's locks, so both read the same job. The write matches only a row still in the state that was read (the same attempt count,
      // the same claim time or none); no matched row is a claim that was not made — the job is not answered, the next candidate is picked.
      const seen = picked.reserved_at === null ? sql`reserved_at is null` : sql`reserved_at = ${asBigint(sql, driver, Number(picked.reserved_at))}`;
      const written = await sql`update jobs set reserved_at = ${asBigint(sql, driver, args.now)}, attempts = attempts + 1
        where id = ${asBigint(sql, driver, Number(picked.id))} and attempts = ${asInteger(sql, driver, Number(picked.attempts))} and ${seen}`.execute(db);
      if (written.numAffectedRows === 1n) return { id: picked.id, queue: picked.queue, payload: picked.payload, attempts: Number(picked.attempts) + 1 };
    }
    return undefined;
  });
}

/** The collation MySQL must give the text columns of the queue's tables: exact, so two names or ids that differ in case or in trailing spaces stay two. */
const MYSQL_KEY_COLLATION = 'utf8mb4_0900_bin';

interface ColumnShape {
  /** `information_schema.columns.column_type`. */
  readonly type: string;
  readonly nullable?: true;
  /** `auto_increment` where the stub has it. */
  readonly auto?: true;
}
interface TableShape {
  readonly columns: Readonly<Record<string, ColumnShape>>;
  /** Index name (lower case) to its ordered columns; `unique` for the primary key and the unique ones. */
  readonly indexes: Readonly<Record<string, { readonly parts: readonly string[]; readonly unique?: true }>>;
}

const varchar = (length: number): ColumnShape => ({ type: `varchar(${length})` });
const longtext: ColumnShape = { type: 'longtext' };

/**
 * The tables of the first migration of the queue as MySQL creates them (`stubs/migrations/…create_jobs_table.ts`), and `jobs` once the priority migration ran
 * (`…add_priority_to_jobs_table.ts`): exactly these columns, text in {@link MYSQL_KEY_COLLATION}, and exactly these indexes. The MySQL database cannot be asked what a stub makes without
 * running it, so this is the one place that says so, and a test migrates the real stubs into a database whose default collation is another and compares with it.
 */
export const QUEUE_TABLE_SHAPES = {
  jobs: [
    {
      columns: { id: { type: 'bigint', auto: true }, queue: varchar(255), payload: longtext, attempts: { type: 'int' }, reserved_at: { type: 'bigint', nullable: true }, available_at: { type: 'bigint' }, created_at: { type: 'bigint' } },
      indexes: {
        primary: { parts: ['id'], unique: true },
        jobs_queue_reserved_at_available_at_index: { parts: ['queue', 'reserved_at', 'available_at'] },
        [FAIR_CLAIM_INDEX]: { parts: ['reserved_at', 'available_at', 'id'] },
      },
    },
    {
      columns: { id: { type: 'bigint', auto: true }, queue: varchar(255), payload: longtext, attempts: { type: 'int' }, reserved_at: { type: 'bigint', nullable: true }, available_at: { type: 'bigint' }, created_at: { type: 'bigint' }, priority: { type: 'int' } },
      indexes: {
        primary: { parts: ['id'], unique: true },
        jobs_queue_reserved_at_available_at_index: { parts: ['queue', 'reserved_at', 'available_at'] },
        [FAIR_CLAIM_INDEX]: { parts: ['reserved_at', 'available_at', 'id'] },
        [PRIORITY_HEAD_INDEX]: { parts: ['queue', 'reserved_at', 'priority', 'available_at', 'id'] },
      },
    },
  ],
  failed_jobs: [
    {
      columns: { uuid: varchar(64), connection: varchar(255), queue: varchar(255), job: varchar(255), payload: longtext, exception: longtext, failed_at: { type: 'bigint' } },
      indexes: { primary: { parts: ['uuid'], unique: true }, failed_jobs_failed_at_index: { parts: ['failed_at'] } },
    },
  ],
} as const satisfies Record<string, readonly TableShape[]>;

/** What `information_schema` says of one table, in the form {@link shapeProblem} reads. */
export interface TableFacts {
  readonly engine: string | null;
  readonly columns: readonly { readonly name: string; readonly type: string; readonly nullable: boolean; readonly collation: string | null; readonly extra: string; readonly generated: string | null }[];
  /** One entry per index part, in the order of the index; a functional part has no column. */
  readonly indexes: readonly { readonly name: string; readonly seq: number; readonly column: string | null; readonly unique: boolean; readonly prefix: boolean }[];
}

const listOf = (parts: readonly string[]) => `(${parts.join(', ')})`;

/**
 * The first difference between `facts` and the shape the migrations give `table`, or `undefined` when it is exactly that shape. Order of the comparison: the engine, then each column
 * of the shape in turn (present, type, collation, nullability, generated, `auto_increment`), then the columns it does not have, then each index of the shape (present, columns in order, uniqueness,
 * no prefix) and last the indexes it does not have. `jobs` has two shapes (with and without the column `priority` and its index) and must be one of them whole:
 * it is judged against the one with the priority when it has that column or that index, so a mix names what the whole lacks. Names of columns and indexes are compared in lower case.
 */
export function shapeProblem(table: keyof typeof QUEUE_TABLE_SHAPES, facts: TableFacts): string | undefined {
  if (facts.engine !== 'InnoDB') return `The table ${table} uses the engine ${facts.engine === null ? 'none' : `"${facts.engine}"`}, not "InnoDB"`;
  const shapes: readonly TableShape[] = QUEUE_TABLE_SHAPES[table];
  const columns = new Map(facts.columns.map((column) => [column.name.toLowerCase(), column]));
  const indexes = new Map<string, { parts: (string | null)[]; unique: boolean; prefix: boolean }>();
  for (const part of [...facts.indexes].sort((a, b) => a.seq - b.seq)) {
    const index = indexes.get(part.name.toLowerCase()) ?? { parts: [], unique: part.unique, prefix: false };
    index.parts.push(part.column === null ? null : part.column.toLowerCase());
    index.prefix ||= part.prefix;
    indexes.set(part.name.toLowerCase(), index);
  }
  const withPriority = shapes.length > 1 && (columns.has('priority') || indexes.has(PRIORITY_HEAD_INDEX));
  const shape = shapes[withPriority ? 1 : 0]!;
  for (const [name, want] of Object.entries(shape.columns) as [string, ColumnShape][]) {
    const found = columns.get(name);
    if (!found) return `There is no column ${table}.${name}`;
    if (found.type.toLowerCase() !== want.type) return `The column ${table}.${name} has the type "${found.type.toLowerCase()}", not "${want.type}"`;
    const collation = want.type.startsWith('varchar') || want.type.endsWith('text') ? MYSQL_KEY_COLLATION : null;
    if (found.collation !== collation) return `The column ${table}.${name} has the collation ${found.collation === null ? 'none' : `"${found.collation}"`}, not ${collation === null ? 'none' : `"${collation}"`}`;
    if (found.nullable !== (want.nullable === true)) return `The column ${table}.${name} is ${found.nullable ? 'nullable' : 'NOT NULL'} but the migration makes it ${want.nullable === true ? 'nullable' : 'NOT NULL'}`;
    // Before the extra: MySQL says `VIRTUAL GENERATED` or `STORED GENERATED` in `extra` too, and the generated column is what to name.
    if (found.generated !== null && found.generated !== '') return `The column ${table}.${name} is a generated column`;
    const extra = found.extra.toLowerCase();
    if (extra !== (want.auto === true ? 'auto_increment' : '')) return `The column ${table}.${name} has ${extra === '' ? 'no auto_increment' : `"${extra}"`} but the migration makes it ${want.auto === true ? 'auto_increment' : 'without auto_increment'}`;
  }
  for (const name of [...columns.keys()].sort()) if (!(name in shape.columns)) return `There is a column ${table}.${name} that the migration does not create${columns.get(name)!.generated ? ' (a generated column)' : ''}`;
  for (const [name, want] of Object.entries(shape.indexes) as [string, { parts: readonly string[]; unique?: true }][]) {
    const found = indexes.get(name);
    if (!found) return `There is no index ${name} ${listOf(want.parts)} on ${table}`;
    if (found.parts.length !== want.parts.length || found.parts.some((part, at) => part !== want.parts[at])) return `The index ${name} on ${table} is on ${listOf(found.parts.map((part) => part ?? '<expression>'))}, not ${listOf(want.parts)}`;
    if (found.prefix) return `The index ${name} on ${table} uses a prefix of a column`;
    if (found.unique !== (want.unique === true)) return `The index ${name} on ${table} is ${found.unique ? 'unique' : 'not unique'}, not ${want.unique === true ? 'unique' : 'not unique'}`;
  }
  for (const name of [...indexes.keys()].sort()) if (!(name in shape.indexes)) return `There is an index ${name} on ${table} that the migration does not create`;
  return undefined;
}

/** What the database says of `table`, for {@link shapeProblem}. A table that is not there has no columns. */
export async function tableFacts(db: Connection<any>, sql: Sql, table: string): Promise<TableFacts & { exists: boolean }> {
  const engine = (await sql<{ engine: string | null }>`select engine as engine from information_schema.tables where table_schema = database() and table_name = ${table}`.execute(db)).rows[0];
  const columns = (await sql<{ name: string; type: string; nullable: string; collation: string | null; extra: string; expression: string | null }>`select column_name as name, column_type as type, is_nullable as nullable, collation_name as collation, extra as extra, generation_expression as expression
    from information_schema.columns where table_schema = database() and table_name = ${table} order by ordinal_position`.execute(db)).rows;
  const indexes = (await sql<{ name: string; seq: number | string; part: string | null; non_unique: number | string; prefix: number | string | null }>`select index_name as name, seq_in_index as seq, column_name as part, non_unique as non_unique, sub_part as prefix
    from information_schema.statistics where table_schema = database() and table_name = ${table}`.execute(db)).rows;
  return {
    exists: engine !== undefined,
    engine: engine?.engine ?? null,
    columns: columns.map(({ expression, ...column }) => ({ ...column, nullable: column.nullable === 'YES', generated: expression })),
    indexes: indexes.map((index) => ({ name: index.name, seq: Number(index.seq), column: index.part, unique: Number(index.non_unique) === 0, prefix: index.prefix !== null })),
  };
}

/**
 * MySQL: refuses (D6) a table of the queue that is not exactly what the migration creates (see {@link shapeProblem}), naming the first difference, before the
 * driver writes anything. `feature` is the setting that needs the table.
 */
async function requireShape(db: Connection<any>, sql: Sql, table: keyof typeof QUEUE_TABLE_SHAPES, feature: string): Promise<void> {
  const facts = await tableFacts(db, sql, table);
  const problem = facts.exists ? shapeProblem(table, facts) : `There is no table ${table}`;
  if (problem === undefined) return;
  throw new Error(
    withCode('D6', `${problem}. ${feature} on MySQL needs the table ${table} exactly as the migrations of the queue create it (engine, columns, text collation, indexes): with another shape a claim, a count or a failed job can take one row for another. Create it with \`marmeon make:queue-table\` and \`marmeon migrate\`; a table made otherwise has to be brought to that shape (the stub migrations of the queue show it).`),
  );
}

/**
 * The last write of a driver on each transaction of an app: they run one after the other, since a savepoint takes back every statement sent
 * while it is open. A write must not start another write of the queue on the same transaction from inside itself: it would wait for itself.
 */
const units = new WeakMap<object, Promise<unknown>>();
/** Savepoint names are unique in the process. */
let savepoints = 0;

function serially<R>(transaction: object, run: () => Promise<R>): Promise<R> {
  const result = (units.get(transaction) ?? Promise.resolve()).then(run);
  units.set(transaction, result.catch(() => {}));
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
  return { id: row.uuid, job: row.job, value: row.result, expiresAt: Number(row.expires_at), ...(row.batch_id === null ? {} : { batch: row.batch_id }) };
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
  if (read.state === undefined) throw new QueueError(`The stored batch ${id} cannot be read: ${read.reason}. Nothing was changed.`);
  if (read.state.id !== id) throw new QueueError(`The stored batch ${id} cannot be read: its structure belongs to another batch. Nothing was changed.`);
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
 * once, before it reads a member. The failed members of a batch are read through the index on `(state, batch_id)`: a batch may hold many
 * members that are done, and none of them is read. Exported for the EXPLAIN test.
 */
export function findStatement(sql: Sql, id: string, driver: PortedDriver) {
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
export function resultStatement(sql: Sql, { id, now }: { id: string; now: number }) {
  return sql<ResultRow>`select uuid, batch_id, job, result, expires_at from job_results where uuid = ${id} and expires_at > cast(${now} as bigint)`;
}

/**
 * The ids of the batches a pruning kind names (the caller judges each one again under a lock, see `batchDueForPrune`): `finished` ones
 * that finished before `before`, `cancelled` ones that did not finish and were cancelled before it, `unfinished` ones that did not finish and
 * began before it, `flows` the finished flows created before it. Each reads through the index on `(finished_at, created_at)`. Exported for the EXPLAIN test.
 * The kinds together must stay a superset of what `batchDueForPrune` judges due for the cutoffs the prune passes: a batch they do not read is never pruned.
 */
export function pruneBatchesStatement(sql: Sql, kind: 'finished' | 'cancelled' | 'unfinished' | 'flows', before: number) {
  const where = {
    finished: sql`finished_at < cast(${before} as bigint)`,
    cancelled: sql`finished_at is null and cancelled_at is not null and cancelled_at < cast(${before} as bigint)`,
    unfinished: sql`finished_at is null and created_at < cast(${before} as bigint)`,
    // A flow goes with its parent, which ends after the flow was created: whether or not the flow finished.
    flows: sql`finished_at >= 0 and kind = 'flow' and created_at < cast(${before} as bigint)`,
  }[kind];
  return sql<{ id: string }>`select id from job_batches where ${where}`;
}

/**
 * Deletes the results that expired by `now`, except those of a job that is a member of a stored flow: its parent reads them. The members
 * are found through the unique key `(batch_id, member)`, the expired results through the index on `expires_at`. Exported for the EXPLAIN test.
 */
export function pruneResultsStatement(sql: Sql, now: number) {
  return sql`delete from job_results where expires_at <= cast(${now} as bigint) and not exists (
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
 * **MySQL** (a jobs table without the column `priority`; priorities and batches throw `UnsupportedDriverError` there, D29) claims in a transaction of its own at READ COMMITTED
 * ({@link claimOnMysql}) and answers an InnoDB deadlock per path: a claim, and a single `ack`/`fail`/`release`/`extend` outside a transaction of the app, run again (at most
 * {@link DEADLOCK_ATTEMPTS} times in all, nothing of a victim applied); a `push`, a `pushMany` and the hand-off of an `ack` (the delete and the inserts are one transaction) run once and throw — the
 * caller is told that nothing was queued, never answered with success; inside a transaction of the app nothing is repeated, since InnoDB took the whole transaction back.
 */
export class DatabaseQueueDriver implements QueueDriver {
  readonly #connection: () => Promise<DatabaseQueueConnection>;
  readonly #clock: Clock;
  readonly #retryAfterSeconds: number;
  readonly #cache: ModuleCache = {};
  #column: Promise<boolean> | undefined;
  #tables: Promise<boolean> | undefined;
  /** MySQL: the check of the shape of `jobs`, kept once it passed. */
  #shapeChecked: Promise<void> | undefined;
  /** The transaction of the app this driver writes through (`using(trx)`), if it is one. */
  #transaction: object | undefined;

  /**
   * `connection`: resolved on first use (the driver is built before the database package boots).
   * `retryAfterSeconds`: seconds after which a claimed job counts as abandoned (its worker died) and is claimed again.
   */
  constructor(connection: DatabaseQueueConnection | (() => Promise<DatabaseQueueConnection>), options: { retryAfterSeconds: number; clock?: Clock }) {
    this.#connection = typeof connection === 'function' ? connection : async () => connection;
    this.#clock = options.clock ?? new SystemClock();
    this.#retryAfterSeconds = options.retryAfterSeconds;
  }

  /** The same driver, writing through `db` — a transaction: its dispatches commit or roll back with it. It knows about the column and the tables from this driver. */
  using(db: Connection<any>): DatabaseQueueDriver {
    const outer = this.#connection;
    const driver = new DatabaseQueueDriver(async () => ({ db, driver: (await outer()).driver, inTransaction: () => (db as { isTransaction?: boolean }).isTransaction === true, hasPriority: (through) => this.priorities(through ?? db), hasTables: (through) => this.#hasTables(through ?? db), keysChecked: async () => { const parent = await use(outer, this.#cache); if (parent.driver === 'mysql') await this.#requireShape(db, parent.sql); } }), {
      retryAfterSeconds: this.#retryAfterSeconds,
      clock: this.#clock,
    });
    if ((db as { isTransaction?: boolean }).isTransaction === true) driver.#transaction = db;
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
   * The store of batches and results, or `undefined` while a table or column it needs is missing — and always on MySQL, which has no SQL for it yet: asked
   * before the tables are, so a worker on MySQL sees a connection without batches and results, as for any job that wants none. The entries of the store itself
   * and a settlement still refuse with D29.
   */
  async composition(): Promise<QueueComposition | undefined> {
    if (await this.onMysql()) return undefined;
    return (await this.#hasTables()) ? this.#store : undefined;
  }

  /** Whether this driver's connection is a MySQL one. */
  async onMysql(): Promise<boolean> {
    return (await this.#connection()).driver === 'mysql';
  }

  /** The connection and the database package's helpers. On MySQL the identity columns have been checked: asked first by every operation. */
  async #plain(): Promise<Used> {
    const connection = await use(this.#connection, this.#cache);
    if (connection.driver === 'mysql') await (connection.keysChecked ?? (() => this.#requireShape(connection.db, connection.sql)))();
    return connection;
  }

  /** The connection, and whether `jobs` has the column — asked first by every operation that writes or claims. */
  async #use(): Promise<Used & { column: boolean }> {
    const connection = await this.#plain();
    return { ...connection, column: await this.priorities(connection.db) };
  }

  /** MySQL: the shape check of `jobs` ({@link requireShape}); kept once it passed, a refusal is checked again by the next call. */
  #requireShape(db: Connection<any>, sql: Sql): Promise<void> {
    return (this.#shapeChecked ??= requireShape(db, sql, JOBS_TABLE, 'QUEUE_DRIVER=database').catch((error: unknown) => {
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

  async joinsTransaction(): Promise<boolean> {
    return (await this.#connection()).inTransaction?.() ?? false;
  }

  push(queue: string, payload: string, delaySeconds: number, options: PushOptions = {}): Promise<string> {
    return this.#turn(async () => {
      const connection = await this.#use();
      onlyStrings(connection.driver, [queue], 'A queue name');
      const priority = this.#priority(options.priority, connection.column);
      // A push is not repeated after a deadlock: inside a transaction of the app InnoDB rolled all of it back, and outside one the caller is told and decides (the job was not queued).
      return this.#insert(connection, connection.db, { queue, payload, delaySeconds, ...(connection.column ? { priority } : {}) });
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
      onlyStrings(connection.driver, entries.map(({ queue }) => queue), 'A queue name');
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
  async #insertRows(connection: Used & { column: boolean }, db: Connection<any>, entries: readonly QueuedPush[], available: readonly number[], priorities: readonly number[], now: number): Promise<void> {
    if (connection.driver === 'mysql' && connection.column) connection.requireDriver(connection.driver, PORTED, PRIORITIES);
    const { driver } = connection;
    const size = Math.floor(PARAMETERS[connection.driver] / (connection.column ? 5 : 4));
    for (let at = 0; at < entries.length; at += size) {
      const rows = entries.slice(at, at + size).map(({ queue, payload }, index) =>
        connection.column
          ? connection.sql`(${queue}, ${payload}, ${asInteger(connection.sql, driver, priorities[at + index]!)}, 0, null, ${asBigint(connection.sql, driver, available[at + index]!)}, ${asBigint(connection.sql, driver, now)})`
          : connection.sql`(${queue}, ${payload}, 0, null, ${asBigint(connection.sql, driver, available[at + index]!)}, ${asBigint(connection.sql, driver, now)})`,
      );
      const columns = connection.column ? connection.sql`queue, payload, priority, attempts, reserved_at, available_at, created_at` : connection.sql`queue, payload, attempts, reserved_at, available_at, created_at`;
      await connection.sql`insert into jobs (${columns}) values ${connection.sql.join(rows)}`.execute(db);
    }
  }

  async #insert(connection: Used & { column: boolean }, db: Connection<any>, { queue, payload, delaySeconds, priority }: QueuedPush): Promise<string> {
    const { sql, column, driver } = connection;
    const now = this.#clock.now();
    const availableAt = availableAtOf(now, delaySeconds);
    if (driver === 'mysql') {
      if (column) connection.requireDriver(driver, PORTED, PRIORITIES);
      // No RETURNING: the id of the new row is the insert's own `insertId`.
      const result = await sql`insert into jobs (queue, payload, attempts, reserved_at, available_at, created_at)
        values (${queue}, ${payload}, 0, null, ${asBigint(sql, driver, availableAt)}, ${asBigint(sql, driver, now)})`.execute(db);
      // An invariant, not a case: an insert into `jobs` has an auto-increment id; never answer a push without the id of its job.
      if (result.insertId === undefined) throw new QueueError('The database did not say which id the new job got. The job may be queued; nothing else was changed.');
      return String(result.insertId);
    }
    if (column) {
      const { rows } = await sql<{ id: number | string }>`insert into jobs (queue, payload, priority, attempts, reserved_at, available_at, created_at)
        values (${queue}, ${payload}, cast(${priority ?? 0} as integer), 0, null, cast(${availableAt} as bigint), cast(${now} as bigint)) returning id`.execute(db);
      return String(rows[0]!.id);
    }
    const { rows } = await sql<{ id: number | string }>`insert into jobs (queue, payload, attempts, reserved_at, available_at, created_at)
      values (${queue}, ${payload}, 0, null, cast(${availableAt} as bigint), cast(${now} as bigint)) returning id`.execute(db);
    return String(rows[0]!.id);
  }

  async reserve(queues: readonly string[]): Promise<ReservedJob | undefined> {
    const connection = await this.#use();
    const { db, sql, driver, column } = connection;
    onlyStrings(driver, queues, 'A queue name');
    for (const queue of queues) {
      const now = this.#clock.now();
      const expired = now - this.#retryAfterSeconds * 1000;
      if (driver === 'mysql') {
        if (column) connection.requireDriver(driver, PORTED, PRIORITIES);
        const row = await claimOnMysql(connection, { now, expired, queue });
        if (row) return { id: String(row.id), queue: row.queue, payload: row.payload, attempts: Number(row.attempts), reservedAt: now };
        continue;
      }
      const row = column
        ? await claimPicked(db, sql, driver, (excluded) => pickQueue(sql, driver, { queue, now, expired, excluded }), { now, expired, queue })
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
      if (row) return { id: String(row.id), queue: row.queue, payload: row.payload, attempts: Number(row.attempts), reservedAt: now };
    }
    return undefined;
  }

  /**
   * The oldest due job of every queue (but `except`) — an idle round is one statement, whatever
   * the number of queues (a claim on Postgres with the column is a pick and a claim by id), and a queue that appears later is taken at once. Expired claims (a worker died) come first, then
   * jobs by when they became due; with the column `priority` each queue offers its head, its lowest priority first, and the head that
   * became due first goes out (on Postgres a claim that lost its job to another worker picks again, see {@link claimPicked}).
   * See {@link claimAnyStatement} and {@link pickAnyStatement} for why the statements look the way they do.
   */
  async reserveAny(except: readonly string[] = []): Promise<ReservedJob | undefined> {
    const connection = await this.#use();
    const { db, sql, driver, column } = connection;
    onlyStrings(driver, except, 'A queue name');
    const now = this.#clock.now();
    const expired = now - this.#retryAfterSeconds * 1000;
    if (driver === 'mysql') {
      if (column) connection.requireDriver(driver, PORTED, PRIORITIES);
      const row = await claimOnMysql(connection, { now, expired, except });
      return row ? { id: String(row.id), queue: row.queue, payload: row.payload, attempts: Number(row.attempts), reservedAt: now } : undefined;
    }
    const row = column
      ? await claimPicked(db, sql, driver, (excluded) => pickAny(sql, driver, { now, expired, except, excluded }), { now, expired, except })
      : (await claimAnyStatement(sql, driver, { now, expired, except }).execute(db)).rows[0];
    return row ? { id: String(row.id), queue: row.queue, payload: row.payload, attempts: Number(row.attempts), reservedAt: now } : undefined;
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
        const result = await retryStatement(connection, () => sql`update jobs set reserved_at = null, available_at = ${asBigint(sql, driver, availableAt)},
      attempts = ${asInteger(sql, driver, attempts)}, payload = ${withReleaseFields(job.payload, options)}
      where id = ${asBigint(sql, driver, id)} and attempts = ${asInteger(sql, driver, job.attempts)} and reserved_at is not null`.execute(db));
        return result.numAffectedRows === 1n;
      }
      const result = await sql`update jobs set reserved_at = null, available_at = cast(${availableAt} as bigint),
      attempts = cast(${attempts} as integer), payload = ${withReleaseFields(job.payload, options)}
      where id = cast(${Number(job.id)} as bigint) and attempts = cast(${job.attempts} as integer) and reserved_at is not null`.execute(db);
      return result.numAffectedRows === 1n;
    });
  }

  fail(job: ReservedJob, settlement?: Settlement): Promise<boolean> {
    if (settlement !== undefined) return this.#settle(job, [], settlement, 'parentFailed');
    return this.#turn(() => this.#delete(job));
  }

  /**
   * Runs a write in its turn on the transaction this driver writes through (`using(trx)`): a unit that runs in a savepoint (see {@link #within}) would
   * take back a write that lands inside it, so writes and units on one transaction run one after the other. On any other connection `run` starts at once.
   */
  #turn<R>(run: () => Promise<R>): Promise<R> {
    return this.#transaction === undefined ? run() : serially(this.#transaction, run);
  }

  /**
   * Runs `work` in a transaction of its own, or, inside the transaction of the app, in a savepoint of it: a statement the database refuses
   * (a trigger, a constraint) or a `QueueError` after the first write takes back that work only, and the app's transaction stays usable.
   * On a driver that writes through a transaction handle (`using(trx)`), its writes on that transaction run one after the other, and a statement the
   * app sends on that transaction while a unit runs is inside its savepoint; on the app's own connection, `Connections` refuses two transactions at the
   * same time. A connection that is no transaction gets one of its own.
   */
  async #within<R>(connection: DatabaseQueueConnection, work: (db: Connection<any>) => Promise<R>): Promise<R> {
    // Every write of batches, flows and results goes through here: MySQL has no SQL for them yet and never reaches the statements below.
    (await use(async () => connection, this.#cache)).requireDriver(connection.driver, PORTED, BATCHES);
    // `connections.transaction()` inside another transaction of its connection is a savepoint.
    if (connection.transaction) return connection.transaction(() => work(connection.db));
    const transaction = connection.db as { isTransaction?: boolean };
    if (!connection.inTransaction?.() || transaction.isTransaction !== true) return connection.db.transaction().execute((trx) => work(trx));
    const { sql, db } = await use(async () => connection, this.#cache);
    return serially(connection.db, async () => {
      const name = sql.id(`queue_savepoint_${(savepoints += 1)}`);
      await sql`savepoint ${name}`.execute(db);
      try {
        const done = await work(db);
        await sql`release savepoint ${name}`.execute(db);
        return done;
      } catch (error) {
        // The outer transaction goes on, so the work is taken back; a failure of the rollback itself leaves the original error the one that is thrown.
        await sql`rollback to savepoint ${name}`.execute(db).catch(() => {});
        throw error;
      }
    });
  }

  /**
   * Ends the claim of `job` and settles it in the same transaction: the claim-guarded delete first (a lost claim writes nothing, and on
   * SQLite the delete takes the write lock before anything is read), then the batch row, its member row and the result, and the successors
   * and continuations that became due. Everything that can refuse (an invalid settlement, a stored batch or member state this release
   * cannot read, or a missing table of batches) throws a `BatchRefusedError` (an invalid settlement a `QueueError`), which rolls the delete back; inside a transaction of the app the work runs in a savepoint.
   */
  async #settle(job: ReservedJob, next: readonly QueuedPush[], settlement: Settlement, parentEvent: 'parentSettled' | 'parentFailed'): Promise<boolean> {
    const problem = settlementProblem(settlement);
    if (problem !== undefined) throw new QueueError(`${problem} The job stays claimed.`);
    const connection = await this.#use();
    if (connection.driver === 'mysql') connection.requireDriver(connection.driver, PORTED, BATCHES);
    if (!(await this.#hasTables(connection.db))) throw new BatchRefusedError(`The tables ${COMPOSITION_TABLES_MISSING} The job stays claimed.`);
    const now = this.#clock.now();
    const checked = next.map(({ delaySeconds, priority }) => {
      availableAtOf(now, delaySeconds);
      return priorityOf(priority);
    });
    const { batch, result, parentOf } = settlement;
    if (result !== undefined && result.job.length > MAX_JOB_NAME) throw new QueueError(`The job name of a result is at most ${MAX_JOB_NAME} characters. The job stays claimed.`);
    const work = async (db: Connection<any>): Promise<boolean> => {
      if (!(await this.#delete(job, db))) return false;
      for (const [index, push] of next.entries()) await this.#insert(connection, db, { ...push, priority: checked[index]! });
      // The batch rows are taken in the order of their ids, as a prune takes them: the parent of a nested flow settles its outer flow and ends its inner one.
      const events = [...(batch === undefined ? [] : [{ id: batch.id, event: settlementEvent(batch), own: true }]), ...(parentOf === undefined ? [] : [{ id: parentOf, event: { type: parentEvent } as BatchEvent, own: false }])].sort((a, b) => (a.id < b.id ? -1 : 1));
      let applied: Applied | undefined;
      for (const { id, event, own } of events) {
        const result = await this.#apply(connection, db, id, event, now, { takeLock: false }).catch((error: unknown) => Promise.reject(refusalOf(error)));
        if (result !== undefined) await this.#write(connection, db, result, now);
        if (own) applied = result;
      }
      if (result !== undefined) {
        const owner = result.batch ?? (applied?.state.kind === 'flow' ? batch?.id : undefined);
        await connection.sql`insert into job_results (uuid, batch_id, job, result, created_at, expires_at)
          values (${result.id}, ${owner ?? null}, ${result.job}, ${result.value}, cast(${now} as bigint), cast(${result.expiresAt} as bigint))
          on conflict (uuid) do update set batch_id = excluded.batch_id, job = excluded.job, result = excluded.result,
            created_at = excluded.created_at, expires_at = excluded.expires_at`.execute(db);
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
        const result = await retryStatement(connection, () => sql`update jobs set reserved_at = ${asBigint(sql, driver, this.#clock.now())}
      where id = ${asBigint(sql, driver, id)} and attempts = ${asInteger(sql, driver, job.attempts)} and reserved_at is not null`.execute(db));
        return result.numAffectedRows === 1n;
      }
      const result = await sql`update jobs set reserved_at = cast(${this.#clock.now()} as bigint)
      where id = cast(${Number(job.id)} as bigint) and attempts = cast(${job.attempts} as integer) and reserved_at is not null`.execute(db);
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
    const { rows } = await sql<{ ready: number | string | null; delayed: number | string | null; reserved: number | string | null }>`select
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
   * Postgres the batch row and the member row are locked (`for update`) until the transaction ends; on SQLite `takeLock` takes the write lock
   * first, since a read that comes before the first write could be overtaken. Throws a `QueueError` for a batch or member state this
   * release cannot read.
   */
  async #apply(connection: Used, db: Connection<any>, id: string, event: BatchEvent, now: number, { takeLock }: { takeLock: boolean }): Promise<Applied | undefined> {
    const { sql } = connection;
    const driver = connection.requireDriver(connection.driver, PORTED, BATCHES);
    const lock = driver === 'pgsql' ? sql`for update` : sql``;
    if (takeLock && driver === 'sqlite') await sql`update job_batches set id = id where id = ${id}`.execute(db);
    const { rows } = await sql<{ options: string }>`select options from job_batches where id = ${id} ${lock}`.execute(db);
    if (rows[0] === undefined) return undefined;
    const state = batchStateOf(id, rows[0].options);
    let member: MemberState | undefined;
    if ('member' in event) {
      const found = (await sql<{ state: string; failed_job_id: string | null }>`select state, failed_job_id from job_batch_members where batch_id = ${id} and member = ${event.member} ${lock}`.execute(db)).rows[0];
      if (found !== undefined) {
        // A failed member without the job that failed is no state this release wrote: it is passed on as unknown and refused.
        member = (found.state === 'failed' && found.failed_job_id !== null ? { state: 'failed', job: found.failed_job_id } : found.state === 'pending' || found.state === 'done' ? { state: found.state } : { state: 'unknown' }) as MemberState;
      }
    }
    try {
      return applyBatchEvent(state, event, now, member);
    } catch (error) {
      if (error instanceof MemberStateError) throw new QueueError(`A member of the batch ${id} has a state this release does not know. Nothing was changed.`);
      throw error;
    }
  }

  /**
   * Writes what {@link #apply} returned: the member first, as the gate (a member that counted already changes nothing else), then the batch row and the
   * continuations that became due, queued with `availableAt` set to `now`.
   */
  async #write(connection: Used & { column: boolean }, db: Connection<any>, applied: Applied, now: number): Promise<void> {
    if (!applied.changed) return;
    const { sql } = connection;
    const { state, member } = applied;
    if (member !== undefined) {
      // The rows of a flow exist from `create`; a batch gets one when its member ends, with no job name to keep. The batch row lock already keeps two
      // settlements of one batch apart; a member that is `done` is not written again even without the lock, and then nothing else is written either.
      const written = await sql`insert into job_batch_members (batch_id, member, job, "position", state, failed_job_id)
        values (${state.id}, ${member.member}, '', 0, ${member.state}, ${member.state === 'failed' ? member.job : null})
        on conflict (batch_id, member) do update set state = excluded.state, failed_job_id = excluded.failed_job_id
        where job_batch_members.state <> 'done'`.execute(db);
      if (written.numAffectedRows !== 1n) return;
    }
    await sql`update job_batches set total_jobs = cast(${state.totalJobs} as integer), pending_jobs = cast(${state.pendingJobs} as integer), failed_jobs = cast(${state.failedJobs} as integer),
        options = ${JSON.stringify(state)}, cancelled_at = cast(${state.cancelledAt ?? null} as bigint), finished_at = cast(${state.finishedAt ?? null} as bigint)
      where id = ${state.id}`.execute(db);
    for (const push of applied.push) await this.#queueContinuation(connection, db, push, now);
  }

  /** A continuation as a job, due now. A priority is dropped on a table without the column: the continuation must still be queued. */
  async #queueContinuation(connection: Used & { column: boolean }, db: Connection<any>, push: StoredPush, now: number): Promise<void> {
    await this.#insert(connection, db, { queue: push.queue, payload: withAvailableAt(push.payload, now), delaySeconds: 0, ...(connection.column && push.priority !== undefined ? { priority: push.priority } : {}) });
  }

  readonly #store: QueueComposition = {
    create: async (batches: readonly NewBatch[], jobs: readonly QueuedPush[]) => {
      const connection = await this.#use();
      const now = this.#clock.now();
      const seen = new Set<string>();
      for (const batch of batches) {
        const problem = newBatchProblem(batch);
        if (problem !== undefined) throw new QueueError(problem);
        if (seen.has(batch.id)) throw new QueueError(`The batch ${batch.id} exists already.`);
        seen.add(batch.id);
        if (batch.members?.some(({ job }) => job.length > MAX_JOB_NAME)) throw new QueueError(`The job name of a member of a flow is at most ${MAX_JOB_NAME} characters.`);
      }
      // Every delay and priority is checked before the first statement.
      const available = jobs.map(({ delaySeconds }) => availableAtOf(now, delaySeconds));
      const priorities = jobs.map(({ priority }) => this.#priority(priority, connection.column));
      const started = batches.map((batch) => startBatch(batch, now));
      const { sql } = connection;
      const size = Math.floor(PARAMETERS[connection.driver] / 4);
      await this.#within(connection, async (db) => {
        if (started.length > 0) {
          const { rows } = await sql<{ id: string }>`select id from job_batches where id in (${sql.join(started.map(({ state }) => state.id))})`.execute(db);
          if (rows[0] !== undefined) throw new QueueError(`The batch ${rows[0].id} exists already.`);
        }
        for (const { state, push, members } of started) {
          await sql`insert into job_batches (id, kind, name, total_jobs, pending_jobs, failed_jobs, options, created_at, cancelled_at, finished_at)
            values (${state.id}, ${state.kind}, ${state.name ?? null}, cast(${state.totalJobs} as integer), cast(${state.pendingJobs} as integer), cast(${state.failedJobs} as integer), ${JSON.stringify(state)},
              cast(${state.createdAt} as bigint), cast(${state.cancelledAt ?? null} as bigint), cast(${state.finishedAt ?? null} as bigint))`.execute(db);
          for (let at = 0; at < members.length; at += size) {
            const rows = members.slice(at, at + size).map(({ member, job }, index) => sql`(${state.id}, ${member}, ${job}, cast(${at + index} as integer), 'pending', null)`);
            await sql`insert into job_batch_members (batch_id, member, job, "position", state, failed_job_id) values ${sql.join(rows)}`.execute(db);
          }
          for (const continuation of push) await this.#queueContinuation(connection, db, continuation, now);
        }
        await this.#insertRows(connection, db, jobs, available, priorities, now);
      });
    },

    find: async (id: string): Promise<StoredBatch | undefined> => {
      if (!isCompositionId(id)) return undefined;
      const { db, sql, driver: stored, requireDriver } = await use(this.#connection, this.#cache);
      const driver = requireDriver(stored, PORTED, BATCHES);
      // One statement, so the counters and the members are one snapshot.
      const { rows } = await findStatement(sql, id, driver).execute(db);
      const head = rows[0];
      if (head?.part !== 0 || head.options === null) return undefined;
      const state = batchStateOf(id, head.options);
      const entries = rows.slice(1).flatMap((row) => (row.member === null || row.job === null ? [] : [{ member: row.member, job: row.job, state: row.state, failed: row.state === 'failed' ? row.failed_job_id : null }]));
      const failed = entries.flatMap(({ failed: job }) => (job === null ? [] : [job]));
      return toStoredBatch(state, failed, state.kind === 'flow' ? entries.map(({ member, job, state: stored, failed: failedJob }): StoredMember => ({ id: member, job, state: stored === 'done' ? 'done' : stored === 'failed' && failedJob !== null ? 'failed' : 'pending' })) : undefined);
    },

    state: async (id: string): Promise<StoredBatchState | undefined> => {
      if (!isCompositionId(id)) return undefined;
      const { db, sql, driver, requireDriver } = await use(this.#connection, this.#cache);
      requireDriver(driver, PORTED, BATCHES);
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
        const applied = await this.#apply(connection, db, id, { type: 'parentReopened' }, now, { takeLock: true }).catch((error: unknown) => Promise.reject(refusalOf(error)));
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
      const { db, sql, driver, requireDriver } = await use(this.#connection, this.#cache);
      requireDriver(driver, PORTED, BATCHES);
      const { rows } = await resultStatement(sql, { id, now: this.#clock.now() }).execute(db);
      return rows[0] === undefined ? undefined : resultOf(rows[0]);
    },

    results: async (batch: string): Promise<StoredResult[]> => {
      if (!isCompositionId(batch)) return [];
      const { db, sql, driver, requireDriver } = await use(this.#connection, this.#cache);
      requireDriver(driver, PORTED, BATCHES);
      // One statement, so the flow and its results are one snapshot.
      const { rows } = await resultsStatement(sql, batch).execute(db);
      const head = rows[0];
      if (head?.part !== 0 || head.options === null || batchStateOf(batch, head.options).kind !== 'flow') return [];
      return rows.slice(1).map((row) => resultOf({ uuid: row.uuid!, batch_id: row.batch_id, job: row.job!, result: row.result!, expires_at: row.expires_at! }));
    },

    prune: async (options: PruneBatchesOptions): Promise<{ batches: number; results: number }> => {
      const cutoffs = [options.finishedBefore, options.failedBefore, options.cancelledBefore, options.unfinishedBefore];
      if (![options.now, ...cutoffs].every((time, at) => (time === undefined && at > 0) || (Number.isSafeInteger(time) && time! >= 0))) throw new QueueError('Pruning takes whole epoch milliseconds of 0 or more.');
      const connection = await this.#use();
      const { sql } = connection;
      const driver = connection.requireDriver(connection.driver, PORTED, BATCHES);
      let batches = 0;
      // The statements read a superset, and `batchDueForPrune` judges each batch under the lock: finished batches before the later of `finishedBefore` and `failedBefore`,
      // cancelled ones before `cancelledBefore`, unfinished ones before the latest of `unfinishedBefore`, `failedBefore` and `finishedBefore` (the parent of a cancelled flow may end or fail
      // before its children end, and the flow then goes by `finishedBefore` or `failedBefore`), and finished flows before the latest cutoff, because a flow is judged by its parent, which ends after the flow.
      const latest = (...times: (number | undefined)[]) => (times.every((time) => time === undefined) ? undefined : Math.max(...times.map((time) => time ?? Number.NEGATIVE_INFINITY)));
      const all = latest(options.finishedBefore, options.failedBefore, options.cancelledBefore, options.unfinishedBefore);
      for (const [kind, before] of [['finished', latest(options.finishedBefore, options.failedBefore)], ['cancelled', options.cancelledBefore], ['unfinished', latest(options.unfinishedBefore, options.failedBefore, options.finishedBefore)], ['flows', all]] as const) {
        if (before === undefined) continue;
        const { rows } = await pruneBatchesStatement(sql, kind, before).execute(connection.db);
        const ids = rows.map((row) => row.id).filter(isCompositionId);
        for (let at = 0; at < ids.length; at += PRUNE_CHUNK) {
          const chunk = ids.slice(at, at + PRUNE_CHUNK);
          batches += await this.#within(connection, async (db) => {
            // The batch rows are locked first, in the order everything else locks them (batch, then member), and judged under the lock: a batch another release
            // rewrote since the ids were read belongs to that release, one a worker is settling is waited for, and one that finished since is due only by what it is now.
            if (driver === 'sqlite') await sql`update job_batches set id = id where id in (${sql.join(chunk)})`.execute(db);
            const locked = await sql<{ id: string; options: string }>`select id, options from job_batches where id in (${sql.join(chunk)}) order by id ${driver === 'pgsql' ? sql`for update` : sql``}`.execute(db);
            const kept = locked.rows.filter((row) => {
              const state = readStoredState(row.options);
              return state?.id === row.id && batchDueForPrune(state, options);
            }).map((row) => row.id);
            if (kept.length === 0) return 0;
            const removed = await sql`delete from job_batches where id in (${sql.join(kept)})`.execute(db);
            await sql`delete from job_batch_members where batch_id in (${sql.join(kept)})`.execute(db);
            return Number(removed.numAffectedRows ?? 0n);
          });
        }
      }
      const results = await this.#turn(async () => Number((await pruneResultsStatement(sql, options.now).execute(connection.db)).numAffectedRows ?? 0n));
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
      const run = () => sql`delete from jobs where id = ${asBigint(sql, driver, id)} and attempts = ${asInteger(sql, driver, job.attempts)} and reserved_at is not null`.execute(db);
      // Repeated after a deadlock only as a statement of its own: inside the transaction `through` (the acknowledgement and the next jobs) a victim lost all of it, and the caller is told.
      const result = await (through === undefined ? retryStatement(connection, run) : run());
      return result.numAffectedRows === 1n;
    }
    const result = await sql`delete from jobs where id = cast(${Number(job.id)} as bigint) and attempts = cast(${job.attempts} as integer) and reserved_at is not null`.execute(db);
    return result.numAffectedRows === 1n;
  }
}

/**
 * What a driver that offers no store of batches, flows and results says about it: the missing tables of a database driver (what to run), MySQL's lack of SQL for
 * them, or a driver without a store. For the texts of the worker and the queue.
 */
export async function noStoreReason(driver: unknown): Promise<string> {
  if (!(driver instanceof DatabaseQueueDriver)) return 'its driver has no store for them.';
  return (await driver.onMysql()) ? 'there is no SQL for them on MySQL yet.' : `the tables ${COMPOSITION_TABLES_MISSING}`;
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
      this.#shapeChecked ??= requireShape(connection.db, connection.sql, FAILED_JOBS_TABLE, 'QUEUE_FAILED_DRIVER=database').catch((error: unknown) => {
        this.#shapeChecked = undefined;
        throw error;
      });
      await this.#shapeChecked;
    }
    return connection;
  }

  async record(job: FailedJob): Promise<void> {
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
            values (${job.uuid}, ${job.connection}, ${job.queue}, ${job.job}, ${job.payload}, ${job.exception}, ${asBigint(sql, driver, job.failedAt)})`.execute(trx);
        } catch (error) {
          if (!connection.isUniqueViolation(error)) throw error;
          const updated = await sql`update failed_jobs set connection = ${job.connection}, queue = ${job.queue}, job = ${job.job},
            payload = ${job.payload}, exception = ${job.exception}, failed_at = ${asBigint(sql, driver, job.failedAt)} where uuid = ${job.uuid}`.execute(trx);
          // An invariant, not a case: the failed insert holds a shared lock on the row, so the update matches it; never answer a recording that wrote nothing.
          if (updated.numAffectedRows !== 1n) throw new QueueError(`The failed job ${job.uuid} exists but could not be updated. Nothing was changed.`);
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

  async forget(uuid: string): Promise<boolean> {
    const { db, sql, driver } = await this.#use();
    onlyStrings(driver, [uuid], 'The uuid of a failed job');
    const result = await sql`delete from failed_jobs where uuid = ${uuid}`.execute(db);
    return result.numAffectedRows === 1n;
  }

  /** Removes the row of `job.uuid` only while it is still `job`: same `failedAt`, `payload` and `exception`. Not on `FailedJobStore`: `queue:retry` uses it for the built-in stores. */
  async forgetIfUnchanged(job: FailedJob): Promise<boolean> {
    const { db, sql, driver } = await this.#use();
    onlyStrings(driver, [job.uuid], 'The uuid of a failed job');
    onlyStrings(driver, [job.payload, job.exception], 'The payload and the exception of a failed job');
    // `cast(5.4 as signed)` rounds to 5: only a whole number can be the time a job failed at.
    if (driver === 'mysql' && !Number.isSafeInteger(job.failedAt)) throw new QueueError('The time a failed job failed at must be a whole number of milliseconds: MySQL would round it and match another row.');
    const result = await sql`delete from failed_jobs where uuid = ${job.uuid} and failed_at = ${asBigint(sql, driver, job.failedAt)} and payload = ${job.payload} and exception = ${job.exception}`.execute(db);
    return result.numAffectedRows === 1n;
  }

  async flush(): Promise<number> {
    const { db, sql } = await this.#use();
    const result = await sql`delete from failed_jobs`.execute(db);
    return Number(result.numAffectedRows ?? 0n);
  }

  async prune(before: number): Promise<number> {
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
  return { uuid: row.uuid, connection: row.connection, queue: row.queue, job: row.job, payload: row.payload, exception: row.exception, failedAt: Number(row.failed_at) };
}
