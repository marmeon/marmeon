import { createHash } from 'node:crypto';
import { SystemClock, type Clock } from '@marmeon/core';
import type { MysqlTableShape } from '@marmeon/database/internal';
import type { Connection } from '@marmeon/database';
import type { CacheEntry, CacheStore, LockStore } from '../cache.ts';
import { COUNT_LIMIT, decodeValue, encodeValue } from '../values.ts';

/** The tables `marmeon make:cache-table` creates (the app owns the migration; the store types them itself). */
export const CACHE_TABLE = 'cache';
export const CACHE_LOCKS_TABLE = 'cache_locks';
/** The columns the store reads and writes; readiness is red while a table lacks one. */
export const CACHE_COLUMNS = ['key', 'value', 'expiration'];
export const CACHE_LOCKS_COLUMNS = ['key', 'owner', 'expiration'];

/** The database drivers the store's SQL is written for: every caller that hands it a connection checks against this list. */
export const DATABASE_STORE_DRIVERS = ['sqlite', 'pgsql', 'mysql'] as const;

/** A connection of @marmeon/database, and which SQL it speaks. */
export interface DatabaseStoreConnection {
  readonly db: Connection<any>;
  readonly driver: (typeof DATABASE_STORE_DRIVERS)[number];
}

type Database = typeof import('@marmeon/database');
type Sql = Database['sql'];

/** `text('key').primary()` is `varchar(768)` on MySQL. A key of 768 code points or more is left to the hashed form, which has exactly 768, so a stored key and a hashed one never collide. */
const MYSQL_KEY_LIMIT = 767;
/** The part of a longer key that stays readable in a MySQL row; with `#` and the 64 hex digits of its SHA-256 it fills the 768 code points exactly. */
const MYSQL_KEY_PREFIX = 703;
/** How many times in all an operation that InnoDB picked as a deadlock victim runs (a statement pair, or a single delete) before the error is thrown. */
const DEADLOCK_ATTEMPTS = 3;
const ERRNO_DEADLOCK = 1213;

/** Whether `error` is InnoDB's deadlock error (errno 1213, SQLSTATE 40001): the statement was rolled back, nothing of it applied. */
function isDeadlock(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { errno, sqlState } = error as { errno?: unknown; sqlState?: unknown };
  return errno === ERRNO_DEADLOCK && sqlState === '40001';
}

/**
 * The cache in the app's database (`CACHE_DRIVER=database`): a row per key in `cache` (the value as JSON, the expiry
 * in epoch milliseconds), a row per lock in `cache_locks`. On Postgres and SQLite every deciding operation is ONE statement —
 * `INSERT … ON CONFLICT … DO UPDATE … WHERE`, `DELETE … WHERE owner = ?` — so the database makes it atomic, on
 * Postgres and SQLite alike, across any number of processes.
 *
 * MySQL has no `RETURNING` and reports a no-op `ON DUPLICATE KEY UPDATE` as a write, so its branch never decides on affected
 * rows of an upsert, and it runs without transactions: the store's connection is the infrastructure connection, which has none
 * (and a test's isolated connection is one physical connection shared without a lock). `increment` is one statement that
 * carries the count back with its own result (`LAST_INSERT_ID(expr)`), `add` and `lock` decide on a plain `INSERT` that fails on
 * a duplicate key. A key of 768 code points or more is stored as its first 703 code points, `#` and the SHA-256 of the whole
 * key: no key that fits the column equals it.
 * See `docs/cache.md#mysql`.
 */
export class DatabaseStore implements CacheStore, LockStore {
  readonly #connection: () => Promise<DatabaseStoreConnection>;
  readonly #clock: Clock;
  #database: Promise<Database> | undefined;
  /** MySQL: the check of the tables' shape, kept once it passed. */
  #shapeChecked: Promise<void> | undefined;

  /** `connection`: resolved on first use — the store is built before the database package's provider boots. */
  constructor(connection: DatabaseStoreConnection | (() => Promise<DatabaseStoreConnection>), clock: Clock = new SystemClock()) {
    this.#connection = typeof connection === 'function' ? connection : async () => connection;
    this.#clock = clock;
  }

