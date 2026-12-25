import { DatabaseSync, type StatementSync } from 'node:sqlite';
import {
  SqliteDialect,
  SqliteQueryCompiler,
  type AggregateFunctionNode,
  type ExplainNode,
  type FunctionNode,
  type JSONOperatorChainNode,
  type JSONPathNode,
  type OperatorNode,
  type QueryCompiler,
  type CompiledQuery,
  type QueryId,
  type RawNode,
  type RootOperationNode,
  type SelectQueryNode,
  type SqliteDatabase,
  type SqliteStatement,
  type UnaryOperationNode,
} from 'kysely';
import { unsafeBigint } from './bigint.ts';
import {
  COMMENT_STARTS,
  LINE_COMMENT_STARTS,
  LineCommentTracker,
  minusBeforeMinus,
  refuseExplainFormat,
  refuseFunctionName,
  refuseJsonOperator,
  refuseOperator,
} from './compiler-text.ts';

type Bindable = null | number | bigint | string | Uint8Array;
type Row = Record<string, unknown>;

/**
 * By the parameter list of a statement that decodes rows itself: the output names it decodes. The adapter leaves those columns
 * as SQLite returns them; every other column is converted as for every query.
 */
export const OWN_DECODED = new WeakMap<readonly unknown[], ReadonlySet<string>>();

/**
 * Kysely's `SqliteDialect` on Node's built-in `node:sqlite` — no native addon.
 *
 * Opened lazily on the first query. File databases use WAL (the dev server and a CLI command
 * can work at the same time) and wait up to 5 s for a lock instead of failing at once. Row-lock clauses (`forUpdate()` and
 * its siblings) are left out of the SQL: SQLite has no row locks, and a transaction already holds the database's one write lock.
 */
export function createSqliteDialect(path: string): SqliteDialect {
  let opened: DatabaseSync | undefined;
  const dialect = new (class extends SqliteDialect {
    override createQueryCompiler(): QueryCompiler {
      return new RowLockFreeCompiler();
    }
  })({
    database: async () => {
      const db = new DatabaseSync(path, { timeout: 5000 });

      opened = db;
      // Enforced, not assumed (node:sqlite's default): a relation typed non-null relies on its foreign key.
      db.exec('PRAGMA foreign_keys = ON');
      if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL');

      return adaptNodeSqlite(db);
    },
  });

  TRANSACTION_OPEN.set(dialect, () => opened?.isTransaction ?? false);

  return dialect;
}

/** Asks a dialect made by {@link createSqliteDialect} whether its one connection is inside a transaction, as SQLite itself says (a `begin` of your own included). */
const TRANSACTION_OPEN = new WeakMap<object, () => boolean>();

export function sqliteTransactionOpen(dialect: object): (() => boolean) | undefined {
  return TRANSACTION_OPEN.get(dialect);
}

const ROW_LOCKS = new Set(['ForUpdate', 'ForNoKeyUpdate', 'ForShare', 'ForKeyShare', 'NoWait', 'SkipLocked']);

/** Kysely's SQLite compiler without row locks, and with the text Kysely writes as it is checked (`compiler-text.ts`). */
export class RowLockFreeCompiler extends SqliteQueryCompiler {
  protected override visitSelectQuery(node: SelectQueryNode): void {
    const modifiers = node.endModifiers?.filter(
      (modifier) => modifier.modifier === undefined || !ROW_LOCKS.has(modifier.modifier),
    );

    super.visitSelectQuery(modifiers?.length === node.endModifiers?.length ? node : { ...node, endModifiers: modifiers });
  }

  readonly #lines = new LineCommentTracker(LINE_COMMENT_STARTS);

  override compileQuery(node: RootOperationNode, queryId: QueryId): CompiledQuery {
    this.#lines.reset();

    return super.compileQuery(node, queryId);
  }

  protected override append(str: string): void {
    this.#lines.write(str);
    super.append(str);
  }

