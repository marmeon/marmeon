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
   * table without priorities and refuses a priority. A rejection is passed on, never taken for `false`.
   */
  readonly hasPriority?: () => Promise<boolean>;
}

/** What a dispatch with a priority is told while the jobs table has no column for it. */
export const PRIORITY_COLUMN_MISSING = 'has no priority column yet: run marmeon make:queue-table (or marmeon publish @marmeon/queue, if your app publishes the queue\'s migrations) and marmeon migrate.';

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
/** The index of a claim by queue once `jobs` has a priority: a queue's jobs by priority, then by arrival. */
export const PRIORITY_QUEUE_INDEX = 'jobs_queue_priority_id_index';
/** The index that gives the first due job of one queue by priority, then by when it became due. */
export const PRIORITY_HEAD_INDEX = 'jobs_queue_reserved_at_priority_available_at_id_index';

/** `for update skip locked` where the database has it: one entry per driver the queue runs on. */
function skipLocked(sql: Sql, driver: DatabaseQueueConnection['driver']) {
  return ({ pgsql: sql`for update skip locked`, sqlite: sql`` } satisfies Record<DatabaseQueueConnection['driver'], unknown>)[driver];
}

/**
 * The claim of `reserveAny`: one `UPDATE` whose row is the first of two subqueries — an expired claim (a worker died), else the
 * oldest due job — each `LIMIT 1` (`FOR UPDATE SKIP LOCKED` on Postgres), joined by `coalesce` (the second runs only when the
 * first found nothing). Not one `WHERE (reserved_at IS NULL AND available_at <= now) OR reserved_at <= expired`: an `OR` over
 * two ranges cannot walk one index in order, so both databases would read every due row and sort them. Both subqueries order
 * by all three columns of {@link FAIR_CLAIM_INDEX}: Postgres does not treat `reserved_at IS NULL` as an equality, so
 * `ORDER BY available_at, id` alone makes it sort again. Exported for the EXPLAIN test.
 *
 * With `priority` (the jobs table has the column) the second subquery changes: every queue offers its head — its due job with the
 * lowest `(priority, available_at, id)` — and the head that became due first goes out. The queues come from a skip scan of
 * {@link PRIORITY_HEAD_INDEX} (`min(queue)` above the last queue found, one seek each) and each head is one seek of the same index,
 * so the work is the number of queues times a seek, whatever the backlog: a job with a large number cannot make the statement read
 * the queue's rows behind it, and no step sorts the due jobs. A seek passes over the jobs of its queue that are not due yet and have a
 * lower number, as a filter of the index, never as a sort. Only the heads are compared, and by two aggregates, not a sort. On
 * Postgres each head is locked where it is chosen (`FOR UPDATE SKIP LOCKED` repeating the whole condition of a due job, so a row another
 * worker claimed meanwhile is dropped when it is locked, and a locked head hands over to the next job of its queue); the locks last for
 * the statement, which updates one of the heads.
 */
