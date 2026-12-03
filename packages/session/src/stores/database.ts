import { SystemClock, type Clock } from '@marmeon/core';
import { withCode } from '@marmeon/core/internal';
import type { Connection } from '@marmeon/database';
import { SessionStore, type SessionWrite, type SessionWriteResult, type StoredSession } from '../store.ts';

/** The table `marmeon make:session-table` creates (the app owns the migration; the store types it itself). */
export const SESSIONS_TABLE = 'sessions';
/** The columns the store reads and writes; readiness is red while the table lacks one. */
export const SESSIONS_COLUMNS = ['id', 'user_id', 'payload', 'last_activity', 'version'];

/** A connection of @marmeon/database. */
export interface DatabaseSessionConnection {
  readonly db: Connection<any>;
  /** Which SQL the connection speaks. */
  readonly driver: (typeof DATABASE_SESSION_DRIVERS)[number];
}

type Database = typeof import('@marmeon/database');
type Sql = Database['sql'];

/** The database drivers the store's SQL is written for: the provider checks the connection against this list before it opens it. */
export const DATABASE_SESSION_DRIVERS = ['sqlite', 'pgsql', 'mysql'] as const;

/**
 * Sessions in the app's database (`SESSION_DRIVER=database`): a row per session in `sessions` — keyed by the SHA-256 of the
 * session id (`id`), the payload as text in `payload` (JSON, or encrypted with `SESSION_ENCRYPT`), the signed-in user's
 * id in `user_id` (null for guests), the time of the last write in `last_activity` (epoch milliseconds) and a `version` that
 * goes up with every write. A session lives for the store's lifetime (`SESSION_LIFETIME_MINUTES`) after its last activity.
 *
 * Writing back is ONE statement, `UPDATE … WHERE id = ? AND version = ? AND last_activity > ?` (compare-and-set): a row a
 * sign-out deleted meanwhile — or another request wrote meanwhile — matches nothing, on Postgres and SQLite alike, across any
 * number of processes. A new session is `INSERT … ON CONFLICT DO NOTHING`: it never replaces a row.
 *
 * On MySQL a new session is a plain `INSERT` whose duplicate-key error says 'conflict': `ON DUPLICATE KEY UPDATE` would report
 * a no-op as a write. See `docs/session.md#the-database-driver`.
 */
export class DatabaseSessionStore extends SessionStore {
  readonly #connection: () => Promise<DatabaseSessionConnection>;
  readonly #lifetime: number;
  readonly #clock: Clock;
  #database: Promise<Database> | undefined;
  /** MySQL: the check of the text columns' collation, kept once it passed. */
  #collations: Promise<void> | undefined;

  /**
   * `connection`: resolved on first use — the store is built before the database package's provider boots.
   * `lifetimeSeconds`: how long a session lives after its last activity.
   */
  constructor(
    connection: DatabaseSessionConnection | (() => Promise<DatabaseSessionConnection>),
    lifetimeSeconds: number,
    clock: Clock = new SystemClock(),
  ) {
    super();
    this.#connection = typeof connection === 'function' ? connection : async () => connection;
    this.#lifetime = lifetimeSeconds;
    this.#clock = clock;
  }

  async read(key: string): Promise<StoredSession | undefined> {
    const { db, sql } = await this.#use();
    const { rows } = await sql<{ payload: string; version: number | string }>`select payload, version from sessions where id = ${key} and last_activity > ${this.#oldest()}`.execute(db);
    return rows[0] ? { data: rows[0].payload, version: Number(rows[0].version) } : undefined;
  }

  async write(key: string, data: string, { expectedVersion, userId = null }: SessionWrite): Promise<SessionWriteResult> {
    const { db, sql, driver, isUniqueViolation } = await this.#use();
    const now = this.#clock.now();
    if (expectedVersion === undefined && driver === 'mysql') {
      try {
        await sql`insert into sessions (id, user_id, payload, last_activity, version) values (${key}, ${userId}, ${data}, ${now}, 1)`.execute(db);
        return 'written';
      } catch (error) {
        if (isUniqueViolation(error)) return 'conflict';
        throw error;
      }
    }
    if (expectedVersion === undefined) {
      const inserted = await sql`insert into sessions (id, user_id, payload, last_activity, version) values (${key}, ${userId}, ${data}, ${now}, 1)
        on conflict (id) do nothing`.execute(db);
      return inserted.numAffectedRows === 1n ? 'written' : 'conflict';
    }
    const updated = await sql`update sessions set user_id = ${userId}, payload = ${data}, last_activity = ${now}, version = version + 1
      where id = ${key} and version = ${expectedVersion} and last_activity > ${this.#oldest()}`.execute(db);
    if (updated.numAffectedRows === 1n) return 'written';
    // Nothing matched: written by another request since (conflict) — or destroyed, or expired (gone).
    const { rows } = await sql`select 1 as found from sessions where id = ${key} and last_activity > ${this.#oldest()}`.execute(db);
    return rows.length > 0 ? 'conflict' : 'gone';
  }

