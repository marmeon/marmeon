import { AsyncLocalStorage } from 'node:async_hooks';
import { SystemClock, type Clock, type Logger, type Redactor } from '@marmeon/core';
import type { Connection } from '@marmeon/database';
import { guardedLog } from '@marmeon/core/internal';
import type { MysqlTableShape } from '@marmeon/database/internal';
import { errorText, messageText, parseMessage, type LiveBackend, type LiveMessage } from './backend.ts';

/** The table `marmeon make:live-table` creates (the app owns the migration; the backend types it itself). */
export const LIVE_HINTS_TABLE = 'live_hints';
/** The columns the backend reads and writes; readiness is red while the table lacks one. */
export const LIVE_HINTS_COLUMNS = ['id', 'channel', 'message', 'created_at'];

/** The database drivers the backend's SQL is written for: every caller that hands it a connection checks against this list. */
export const DATABASE_LIVE_DRIVERS = ['sqlite', 'pgsql', 'mysql'] as const;

/** What `LIVE_DRIVER=database` says of a connection on a driver the backend has no SQL for. */
export const LIVE_DATABASE_DRIVER = { what: 'LIVE_DRIVER=database', instead: 'use LIVE_DRIVER=redis or memory' };

/** A connection of @marmeon/database and its driver. */
export interface DatabaseLiveConnection {
  readonly db: Connection<any>;
  readonly driver: (typeof DATABASE_LIVE_DRIVERS)[number];
}

/** What the backend needs besides its connection. */
export interface DatabaseLiveOptions {
  /** How often the poller looks for rows of other processes, in ms. */
  readonly pollMs: number;
  readonly logger: Logger;
  readonly redactor: Redactor;
  readonly clock?: Clock | undefined;
}

/** Rows one poll reads at most; a full batch is followed by the next poll at once. */
const BATCH = 1000;
/** Ids a poll waits for at most (a larger gap is not waited for), and how long it waits for one. */
const MAX_PENDING = 1000;
const PENDING_MS = 10_000;
/** Rows this process has delivered, by id — at most this many are remembered (the oldest go first). */
const MAX_DELIVERED = 10_000;
/** Channels whose newest delivered id is remembered for `seqs()` — the least recently hinted go first. */
const MAX_CHANNELS = 10_000;
/** How long the end rows, and the refresh rows a newer one of their channel replaced, are kept (ms): far beyond the poll interval and the wait for a late id. */
const SUPERSEDED_MS = 5 * 60_000;
/**
 * How long a pause of the loop may be before every stream is told to connect anew (ms). Shorter than `SUPERSEDED_MS`, because rows carry
 * the clock of the writer (an insert can land after its `created_at`), are deleted by the clock of the pruner, and the pause is measured by the
 * reader's. `widen` stays at `SUPERSEDED_MS`: a reconnect loads everything that moved, so it needs no margin.
 */
const LOST_AFTER_MS = SUPERSEDED_MS - 60_000;
/** How long any row is kept (ms) — as Redis keeps a channel's sequence. */
const KEEP_MS = 86_400_000;
/** Rows one rule of a prune deletes at most. */
const PRUNE_BATCH = 1000;
/** A process prunes about this often (ms), give or take a fifth. */
const PRUNE_EVERY_MS = 60_000;
/** Logs about a poll that fails, or about rows that are no messages, come at most this often (ms). */
const LOG_EVERY_MS = 60_000;

const CLOSED_WHILE_STARTING = 'The live backend closed while it started.';

/** The context of the boot, outside any request: the poll loop starts in it, so its queries never become spans of the first request that listened. */
const atBoot = AsyncLocalStorage.snapshot();

interface Row {
  readonly id: number | string;
  readonly channel: string | null;
  readonly message: string;
}

type Sql = (typeof import('@marmeon/database'))['sql'];
type Internal = typeof import('@marmeon/database/internal');

/**
 * The table as the migration of `marmeon make:live-table` creates it on MySQL. The backend refuses a table that differs, on first use (D6): its
 * statements rest on the exact shape — `channel` compares byte by byte, and `id` is the AUTO_INCREMENT counter the insert id and the restart check read.
 * The test of the stub migration on MySQL compares this with the database.
 */
