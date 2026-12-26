import type { EventEmitter } from 'node:events';
import { TransactionError } from '@marmeon/core';
import { withCode } from '@marmeon/core/internal';
import type { MysqlPoolConnection } from 'kysely';
import { DatabaseConnectionError, leaseReleased } from './driver.ts';
import { mysqlServerProblem } from './mysql-server.ts';
import { controlOf, reportEnded, type Control } from './mysql-transaction-control.ts';
import { okPackets, TransactionRecord } from './mysql-transaction-record.ts';

/**
 * What every MySQL session of Marmeon runs with, as a set: strict, no zero dates, `||` concatenates and `"x"` is an identifier — the
 * same text means the same on every driver. `NO_BACKSLASH_ESCAPES` is left out on purpose: Kysely escapes a backslash in
 * a literal and in a JSON path, which that mode would store doubled. A value is never affected: it does not go into the statement text.
 */
export const SQL_MODE =
  'ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION,PIPES_AS_CONCAT,ANSI_QUOTES';

/** The collation of every session: binary, so `'A' = 'a'` is false as it is on SQLite and Postgres. */
export const COLLATION = 'utf8mb4_0900_bin';

/**
 * Most statements a lease keeps prepared on its connection; it closes the least recently used one beyond it. So a process has at most
 * `poolMax` times as many, and none between leases: the reset of the way back closes them all.
 */
export const MAX_PREPARED_STATEMENTS = 16;

/** `serverStatus` bit of an OK packet: the session has `NO_BACKSLASH_ESCAPES`. */
const STATUS_NO_BACKSLASH_ESCAPES = 0x200;

/**
 * The system variables whose changes the server reports in the answer of the statement that makes them (`stateChanges`): Marmeon sets the list itself, so
 * that what the lease's checks read does not depend on the server's default. `autocommit` and `completion_type` decide how a transaction ends.
 */
export const TRACKED_VARIABLES = [
  'time_zone',
  'autocommit',
  'character_set_client',
  'character_set_results',
  'character_set_connection',
  'completion_type',
] as const;

/** The transaction's end never chains into a new one: set on every session, and a lease that changes it is refused before the next statement (a commit) goes out. */
const NO_CHAIN = 'NO_CHAIN';

/** What a session is set up with: after the connection opens, and again after every `COM_RESET_CONNECTION`, which puts the server's defaults back. */
const SET_SESSION =
  `set names utf8mb4 collate ${COLLATION}, session sql_mode = '${SQL_MODE}', time_zone = '+00:00', session_track_schema = 1, ` +
  `session_track_system_variables = '${TRACKED_VARIABLES.join(',')}', completion_type = '${NO_CHAIN}'`;
const READ_VERSION = 'select @@version as version, @@version_comment as version_comment';
const READ_SESSION =
  'select @@version as version, @@version_comment as version_comment, @@session.sql_mode as sql_mode, @@session.time_zone as time_zone, ' +
  '@@collation_connection as collation, @@character_set_client as client, @@autocommit as autocommit, @@session.completion_type as completion_type, ' +
  '@@session.session_track_system_variables as tracked, database() as db';

type Parameters = readonly unknown[] | undefined;
type Callback = (error: unknown, result: unknown) => void;
type Query = (sql: string, parameters?: unknown, callback?: Callback) => unknown;

/**
 * What `typeCast` puts into a cell it cannot read (a `bigint` beyond 2^53): throwing there would end the command in the middle of its
 * result, with the rest of it still coming from the server. The guard looks for it in the answer and reports its error instead.
 */
export class CastFailure {
  readonly error: Error;
  constructor(error: Error) {
    this.error = error;
  }
}

/** What `mysql2` hands back for a prepared statement: the parameters the server counted, and a way to run it. */
interface Statement {
  parameters: readonly unknown[];
  execute: (values: unknown[], callback?: Callback) => unknown;
  close: () => unknown;
}

/** What `mysql2` hands back for a statement without a callback: asked for a stream. */
interface StreamQuery {
  stream: (options: unknown) => AsyncIterable<unknown>;
  on?: (event: 'fields' | 'result', listener: (...values: unknown[]) => void) => unknown;
}