  async destroy(key: string): Promise<void> {
    const { db, sql } = await this.#use();
    await sql`delete from sessions where id = ${key}`.execute(db);
  }

  /** Every session of the user `userId` — a deleted account's. */
  override async destroyUser(userId: string): Promise<number> {
    const { db, sql } = await this.#use();
    const result = await sql`delete from sessions where user_id = ${userId}`.execute(db);
    return Number(result.numAffectedRows ?? 0n);
  }

  async gc(lifetimeSeconds: number): Promise<number> {
    const { db, sql } = await this.#use();
    const result = await sql`delete from sessions where last_activity <= ${this.#clock.now() - lifetimeSeconds * 1000}`.execute(db);
    return Number(result.numAffectedRows ?? 0n);
  }

  /** Sessions whose last activity is at or before this have expired. */
  #oldest(): number {
    return this.#clock.now() - this.#lifetime * 1000;
  }

  async #use(): Promise<{ db: Connection<any>; driver: (typeof DATABASE_SESSION_DRIVERS)[number]; sql: Sql; isUniqueViolation: Database['isUniqueViolation'] }> {
    // Imported here, not at the top: @marmeon/database is an optional peer of the session.
    this.#database ??= import('@marmeon/database');
    const [connection, database] = await Promise.all([this.#connection(), this.#database]);
    // Before any statement: on MySQL an id or a user id is the same one only when its column compares bytes.
    if (connection.driver === 'mysql') await this.#requireBinaryColumns(connection.db, database.sql);
    return { db: connection.db, driver: connection.driver, sql: database.sql, isUniqueViolation: database.isUniqueViolation };
  }

  /** A failed check is made again on the next call; calls that arrive while one runs share it. */
  #requireBinaryColumns(db: Connection<any>, sql: Sql): Promise<void> {
    this.#collations ??= checkCollations(db, sql).catch((error: unknown) => {
      this.#collations = undefined;
      throw error;
    });
    return this.#collations;
  }
}

/** The columns the store compares with `=`, and the collation MySQL must give them: exact, so `V1StGXR8` and `v1stgxr8` stay two users. */
const MYSQL_COMPARED_COLUMNS = [
  { column: 'id', type: 'varchar(64) not null' },
  { column: 'user_id', type: 'varchar(255) null' },
] as const;
const MYSQL_COLLATION = 'utf8mb4_0900_bin';

async function checkCollations(db: Connection<any>, sql: Sql): Promise<void> {
  const { rows } = await sql<{ column_name: string; collation_name: string | null; data_type: string }>`select column_name as column_name, collation_name as collation_name, data_type as data_type
    from information_schema.columns where table_schema = database() and table_name = ${SESSIONS_TABLE} and column_name in ('id', 'user_id')`.execute(db);
  for (const { column, type } of MYSQL_COMPARED_COLUMNS) {
    const found = rows.find((row) => row.column_name === column);
    if (!found) {
      throw new Error(withCode('D6', `There is no column ${SESSIONS_TABLE}.${column}, which SESSION_DRIVER=database needs: run the migration of \`marmeon make:session-table\` (marmeon migrate).`));
    }
    if (found.collation_name === MYSQL_COLLATION && found.data_type === 'varchar') continue;
    const what = found.collation_name === MYSQL_COLLATION ? `the type "${found.data_type}"` : `the collation ${found.collation_name === null ? 'none' : `"${found.collation_name}"`}`;
    throw new Error(
      withCode(
        'D6',
        `The column ${SESSIONS_TABLE}.${column} has ${what}, and SESSION_DRIVER=database on MySQL needs a varchar with ${MYSQL_COLLATION}: with another collation, or a padded type such as char, two ids or user ids that differ in case or trailing spaces are one, and ending one user's sessions would end another's. ` +
          `The migration of \`marmeon make:session-table\` creates the table that way; for a table made otherwise, run alter table ${SESSIONS_TABLE} modify \`${column}\` ${type} collate ${MYSQL_COLLATION}.`,
      ),
    );
  }
}
