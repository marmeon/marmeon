/**
 * Insert, update and delete. As in a read, a call returns a new object around a frozen tree, and nothing is sent before `run()`, or
 * `rows()` behind a `returning()`.
 */
import type { SchemaMetadata } from '../metadata.ts';
import { atomically } from '../mysql-returning.ts';
import { assign, insert, remove, sameColumns, update, type AssignNode, type InsertNode, type WriteNode } from './write-nodes.ts';
import { valueOf } from './assign.ts';
import {
  both,
  BuilderObject,
  checkOwn,
  chosenOutputs,
  columnsOf,
  expressionOf,
  nodeOf,
  OWN,
  refuseForeign,
  returned,
  Root,
  rootConnection,
  type Condition,
  type Connection,
  type Members,
} from './builder.ts';
import { quotedName } from './names.ts';
import { source, type ColumnNode, type TableSource } from './nodes.ts';
import { writeAsJson } from './operands.ts';
import { signalOf } from './options.ts';
import { renderWrite } from './render.ts';
import { refuseOthers, runStatement, usableMetadata, type Writer } from './statement.ts';
import { optional } from './stream.ts';
import type { Reads } from './types.ts';
import { conflictError, EXCLUDED, inKeyOrder, onConflict, upsertDialectOf } from './upsert.ts';
import { writeDialectOf } from './write-dialects.ts';
import type {
  InsertInto,
  InsertQuery,
  OnConflict,
  UpdateTable,
  UpsertQuery,
  WriteQuery,
  Writes,
  WrittenRows,
} from './write-types.ts';

type Row = Record<string, unknown>;

/** A write as it stands: it is never awaited itself. */
abstract class Unsent extends BuilderObject {
  override toJSON(): never {
    return writeAsJson();
  }

  // A thenable would run when an async function returns it, so this one only refuses.
  // oxlint-disable-next-line unicorn/no-thenable -- the getter throws: a write is never awaited
  get then(): never {
    throw new TypeError(
      `An insert, update or delete does not run by itself: call ${this.runsBy}. Awaiting it, or returning it from an async function, sends nothing.`,
    );
  }

  protected get runsBy(): string {
    return 'run()';
  }
}

class Into extends Unsent implements Members<InsertInto<Record<string, never>, string>> {
  readonly #connection: Connection;
  readonly #table: TableSource;

  constructor(own: typeof OWN, connection: Connection, table: TableSource) {
    checkOwn(own);
    super();
    this.#connection = connection;
    this.#table = table;
    Object.freeze(this);
  }

  protected override get runsBy(): string {
    return 'values() first, then run()';
  }

  values(given: unknown, ...more: unknown[]): Insert {
    only(more, 'values() takes one row or one list of rows');
    // `Array.from` visits a hole, which `map` would skip.
    const read = (Array.isArray(given) ? Array.from(given as unknown[]) : [given]).map((row) => assignmentsOf(row, 'values'));
    const rows = read.map(({ assigned }) => assigned);
    const omitted = [...new Set(read.flatMap((row) => row.omitted))];

    return new Insert(OWN, this.#connection, insert({ table: this.#table, rows, part: false, omitted, returning: undefined }));
  }
}

class Table extends Unsent implements Members<UpdateTable<Record<string, never>, string>> {
  readonly #connection: Connection;
  readonly #table: TableSource;

  constructor(own: typeof OWN, connection: Connection, table: TableSource) {
    checkOwn(own);
    super();
    this.#connection = connection;
    this.#table = table;
    Object.freeze(this);
  }

  protected override get runsBy(): string {
    return 'set() and where() first, then run()';
  }