  async read(key: string): Promise<CacheEntry | undefined> {
    const { db, sql, driver } = await this.#use();
    const k = storedKey(driver, key);
    const now = this.#clock.now();
    const { rows } = await sql<{ value: string; expiration: number | null }>`select value, expiration from cache where "key" = ${k}`.execute(db);
    const row = rows[0];
    if (!row) return undefined;
    if (row.expiration !== null && Number(row.expiration) <= now) {
      // Expired: removed on the way — only if nobody wrote it again meanwhile.
      await sql`delete from cache where "key" = ${k} and expiration <= ${now}`.execute(db);
      return undefined;
    }
    return { value: decodeValue(row.value), expires: row.expiration === null ? null : Number(row.expiration) };
  }

  async write(key: string, entry: CacheEntry): Promise<void> {
    const text = encodeValue(entry.value, key);
    const { db, sql, driver } = await this.#use();
    const k = storedKey(driver, key);
    if (driver === 'mysql') {
      await sql`insert into cache ("key", value, expiration) values (${k}, ${text}, ${entry.expires}) as new
        on duplicate key update value = new.value, expiration = new.expiration`.execute(db);
      return;
    }
    await sql`insert into cache ("key", value, expiration) values (${k}, ${text}, ${entry.expires})
      on conflict ("key") do update set value = excluded.value, expiration = excluded.expiration`.execute(db);
  }

  async add(key: string, entry: CacheEntry): Promise<boolean> {
    const text = encodeValue(entry.value, key);
    const { db, sql, driver, isUniqueViolation } = await this.#use();
    const k = storedKey(driver, key);
    const now = this.#clock.now();
    if (driver === 'mysql') {
      // An expired row goes first, then a plain insert: a live row makes it fail on the duplicate key. Two callers that race
      // on a row just deleted can deadlock in InnoDB; the victim's statements did not apply, so a live row decides it, and
      // without one the delete and the insert run again (a bounded number of times).
      for (let attempt = 1; ; attempt++) {
        try {
          await sql`delete from cache where "key" = ${k} and expiration is not null and expiration <= ${now}`.execute(db);
          await sql`insert into cache ("key", value, expiration) values (${k}, ${text}, ${entry.expires})`.execute(db);
          return true;
        } catch (error) {
          if (isUniqueViolation(error)) return false;
          if (!isDeadlock(error)) throw error;
          const { rows } = await sql`select 1 as found from cache where "key" = ${k} and (expiration is null or expiration > ${now})`.execute(db);
          if (rows.length > 0) return false;
          if (attempt >= DEADLOCK_ATTEMPTS) throw error;
        }
      }
    }
    // Inserts a new row, or replaces an expired one; a live row stays and nothing is returned.
    const { rows } = await sql`insert into cache ("key", value, expiration) values (${k}, ${text}, ${entry.expires})
      on conflict ("key") do update set value = excluded.value, expiration = excluded.expiration
      where cache.expiration is not null and cache.expiration <= ${now}
      returning "key"`.execute(db);
    return rows.length === 1;
  }