export function claimAnyStatement(
  sql: Sql,
  driver: DatabaseQueueConnection['driver'],
  { now, expired, except, priority = false }: { now: number; expired: number; except: readonly string[]; priority?: boolean },
) {
  const lock = skipLocked(sql, driver);
  const others = except.length === 0 ? sql`` : sql`and queue not in (${sql.join(except)})`;
  if (priority) {
    const skipped = except.length === 0 ? sql`` : sql`and name not in (${sql.join(except)})`;
    return sql<{ id: number | string; queue: string; payload: string; attempts: number | string }>`update jobs
      set reserved_at = cast(${now} as bigint), attempts = attempts + 1
      where id = coalesce(
        (select id from jobs where reserved_at <= cast(${expired} as bigint) ${others}
          order by reserved_at, available_at, id limit 1 ${lock}),
        (with recursive queues(name) as (
            select min(queue) from jobs
            union all
            select (select min(queue) from jobs where queue > queues.name) from queues where name is not null
          ),
          heads(id) as materialized (
            select (select id from jobs
                where queue = queues.name and reserved_at is null and available_at <= cast(${now} as bigint)
                order by reserved_at, priority, available_at, id limit 1 ${lock})
              from queues where name is not null ${skipped}
          ),
          due(id, available_at) as materialized (
            select id, (select available_at from jobs where jobs.id = heads.id) from heads where id is not null
          )
          select min(id) from due where available_at = (select min(available_at) from due))
      )
      returning id, queue, payload, attempts`;
  }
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

/**
 * The claim of `reserve` for one queue once `jobs` has a priority: the claimable job (due, or with an expired claim — it competes with
 * its own priority) with the lowest `(priority, id)`, through {@link PRIORITY_QUEUE_INDEX} in that order with the claimability as a filter, so
 * nothing is sorted. On Postgres the locking level holds the whole condition. Exported for the EXPLAIN test.
 */
export function claimQueueStatement(sql: Sql, driver: DatabaseQueueConnection['driver'], { queue, now, expired }: { queue: string; now: number; expired: number }) {
  return sql<{ id: number | string; queue: string; payload: string; attempts: number | string }>`update jobs
      set reserved_at = cast(${now} as bigint), attempts = attempts + 1
      where id = (
        select id from jobs
        where queue = ${queue} and ((reserved_at is null and available_at <= cast(${now} as bigint)) or reserved_at <= cast(${expired} as bigint))
        order by priority, id
        limit 1 ${skipLocked(sql, driver)}
      )
      returning id, queue, payload, attempts`;
}

/**
 * Jobs in the app's database (`QUEUE_DRIVER=database`) — the table `jobs`.
 *
 * **The claim is one atomic statement across any number of workers:** `UPDATE jobs … WHERE id = (SELECT id … LIMIT 1)` —
 * on Postgres with `FOR UPDATE SKIP LOCKED` (a row another worker claims is skipped, never taken twice); on SQLite the write
 * statement takes the single write lock before it reads (a `BEGIN` + `SELECT` + `UPDATE` would read before the lock). A
 * claim counts the attempt; `ack` and `release` act only while the claim is still this worker's (`attempts` unchanged), so
 * a worker whose claim expired cannot touch the job another worker holds now. A worker without `--queue` claims with
 * `reserveAny` ({@link claimAnyStatement}). A dispatch inside `connections.transaction()` on the same connection is part
 * of that transaction.
 *
 * **Priorities need the column `priority`** (the migration `marmeon make:queue-table` writes): {@link priorities} says whether the table
 * has it, found once per driver in the connection's schema metadata and then kept — a process notices a migration that ran after its
 * start when it restarts. With the column every claim takes the lowest `(priority, …)` first, within a queue only: see {@link claimQueueStatement}
 * and {@link claimAnyStatement}. Without it every statement is the one of a table that never had priorities, and a priority is refused.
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
    return new DatabaseQueueDriver(async () => ({ db, driver: (await outer()).driver, inTransaction: () => true, hasPriority: () => this.priorities() }), {
      retryAfterSeconds: this.#retryAfterSeconds,
      clock: this.#clock,
    });
  }

  /**
   * Whether the jobs table has the column `priority`: exactly what the connection's schema metadata says, asked once and kept (a failing
   * load is not kept, it throws like any other operation). A connection that cannot tell counts as a table without it.
   */
  priorities(): Promise<boolean> {
    if (this.#column) return this.#column;
    const asked = this.#connection()
      .then(async (connection) => (await connection.hasPriority?.()) === true)
      .catch((error: unknown) => {
        if (this.#column === asked) this.#column = undefined;
        throw error;
      });
    return (this.#column = asked);
  }

  /** The connection, and whether `jobs` has the column — asked first by every operation. */
  async #use(): Promise<DatabaseQueueConnection & { sql: Sql; column: boolean }> {
    const connection = await use(this.#connection, this.#cache);
    return { ...connection, column: await this.priorities() };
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
      const { rows } = await (column
        ? claimQueueStatement(sql, driver, { queue, now, expired })
        : sql<{ id: number | string; queue: string; payload: string; attempts: number | string }>`update jobs
          set reserved_at = cast(${now} as bigint), attempts = attempts + 1
          where id = (
            select id from jobs
            where queue = ${queue} and ((reserved_at is null and available_at <= cast(${now} as bigint)) or reserved_at <= cast(${expired} as bigint))
            order by id
            limit 1 ${skipLocked(sql, driver)}
          )
          returning id, queue, payload, attempts`).execute(db);
      const row = rows[0];
      if (row) return { id: String(row.id), queue: row.queue, payload: row.payload, attempts: Number(row.attempts), reservedAt: now };
    }
    return undefined;
  }

  /**
   * The oldest due job of every queue (but `except`; with the priority column the head of each queue, see {@link claimAnyStatement}) in ONE statement — an idle round asks the database once, whatever
   * the number of queues, and a queue that appears later is taken at once. Expired claims (a worker died) come first, then
   * jobs by when they became due. See {@link claimAnyStatement} for why the statement looks the way it does.
   */
  async reserveAny(except: readonly string[] = []): Promise<ReservedJob | undefined> {
    const { db, sql, driver, column } = await this.#use();
    const now = this.#clock.now();
    const { rows } = await claimAnyStatement(sql, driver, { now, expired: now - this.#retryAfterSeconds * 1000, except, priority: column }).execute(db);
    const row = rows[0];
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