/** What the pool tells each connection: for messages, the limit of the way back, how a bigint is sent, and where idle errors go. */
export interface LeaseContext {
  readonly name: string;
  readonly timeoutMs: number;
  readonly integer: (value: bigint, unsigned: boolean) => unknown;
  readonly onIdleError?: (error: Error) => void;
}

/** The outcome of setting a connection up: the guarded connection, or the error that refuses it (the raw connection is destroyed then). */
export type SetUp =
  | { readonly ok: true; readonly connection: LeasedConnection }
  | { readonly ok: false; readonly error: unknown };

const refuse = (raw: MysqlPoolConnection, context: LeaseContext, reason: string): DatabaseConnectionError => {
  raw.destroy();

  return new DatabaseConnectionError(withCode('D28', `The MySQL connection "${context.name}" was refused: ${reason}`));
};

/**
 * Puts the checks on a connection that passed: its parameters, its idle errors, and the session. A statement with parameters is
 * prepared (`COM_STMT_PREPARE`) and executed with the values (`COM_STMT_EXECUTE`), which the server never parses as SQL. The server
 * counts the placeholders with its own parser in the session's mode; when its count is not the number of values, nothing is executed
 * (a `?` inside a comment, a string or a `"name"` is not one). A statement MySQL cannot prepare runs only without parameters.
 * An answer that carries `NO_BACKSLASH_ESCAPES`, or names another client character set than `utf8mb4`, refuses every later statement
 * of the lease: the text Kysely writes (names, JSON paths) would be read another way. On release the connection is reset, set up again
 * and read in full, and only then goes back. See `docs/database.md#mysql`.
 */
export class LeasedConnection {
  readonly #raw: MysqlPoolConnection;
  readonly #query: Query;
  readonly #prepare: (sql: string, callback: (error: unknown, statement: Statement) => void) => unknown;
  readonly #release: () => void;
  readonly #version: number | undefined;
  /** The database the connection was opened in, as the server reported it (a name's case may differ from the URL's): a `use` of the app must not carry over to the next caller. */
  readonly #home: unknown;
  /** The character set `mysql2` writes parameters in, as it was when the connection opened: the driver, not the server, decides it. */
  readonly #charset: unknown;
  readonly #context: LeaseContext;
  #inUse = false;
  /** How the pool gets this lease's slot back, set when the connection is handed out; the way back calls it once the connection is back or destroyed. */
  #giveSlot: (() => void) | undefined;
  /** Why the session of this lease is no longer the one Marmeon set, as an answer told: set once, never cleared. */
  #changed: string | undefined;
  /** The refusal every statement after it gets: the connection was destroyed with it. */
  #refusal: DatabaseConnectionError | undefined;
  /**
   * The statements prepared in this lease, per text, the least recently used first. The lease keeps them itself: the `prepare` of `mysql2`
   * neither reuses nor closes one. The server parsed each one against the database of that time.
   */
  readonly #kept = new Map<string, Statement>();
  /**
   * Statements of this lease sent over the text protocol and not answered yet: one of them may be a `use`. An object per lease, so that
   * one that ends after its lease, or never, does not count in the next.
   */
  #unanswered = { count: 0 };
  #transaction: TransactionRecord;

  private constructor(
    raw: MysqlPoolConnection,
    query: Query,
    version: number | undefined,
    home: unknown,
    charset: unknown,
    context: LeaseContext,
  ) {
    this.#raw = raw;
    this.#query = query;
    this.#prepare = (
      raw as unknown as { prepare: (sql: string, callback: (error: unknown, statement: Statement) => void) => unknown }
    ).prepare.bind(raw);
    this.#release = raw.release.bind(raw);
    this.#version = version;
    this.#home = home;
    this.#charset = charset;
    this.#context = context;
    this.#transaction = new TransactionRecord(version);
    (raw as { query: Query }).query = (sql, parameters, callback) => this.#guardedQuery(sql, parameters, callback);
    (raw as unknown as EventEmitter).on('error', (error: Error) => {
      // A connection in use hands its error to the query that runs on it.
      if (!this.#inUse) context.onIdleError?.(error);
    });
    raw.release = () => this.#wayBack();
  }