export const LIVE_TABLE_SHAPES: readonly MysqlTableShape[] = [
  {
    table: LIVE_HINTS_TABLE,
    columns: [
      { name: 'id', type: 'bigint', nullable: false, text: false, autoIncrement: true },
      { name: 'channel', type: 'varchar(200)', nullable: true, text: true },
      { name: 'message', type: 'longtext', nullable: false, text: true },
      { name: 'created_at', type: 'bigint', nullable: false, text: false },
    ],
    unique: ['id'],
    indexes: [['channel', 'id'], ['created_at']],
  },
];

/**
 * Hints in the app's database (`LIVE_DRIVER=database`): a row per hint, or per session that ended, in `live_hints`. A row
 * never carries data — the channel, the names of the props to reload, the scope of a session that ended. The `id` is the one
 * sequence of all processes: a channel's number is the id of its last row (so it rises, with gaps, across channels). Rows are
 * written on the infrastructure connection, which never joins the app's transaction.
 *
 * One loop per process polls the table (`pollMs`) and delivers every row in id order; a hint sent by this process reaches its
 * own listeners at once and is skipped when the loop meets it. Ids can become visible out of order (Postgres commits): the
 * loop remembers the ids it jumped over and asks for them again until they appear or ten seconds passed. See `docs/realtime.md#more-than-one-process`.
 */
export class DatabaseLiveBackend implements LiveBackend {
  readonly #connection: () => Promise<DatabaseLiveConnection>;
  readonly #options: DatabaseLiveOptions;
  readonly #clock: Clock;
  readonly #listeners = new Map<(message: LiveMessage) => void, (() => void) | undefined>();
  #sql: Promise<{ sql: Sql; retryDeadlock: Internal['retryDeadlock'] }> | undefined;
  /** The check of the table's shape on MySQL: made once, and again after a failure. */
  #shapeChecked: Promise<void> | undefined;
  /** The highest id delivered (or skipped); undefined while the loop does not run. */
  #cursor: number | undefined;
  #start: Promise<void> | undefined;
  #timer: NodeJS.Timeout | undefined;
  #round: Promise<void> | undefined;
  #stopped = false;
  /** close() bumps it: a listen of an older generation rejects, whatever its start did. */
  #generation = 0;
  /**
   * What close() still waits for: the old start and round, then the reset. A new start waits for it, so `#stopped` stays set until the
   * old loop has ended and cannot be cleared by a start that outruns the reset.
   */
  #closing: Promise<void> | undefined;
  /**
   * The rows this process delivered, id → channel (null: an end). The poller and a sender both claim an id here, in the step
   * that calls the listeners: whichever comes first delivers, the other skips — a row is never heard twice.
   */
  readonly #delivered = new Map<number, string | null>();
  /** Channel → the highest id of it this process delivered (what `seqs()` adds to the table), least recently hinted first. */
  readonly #channelSeqs = new Map<string, number>();
  /** When the loop prunes next (epoch ms by the clock). */
  #nextPrune = 0;
  /** Ids the loop jumped over → when it noticed. */
  readonly #pending = new Map<number, number>();
  /** Whether a loop error (a failed poll or prune) was logged since the last poll that went through; a streak's recovery is announced only then. */
  #streakLogged = false;
  /** When the last successful read began (by the clock); undefined while the loop does not run. A longer gap to the next one means rows may be gone unread. */
  #lastRead: number | undefined;
  /** When the streak of failed polls began (by the clock). */
  #failingSince: number | undefined;
  /** Whether the log line about an unreadable id counter was written (once per process). */
  #blindLogged = false;
  /** The next refreshes tell every prop to reload: rows may have gone unseen whose `only` they would have added to. */
  #widen = false;
  /** When a failure of each kind was last logged: a failed prune does not use the budget of a failed poll. */
  readonly #lastFailureLog = { poll: Number.NEGATIVE_INFINITY, prune: Number.NEGATIVE_INFINITY };
  #lastInvalidLog = Number.NEGATIVE_INFINITY;