  async increment(key: string, by: number, expires: number | null): Promise<number> {
    const { db, sql, driver } = await this.#use();
    const k = storedKey(driver, key);
    const now = this.#clock.now();
    if (driver === 'mysql') return this.#incrementMysql(db, sql, k, by, expires, now);
    // A live counter (a canonical integer within ±COUNT_LIMIT) is counted on, keeping its expiry; anything else starts over at `by`
    // with the new expiry. A step past the range changes nothing: the `where` of the update fails and no row comes back. The cast
    // of the stored text only ever runs inside a `case` branch that checked its form (Postgres does not promise the order of `and`).
    // (SQLite gets every JavaScript number as a REAL: numbers are cast, or 1 + 1 would be stored as '2.0'.)
    const byDriver = {
      pgsql: {
        counting: sql`((cache.expiration is null or cache.expiration > ${now}) and case when cache.value ~ '^(0|-?[1-9][0-9]{0,15})$' then cast(cache.value as bigint) between cast(${-COUNT_LIMIT} as bigint) and cast(${COUNT_LIMIT} as bigint) else false end)`,
        sum: sql`(cast(cache.value as bigint) + cast(${by} as bigint))`,
        within: (total: ReturnType<typeof sql>) => sql`${total} between cast(${-COUNT_LIMIT} as bigint) and cast(${COUNT_LIMIT} as bigint)`,
        text: (total: ReturnType<typeof sql>) => sql`(${total})::text`,
      },
      sqlite: {
        counting: sql`((cache.expiration is null or cache.expiration > ${now}) and cast(cast(cache.value as integer) as text) = cache.value and cast(cache.value as integer) between cast(${-COUNT_LIMIT} as integer) and cast(${COUNT_LIMIT} as integer))`,
        sum: sql`(cast(cache.value as integer) + cast(${by} as integer))`,
        within: (total: ReturnType<typeof sql>) => sql`${total} between cast(${-COUNT_LIMIT} as integer) and cast(${COUNT_LIMIT} as integer)`,
        text: (total: ReturnType<typeof sql>) => sql`cast(${total} as text)`,
      },
      mysql: undefined,
    } satisfies Record<(typeof DATABASE_STORE_DRIVERS)[number], unknown>;
    const { counting, sum, within, text } = byDriver[driver]!;
    const { rows } = await sql<{ value: string }>`insert into cache ("key", value, expiration) values (${k}, ${String(by)}, ${expires})
      on conflict ("key") do update set
        value = case when ${counting} then ${text(sum)} else excluded.value end,
        expiration = case when ${counting} then cache.expiration else excluded.expiration end
      where case when ${counting} then ${within(sum)} else true end
      returning value`.execute(db);
    // No row: the step was refused, and it can only be a step in the direction of `by`.
    if (rows.length === 0) return by > 0 ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
    return Number(rows[0]!.value);
  }