  /** Sets a new connection's session up and checks it. A connection that is not MySQL 8.4 or newer, or whose session did not take the setting, is refused with D28 and destroyed. */
  static async open(raw: MysqlPoolConnection, context: LeaseContext): Promise<SetUp> {
    const query = (raw.query as unknown as Query).bind(raw);
    const run = (sql: string) =>
      new Promise<unknown>((resolve, reject) => query(sql, [], (error, result) => (error ? reject(error) : resolve(result))));
    let serverVersion: number | undefined;
    let home: unknown;
    let charset: unknown;

    try {
      // The server first: MariaDB or MySQL 5.7 fail at the collation of the set-up, which must not hide as a connection error.
      const [server] = (await run(READ_VERSION)) as Record<string, unknown>[];

      serverVersion = versionOf(server?.version);
      const unsupported = serverProblem(server);

      if (unsupported !== undefined) return { ok: false, error: refuse(raw, context, unsupported) };
      await run(SET_SESSION);
      const [row] = (await run(READ_SESSION)) as Record<string, unknown>[];
      const problem = sessionProblem(row);

      if (problem !== undefined) return { ok: false, error: refuse(raw, context, problem) };
      home = row?.db ?? null;
      charset = (raw as unknown as { config?: { charsetNumber?: unknown } }).config?.charsetNumber;
    } catch (error) {
      raw.destroy();

      return { ok: false, error };
    }

    return { ok: true, connection: new LeasedConnection(raw, query, serverVersion, home, charset, context) };
  }

  /** The connection is handed out: errors now go to the statement that runs, and `giveSlot` is called once it is back in the pool or destroyed. */
  lend(giveSlot: () => void): void {
    this.#inUse = true;
    this.#giveSlot = giveSlot;
  }

  /** Reads the session of the connection, as {@link LeasedConnection.open} did when it was new: `undefined` when it is still the one Marmeon sets, else why not. */
  async #reread(): Promise<string | undefined> {
    const rows = await new Promise<unknown>((resolve, reject) =>
      this.#query(READ_SESSION, [], (error, result) => (error ? reject(error) : resolve(result))),
    );

    return sessionProblem((rows as Record<string, unknown>[])[0], this.#home as string | null);
  }

  #refuse(reason: string): DatabaseConnectionError {
    return refuse(this.#raw, this.#context, reason);
  }

  /**
   * Keeps a statement as the one used last and closes what that pushes out. Commands run in the order they were sent, and a statement is
   * executed as soon as it is handed out, so a close here never overtakes its execute.
   */
  #keep(sql: string, statement: Statement): void {
    const held = this.#kept.get(sql);