  /** `connection`: resolved on first use — the backend is built before the database package's provider boots. */
  constructor(connection: () => Promise<DatabaseLiveConnection>, options: DatabaseLiveOptions) {
    this.#connection = connection;
    this.#options = options;
    this.#clock = options.clock ?? new SystemClock();
  }

  async refresh(channel: string, only: readonly string[] | null, except: string | undefined): Promise<number> {
    const id = await this.#insert(channel, messageText({ kind: 'refresh', channel, only, except }));

    this.#deliverNow(id, channel, { kind: 'refresh', channel, only, seq: id, ...(except === undefined ? {} : { except }) });

    return id;
  }

  async end(scope: string): Promise<void> {
    const id = await this.#insert(null, messageText({ kind: 'end', scope }));

    this.#deliverNow(id, null, { kind: 'end', scope });
  }

  /** The newest row of each channel this process has delivered — what `hello` says is what the streams here were told. */
  async seqs(channels: readonly string[]): Promise<number[]> {
    if (channels.length === 0) return [];
    const { db, sql } = await this.#use();
    const cursor = this.#cursor;
    const { rows } = await sql<{
      channel: string;
      seq: number | string;
    }>`select channel, max(id) as seq from live_hints where channel in (${sql.join(channels)})
      ${cursor === undefined ? sql`` : sql`and id <= ${cursor}`} group by channel`.execute(db);
    const seqs = new Map(rows.map((row) => [row.channel, Number(row.seq)]));

    return channels.map((channel) => Math.max(seqs.get(channel) ?? 0, this.#channelSeqs.get(channel) ?? 0));
  }

  async listen(listener: (message: LiveMessage) => void, onLost?: () => void): Promise<() => Promise<void>> {
    const generation = this.#generation;

    this.#listeners.set(listener, onLost);
    if (this.#start === undefined) {
      const start: Promise<void> = atBoot(async () => {
        // A start begins only once the close() before it has reset the state.
        await this.#closing;
        if (generation !== this.#generation) throw new Error(CLOSED_WHILE_STARTING);
        this.#stopped = false;
        await this.#begin();
      }).catch((error: unknown) => {
        // A newer start may stand here by now.
        if (this.#start === start) this.#start = undefined;
        throw error;
      });

      this.#start = start;
    }

    try {
      await this.#start;
      if (generation !== this.#generation || !this.#listeners.has(listener)) throw new Error(CLOSED_WHILE_STARTING);
    } catch (error) {
      // close() cleared the listeners of an older generation; the same function may be registered again since.
      if (generation === this.#generation) this.#listeners.delete(listener);
      throw error;
    }

    return async () => void this.#listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.#generation++;
    this.#stopped = true;
    this.#listeners.clear();
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const start = this.#start;
    const before = this.#closing;

    this.#start = undefined;
    const closing = (async () => {
      await before;
      await start?.catch(() => undefined);
      await this.#round;
      this.#cursor = undefined;
      this.#lastRead = undefined;
      this.#forgetDelivered();
      this.#nextPrune = 0;
    })();

    this.#closing = closing;
    await closing;
    if (this.#closing === closing) this.#closing = undefined;
  }

  /**
   * Deletes the rows nobody needs any more: end rows and refresh rows replaced by a newer one of their channel, once they are five
   * minutes old, and everything older than a day — each rule at most 1000 rows at a time. Returns how many it removed. Ids are never
   * reused, so a poller never takes a new row for one it has read. Every polling process runs it about once a minute.
   */
  async prune(): Promise<number> {
    const { db, sql, driver, retryDeadlock } = await this.#use();
    const now = this.#clock.now();
    const affected = async (statement: { execute: (db: Connection<any>) => Promise<{ numAffectedRows?: bigint | undefined }> }) =>
      Number((await statement.execute(db)).numAffectedRows ?? 0n);
    const recent = now - SUPERSEDED_MS;

    switch (driver) {
      case 'sqlite':
      case 'pgsql': {
        let removed = await affected(
          sql`delete from live_hints where id in (select id from live_hints where channel is null and created_at < ${recent} limit ${PRUNE_BATCH})`,
        );

        removed +=
          await affected(sql`delete from live_hints where id in (select h.id from live_hints h where h.channel is not null and h.created_at < ${recent}
          and exists (select 1 from live_hints n where n.channel = h.channel and n.id > h.id) limit ${PRUNE_BATCH})`);
        removed += await affected(
          sql`delete from live_hints where id in (select id from live_hints where created_at < ${now - KEEP_MS} limit ${PRUNE_BATCH})`,
        );

        return removed;
      }

      case 'mysql': {
        // A delete cannot read its own table (1093) nor take `limit` in a subquery (1235), and one that joins a derived table of the same table deadlocks between processes.
        // A delete with `where … order by id limit` locks every row its scan meets (and the gaps), the whole backlog, which blocks the inserts of other processes. So every rule
        // reads its ids with a plain select (a consistent read, no locks) and deletes them by id, which on a large table locks only those rows (a small one may be scanned whole, for a statement of under a millisecond). The same bound repeats in the delete: a row
        // that changed meanwhile stays, and superseded stays superseded.
        const byId = async (ids: { id: number | string }[], bound: ReturnType<Sql>) =>
          ids.length === 0
            ? 0
            : retryDeadlock(() =>
                affected(sql`delete from live_hints where id in (${sql.join(ids.map((row) => row.id))}) and ${bound}`),
              );
        let gone = await byId(
          (
            await sql<{
              id: number | string;
            }>`select id from live_hints where channel is null and created_at < ${recent} order by id limit ${PRUNE_BATCH}`.execute(
              db,
            )
          ).rows,
          sql`channel is null and created_at < ${recent}`,
        );

        gone += await byId(
          (
            await sql<{
              id: number | string;
            }>`select h2.id as id from live_hints h2 where h2.channel is not null and h2.created_at < ${recent}
              and exists (select 1 from live_hints n where n.channel = h2.channel and n.id > h2.id) order by h2.id limit ${PRUNE_BATCH}`.execute(
              db,
            )
          ).rows,
          sql`created_at < ${recent}`,
        );
        gone += await byId(
          (
            await sql<{
              id: number | string;
            }>`select id from live_hints where created_at < ${now - KEEP_MS} order by id limit ${PRUNE_BATCH}`.execute(db)
          ).rows,
          sql`created_at < ${now - KEEP_MS}`,
        );

        return gone;
      }

      default:
        throw new Error(`The hints table has no prune on ${String(driver satisfies never)}.`);
    }
  }

  #forgetDelivered(): void {
    this.#delivered.clear();
    this.#channelSeqs.clear();
    this.#pending.clear();
  }

  /** Reads where the table stands (rows from before are not delivered) and starts the loop. */
  async #begin(): Promise<void> {
    const { db, sql } = await this.#use();
    // Read before the select: a hang in it counts as a pause.
    const startedAt = this.#clock.now();
    const { rows } = await sql<{ id: number | string | null }>`select max(id) as id from live_hints`.execute(db);

    this.#cursor = Number(rows[0]?.id ?? 0);
    this.#lastRead = startedAt;
    this.#schedule(this.#options.pollMs);
  }

  #schedule(delay: number): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#round = this.#poll().finally(() => (this.#round = undefined));
    }, delay);
    this.#timer.unref();
  }

  async #poll(): Promise<void> {
    let full = false;

    try {
      full = await this.#read();
      const recovered = this.#streakLogged && this.#failingSince !== undefined;

      // `guardedLog` keeps a throwing sink away from the loop. `recovered` is read before the reset; resetting before the line as well
      // keeps the state right even if the guard is ever dropped.
      this.#streakLogged = false;
      this.#failingSince = undefined;
      if (recovered) guardedLog(() => this.#options.logger.info('Polling the live_hints table works again'));
    } catch (error) {
      this.#failingSince ??= this.#clock.now();
      this.#failed('poll', error, 'Polling the live_hints table failed; hints of other processes wait until it works again');
    }

    if (!this.#stopped && this.#clock.now() >= this.#nextPrune) {
      this.#nextPrune = this.#clock.now() + PRUNE_EVERY_MS * (0.8 + Math.random() * 0.4);
      try {
        await this.prune();
      } catch (error) {
        this.#failed('prune', error, 'Pruning the live_hints table failed');
      }
    }

    this.#schedule(full ? 0 : this.#options.pollMs);
  }

  /** Logs a failure of the loop — at most once a minute per kind, whatever the streak. */
  #failed(kind: 'poll' | 'prune', error: unknown, message: string): void {
    const now = this.#clock.now();

    if (now - this.#lastFailureLog[kind] < LOG_EVERY_MS) return;
    this.#lastFailureLog[kind] = now;
    this.#streakLogged = true;
    // A throw here would leave `#poll` before it schedules the next round, and the loop would stop for good.
    guardedLog(() => this.#options.logger.error(message, { exception: this.#options.redactor.text(errorText(error)) }));
  }

  /**
   * Whether the table started again (dropped and created anew, as `migrate:fresh` does): the counter of its ids only goes
   * down then. Rows of the new table have ids below the cursor, so a round that finds nothing asks. Fails closed: a counter this
   * role cannot read (or that does not exist) means "not restarted" — such a table is noticed only once its first row raises the counter.
   */
  async #restarted(): Promise<boolean> {
    const { db, sql, driver } = await this.#use();
    // SQLite has the counter table only once some table counts with AUTOINCREMENT.
    let rows: { seq: number | string | null }[];

    switch (driver) {
      case 'sqlite': {
        const counted =
          (await sql`select 1 as found from sqlite_master where name = 'sqlite_sequence'`.execute(db)).rows.length > 0;

        rows = counted
          ? (await sql<{ seq: number | string | null }>`select seq from sqlite_sequence where name = 'live_hints'`.execute(db))
              .rows
          : [];
        break;
      }

      case 'pgsql':
        rows = (
          await sql<{
            seq: number | string | null;
          }>`select case when pg_catalog.has_sequence_privilege(s, 'SELECT') then pg_catalog.pg_sequence_last_value(s) end as seq
            from (select pg_catalog.pg_get_serial_sequence('live_hints', 'id')::pg_catalog.regclass as s) as counter`.execute(db)
        ).rows;
        break;
      case 'mysql':
        rows = await this.#mysqlCounter(db, sql);
        break;
      default:
        throw new Error(`The hints table has no counter on ${String(driver satisfies never)}.`);
    }

    const last = rows[0]?.seq;

    if (last === null || last === undefined) {
      if (this.#cursor! > 0 && !this.#blindLogged) {
        // Only a table with rows has a counter that should be readable: an empty one (just created) is not worth a line.
        const newest = (await sql<{ id: number | string | null }>`select max(id) as id from live_hints`.execute(db)).rows[0]?.id;

        if (newest !== null && newest !== undefined) {
          this.#blindLogged = true;
          guardedLog(() =>
            this.#options.logger.info(
              'The id counter of the live_hints table cannot be read; until it can, a recreated table is not noticed',
            ),
          );
        }
      }

      return false;
    }

    return Number(last) < this.#cursor!;
  }

  /**
   * The newest id the table has handed out on MySQL: its AUTO_INCREMENT counter is the next id, so one less. MySQL caches `information_schema` statistics
   * (a day by default), so the read turns the cache off for its session — on one connection, since a session setting belongs to a connection, not to the pool.
   * A value that cannot be read (no privilege, no row, an error) is none.
   */
  async #mysqlCounter(db: Connection<any>, sql: Sql): Promise<{ seq: number | string | null }[]> {
    try {
      return await db.connection().execute(async (connection) => {
        await sql`set session information_schema_stats_expiry = 0`.execute(connection);
        const { rows } = await sql<{
          next: number | string | null;
        }>`select auto_increment as next from information_schema.tables where table_schema = database() and table_name = 'live_hints'`.execute(
          connection,
        );
        const next = rows[0]?.next;

        return [{ seq: next === null || next === undefined ? null : Number(next) - 1 }];
      });
    } catch {
      return [];
    }
  }