  /**
   * One statement, and the count comes back with its own result: the infrastructure connection has no transactions, a test's
   * isolated connection is shared without a lock, and the affected rows of an upsert are not used. It relies on the assignments of
   * `ON DUPLICATE KEY UPDATE` running left to right and on `LAST_INSERT_ID()` seeing what `LAST_INSERT_ID(expr)` set earlier in
   * the same statement: `expiration` is decided first, from the row as it was, and leaves whether the row counted in
   * `LAST_INSERT_ID()` for `value`. A step past ±COUNT_LIMIT keeps `value` (and `expiration`, the counting branch) as it was, and
   * `LAST_INSERT_ID` carries the refused sum (at most 2^54, it fits 64 bits), which comes back as ±Infinity. The stored text is
   * cast only where `if()` checked its form: in strict mode a cast of a non-number in a data-change statement is an error.
   * `cache` must never get an AUTO_INCREMENT column: that would own `insertId`.
   */
  async #incrementMysql(db: Connection<any>, sql: Sql, k: string, by: number, expires: number | null, now: number): Promise<number> {
    const result = await sql`insert into cache ("key", value, expiration)
      values (${k}, cast(cast(last_insert_id(cast(${by} as signed)) as signed) as char), ${expires}) as new
      on duplicate key update
        expiration = if(last_insert_id((cache.expiration is null or cache.expiration > ${now}) and if(regexp_like(cache.value, '^(0|-?[1-9][0-9]{0,15})$'), cast(cache.value as signed) between cast(${-COUNT_LIMIT} as signed) and cast(${COUNT_LIMIT} as signed), 0)), cache.expiration, new.expiration),
        value = if(cast(last_insert_id(if(last_insert_id(), cast(cache.value as signed) + cast(${by} as signed), cast(${by} as signed))) as signed) between cast(${-COUNT_LIMIT} as signed) and cast(${COUNT_LIMIT} as signed), cast(cast(last_insert_id() as signed) as char), cache.value)`.execute(db);
    // A count of 0 has no insert id. Taking it for 0 is right then; a branch that lost its LAST_INSERT_ID would answer 0 for every
    // call too, which a rate limiter reads as "under the limit" — the tests count every branch.
    // The server's LAST_INSERT_ID is unsigned; mysql2 reads the id signed, so a negative count arrives as -n, and asIntN also covers a driver that reports 2^64 - n.
    const id = BigInt.asIntN(64, BigInt(result.insertId ?? 0n));
    if (id > BigInt(COUNT_LIMIT) || id < -BigInt(COUNT_LIMIT)) return id > 0n ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
    return Number(id);
  }

  async delete(key: string): Promise<void> {
    const { db, sql, driver } = await this.#use();
    await sql`delete from cache where "key" = ${storedKey(driver, key)}`.execute(db);
  }

  async clear(): Promise<void> {
    const { db, sql } = await this.#use();
    await sql`delete from cache`.execute(db);
  }

  async lock(name: string, owner: string, expires: number): Promise<boolean> {
    const { db, sql, driver, isUniqueViolation } = await this.#use();
    const k = storedKey(driver, name);
    const now = this.#clock.now();
    if (driver === 'mysql') {
      // An expired lock goes first, then a plain insert. A duplicate key or a deadlock sends it to the owner's refresh: the update
      // matches this owner's row (live or not) or nothing. The matched rows decide, not a read-back that may come from another
      // connection: with CLIENT_FOUND_ROWS they count a row that matched, so an unchanged expiration still counts as 1, and this is
      // a plain UPDATE, not an upsert. A duplicate key without a match fails closed (another owner holds it, or it is gone: false). A
      // deadlock victim applied nothing and runs again, a bounded number of times, and is then thrown.
      for (let attempt = 1; ; attempt++) {
        try {
          await sql`delete from cache_locks where "key" = ${k} and expiration <= ${now}`.execute(db);
          await sql`insert into cache_locks ("key", owner, expiration) values (${k}, ${owner}, ${expires})`.execute(db);
          return true;
        } catch (error) {
          if (!isUniqueViolation(error) && !isDeadlock(error)) throw error;
          const refreshed = await sql`update cache_locks set expiration = ${expires} where "key" = ${k} and owner = ${owner}`.execute(db);
          if (refreshed.numAffectedRows === 1n) return true;
          if (!isDeadlock(error)) return false;
          if (attempt >= DEADLOCK_ATTEMPTS) throw error;
        }
      }
    }
    // Free: inserted. Expired, or already this owner's: taken over / extended. Held by another: untouched, no row returned.
    const { rows } = await sql`insert into cache_locks ("key", owner, expiration) values (${k}, ${owner}, ${expires})
      on conflict ("key") do update set owner = excluded.owner, expiration = excluded.expiration
      where cache_locks.expiration <= ${now} or cache_locks.owner = excluded.owner
      returning "key"`.execute(db);
    return rows.length === 1;
  }

  async unlock(name: string, owner: string): Promise<boolean> {
    const { db, sql, driver } = await this.#use();
    const k = storedKey(driver, name);
    const now = this.#clock.now();
    if (driver === 'mysql') {
      // A deadlocked delete applied nothing and the delete is idempotent: it runs again. An unlock that throws in a `finally`
      // would turn a finished job into a failed attempt.
      for (let attempt = 1; ; attempt++) {
        try {
          const result = await sql`delete from cache_locks where "key" = ${k} and owner = ${owner} and expiration > ${now}`.execute(db);
          return Number(result.numAffectedRows ?? 0n) === 1;
        } catch (error) {
          if (!isDeadlock(error) || attempt >= DEADLOCK_ATTEMPTS) throw error;
        }
      }
    }
    const { rows } = await sql`delete from cache_locks where "key" = ${k} and owner = ${owner} and expiration > ${now} returning "key"`.execute(db);
    return rows.length === 1;
  }

  async forceUnlock(name: string): Promise<void> {
    const { db, sql, driver } = await this.#use();
    const k = storedKey(driver, name);
    if (driver === 'mysql') {
      // As in unlock(): a deadlocked delete runs again.
      for (let attempt = 1; ; attempt++) {
        try {
          await sql`delete from cache_locks where "key" = ${k}`.execute(db);
          return;
        } catch (error) {
          if (!isDeadlock(error) || attempt >= DEADLOCK_ATTEMPTS) throw error;
        }
      }
    }
    await sql`delete from cache_locks where "key" = ${k}`.execute(db);
  }

  async lockOwner(name: string): Promise<string | undefined> {
    const { db, sql, driver } = await this.#use();
    const { rows } = await sql<{ owner: string }>`select owner from cache_locks where "key" = ${storedKey(driver, name)} and expiration > ${this.#clock.now()}`.execute(db);
    return rows[0]?.owner;
  }

  async prune(): Promise<number> {
    const { db, sql } = await this.#use();
    const now = this.#clock.now();
    // One statement each: a row written again meanwhile has a new expiration and stays.
    const entries = await sql`delete from cache where expiration is not null and expiration <= ${now}`.execute(db);
    const locks = await sql`delete from cache_locks where expiration <= ${now}`.execute(db);
    return Number(entries.numAffectedRows ?? 0n) + Number(locks.numAffectedRows ?? 0n);
  }

  async #use(): Promise<DatabaseStoreConnection & { sql: Sql; isUniqueViolation: Database['isUniqueViolation'] }> {
    // Imported here, not at the top: @marmeon/database is an optional peer of the cache.
    this.#database ??= import('@marmeon/database');
    const [connection, database] = await Promise.all([this.#connection(), this.#database]);
    // Before any statement: on MySQL a key is the same key only in a table of exactly the shape the migration creates.
    if (connection.driver === 'mysql') await this.#requireShape(connection.db);
    return { ...connection, sql: database.sql, isUniqueViolation: database.isUniqueViolation };
  }

  /** A failed check is made again on the next call; calls that arrive while one runs share it. */
  #requireShape(db: Connection<any>): Promise<void> {
    this.#shapeChecked ??= import('@marmeon/database/internal')
      .then(({ requireMysqlTables }) => requireMysqlTables(db, CACHE_TABLE_SHAPES, { what: 'CACHE_DRIVER=database', command: 'marmeon make:cache-table' }))
      .catch((error: unknown) => {
        this.#shapeChecked = undefined;
        throw error;
      });
    return this.#shapeChecked;
  }
}

