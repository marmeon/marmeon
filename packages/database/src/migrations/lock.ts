import { hash } from 'node:crypto';
import { readlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { printable, withCode } from '@marmeon/core/internal';
import { sql, type Kysely, type MysqlPoolConnection } from 'kysely';
import { isUniqueViolation } from '../errors.ts';
import { assertLockReadable, LOCK_TABLE } from '../migration-state.ts';
import { describeConnection } from '../config.ts';
import { connectionError, DatabaseConnectionError } from '../driver.ts';
import { mysqlPool } from '../mysql.ts';
import { importPg, postgresConnection } from '../postgres.ts';
import type { Driver } from '../schema/blueprint.ts';
import { unknownDriver } from '../supported-driver.ts';

export { LOCK_TABLE };

/** The row of {@link LOCK_TABLE} that stands for "a migration is running". */
const LOCK_NAME = 'migrations';

/** Postgres: the advisory lock's key ("MMNMIGR" in ASCII), one 64-bit number for every Marmeon app on the database. */
export const ADVISORY_KEY = 0x4d4d4e4d_4d494752n;
const KEY_HIGH = Number(ADVISORY_KEY >> 32n);
const KEY_LOW = Number(ADVISORY_KEY & 0xffffffffn);

/** Prefix of the connection's `application_name` (Postgres) or `program_name` attribute (MySQL) while it holds the lock: how a waiter learns who holds it. */
const NAME_PREFIX = 'marmeon-migrate:';

/** A SQLite lock whose holder has not shown a sign of life for this long belongs to a process that died. */
export const STALE_AFTER_MS = 10 * 60 * 1000;

const POLL_MS = 200;

/**
 * `hostname:pid`, and on Linux `#<pid namespace>`: containers can share a hostname (`network_mode: host`) and still have pid
 * namespaces of their own, in which a pid proves nothing about another container's process.
 */
export function ownerOf(pid: number): string {
  let namespace = '';

  try {
    namespace = `#${/\d+/.exec(readlinkSync('/proc/self/ns/pid'))?.[0] ?? ''}`;
  } catch {
    // no /proc (macOS): the host and the pid have to do
  }

  return `${hostname()}:${pid}${namespace === '#' ? '' : namespace}`;
}

/** Who holds the lock, and since when. */
export interface LockHolder {
  /** `hostname:pid`, or `unknown` when the database does not tell. */
  readonly owner: string;
  readonly since: Date | undefined;
  /** SQLite: when the lock counts as abandoned if its holder shows no sign of life until then. */
  readonly staleAt?: Date | undefined;
}

/**
 * Another migration holds the lock and did not let go within the time to wait. `marmeon migrate` and its siblings exit with 1
 * and this message. See `docs/migrations.md#one-migration-at-a-time`.
 */
export class MigrationLockTimeoutError extends Error {
  readonly holder: LockHolder;

  constructor(holder: LockHolder) {
    super(
      withCode(
        'D8',
        `Another migration has run since ${holder.since?.toISOString() ?? 'an unknown time'} (${printable(holder.owner)}). ` +
          (holder.staleAt
            ? `If its process is gone, the lock counts as abandoned from ${holder.staleAt.toISOString()} (ten minutes after its last sign of life; at once when it ran on this host). `
            : 'If its process is gone, the lock is free as soon as the database notices. ') +
          'Otherwise wait for it, or raise --wait=<seconds>.',
      ),
    );
    this.name = 'MigrationLockTimeoutError';
    this.holder = holder;
  }
}

/**
 * The migration lost its lock while it ran: its database connection ended (Postgres, MySQL) or another migration took the lock over
 * (SQLite). The run stops before the next migration; check what the database holds before migrating again.
 */
export class MigrationLockLostError extends Error {
  constructor(reason: string) {
    super(
      withCode('D22', `The migration lock was lost: ${reason}. The run stops here; look at the database before migrating again.`),
    );
    this.name = 'MigrationLockLostError';
  }
}

/** The message of a {@link MigrationLockLostError} that quotes the driver, split around what the driver said. */
const ENDED = /^(.*?its database connection ended \()(.*)(\)\. The run stops here;.*)$/s;

/**
 * `message` of a lost or held lock for a terminal: the driver's text alone goes through `mask`, so a masked value cannot swallow the
 * advice after it; a message of another form is masked whole. @internal
 */
export function maskedLockMessage(message: string, mask: (text: string) => string): string {
  const [, before, quoted, after] = ENDED.exec(message) ?? [];

  return quoted === undefined ? mask(message) : `${before}${mask(quoted)}${after}`;
}

/** A lock that is held. */
export interface HeldLock {
  /** Lets go. */
  release(): Promise<void>;
  /**
   * Shows the holder is alive, and throws {@link MigrationLockLostError} when it no longer holds the lock. The migrator calls it
   * inside the transaction that writes its record (`on`), so a lock lost meanwhile rolls that transaction back.
   */
  heartbeat(on?: Kysely<any>): Promise<void>;
}

export interface LockOptions {
  readonly driver: Driver;
  /** Postgres and MySQL: the URL the lock's own connection opens (the app's pool is not used). */
  readonly url?: string;
  /** Postgres and MySQL: the connection's name, for the message when `pg` or `mysql2` is missing. */
  readonly connection?: string;
  /** Postgres and MySQL: how long opening the lock's connection may take (default: the URL's `connect_timeout`, else ten seconds). */
  readonly connectTimeoutMs?: number;
  /** How long to wait for another migration to end (default 60). `0` tries once. */
  readonly waitSeconds?: number;
  /** A SQLite lock that was taken over from a dead process. */
  readonly onTakeover?: (previous: LockHolder) => void;
  /** The clock — replaced in tests. */
  readonly now?: () => Date;
  /** `hostname:pid` — replaced in tests. */
  readonly owner?: string;
}

/**
 * Lets one migration at a time run on a database. Postgres: `pg_advisory_lock` on a connection of its own (outside the app's
 * pool), in a transaction that stays open for the run and ends with it or with the connection (a crashed process lets go). MySQL:
 * `GET_LOCK` on a connection of its own, named for the database (the server's locks are server-wide), held until `RELEASE_LOCK` or the end of
 * the connection. SQLite: a row in {@link LOCK_TABLE} with a heartbeat; a row
 * nobody has refreshed for {@link STALE_AFTER_MS}, or whose process on this host is gone, is taken over with a warning. See
 * `docs/migrations.md#one-migration-at-a-time`.
 */
export const MigrationLock = {
  async acquire(db: Kysely<any>, options: LockOptions): Promise<HeldLock> {
    const owner = options.owner ?? ownerOf(process.pid);
    const waitMs = (options.waitSeconds ?? 60) * 1000;

    switch (options.driver) {
      case 'pgsql':
        return acquirePostgres(options, owner, waitMs);
      case 'sqlite':
        return acquireSqlite(db, owner, waitMs, options.now ?? (() => new Date()), options.onTakeover);
      case 'mysql':
        return acquireMysql(options, owner, options.waitSeconds ?? 60);
      default:
        return unknownDriver(options.driver);
    }
  },
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function acquirePostgres(options: LockOptions, owner: string, waitMs: number): Promise<HeldLock> {
  if (options.url === undefined) throw new TypeError('The Postgres migration lock needs the connection’s url.');
  const pg = await importPg(undefined, options.connection);
  const client = new pg.Client({ ...postgresConnection(options.url, options.connectTimeoutMs), keepAlive: true });
  let lost: MigrationLockLostError | undefined;

  // Without a listener an ended connection would crash the process with an unrelated message.
  client.on('error', (error) => {
    lost ??= new MigrationLockLostError(`its database connection ended (${error.message})`);
  });
  try {
    await client.connect();
  } catch (error) {
    await client.end().catch(() => {});
    throw connectionError(
      { name: options.connection ?? 'default', target: describeConnection({ driver: 'pgsql', url: options.url }) },
      error,
    );
  }

  const key = String(ADVISORY_KEY);

  try {
    const deadline = Date.now() + waitMs;

    for (;;) {
      // A transaction lock in a transaction that stays open for the whole run: the open transaction pins the server connection,
      // also behind a connection pooler in transaction mode, where a session lock would be let go (or shared, as it is re-entrant).
      await client.query('begin');
      // Only the catalog answers the lock's queries: no schema of the role, and no temporary table, stands in for `pg_locks`.
      await client.query(`select pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);
      await client.query(`select pg_catalog.set_config('application_name', $1, true)`, [NAME_PREFIX + owner]);
      // Whether the lock was taken is the number of rows, not a boolean read: an app's own parser for booleans (global to `pg`) may turn the answer into a string.
      const taken = await client.query(
        'select 1 from (select pg_catalog.pg_try_advisory_xact_lock($1::bigint) as locked) as attempt where attempt.locked',
        [key],
      );

      if (taken.rows.length === 1) break;
      // Asked before the rollback: the pinned search path lasts as long as the transaction.
      if (Date.now() >= deadline) {
        const holder = await postgresHolder(client);

        await client.query('rollback');
        throw new MigrationLockTimeoutError(holder);
      }

      await client.query('rollback');
      await sleep(POLL_MS);
    }
  } catch (error) {
    await client.end().catch(() => {});
    throw error;
  }

  return {
    release: async () => {
      try {
        if (!lost) await client.query('rollback');
      } finally {
        await client.end().catch(() => {});
      }
    },
    // The connection being alive is not enough: ask whether this backend still holds the lock.
    heartbeat: async () => {
      if (lost) throw lost;
      let held: unknown[];

      try {
        held = (
          await client.query(
            `select 1 from pg_catalog.pg_locks where pid = pg_catalog.pg_backend_pid() and locktype = 'advisory' and granted
             and classid = ${KEY_HIGH}::oid and objid = ${KEY_LOW}::oid and objsubid = 1`,
          )
        ).rows;
      } catch (error) {
        throw lost ?? new MigrationLockLostError(`its database connection ended (${(error as Error).message})`);
      }

      if (held.length === 0) throw new MigrationLockLostError('the database no longer holds it for this connection');
    },
  };
}

async function postgresHolder(client: { query<R>(text: string): Promise<{ rows: R[] }> }): Promise<LockHolder> {
  const result = await client.query<{ application_name: string; xact_start: Date | string | null }>(`
    select a.application_name, a.xact_start from pg_catalog.pg_locks l join pg_catalog.pg_stat_activity a on a.pid = l.pid
    where l.locktype = 'advisory' and l.granted and l.database = (select oid from pg_catalog.pg_database where datname = pg_catalog.current_database())
      and l.classid = ${KEY_HIGH}::oid and l.objid = ${KEY_LOW}::oid and l.objsubid = 1 and a.pid <> pg_catalog.pg_backend_pid()
    limit 1`);
  const row = result.rows[0];
  const owner = row?.application_name.startsWith(NAME_PREFIX) ? row.application_name.slice(NAME_PREFIX.length) : 'unknown';

  return { owner, since: row?.xact_start ? new Date(row.xact_start) : undefined };
}

/**
 * MySQL: `GET_LOCK` names are server-wide, so the name carries a hash of the database as the server compares it (`database()`,
 * lower-cased unless `lower_case_table_names` is 0): 40 hex digits and the prefix fit its 64 characters. On a server that tells `Orders`
 * and `orders` apart, they get two locks; on one that does not, one database gets one lock however the URL spells it.
 */
export const mysqlLockName = (database: string): string => `${NAME_PREFIX}${hash('sha256', database, 'hex').slice(0, 40)}`;

async function acquireMysql(options: LockOptions, owner: string, waitSeconds: number): Promise<HeldLock> {
  if (options.url === undefined) throw new TypeError('The MySQL migration lock needs the connection’s url.');
  const name = options.connection ?? 'default';
  const target = describeConnection({ driver: 'mysql', url: options.url });
  // A pool of one, borrowed for the whole lock and given back only after `release_lock`: the reset of the way back would let the lock go.
  const pool = await mysqlPool({
    url: options.url,
    name,
    poolMax: 1,
    ...(options.connectTimeoutMs === undefined ? {} : { connectTimeoutMs: options.connectTimeoutMs }),
    connectAttributes: { program_name: NAME_PREFIX + owner },
  });
  const close = () => new Promise<void>((resolve) => pool.end(() => resolve()));
  let connection: MysqlPoolConnection;

  try {
    connection = await new Promise<MysqlPoolConnection>((resolve, reject) =>
      pool.getConnection((error, held) => (error ? reject(error) : resolve(held))),
    );
  } catch (error) {
    await close();
    if (error instanceof DatabaseConnectionError) throw error;
    throw connectionError({ name, target }, error);
  }

  let lost: MigrationLockLostError | undefined;

  // An ended connection reaches the guard's listener only: this says why the lock is gone, at the next heartbeat.
  (connection as unknown as { on: (event: 'error', listener: (error: Error) => void) => void }).on('error', (error) => {
    lost ??= new MigrationLockLostError(`its database connection ended (${error.message})`);
  });
  const ask = <R>(text: string, values: unknown[] = []) =>
    new Promise<R[]>((resolve, reject) => {
      connection.query(text, values, (error, rows) => (error ? reject(error) : resolve(rows as R[])));
    });
  let key: string;

  try {
    const [row] = await ask<{ db: string | null }>(
      'select if(@@lower_case_table_names = 0, database(), lower(database())) as db',
    );

    key = mysqlLockName(row?.db ?? '');
    const got = (await ask<{ got: unknown }>('select get_lock(?, ?) as got', [key, waitSeconds]))[0]?.got;

    if (Number(got) !== 1) {
      // NULL is an error of the server (out of memory, a killed thread); 0 is the time that ran out.
      if (got === null || got === undefined) throw new Error('MySQL could not take the lock (GET_LOCK answered NULL)');
      throw new MigrationLockTimeoutError(await mysqlHolder(ask, key));
    }
  } catch (error) {
    connection.destroy();
    await close();
    throw error;
  }

  return {
    release: async () => {
      try {
        // A connection that ended let go of the lock with it, and a `release_lock` that fails is followed by the end of the connection below:
        // either way the server holds nothing for this run any more.
        if (!lost) await ask('select release_lock(?) as released', [key]).catch(() => {});
      } finally {
        // Not given back to the pool: the reset on the way back is for a connection that goes on, this one is done.
        connection.destroy();
        await close();
      }
    },
    // The connection being alive is not enough: ask whether this connection still holds the lock.
    heartbeat: async () => {
      if (lost) throw lost;
      let held: unknown;

      try {
        held = (await ask<{ held: unknown }>('select is_used_lock(?) = connection_id() as held', [key]))[0]?.held;
      } catch (error) {
        throw (lost ??= new MigrationLockLostError(`its database connection ended (${(error as Error).message})`));
      }

      if (Number(held) !== 1) throw (lost ??= new MigrationLockLostError('the database no longer holds it for this connection'));
    },
  };
}

/** Who holds the MySQL lock `key`: the connection of `is_used_lock`, and the program name it announced when it opened, if the server lets us read it. */
async function mysqlHolder(ask: <R>(text: string, values?: unknown[]) => Promise<R[]>, key: string): Promise<LockHolder> {
  try {
    const [used] = await ask<{ holder: unknown }>('select is_used_lock(?) as holder', [key]);

    if (used?.holder === null || used?.holder === undefined) return { owner: 'unknown', since: undefined };
    const [attribute] = await ask<{ value: string | null }>(
      "select attr_value as value from performance_schema.session_connect_attrs where processlist_id = ? and attr_name = 'program_name'",
      [String(used.holder)],
    ).catch(() => []);
    const value = attribute?.value;

    return {
      owner: typeof value === 'string' && value.startsWith(NAME_PREFIX) ? value.slice(NAME_PREFIX.length) : 'unknown',
      since: undefined,
    };
  } catch {
    return { owner: 'unknown', since: undefined };
  }
}

interface LockRow {
  name: string;
  owner: string;
  acquired_at: string;
  heartbeat_at: string;
}

/** The database is locked by another connection for longer than the driver waits (SQLite `SQLITE_BUSY`). */
function isBusy(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { errcode, message } = error as { errcode?: unknown; message?: unknown };

  return errcode === 5 || (typeof message === 'string' && /database is locked/i.test(message));
}

/** Whether `owner` (see {@link ownerOf}) ran on this host, in this pid namespace, and its process no longer exists. */
function processIsGone(owner: string): boolean {
  const match = /^(.+):(\d+)(?:#(\d+))?$/.exec(owner);

  if (!match) return false;
  const [, host, pid, namespace] = match;
  const mine = /^(.+):(\d+)(?:#(\d+))?$/.exec(ownerOf(process.pid));

  if (host !== hostname() || namespace !== mine?.[3]) return false;
  try {
    process.kill(Number(pid), 0);

    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

async function acquireSqlite(
  db: Kysely<any>,
  owner: string,
  waitMs: number,
  now: () => Date,
  onTakeover: ((previous: LockHolder) => void) | undefined,
): Promise<HeldLock> {
  const deadline = now().getTime() + waitMs;
  let known: LockHolder = { owner: 'unknown', since: undefined };
  let acquiredAt: string | undefined;

  while (acquiredAt === undefined) {
    try {
      acquiredAt = await tryAcquire();
    } catch (error) {
      // Another connection holds the database's write lock (a migration's transaction): that is the lock being held, too.
      if (!isBusy(error)) throw error;
    }

    if (acquiredAt !== undefined) break;
    if (now().getTime() >= deadline) throw new MigrationLockTimeoutError(known);
    await sleep(POLL_MS);
  }

  let mine = acquiredAt;

  return {
    release: async () => {
      await db.deleteFrom(LOCK_TABLE).where('name', '=', LOCK_NAME).where('acquired_at', '=', mine).execute();
    },
    heartbeat: async (on = db) => {
      const beat = now().toISOString();
      const result = await on
        .updateTable(LOCK_TABLE)
        .set({ heartbeat_at: beat })
        .where('name', '=', LOCK_NAME)
        .where('acquired_at', '=', mine)
        .executeTakeFirst();

      if (result.numUpdatedRows === 0n) throw new MigrationLockLostError('another migration took it over');
    },
  };

  /** The stamp of our row when the lock is ours now, undefined while another migration holds it. */
  async function tryAcquire(): Promise<string | undefined> {
    await createLockTable(db);
    const stamp = now().toISOString();

    try {
      await db.insertInto(LOCK_TABLE).values({ name: LOCK_NAME, owner, acquired_at: stamp, heartbeat_at: stamp }).execute();

      return stamp;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }

    const row = (await db.selectFrom(LOCK_TABLE).selectAll().where('name', '=', LOCK_NAME).executeTakeFirst()) as
      | LockRow
      | undefined;

    if (row === undefined) return undefined; // the holder let go between our insert and our select: try again
    const staleAt = new Date(new Date(row.heartbeat_at).getTime() + STALE_AFTER_MS);

    known = { owner: row.owner, since: new Date(row.acquired_at), staleAt };
    if (now() < staleAt && !processIsGone(row.owner)) return undefined;
    const taken = now().toISOString();
    // Compare and swap: of several waiters that find the same dead row, one takes it.
    const swapped = await db
      .updateTable(LOCK_TABLE)
      .set({ owner, acquired_at: taken, heartbeat_at: taken })
      .where('name', '=', LOCK_NAME)
      .where('acquired_at', '=', row.acquired_at)
      .where('heartbeat_at', '=', row.heartbeat_at)
      .executeTakeFirst();

    if (swapped.numUpdatedRows === 0n) return undefined;
    onTakeover?.(known);

    return taken;
  }
}

async function createLockTable(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable(LOCK_TABLE)
    .ifNotExists()
    .addColumn('name', 'varchar(255)', (c) => c.primaryKey())
    .addColumn('owner', 'varchar(255)', (c) => c.notNull())
    .addColumn('acquired_at', 'varchar(32)', (c) => c.notNull())
    .addColumn('heartbeat_at', 'varchar(32)', (c) => c.notNull())
    .execute();
  // A table of another form is a newer Marmeon's: its rows mean something this release does not know.
  const found = (await sql<{ name: string }>`select name from pragma_table_info(${LOCK_TABLE})`.execute(db)).rows.map(
    (row) => row.name,
  );

  assertLockReadable(new Map([[LOCK_TABLE, found]]), 'default');
}
