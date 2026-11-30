import { SystemClock, type Clock } from '@marmeon/core';
import type { Connection } from '@marmeon/database';
import type { FailedJob, FailedJobStore, PushOptions, QueueCounts, QueuedPush, QueueDriver, ReleaseOptions, ReservedJob } from '../driver.ts';
import { availableAtOf, withReleaseFields } from '../driver.ts';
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

/** The database drivers the queue's and the failed-job store's SQL is written for: every caller that hands them a connection checks against this list. */
export const DATABASE_QUEUE_DRIVERS = ['sqlite', 'pgsql'] as const;

/** What `QUEUE_DRIVER=database` says of a connection on a driver the queue has no SQL for. */
export const QUEUE_DATABASE_DRIVER = { what: 'QUEUE_DRIVER=database', instead: 'use QUEUE_DRIVER=redis or sync' };
/** What `QUEUE_FAILED_DRIVER=database` says of a connection on a driver the store has no SQL for. */
export const FAILED_DATABASE_DRIVER = {
  what: 'QUEUE_FAILED_DRIVER=database',
  instead: 'set QUEUE_FAILED_DRIVER=null, or QUEUE_FAILED_CONNECTION to a sqlite or pgsql connection',
};

/** A connection of @marmeon/database — or a transaction of one (`queue.using(trx)`). */
export interface DatabaseQueueConnection {
  readonly db: Connection<any>;
  readonly driver: (typeof DATABASE_QUEUE_DRIVERS)[number];
  /** Whether the current call chain runs inside a `transaction()` of this connection — `db` then writes into it. */
  readonly inTransaction?: () => boolean;
  /**
   * Runs `work` in a transaction of its own on this connection (`connections.transaction()`: `db` joins it) — for
   * steps that must happen together, like acknowledging a job and queuing the next of its chain. Without it, Kysely's
   * `db.transaction()` with its `trx`.
   */
  readonly transaction?: <R>(work: () => Promise<R>) => Promise<R>;
  /**
   * Whether the jobs table has an integer column `priority` (the migration `marmeon make:queue-table` writes adds it), read exactly from the
   * connection's schema metadata. Without it the connection counts as a table without the column: the driver claims in the order of a
   * table without priorities and refuses a priority. A rejection is passed on, never taken for `false`. The answer may be `{ found, keep }`:
   * with `keep: false` (a transaction of this process is changing the schema) the driver does not remember it.
   */
  readonly hasPriority?: (through?: Connection<any>) => Promise<boolean | { readonly found: boolean; readonly keep: boolean }>;
}

/** What a dispatch with a priority is told while the jobs table has no integer column for it that this process knows of. */
export const PRIORITY_COLUMN_MISSING =
  'has no integer column `priority` that this process knows of: run marmeon make:queue-table (or marmeon publish @marmeon/queue, if your app publishes the queue\'s migrations) and marmeon migrate (rename a column `priority` of your own first), then restart the processes that dispatch or work jobs.';

/** The most values one statement binds. */
const PARAMETERS = { sqlite: 32_766, pgsql: 65_535 } satisfies Record<DatabaseQueueConnection['driver'], number>;

type Sql = (typeof import('@marmeon/database'))['sql'];

async function use(connection: () => Promise<DatabaseQueueConnection>, cache: { sql?: Promise<Sql> }): Promise<DatabaseQueueConnection & { sql: Sql }> {
  // Imported here, not at the top: @marmeon/database is an optional peer of the queue.
  cache.sql ??= import('@marmeon/database').then((module) => module.sql);
  const [resolved, sql] = await Promise.all([connection(), cache.sql]);
  return { ...resolved, sql };
}

/** The index the fair claim needs (`make:queue-table`'s migration creates it). */
export const FAIR_CLAIM_INDEX = 'jobs_reserved_at_available_at_id_index';
/** The index of every claim once `jobs` has a priority: a queue's priorities, and under each the jobs by when they became due. */
export const PRIORITY_HEAD_INDEX = 'jobs_queue_reserved_at_priority_available_at_id_index';

/** `for update skip locked` where the database has it: one entry per driver the queue runs on. */
function skipLocked(sql: Sql, driver: DatabaseQueueConnection['driver']) {
  return ({ pgsql: sql`for update skip locked`, sqlite: sql`` } satisfies Record<DatabaseQueueConnection['driver'], unknown>)[driver];
}