/**
 * The tables as the migration of `marmeon make:cache-table` creates them on MySQL. The store refuses a table that differs, on first
 * use (D6): its statements rest on the exact shape. The test of the stub migration on MySQL compares this with the database.
 */
export const CACHE_TABLE_SHAPES: readonly MysqlTableShape[] = [
  {
    table: CACHE_TABLE,
    columns: [
      { name: 'key', type: 'varchar(768)', nullable: false, text: true },
      { name: 'value', type: 'longtext', nullable: false, text: true },
      { name: 'expiration', type: 'bigint', nullable: true, text: false },
    ],
    unique: ['key'],
    indexes: [['expiration']],
  },
  {
    table: CACHE_LOCKS_TABLE,
    columns: [
      { name: 'key', type: 'varchar(768)', nullable: false, text: true },
      { name: 'owner', type: 'varchar(255)', nullable: false, text: true },
      { name: 'expiration', type: 'bigint', nullable: false, text: false },
    ],
    unique: ['key'],
    indexes: [],
  },
];

/** The key as the table holds it: on MySQL a key of 768 code points or more in its fixed hashed form, which no key of at most 767 can equal. */
export function storedKey(driver: DatabaseStoreConnection['driver'], key: string): string {
  if (driver !== 'mysql') return key;
  const points = [...key];
  if (points.length <= MYSQL_KEY_LIMIT) return key;
  return `${points.slice(0, MYSQL_KEY_PREFIX).join('')}#${createHash('sha256').update(key).digest('hex')}`;
}