    this.#kept.delete(sql);
    this.#kept.set(sql, statement);
    try {
      // Another statement for a kept text: two prepares of it were in flight, or it was prepared again behind an unanswered text
      // statement. A hit passes the kept one itself.
      if (held !== undefined && held !== statement) held.close();

      if (this.#kept.size > MAX_PREPARED_STATEMENTS) {
        const [oldest, dropped] = this.#kept.entries().next().value!;

        this.#kept.delete(oldest);
        dropped.close();
      }
    } catch {
      this.#changed ??= 'a prepared statement could not be dropped';
    }
  }

  /** What an answer tells of the session. */
  #watch(result: unknown): void {
    for (const packet of okPackets(result)) {
      // A `use` moves the names in a statement to another database, but a statement prepared before keeps reading the old one: prepare it anew.
      if (typeof packet.stateChanges?.schema === 'string') {
        try {
          for (const statement of this.#kept.values()) statement.close();
          this.#kept.clear();
        } catch {
          // The statement that moved the database was answered; the ones after it could read the old one, so they are refused.
          this.#changed ??= 'the statements prepared before the change of database could not be dropped';
        }
      }
    }

    if (this.#changed !== undefined) return;
    for (const packet of okPackets(result)) {
      if ((packet.serverStatus & STATUS_NO_BACKSLASH_ESCAPES) !== 0) {
        this.#changed = "the session's sql_mode has NO_BACKSLASH_ESCAPES, which the statements of Marmeon are not written for";

        return;
      }

      const variables = packet.stateChanges?.systemVariables ?? {};

      // The driver's transactions are `begin` and `commit`: with autocommit off, the next statement would open one nobody tracks and commit never.
      if ('autocommit' in variables && String(variables.autocommit).toUpperCase() === 'OFF') {
        this.#changed = "the session's autocommit is OFF, which the transactions of Marmeon are not written for";

        return;
      }

      // A commit that chains a new transaction ends nothing: refused before the commit goes out, so that D28 is true (nothing was committed).
      if ('completion_type' in variables && !['NO_CHAIN', '0'].includes(String(variables.completion_type).toUpperCase())) {
        this.#changed = `the session's completion_type is no longer ${NO_CHAIN} (now ${JSON.stringify(String(variables.completion_type))}), which the transactions of Marmeon are not written for`;

        return;
      }

      for (const variable of ['character_set_client', 'character_set_connection']) {
        if (variable in variables && variables[variable] !== 'utf8mb4') {
          this.#changed = `the session's ${variable} is ${JSON.stringify(String(variables[variable]))}, not "utf8mb4"`;

          return;
        }
      }
    }
  }

  /**
   * The refusal for a statement of a connection that is not lent: its lease released it, and the way back (or the next lease) has it. Sent
   * after the reset, a statement would leave its state on a connection that then goes back as checked.
   */
  #notLent(): TransactionError | undefined {
    return this.#inUse ? undefined : new TransactionError(leaseReleased(this.#context.name));
  }

  /** The refusal for a statement that is about to go out, if the lease has changed its session. */
  #refused(): DatabaseConnectionError | undefined {
    if (this.#refusal === undefined && this.#changed !== undefined) this.#refusal = this.#refuse(this.#changed);

    return this.#refusal;
  }

  /** Asks the server whether the transaction is still open, with a statement that does nothing; what the answer says is taken as any answer. */
  #probe(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.#transaction.probing();
      this.#query('do 0', [], (error, result) => {
        this.#watch(result);
        this.#transaction.probed(error, result);
        resolve();
      });
    });
  }

  /** The statement as the server prepared it, kept or new, when its placeholders are as many as the values. */
  #prepareFor(sql: string, count: number): Promise<Statement> {
    return new Promise<Statement>((resolve, reject) => {
      const answer = (statement: Statement) => {
        if (statement.parameters.length !== count) reject(mismatch(statement.parameters.length, count));
        else resolve(statement);
      };
      // While a statement over the text protocol is unanswered, it may be a `use`, which a kept statement would run after and still read
      // the old database: the text is prepared again behind it, which makes a new statement.
      const kept = this.#unanswered.count === 0 ? this.#kept.get(sql) : undefined;

      if (kept) {
        this.#keep(sql, kept);
        answer(kept);

        return;
      }

      this.#prepare(sql, (error, statement) => {
        if (error) return reject(error);
        // Answered after the release, it is closed by the reset of the way back: the next lease must not find it.
        if (this.#inUse) this.#keep(sql, statement);
        answer(statement);
      });
    });
  }

  /** Counts a statement of the text protocol as unanswered until the returned function is called, however often it is. */
  #sending(): () => void {
    const unanswered = this.#unanswered;
    let open = true;

    unanswered.count += 1;

    return () => {
      if (open) unanswered.count -= 1;
      open = false;
    };
  }

  /** One statement with an answer to call back. */
  #execute(sql: string, values: unknown[], control: Control | undefined, callback: Callback): void {
    const answer: Callback = (error, result) => {
      this.#watch(result);
      const spoiled = this.#transaction.answered(sql, control, error, result);

      if (spoiled !== undefined) {
        this.#changed ??= spoiled;

        return callback(this.#refused(), undefined);
      }

      const failure = error ? undefined : castFailure(result);

      if (failure) callback(failure, undefined);
      else callback(error, result);
    };

    if (values.length === 0) {
      const answered = this.#sending();

      try {
        this.#query(sql, [], (error, result) => {
          answered();
          answer(error, result);
        });
      } catch (error) {
        answered();
        throw error;
      }

      return;
    }

    this.#prepareFor(sql, values.length).then(
      (statement) => {
        // Keeping it may have failed to drop another one.
        const stop = this.#refused();

        if (stop) return callback(stop, undefined);
        try {
          statement.execute(values, answer);
        } catch (error) {
          callback(error, undefined);
        }
      },
      (error: unknown) => callback(error, undefined),
    );
  }

  /** One statement as a stream of rows: sent when the first row is asked for. */
  async *#stream(sql: string, values: unknown[], streamOptions: unknown): AsyncGenerator<unknown> {
    const stopped = this.#notLent() ?? this.#refused();

    if (stopped) throw stopped;
    if (this.#transaction.needsProbe(undefined)) await this.#probe();
    const stop = this.#notLent() ?? this.#refused() ?? this.#transaction.refusal();

    if (stop) throw stop;
    // Given back however the stream ends: read to its end, left early, failed, or never sent because `query` threw.
    const done = values.length === 0 ? this.#sending() : undefined;
    let answered = false;
    // A connection that dies while a stream is open tells only the connection: the command of a stream has no callback, so its rows
    // would neither end nor fail.
    const raw = this.#raw as unknown as EventEmitter;
    let lost: Error | undefined;
    let rows: { destroy?: (error: Error) => void } | undefined;
    const fail = (error: Error) => {
      lost ??= error;
      rows?.destroy?.(lost);
    };
    // Later than an error the close of the socket may bring, which says more.
    const ended = () => void setImmediate(() => fail(new Error('The connection ended while the rows of a stream were read.')));

    raw.on('error', fail);
    raw.on('end', ended);

    try {
      let running: StreamQuery;

      if (values.length === 0) running = this.#query(sql, []) as StreamQuery;
      else {
        const statement = await this.#prepareFor(sql, values.length);
        // Keeping it may have failed to drop another one.
        const refusal = this.#refused();

        if (refusal) throw refusal;
        running = statement.execute(values) as StreamQuery;
      }

      // A statement without rows streams its OK packet as a 'result' that follows a 'fields' event without fields; a row follows one with
      // fields. That is how the two are told apart: no column of a select can look like a packet.
      let fields: unknown = [];

      running.on?.('fields', (columns) => void (fields = columns));
      running.on?.('result', (row) => {
        if (fields === undefined) {
          answered = true;
          this.#watch(row);
          this.#transaction.answered(sql, undefined, undefined, row);
        }
      });
      let completed = false;

      try {
        const stream = running.stream(streamOptions);

        rows = stream as typeof rows;
        if (lost) rows?.destroy?.(lost);

        for await (const row of stream) {
          // A destroyed stream is drained by `mysql2`'s command: the statements after it work.
          const failure = castFailure([row]);

          if (failure) throw failure;
          yield row;
        }

        completed = true;
      } catch (error) {
        completed = true;
        this.#transaction.answered(sql, undefined, error, undefined);
        throw error;
      } finally {
        if (!completed) this.#transaction.streamLeft();
      }
    } finally {
      raw.off('error', fail);
      raw.off('end', ended);
      done?.();
    }

    if (!answered) this.#transaction.answered(sql, undefined, undefined, undefined);
  }

  /** Replaces `raw.query`: the checks every statement of the lease passes. */
  #guardedQuery(sql: string, parameters: unknown, callback: Callback | undefined): unknown {
    const values = bind(parameters as Parameters, this.#context.integer);

    if (callback === undefined) return { stream: (streamOptions: unknown) => this.#stream(sql, values, streamOptions) };
    const released = this.#notLent();

    if (released) return void callback(released, undefined);
    const control = controlOf(parameters);
    // Before any refusal: it only notifies, and a lease that refuses the rollback has still lost the transaction.
    const notify = () => {
      if (control === 'rollback' && this.#transaction.lost !== undefined) reportEnded(parameters);
    };

    notify();
    const stop = this.#refused();

    if (stop) return void callback(stop, undefined);
    const send = () => {
      const releasedNow = this.#notLent();

      if (releasedNow) return void callback(releasedNow, undefined);
      notify();
      // The probe's answer is read like any other: it may have changed the session.
      const changedNow = this.#refused();

      if (changedNow) return void callback(changedNow, undefined);
      if (this.#transaction.lost === undefined || control === 'rollback') return this.#execute(sql, values, control, callback);
      // The rest of the transaction is undone, or ended and then refused: a `rollback to` of a nested transaction passes, for the rollback that
      // the outermost level still sends is what ends it (a lock wait timeout may have left it alive, and that rollback is then the one that undoes it).
      if (this.#transaction.passesUnsent(sql, control)) callback(null, []);
      else callback(this.#transaction.refusal(), undefined);
    };

    if (this.#transaction.needsProbe(control, parameters)) void this.#probe().then(send);
    else send();

    return undefined;
  }

  /**
   * Gives back a connection that the pool handed out after its caller had stopped waiting: this lease never started, and the connection is
   * as it was when its last lease ended (reset and read in full), so it goes back as it is.
   */
  giveBackUnlent(): void {
    this.#release();
  }

  /**
   * Replaces `raw.release`: the connection is reset and read in full, and only then goes back to the pool. A release of a connection that
   * is not lent (a second release of the same lease) does nothing: `mysql2` forgets its own released flag when it lends the connection again,
   * so a second way back would give the connection and its slot back once more while the next lease has it. A release that comes only after
   * the next lend cannot be told from that lease's own: the connection goes back while that lease still holds it, and once it is lent again
   * both holders send on it. The driver's views refuse a release after the first one before it gets here.
   */
  #wayBack(): void {
    if (!this.#inUse) return;
    const raw = this.#raw;

    this.#inUse = false;
    // The reset of the way back ends a transaction the lease left open, and the next lease starts without one.
    this.#transaction = new TransactionRecord(this.#version);
    // The reset of the way back closes them on the server.
    this.#kept.clear();
    this.#unanswered = { count: 0 };
    // The way back has a limit, which also covers the last statement of the lease: `mysql2` queues the reset behind it, and a server that
    // stops answering must not keep the connection out of the pool for good.
    let finished = false;
    const finish = (back: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (back) this.#release();
      else if (this.#refusal === undefined) raw.destroy();
      this.#giveSlot?.();
    };
    const timer = this.#context.timeoutMs > 0 ? setTimeout(() => finish(false), this.#context.timeoutMs) : undefined;
    // What the lease left on the connection (an open transaction, `lock tables`, `get_lock`, user variables, `sql_select_limit`,
    // `foreign_key_checks`, prepared statements) goes with COM_RESET_CONNECTION, which the server answers with its defaults; the session is
    // set up again and read in full. Only a connection that reads as Marmeon set it goes back, and any failure ends it.
    const unchanged = () => (raw as unknown as { config?: { charsetNumber?: unknown } }).config?.charsetNumber === this.#charset;

    new Promise<void>((resolve, reject) =>
      (raw as unknown as { reset: (callback: (error: unknown) => void) => void }).reset((error) =>
        error ? reject(error) : resolve(),
      ),
    )
      .then(
        () =>
          new Promise<void>((resolve, reject) => this.#query(SET_SESSION, [], (error) => (error ? reject(error) : resolve()))),
      )
      .then(() => this.#reread())
      .then(
        // A lease whose answers said the session changed does not go back, even when no statement came after: the next one would be refused.
        (problem) => finish(this.#refusal === undefined && this.#changed === undefined && problem === undefined && unchanged()),
        () => finish(false),
      );
  }
}

const mismatch = (counted: number, given: number) =>
  new TypeError(
    `MySQL sees ${counted} placeholders in the statement and ${given} parameters were given; a ? inside a comment, a string or a "name" is not one.`,
  );

/** Why the session is not the one Marmeon asked for, or `undefined`. `row` is what {@link READ_SESSION} returned. */
function sessionProblem(row: Record<string, unknown> | undefined, database?: string | null): string | undefined {
  if (row === undefined) return 'the server did not report its session';
  const text = (value: unknown) => (typeof value === 'string' ? value : String(value));
  const server = serverProblem(row);

  if (server !== undefined) return server;
  const wanted = new Set(SQL_MODE.split(','));
  const mode = new Set(text(row.sql_mode).split(',').filter(Boolean));

  if (mode.size !== wanted.size || [...wanted].some((flag) => !mode.has(flag))) {
    return `the session's sql_mode is ${JSON.stringify(text(row.sql_mode))}, not the one Marmeon sets (${SQL_MODE}); a server or proxy that rewrites it is not supported`;
  }

  if (text(row.time_zone) !== '+00:00') return `the session's time_zone is ${JSON.stringify(text(row.time_zone))}, not "+00:00"`;
  if (text(row.client) !== 'utf8mb4')
    return `the session's character_set_client is ${JSON.stringify(text(row.client))}, not "utf8mb4"`;
  if (text(row.collation) !== COLLATION)
    return `the session's collation is ${JSON.stringify(text(row.collation))}, not ${COLLATION}`;
  if (database !== undefined && (row.db ?? null) !== database)
    return `the session's database is ${JSON.stringify(row.db ?? null)}, not ${JSON.stringify(database)}`;
  if (Number(row.autocommit) !== 1) return 'the session does not autocommit, which the migrator and the pool rely on';
  if (text(row.completion_type) !== NO_CHAIN)
    return `the session's completion_type is ${JSON.stringify(text(row.completion_type))}, not ${NO_CHAIN}: a commit would chain a new transaction`;
  const tracked = new Set(
    text(row.tracked)
      .split(',')
      .map((name) => name.trim().toLowerCase()),
  );
  const missing = TRACKED_VARIABLES.filter((name) => !tracked.has(name));

  if (missing.length > 0)
    return `the session does not report changes of ${missing.join(', ')} (session_track_system_variables), which the checks of a lease read`;

  return undefined;
}

/** Smallest and largest value of a MySQL `bigint` (signed) and `bigint unsigned`. */
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const UINT64_MAX = 2n ** 64n - 1n;

/**
 * The parameters as they are sent to the server: SQLite's rules (null, string, finite number, bigint, boolean, `Date`, `Uint8Array`).
 * A `Date` becomes UTC text, which the session's time zone reads as stored. A `bigint` is handed to `integer`, which sends it as a typed
 * 64-bit integer (unsigned beyond 2^63 - 1), so it compares exactly and not as a double. `undefined` is no parameters.
 */
export function bind(parameters: Parameters, integer: (value: bigint, unsigned: boolean) => unknown): unknown[] {
  if (parameters === undefined) return [];

  return parameters.map((value, index) => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'bigint') {
      if (value < INT64_MIN || value > UINT64_MAX)
        throw new TypeError(`MySQL cannot take parameter ${index + 1}: ${value} does not fit a bigint (-2^63 to 2^64-1).`);

      return integer(value, value > INT64_MAX);
    }

    if (typeof value === 'number') {
      if (!Number.isFinite(value))
        throw new TypeError(`MySQL cannot take parameter ${index + 1}: ${value} is not a finite number.`);

      return value;
    }

    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) throw new TypeError(`MySQL cannot take parameter ${index + 1}: Invalid Date.`);
      // `toISOString` writes a year outside 0 to 9999 with a sign and six digits, which a `datetime` cannot read.
      if (value.getUTCFullYear() < 0 || value.getUTCFullYear() > 9999)
        throw new TypeError(`MySQL cannot take parameter ${index + 1}: the year of a datetime is 0 to 9999.`);

      return value.toISOString().slice(0, 23).replace('T', ' ');
    }

    if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    const type = value === undefined ? 'undefined' : ((value as object).constructor?.name ?? typeof value);

    throw new TypeError(
      `MySQL cannot take parameter ${index + 1} of type ${type}. ` +
        'Pass a string, number, bigint, boolean, Date, Uint8Array or null (JSON: JSON.stringify it).',
    );
  });
}

/** The error of the first {@link CastFailure} among the rows of an answer, or of the result sets of a `call`; the command has read all of it by then. */
function castFailure(result: unknown): Error | undefined {
  if (!Array.isArray(result)) return undefined;
  for (const part of result) {
    if (Array.isArray(part)) {
      const nested = castFailure(part);

      if (nested) return nested;
    } else if (typeof part === 'object' && part !== null) {
      for (const cell of Object.values(part)) if (cell instanceof CastFailure) return cell.error;
    }
  }

  return undefined;
}

/** The server's version as MySQL numbers it in a version comment, `major * 10000 + minor * 100 + patch`, or `undefined` when its string is of another form. */
export function versionOf(version: unknown): number | undefined {
  const match = typeof version === 'string' ? /^(\d+)\.(\d+)\.(\d+)/.exec(version) : null;

  return match ? Number(match[1]) * 10000 + Number(match[2]) * 100 + Number(match[3]) : undefined;
}

/** Why the server is not a supported one, from its `@@version` and `@@version_comment`; its own string is quoted. */
function serverProblem(row: Record<string, unknown> | undefined): string | undefined {
  if (row === undefined) return 'the server did not report its version';
  const version = String(row.version);
  const problem = mysqlServerProblem(version, String(row.version_comment));

  return problem === undefined ? undefined : `${problem} (server ${JSON.stringify(version)})`;
}