/**
 * The claim of `reserveAny` on a table without the column `priority`: one `UPDATE` whose row is the first of two subqueries — an expired
 * claim (a worker died), else the oldest due job — each `LIMIT 1` (`FOR UPDATE SKIP LOCKED` on Postgres), joined by `coalesce` (the second
 * runs only when the first found nothing). Not one `WHERE (reserved_at IS NULL AND available_at <= now) OR reserved_at <= expired`: an `OR`
 * over two ranges cannot walk one index in order, so both databases would read every due row and sort them. Both subqueries order
 * by all three columns of {@link FAIR_CLAIM_INDEX}: Postgres does not treat `reserved_at IS NULL` as an equality, so
 * `ORDER BY available_at, id` alone makes it sort again. Exported for the EXPLAIN test.
 */
export function claimAnyStatement(sql: Sql, driver: DatabaseQueueConnection['driver'], { now, expired, except }: { now: number; expired: number; except: readonly string[] }) {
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
function headsOf(sql: Sql, driver: DatabaseQueueConnection['driver'], { now, excluded, skipped }: { now: number; excluded: readonly number[]; skipped: ReturnType<Sql> }) {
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
function pickAny(sql: Sql, driver: DatabaseQueueConnection['driver'], { now, expired, except, excluded }: { now: number; expired: number; except: readonly string[]; excluded: readonly number[] }) {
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
function pickQueue(sql: Sql, driver: DatabaseQueueConnection['driver'], { queue, now, expired, excluded }: { queue: string; now: number; expired: number; excluded: readonly number[] }) {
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
export function pickAnyStatement(sql: Sql, driver: DatabaseQueueConnection['driver'], args: { now: number; expired: number; except: readonly string[]; excluded?: readonly number[] }) {
  return sql<{ id: number | string | null }>`select ${pickAny(sql, driver, { excluded: [], ...args })} as id`;
}

/** What `reserve` picks from one queue on a table with the column `priority`: the id, or null. Exported for the EXPLAIN test. */
export function pickQueueStatement(sql: Sql, driver: DatabaseQueueConnection['driver'], args: { queue: string; now: number; expired: number; excluded?: readonly number[] }) {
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
  driver: DatabaseQueueConnection['driver'],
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
 */
export class DatabaseQueueDriver implements QueueDriver {
  readonly #connection: () => Promise<DatabaseQueueConnection>;
  readonly #clock: Clock;
  readonly #retryAfterSeconds: number;
  readonly #cache: { sql?: Promise<Sql> } = {};
  #column: Promise<boolean> | undefined;

  /**
   * `connection`: resolved on first use (the driver is built before the database package boots).
   * `retryAfterSeconds`: seconds after which a claimed job counts as abandoned (its worker died) and is claimed again.
   */
  constructor(connection: DatabaseQueueConnection | (() => Promise<DatabaseQueueConnection>), options: { retryAfterSeconds: number; clock?: Clock }) {
    this.#connection = typeof connection === 'function' ? connection : async () => connection;
    this.#clock = options.clock ?? new SystemClock();
    this.#retryAfterSeconds = options.retryAfterSeconds;
  }

  /** The same driver, writing through `db` — a transaction: its dispatches commit or roll back with it. It knows about the column from this driver. */
  using(db: Connection<any>): DatabaseQueueDriver {
    const outer = this.#connection;
    return new DatabaseQueueDriver(async () => ({ db, driver: (await outer()).driver, inTransaction: () => true, hasPriority: (through) => this.priorities(through ?? db) }), {
      retryAfterSeconds: this.#retryAfterSeconds,
      clock: this.#clock,
    });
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

  /** The connection, and whether `jobs` has the column — asked first by every operation. */
  async #use(): Promise<DatabaseQueueConnection & { sql: Sql; column: boolean }> {
    const connection = await use(this.#connection, this.#cache);
    return { ...connection, column: await this.priorities(connection.db) };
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

  async push(queue: string, payload: string, delaySeconds: number, options: PushOptions = {}): Promise<string> {
    const { db, sql, column } = await this.#use();
    const priority = this.#priority(options.priority, column);
    return this.#insert(db, sql, { queue, payload, delaySeconds, ...(column ? { priority } : {}) }, column);
  }

  /**
   * The jobs in multi-row inserts, as many rows each as the database's limit of bound parameters allows. Inside a transaction (the
   * app's, or `using(trx)`) the chunks are part of it; otherwise they run in one of their own — all jobs or none. One chunk is one
   * statement and needs none.
   */
  async pushMany(entries: readonly QueuedPush[]): Promise<void> {
    if (entries.length === 0) return;
    const connection = await this.#use();
    const now = this.#clock.now();
    // Every delay and priority is checked before the first statement, so a refused entry leaves no part of the batch behind.
    const available = entries.map(({ delaySeconds }) => availableAtOf(now, delaySeconds));
    const priorities = entries.map(({ priority }) => this.#priority(priority, connection.column));
    // Four bound values per row (five with the priority); the attempts and the claim are literals.
    const size = Math.floor(PARAMETERS[connection.driver] / (connection.column ? 5 : 4));
    const insert = async (db: Connection<any>) => {
      for (let at = 0; at < entries.length; at += size) {
        const rows = entries.slice(at, at + size).map(({ queue, payload }, index) =>
          connection.column
            ? connection.sql`(${queue}, ${payload}, cast(${priorities[at + index]!} as integer), 0, null, cast(${available[at + index]!} as bigint), cast(${now} as bigint))`
            : connection.sql`(${queue}, ${payload}, 0, null, cast(${available[at + index]!} as bigint), cast(${now} as bigint))`,
        );
        const columns = connection.column ? connection.sql`queue, payload, priority, attempts, reserved_at, available_at, created_at` : connection.sql`queue, payload, attempts, reserved_at, available_at, created_at`;
        await connection.sql`insert into jobs (${columns}) values ${connection.sql.join(rows)}`.execute(db);
      }
    };
    if (connection.inTransaction?.() || entries.length <= size) return insert(connection.db);
    if (connection.transaction) return connection.transaction(() => insert(connection.db));
    return connection.db.transaction().execute(insert);
  }

  async #insert(db: Connection<any>, sql: Sql, { queue, payload, delaySeconds, priority }: QueuedPush, column: boolean): Promise<string> {
    const now = this.#clock.now();
    const availableAt = availableAtOf(now, delaySeconds);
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
    const { db, sql, driver, column } = await this.#use();
    for (const queue of queues) {
      const now = this.#clock.now();
      const expired = now - this.#retryAfterSeconds * 1000;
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
    const { db, sql, driver, column } = await this.#use();
    const now = this.#clock.now();
    const expired = now - this.#retryAfterSeconds * 1000;
    const row = column
      ? await claimPicked(db, sql, driver, (excluded) => pickAny(sql, driver, { now, expired, except, excluded }), { now, expired, except })
      : (await claimAnyStatement(sql, driver, { now, expired, except }).execute(db)).rows[0];
    return row ? { id: String(row.id), queue: row.queue, payload: row.payload, attempts: Number(row.attempts), reservedAt: now } : undefined;
  }

  async ack(job: ReservedJob, next: readonly QueuedPush[] = []): Promise<boolean> {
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
      for (const [index, push] of next.entries()) await this.#insert(db, connection.sql, { ...push, priority: checked[index]! }, connection.column);
      return true;
    };
    if (connection.inTransaction?.()) return handOff(connection.db);
    if (connection.transaction) return connection.transaction(() => handOff(connection.db));
    return connection.db.transaction().execute((trx) => handOff(trx));
  }

  async release(job: ReservedJob, delaySeconds: number, options: ReleaseOptions = {}): Promise<boolean> {
    const { db, sql } = await use(this.#connection, this.#cache);
    const availableAt = availableAtOf(this.#clock.now(), delaySeconds);
    const attempts = options.refund ? job.attempts - 1 : job.attempts;
    const result = await sql`update jobs set reserved_at = null, available_at = cast(${availableAt} as bigint),
      attempts = cast(${attempts} as integer), payload = ${withReleaseFields(job.payload, options)}
      where id = cast(${Number(job.id)} as bigint) and attempts = cast(${job.attempts} as integer) and reserved_at is not null`.execute(db);
    return result.numAffectedRows === 1n;
  }

  async fail(job: ReservedJob): Promise<boolean> {
    return this.#delete(job);
  }

  /** The claim holds from now on: `reserved_at` is what an expired claim is measured from. Only for this claim's token (`attempts`). */
  async extend(job: ReservedJob): Promise<boolean> {
    const { db, sql } = await use(this.#connection, this.#cache);
    const result = await sql`update jobs set reserved_at = cast(${this.#clock.now()} as bigint)
      where id = cast(${Number(job.id)} as bigint) and attempts = cast(${job.attempts} as integer) and reserved_at is not null`.execute(db);
    return result.numAffectedRows === 1n;
  }

  async size(queue: string): Promise<number> {
    const { db, sql } = await use(this.#connection, this.#cache);
    const { rows } = await sql<{ count: number | string }>`select count(*) as count from jobs where queue = ${queue}`.execute(db);
    return Number(rows[0]?.count ?? 0);
  }

  async clear(queue: string): Promise<number> {
    const { db, sql } = await use(this.#connection, this.#cache);
    // Never a claimed row, also not an expired claim: judging expiry here would use this process's clock and retryAfterSeconds, and could
    // delete a job a worker still runs for good.
    const result = await sql`delete from jobs where queue = ${queue} and reserved_at is null`.execute(db);
    return Number(result.numAffectedRows ?? 0n);
  }

  async counts(queue: string): Promise<QueueCounts> {
    const { db, sql } = await use(this.#connection, this.#cache);
    const now = this.#clock.now();
    const { rows } = await sql<{ ready: number | string | null; delayed: number | string | null; reserved: number | string | null }>`select
        sum(case when reserved_at is null and available_at <= cast(${now} as bigint) then 1 else 0 end) as ready,
        sum(case when reserved_at is null and available_at > cast(${now} as bigint) then 1 else 0 end) as delayed,
        sum(case when reserved_at is not null then 1 else 0 end) as reserved
      from jobs where queue = ${queue}`.execute(db);
    const row = rows[0];
    return { ready: Number(row?.ready ?? 0), delayed: Number(row?.delayed ?? 0), reserved: Number(row?.reserved ?? 0) };
  }

  async queues(): Promise<string[]> {
    const { db, sql } = await use(this.#connection, this.#cache);
    const { rows } = await sql<{ queue: string }>`select distinct queue from jobs order by queue`.execute(db);
    return rows.map((row) => row.queue);
  }

  async #delete(job: ReservedJob, through?: Connection<any>): Promise<boolean> {
    const connection = await use(this.#connection, this.#cache);
    const { sql } = connection;
    const db = through ?? connection.db;
    const result = await sql`delete from jobs where id = cast(${Number(job.id)} as bigint) and attempts = cast(${job.attempts} as integer) and reserved_at is not null`.execute(db);
    return result.numAffectedRows === 1n;
  }
}

/** Failed jobs in `failed_jobs` (from `marmeon make:queue-table`). */
export class DatabaseFailedJobStore implements FailedJobStore {
  readonly #connection: () => Promise<DatabaseQueueConnection>;
  readonly #cache: { sql?: Promise<Sql> } = {};

  constructor(connection: DatabaseQueueConnection | (() => Promise<DatabaseQueueConnection>)) {
    this.#connection = typeof connection === 'function' ? connection : async () => connection;
  }

  async record(job: FailedJob): Promise<void> {
    const { db, sql } = await use(this.#connection, this.#cache);
    await sql`insert into failed_jobs (uuid, connection, queue, job, payload, exception, failed_at)
      values (${job.uuid}, ${job.connection}, ${job.queue}, ${job.job}, ${job.payload}, ${job.exception}, cast(${job.failedAt} as bigint))
      on conflict (uuid) do update set connection = excluded.connection, queue = excluded.queue, job = excluded.job,
        payload = excluded.payload, exception = excluded.exception, failed_at = excluded.failed_at`.execute(db);
  }

  async all(): Promise<FailedJob[]> {
    const { db, sql } = await use(this.#connection, this.#cache);
    const { rows } = await sql<Row>`select * from failed_jobs order by failed_at desc, uuid`.execute(db);
    return rows.map(fromRow);
  }

  async find(uuid: string): Promise<FailedJob | undefined> {
    const { db, sql } = await use(this.#connection, this.#cache);
    const { rows } = await sql<Row>`select * from failed_jobs where uuid = ${uuid}`.execute(db);
    return rows[0] ? fromRow(rows[0]) : undefined;
  }

  async forget(uuid: string): Promise<boolean> {
    const { db, sql } = await use(this.#connection, this.#cache);
    const result = await sql`delete from failed_jobs where uuid = ${uuid}`.execute(db);
    return result.numAffectedRows === 1n;
  }

  async flush(): Promise<number> {
    const { db, sql } = await use(this.#connection, this.#cache);
    const result = await sql`delete from failed_jobs`.execute(db);
    return Number(result.numAffectedRows ?? 0n);
  }

  async prune(before: number): Promise<number> {
    const { db, sql } = await use(this.#connection, this.#cache);
    const result = await sql`delete from failed_jobs where failed_at < cast(${before} as bigint)`.execute(db);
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