  /** One round: what is new, and the ids that were skipped over earlier. Returns whether the batch was full. */
  async #read(): Promise<boolean> {
    const { db, sql } = await this.#use();
    const cursor = this.#cursor!;
    const startedAt = this.#clock.now();
    const { rows } =
      await sql<Row>`select id, channel, message from live_hints where id > ${cursor} order by id limit ${BATCH}`.execute(db);
    const late =
      this.#pending.size === 0
        ? []
        : (
            await sql<Row>`select id, channel, message from live_hints where id in (${sql.join([...this.#pending.keys()])}) order by id`.execute(
              db,
            )
          ).rows;

    if (this.#stopped) return false;
    // Read after both selects and before any `onLost`, so a hang in a query counts as a pause, like failed polls and a frozen process.
    const now = this.#clock.now();
    const gap = this.#lastRead !== undefined && now - this.#lastRead >= LOST_AFTER_MS;

    if (rows.length === 0 && late.length === 0 && (await this.#restarted())) {
      // The check awaits: a close() meanwhile has stopped this loop, and its listeners are those of a start that may still fail.
      if (this.#stopped) return false;
      this.#cursor = 0;
      // A reconnect at `now` covers everything up to `now`; without a gap, the start of this read is the safe lower bound.
      this.#lastRead = gap ? now : startedAt;
      this.#forgetDelivered();
      // The streams first: the cursor is reset, so no later round sees the restart. The guard keeps a throwing sink away from the line after.
      this.#lostRows();
      guardedLog(() => this.#options.logger.info('The live_hints table started again; polling it from its first row'));

      return true;
    }

    this.#lastRead = gap ? now : startedAt;
    // Before the round's messages, so a stream reconnects before it hears anything from after the gap.
    if (gap) this.#lostRows();
    // After polls failed for longer than rows are kept, the surviving newest row of a channel may name fewer props than the ones pruned.
    const widen = this.#widen || (this.#failingSince !== undefined && now - this.#failingSince >= SUPERSEDED_MS);
    let unseen = false;
    let sent = false;

    for (const row of late) {
      this.#pending.delete(Number(row.id));
      sent = this.#deliverRow(row, widen) || sent;
    }

    let expected = cursor + 1;

    for (const row of rows) {
      const id = Number(row.id);

      for (let missing = expected; missing < id; missing++) {
        if (this.#pending.size >= MAX_PENDING) {
          // Guarded: a throw would abort every read at this row, and the cursor would never pass the gap.
          guardedLog(() =>
            this.#options.logger.debug('A gap in the live_hints ids is too large to wait for', { from: missing, to: id - 1 }),
          );
          unseen = true;
          break;
        }

        this.#pending.set(missing, now);
      }

      expected = id + 1;
      sent = this.#deliverRow(row, widen) || sent;
      this.#cursor = id;
    }

    for (const [id, since] of this.#pending) {
      if (now - since < PENDING_MS) continue;
      this.#pending.delete(id);
      unseen = true;
    }

    // Best effort: an id that never showed up (or was too far off to wait for) was often a rolled-back insert, but may have been a hint, so
    // the next refresh reloads every prop; after an outage this holds while the backlog still comes in full batches.
    // Such an id tells no listener to reconnect: most are rollbacks, and a reconnect of every stream for each would cost more than it saves.
    this.#widen = unseen || (widen && (!sent || rows.length === BATCH));

    return rows.length === BATCH;
  }

  /** Whether it sent a refresh. */
  #deliverRow(row: Row, widen: boolean): boolean {
    const id = Number(row.id);

    if (this.#delivered.has(id)) return false;
    const message = parseMessage(`${row.message.slice(0, -1)},"seq":${id}}`);

    if (!message) {
      const now = this.#clock.now();

      if (now - this.#lastInvalidLog >= LOG_EVERY_MS) {
        this.#lastInvalidLog = now;
        guardedLog(() => this.#options.logger.warn('A row of the live_hints table is no live message; ignored', { id }));
      }

      return false;
    }

    this.#claim(id, row.channel);
    this.#send(widen && message.kind === 'refresh' ? { ...message, only: null } : message);

    return message.kind === 'refresh';
  }

  /** Remembers that the row is delivered (in the same step as the delivery, so the two paths cannot both send it). */
  #claim(id: number, channel: string | null): void {
    this.#delivered.set(id, channel);
    if (this.#delivered.size > MAX_DELIVERED) this.#delivered.delete(this.#delivered.keys().next().value!);
    if (channel !== null && id > (this.#channelSeqs.get(channel) ?? 0)) {
      // Last hinted now: to the end of the map.
      this.#channelSeqs.delete(channel);
      this.#channelSeqs.set(channel, id);
      if (this.#channelSeqs.size > MAX_CHANNELS) this.#channelSeqs.delete(this.#channelSeqs.keys().next().value!);
    }
  }

  /** The listeners of this process hear what it sent at once; the loop skips the row when it reads it. */
  #deliverNow(id: number, channel: string | null, message: LiveMessage): void {
    if (this.#listeners.size === 0 || this.#delivered.has(id)) return;
    this.#claim(id, channel);
    this.#send(message);
  }

  /** Tells every listener that rows may be gone unread; what a callback throws is logged and does not stop the loop. */
  #lostRows(): void {
    for (const listener of [...this.#listeners.keys()]) {
      // Read now, not from the snapshot: a listener that an earlier `onLost` stopped or replaced is told by what stands.
      const onLost = this.#listeners.get(listener);

      if (!onLost) continue;
      try {
        onLost();
      } catch (error) {
        guardedLog(() =>
          this.#options.logger.error('A listener of the live backend failed to catch up', {
            exception: this.#options.redactor.text(errorText(error)),
          }),
        );
      }
    }
  }

  #send(message: LiveMessage): void {
    for (const listener of [...this.#listeners.keys()]) {
      if (!this.#listeners.has(listener)) continue;
      try {
        listener(message);
      } catch (error) {
        // Guarded: a throw would end the loop, and the listeners after this one would not hear the message.
        guardedLog(() =>
          this.#options.logger.error('A listener of the live backend failed', {
            exception: this.#options.redactor.text(errorText(error)),
          }),
        );
      }
    }
  }

  async #insert(channel: string | null, message: string): Promise<number> {
    const { db, sql, driver } = await this.#use();

    switch (driver) {
      case 'sqlite':
      case 'pgsql': {
        const { rows } = await sql<{
          id: number | string;
        }>`insert into live_hints (channel, message, created_at) values (${channel}, ${message}, ${this.#clock.now()}) returning id`.execute(
          db,
        );

        return Number(rows[0]!.id);
      }

      case 'mysql': {
        const { insertId } =
          await sql`insert into live_hints (channel, message, created_at) values (${channel}, ${message}, ${this.#clock.now()})`.execute(
            db,
          );

        if (insertId === undefined) throw new Error('MySQL did not report the id of the hint it inserted.');

        return Number(insertId);
      }

      default:
        throw new Error(`The hints table has no insert on ${String(driver satisfies never)}.`);
    }
  }

  async #use(): Promise<DatabaseLiveConnection & { sql: Sql; retryDeadlock: Internal['retryDeadlock'] }> {
    // Imported here, not at the top: @marmeon/database is an optional peer of live.
    this.#sql ??= Promise.all([import('@marmeon/database'), import('@marmeon/database/internal')]).then(([module, internal]) => ({
      sql: module.sql,
      retryDeadlock: internal.retryDeadlock,
    }));
    const [connection, { sql, retryDeadlock }] = await Promise.all([this.#connection(), this.#sql]);

    // Before any statement: on MySQL its SQL rests on the exact table the migration creates (`AUTO_INCREMENT` id, byte-exact `channel`).
    if (connection.driver === 'mysql') await this.#requireShape(connection.db);

    return { ...connection, sql, retryDeadlock };
  }

  /** A failed check is made again on the next call; calls that arrive while one runs share it. */
  #requireShape(db: Connection<any>): Promise<void> {
    this.#shapeChecked ??= import('@marmeon/database/internal')
      .then(({ requireMysqlTables }) =>
        requireMysqlTables(db, LIVE_TABLE_SHAPES, { what: 'LIVE_DRIVER=database', command: 'marmeon make:live-table' }),
      )
      .catch((error: unknown) => {
        this.#shapeChecked = undefined;
        throw error;
      });

    return this.#shapeChecked;
  }
}