  protected override visitRaw(node: RawNode): void {
    const start = this.#lines.length;

    super.visitRaw(node);
    if (this.#lines.commentSince(start)) this.append('\n');
  }

  protected override visitFunction(node: FunctionNode): void {
    refuseFunctionName(node.func);
    super.visitFunction(node);
  }

  protected override visitAggregateFunction(node: AggregateFunctionNode): void {
    refuseFunctionName(node.func);
    super.visitAggregateFunction(node);
  }

  protected override visitExplain(node: ExplainNode): void {
    if (node.format !== undefined) refuseExplainFormat(node.format);
    super.visitExplain(node);
  }

  protected override visitOperator(node: OperatorNode): void {
    refuseOperator(node.operator, COMMENT_STARTS);
    super.visitOperator(node);
  }

  protected override visitJSONOperatorChain(node: JSONOperatorChainNode): void {
    refuseJsonOperator(node.operator);
    super.visitJSONOperatorChain(node);
  }

  protected override visitJSONPath(node: JSONPathNode): void {
    refuseJsonOperator(node.inOperator);
    super.visitJSONPath(node);
  }

  protected override visitUnaryOperation(node: UnaryOperationNode): void {
    if (!minusBeforeMinus(node)) return super.visitUnaryOperation(node);
    this.visitNode(node.operator);
    this.append(' ');
    this.visitNode(node.operand);
  }
}

/**
 * Adapts `DatabaseSync` to the shape Kysely's `SqliteDialect` expects (better-sqlite3's), and makes values honest both ways.
 * In: node:sqlite reads an object as *named* parameters, so a `Date` would silently store NULL — dates become ISO-8601 UTC,
 * booleans 0/1, and anything else SQLite cannot store throws. Out: columns *declared* `boolean`, `json`/`jsonb` or
 * `numeric(p, s)` come back as `true`/`false`, parsed JSON and `'12.50'`, like on Postgres; unnamed expressions that return
 * a JSON array or object (the subqueries of `jsonArrayFrom`) are parsed too, a
 * declared text column never. A column named in {@link OWN_DECODED} for the parameters is not converted at all.
 */
export function adaptNodeSqlite(db: DatabaseSync): SqliteDatabase {
  return {
    // No `inTransaction`: with it Kysely marks the error of a statement that ended the transaction and skips the rollback that the driver has to see.
    close: () => db.close(),
    prepare(sql: string): SqliteStatement {
      const statement = db.prepare(sql);
      const read = (parameters: ReadonlyArray<unknown>) => {
        const convert = converters(statement, OWN_DECODED.get(parameters));

        // Once: the query log hands this very list to listeners, whose own statement with it is converted as any other.
        OWN_DECODED.delete(parameters);

        return convert ? (row: unknown) => convert(row as Row) : (row: unknown) => row;
      };

      return {
        // better-sqlite3's meaning: the statement returns rows (SELECT, RETURNING, some PRAGMAs).
        reader: statement.columns().length > 0,
        // Read before the statement runs, so that one that fails leaves no mark behind.
        all: (parameters) => {
          const convert = read(parameters);

          const bound = bind(parameters);
          let rows: unknown[];

          try {
            rows = statement.all(...bound);
          } catch (error) {
            throw withoutValue(error);
          }

          return rows.map(convert);
        },
        run: (parameters) => {
          OWN_DECODED.delete(parameters);
          // Node reports the last row id of the connection with every write: as a number it would throw for one beyond 2^53, after the
          // row is stored, and at every later write that inserts none.
          statement.setReadBigInts(true);

          return statement.run(...bind(parameters));
        },
        iterate: (parameters) => {
          const convert = read(parameters);

          return readEach(statement.iterate(...bind(parameters))).map(convert);
        },
      };
    },
  };
}

/** Node's error for an integer beyond 2^53 quotes the value, so it is not kept, not even as the cause: only its code is. */
function withoutValue(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code === 'ERR_OUT_OF_RANGE'
    ? Object.assign(unsafeBigint(), { code: 'ERR_OUT_OF_RANGE' })
    : error;
}

/** The rows as they are read. An error of what takes them does not pass through here. */
function* readEach<T>(rows: IterableIterator<T>) {
  try {
    yield* rows;
  } catch (error) {
    // A statement left open holds its tables locked.
    try {
      rows.return?.();
    } catch {
      // The error of the read is the one to report.
    }

    throw withoutValue(error);
  }
}

function bind(parameters: ReadonlyArray<unknown>): Bindable[] {
  return parameters.map((value, index) => {
    if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return value;
    if (value instanceof Uint8Array) return value;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) throw new TypeError(`SQLite cannot bind parameter ${index + 1}: Invalid Date.`);

      return value.toISOString();
    }

    const type = value === undefined ? 'undefined' : ((value as object).constructor?.name ?? typeof value);

    throw new TypeError(
      `SQLite cannot bind parameter ${index + 1} of type ${type}. ` +
        'Pass a string, number, bigint, boolean, Date, Uint8Array or null (JSON: JSON.stringify it).',
    );
  });
}

/** Per run, once: which result columns need converting — or undefined when none do. `decoded`: columns to leave alone. */
function converters(statement: StatementSync, decoded: ReadonlySet<string> | undefined): ((row: Row) => Row) | undefined {
  const conversions: [string, (value: unknown) => unknown][] = [];

  for (const column of statement.columns()) {
    if (decoded?.has(column.name)) continue;
    const declared = column.type?.toLowerCase();
    const decimal = declared && /^(?:numeric|decimal)\(\s*\d+\s*,\s*(\d+)\s*\)$/.exec(declared);

    if (declared === 'boolean' || declared === 'bool') conversions.push([column.name, toBoolean]);
    else if (decimal) conversions.push([column.name, toDecimal(Number(decimal[1]))]);
    else if (declared === 'json' || declared === 'jsonb') conversions.push([column.name, parseJson]);
    else if (declared === undefined || declared === null) conversions.push([column.name, parseJsonExpression]);
  }

  if (conversions.length === 0) return undefined;

  return (row) => {
    for (const [name, convert] of conversions) row[name] = convert(row[name]);

    return row;
  };
}

/** SQLite stores `numeric(p, s)` as a number (so it sorts numerically); read it back like Postgres does: `'12.50'`. */
export const toDecimal = (scale: number) => (value: unknown) =>
  typeof value === 'number'
    ? value.toFixed(scale)
    : typeof value === 'bigint'
      ? `${value}${scale ? `.${'0'.repeat(scale)}` : ''}`
      : value;
export const toBoolean = (value: unknown) =>
  typeof value === 'number' || typeof value === 'bigint' ? value !== 0 && value !== 0n : value;
export const parseJson = (value: unknown) => (typeof value === 'string' ? JSON.parse(value) : value);

function parseJsonExpression(value: unknown): unknown {
  if (typeof value !== 'string' || (value[0] !== '[' && value[0] !== '{')) return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