  set(given: unknown, ...more: unknown[]): Changes {
    only(more, 'set() takes one object or one callback');
    const values = typeof given === 'function' ? (given as Condition)(columnsOf(this.#table)) : given;
    const { assigned: set, omitted } = assignmentsOf(values, 'set');

    if (!set.length) throw new TypeError('set() takes at least one column with a value that is not undefined.');

    return new Changes(
      OWN,
      this.#connection,
      update({ table: this.#table, set, where: undefined, all: false, omitted, returning: undefined }),
    );
  }
}

let writeOf: <N extends WriteNode>(write: Sendable<N>) => N;
let sendsOn: (write: Sendable<WriteNode>) => Connection;

abstract class Sendable<N extends WriteNode> extends Unsent {
  readonly #connection: Connection;
  readonly #node: N;

  constructor(own: typeof OWN, connection: Connection, node: N) {
    checkOwn(own);
    super();
    this.#connection = connection;
    this.#node = node;
    Object.freeze(this);
  }

  static {
    writeOf = (write) => write.#node;
    sendsOn = (write) => write.#connection;
  }
}

/** What `returning()` adds. The renderer refuses it where the database has none. */
function returning(write: Sendable<WriteNode>, columns: Condition, more: readonly unknown[]): Returned {
  only(more, 'returning() takes one callback');
  const node = writeOf(write);
  const outputs = chosenOutputs(columns(columnsOf(node.table)), 'returning');
  const named =
    node.kind === 'insert'
      ? insert({ ...node, returning: outputs })
      : node.kind === 'update'
        ? update({ ...node, returning: outputs })
        : remove({ ...node, returning: outputs });

  return new Returned(OWN, sendsOn(write), named);
}

/** An insert that says what it does on a conflict, or one that needs not. */
class Upsert extends Sendable<InsertNode> implements Members<UpsertQuery<Record<string, never>, string>> {
  returning(columns: Condition, ...more: unknown[]): Returned {
    return returning(this, columns, more);
  }

  async run(options?: unknown): Promise<number> {
    return (await send(sendsOn(this), writeOf(this), signalOf(options, 'run'))).count;
  }
}

class Insert extends Upsert implements Members<InsertQuery<Record<string, never>, string>> {
  onConflict(columns: Condition, ...more: unknown[]): Conflicting {
    only(more, 'onConflict() takes one callback');
    const node = writeOf(this);
    const given = columns(columnsOf(node.table));
    const named = (Array.isArray(given) ? Array.from(given as unknown[]) : [given]).map(
      (value) => conflictColumn(value, node.table).name,
    );
    const again = named.find((name, index) => named.indexOf(name) < index);

    if (!named.length) throw new TypeError('onConflict() takes at least one column: the callback returned an empty list.');
    if (again !== undefined) throw new TypeError(`onConflict() names ${quotedName(again)} twice.`);

    return new Conflicting(OWN, sendsOn(this), node, named);
  }
}

/** A column of the written table itself: what is computed from one is no column of an index here. */
function conflictColumn(value: unknown, table: TableSource): ColumnNode {
  const node = nodeOf(value);

  if (node?.kind === 'column' && node.source === table) return node;
  if (!node) refuseForeign(value);
  throw new TypeError(
    `onConflict() takes a column its callback got, or a list of them, not ${node ? 'another expression' : returned(value)}.`,
  );
}

class Conflicting extends Unsent implements Members<OnConflict<Record<string, never>, string>> {
  readonly #connection: Connection;
  readonly #node: InsertNode;
  readonly #columns: readonly string[];

  constructor(own: typeof OWN, connection: Connection, node: InsertNode, columns: readonly string[]) {
    checkOwn(own);
    super();
    this.#connection = connection;
    this.#node = node;
    this.#columns = columns;
    Object.freeze(this);
  }

  protected override get runsBy(): string {
    return 'doUpdate() or doNothing() first, then run()';
  }

  doUpdate(values: (table: object, excluded: object) => unknown, ...more: unknown[]): Upsert {
    only(more, 'doUpdate() takes one callback');
    if (typeof values !== 'function')
      throw new TypeError(
        `doUpdate() takes a callback that returns the columns to change, not ${returned(values)}: doUpdate((row, excluded) => ({ … })).`,
      );
    const { table } = this.#node;
    const excluded = source(table.table, EXCLUDED, true);
    const { assigned: set, omitted } = assignmentsOf(values(columnsOf(table), columnsOf(excluded)), 'doUpdate');

    if (!set.length) throw new TypeError('doUpdate() takes at least one column with a value that is not undefined.');

    return this.#with({ set, omitted, excluded });
  }

  doNothing(...given: unknown[]): Upsert {
    only(given, 'doNothing() takes no argument');

    return this.#with({ set: undefined, omitted: [], excluded: source(this.#node.table.table, EXCLUDED, true) });
  }

  #with(chosen: Omit<Parameters<typeof onConflict>[1], 'columns'>): Upsert {
    return new Upsert(OWN, this.#connection, onConflict(this.#node, { columns: this.#columns, ...chosen }));
  }
}

/** An update or a delete, whose rows a condition chooses. */
class Changes
  extends Sendable<Exclude<WriteNode, { kind: 'insert' }>>
  implements Members<WriteQuery<Record<string, never>, string>>
{
  #with(chosen: { readonly where?: ReturnType<typeof both>; readonly all?: boolean }): Changes {
    const node = writeOf(this);

    return new Changes(
      OWN,
      sendsOn(this),
      node.kind === 'update' ? update({ ...node, ...chosen }) : remove({ ...node, ...chosen }),
    );
  }

  where(condition: Condition, ...more: unknown[]): Changes {
    // A condition left out would reach more rows.
    only(more, 'where() takes one condition: call it again, or join them with and()');
    const node = writeOf(this);

    if (node.all) throw new TypeError(BOTH);

    return this.#with({ where: both(node.where, expressionOf(condition(columnsOf(node.table)), 'where', 'a condition')) });
  }

  all(...given: unknown[]): Changes {
    // `all(false)` is no way to say that not every row is meant.
    only(given, 'all() takes no argument: it is where() that takes a condition');
    if (writeOf(this).where) throw new TypeError(BOTH);

    return this.#with({ all: true });
  }

  returning(columns: Condition, ...more: unknown[]): Returned {
    return returning(this, columns, more);
  }

  async run(options?: unknown): Promise<number> {
    return (await send(sendsOn(this), writeOf(this), signalOf(options, 'run'))).count;
  }
}

const BOTH = 'all() says that every row is meant, and where() that some are: an update or a delete takes one of the two.';

class Returned extends Sendable<WriteNode> implements Members<WrittenRows<Row>> {
  protected override get runsBy(): string {
    return 'rows(), first() or firstOrThrow()';
  }

  async rows(options?: unknown): Promise<Row[]> {
    return (await send(sendsOn(this), writeOf(this), signalOf(options, 'rows'))).rows;
  }

  async first(options?: unknown): Promise<Row | undefined> {
    return (await send(sendsOn(this), writeOf(this), signalOf(options, 'first'))).rows[0];
  }

  async firstOrThrow(options?: unknown): Promise<Row> {
    const [row] = (await send(sendsOn(this), writeOf(this), signalOf(options, 'firstOrThrow'))).rows;

    if (!row) throw new Error('firstOrThrow() found no row: nothing was written. Use first() where that can happen.');

    return row;
  }
}

/** A JavaScript caller can pass more than a method takes, and what is left unread is lost without a word. */
function only(more: readonly unknown[], takes: string): void {
  if (more.length) throw new TypeError(`${takes}. The query was not sent.`);
}

/** Where a write starts, beside the reads. */
class WritableRoot extends Root implements Members<Writes<unknown>> {
  insertInto(table: unknown): Into {
    return new Into(OWN, rootConnection(this), written(table, 'insertInto'));
  }

  update(table: unknown): Table {
    return new Table(OWN, rootConnection(this), written(table, 'update'));
  }

  deleteFrom(table: unknown): Changes {
    return new Changes(
      OWN,
      rootConnection(this),
      remove({ table: written(table, 'deleteFrom'), where: undefined, all: false, returning: undefined }),
    );
  }
}

// SECURITY: as for the classes of `builder.ts`.
for (const made of [Unsent, Into, Table, Sendable, Upsert, Insert, Conflicting, Changes, Returned, WritableRoot]) {
  Object.freeze(made);
  Object.freeze(made.prototype);
}

/** The reads and writes of a connection, which is asked for every run. */
export const databaseOn = <Read, Write>(connection: Connection): Reads<Read> & Writes<Write> =>
  new WritableRoot(OWN, connection) as unknown as Reads<Read> & Writes<Write>;

function written(table: unknown, method: string): TableSource {
  refuseForeign(table);
  if (typeof table !== 'string') throw new TypeError(`${method}() takes the name of one table, not ${returned(table)}.`);

  return source(table, table, false);
}

/** The columns of one row and what each gets, read once: what the app does with its object later changes nothing. */
function assignmentsOf(given: unknown, method: 'values' | 'set' | 'doUpdate'): { assigned: AssignNode[]; omitted: string[] } {
  refuseForeign(given);
  if (typeof given !== 'object' || given === null || Array.isArray(given) || BuilderObject.is(given))
    throw new TypeError(
      `${method}() takes an object of columns and their values, not ${BuilderObject.is(given) ? 'an expression' : returned(given)}.`,
    );
  const keys = Object.keys(given);
  const prototype: unknown = Object.getPrototypeOf(given);

  // A promise, a map: it would be a row of nothing but defaults.
  if (!keys.length && prototype !== Object.prototype && prototype !== null)
    throw new TypeError(`${method}() takes an object of columns and their values, and this one has no property of its own.`);

  const omitted: string[] = [];
  const assigned = keys.flatMap((column) => {
    const value = (given as Row)[column];

    if (value === undefined) {
      omitted.push(column);

      return [];
    }

    const node = nodeOf(value);

    if (node) return [assign(column, node)];
    refuseForeign(value);

    return [assign(column, valueOf(value, quotedName(column)))];
  });

  return { assigned, omitted };
}

/** Async, so a refusal is a rejection; where one statement is enough, it is started before the first `await`. */
async function send(
  connection: Connection,
  node: WriteNode,
  signal: AbortSignal | undefined,
): Promise<{ rows: Row[]; count: number }> {
  if (node.kind !== 'insert' || !node.conflict) return sent(connection, node, signal);
  try {
    return await sent(connection, node, signal);
  } catch (error) {
    // The reason of a signal is the app's own, whatever it looks like.
    throw signal?.aborted && error === signal.reason ? error : conflictError(error, node);
  }
}

async function sent(
  connection: Connection,
  node: WriteNode,
  signal: AbortSignal | undefined,
): Promise<{ rows: Row[]; count: number }> {
  // Also where nothing is written, and before a transaction is opened for it.
  signal?.throwIfAborted();
  if (node.kind === 'insert' && !node.rows.length) return { rows: [], count: 0 };
  const db = connection();
  const metadata = usableMetadata(db);
  const { defaultWord } = writeDialectOf(metadata.driver);
  // The node as it is sent, once the columns are known.
  const sorted = (known: SchemaMetadata) => (node.kind === 'insert' ? inKeyOrder(node, known) : node);
  // Whether there are several does not depend on the order: they are where the rows name different columns. How many can change.
  let statements: readonly WriteNode[] = node.kind === 'insert' && !defaultWord ? sameColumns(node) : [node];
  const sendOne = async (on: typeof db, write: Writer) => {
    const { rows, numAffectedRows } = await runStatement(on, 'write', write, { ...optional(signal), of: node });

    // Every row of an upsert is written, or none.
    if (node.kind === 'insert' && node.conflict?.set && upsertDialectOf(metadata.driver).miscounts)
      return { rows, count: node.rows.length };

    return { rows, count: Number(numAffectedRows ?? rows.length) };
  };

  if (statements.length === 1) return sendOne(db, (known) => renderWrite(sorted(known), known));
  // A row that is refused is so before the first one is written: here, or with the first statement where the schema is not known yet.
  const check = (known: SchemaMetadata) => {
    statements = sameColumns(sorted(known) as InsertNode);

    return statements.map((one) => renderWrite(one, known))[0]!;
  };

  if (metadata.fresh) check(metadata);
  // Before the wait for a connection: on SQLite the transaction of such a part holds the only one.
  refuseOthers(db, node);

  return untilStarted(signal, (start) =>
    atomically(db, async (inner) => {
      start();
      const all = await sendOne(inner, check);

      for (const one of statements.slice(1)) {
        const { rows, count } = await sendOne(inner, (known) => renderWrite(one, known));

        for (const row of rows) all.rows.push(row);
        all.count += count;
      }

      return all;
    }),
  );
}

/**
 * SECURITY: ends the wait of a transaction for its connection when `signal` fires. `work` calls `start()` first thing in it, which
 * then throws, so that nothing is written.
 */
async function untilStarted<T>(signal: AbortSignal | undefined, work: (start: () => void) => Promise<T>): Promise<T> {
  if (!signal) return work(() => {});
  const aborted = Promise.withResolvers<never>();
  const stop = () => aborted.reject(signal.reason);

  signal.addEventListener('abort', stop, { once: true });
  // From `start()` on each statement listens itself.
  const done = work(() => {
    signal.throwIfAborted();
    signal.removeEventListener('abort', stop);
  });

  // The transaction still opens and rolls back when its turn comes, and nobody waits for it then.
  done.catch(() => {});

  try {
    return await Promise.race([done, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}
