/**
 * Writes the text of a query from its tree. Every name comes from the schema or was checked, every value is bound, and
 * every other piece of text is one of this file or of `dialects.ts`. Every column is checked by `guard.ts` where it is written.
 */
import { withCode } from '@marmeon/core/internal';
import type { SchemaMetadata } from '../metadata.ts';
import { parameterLimit } from '../repository-base.ts';
import { checkStored, stored } from './assign.ts';
import {
  below,
  checkColumn,
  checkNamed,
  checkRead,
  mayStand,
  NOT_SENT,
  type Naming,
  type Position,
  refuseChosen,
} from './guard.ts';
import { decoding } from './decode.ts';
import { meet, MOST_LETTERS, typeOfConstant, valueForm, type Form } from './columns.ts';
import { agreed, checkNext, DEPTH, handsOn, isMarked, readsSelf, type Side } from './ctes.ts';
import { dialectOf, sqliteAffinity, type Dialect } from './dialects.ts';
import { gaveUp, leavesOut, rowOf } from './effective.ts';
import { checkOutputName, columnTypeName, foldAlias, hint, quotedName, tableOf } from './names.ts';
import {
  aggregate,
  column,
  compare,
  holdsAggregate,
  holdsConstant,
  holdsSql,
  join,
  key,
  logic,
  nullCheck,
  order,
  output,
  param,
  same,
  select,
  source as tableSource,
  below as partsOf,
  writesNoOperand,
} from './nodes.ts';
import type {
  AliveNode,
  AggregateName,
  AggregateNode,
  CoalesceNode,
  ColumnNode,
  CombinedSource,
  CompareNode,
  Comparison,
  ConstantNode,
  CteNode,
  CteSource,
  ContainsNode,
  EqualsHashNode,
  ExpressionNode,
  InNode,
  InQueryNode,
  JoinType,
  KeyNode,
  Lock,
  LogicNode,
  OrderDirection,
  OrderNode,
  OutputNode,
  ParamNode,
  RelationNode,
  RevealedNode,
  SelectNode,
  SelfNode,
  Source,
  SqlNode,
  TableSource,
} from './nodes.ts';
import {
  alike,
  assertComparable,
  bound,
  checkHash,
  columnTypeOf,
  comparable,
  decimalText,
  MOST_DIGITS,
  wholeDigits,
  foldSearch,
  holds,
  merged,
  summedType,
  unchecked,
  type ColumnClass,
  type ColumnType,
} from './operands.ts';
import type { Relation } from '../introspection.ts';
import { InvalidCursorError, keyNotSelected } from '../pagination.ts';
import { EXACT_KEY, joinKeys } from '../relation-keys.ts';
import { UnsupportedDriverError } from '../supported-driver.ts';
import { relationIn, RELATION_CALLS } from './relation-names.ts';
import { lookedUp, type Lookup, type LookupCondition } from './lookup.ts';
import { checkSeekable, exactName, exactOf, placed as placedAt, rowsAfter, type Seek, type SeekColumn } from './seek.ts';
import { usableMetadata, type Written } from './statement.ts';
import { checkSql, isPosition, joined, mayNameColumn, writesRows } from './sql.ts';
import {
  chainOf,
  comparesRows,
  losesRows,
  isBareWhole,
  holdsQuery,
  asksOutside,
  asksRow,
  mayAggregate,
  surelyAggregates,
  mayHoldWindow,
  joinedTexts,
  eachQuery,
  emptiable,
  hasOuterJoin,
  joinsOuter,
  namesOneOf,
  namesOutside,
  readsHoles,
  readsSet,
  readsWhole,
  sameNames,
  unknownOutput,
} from './sets.ts';
import { EXCLUDED, judge, sameRow, upsertDialectOf, type ConflictNode } from './upsert.ts';
import { writeDialectOf } from './write-dialects.ts';
import {
  readersFirst,
  type AssignNode,
  type DeleteNode,
  type InsertNode,
  type UpdateNode,
  type WriteNode,
} from './write-nodes.ts';

/** The operator that says the same with its two sides changed. */
const MIRRORED: Readonly<Record<Comparison, Comparison>> = Object.freeze({
  eq: 'eq',
  ne: 'ne',
  lt: 'gt',
  lte: 'gte',
  gt: 'lt',
  gte: 'lte',
});

/** `cast(` right before a value and a length or `json` right behind it: the app says itself how long the value is. */
const SIZED = /\bcast\(\s*$/i;
const LENGTH = /^\s+as\s+(?:(?:char|binary)\s*\(\s*\d+\s*\)|json\b)/i;

/** A function, so that no value can reach the message. */
function refuseLong(): never {
  throw new TypeError(
    'This value is too long for `sql` in what a query selects here: it is longer than MySQL keeps in a query that is read again. Use constant() or coalesce() with a plain value, say its length in the SQL with cast(… as char(n)), or compute it outside of the query. The query was not sent.',
  );
}

/** What gives on a value as it is, and compares it with nothing. */
const HANDS_ON: ReadonlySet<ExpressionNode['kind']> = new Set(['column', 'coalesce', 'constant', 'aggregate', 'select']);
// Every word of the tree that becomes text is looked up here: a node made by hand, or by a JavaScript caller, holds any.
const OPERATORS: Readonly<Record<Comparison, string>> = Object.freeze({
  eq: '=',
  ne: '<>',
  lt: '<',
  lte: '<=',
  gt: '>',
  gte: '>=',
});
const JOINS: Readonly<Record<JoinType, string>> = Object.freeze({
  inner: 'inner join',
  left: 'left join',
  right: 'right join',
  full: 'full join',
});
const LOGIC: Readonly<Record<LogicNode['operator'], LogicNode['operator']>> = Object.freeze({ and: 'and', or: 'or' });
const DIRECTIONS: Readonly<Record<OrderDirection, OrderDirection>> = Object.freeze({ asc: 'asc', desc: 'desc' });
const NULLS: Readonly<Record<OrderNode['nulls'], OrderNode['nulls']>> = Object.freeze({ first: 'first', last: 'last' });
const AGGREGATES: Readonly<Record<AggregateName, AggregateName>> = Object.freeze({
  count: 'count',
  min: 'min',
  max: 'max',
  sum: 'sum',
});
const LOCKS: Readonly<Record<Lock['strength'], string>> = Object.freeze({ update: 'for update', share: 'for share' });
const WAITS: Readonly<Record<Lock['wait'], string>> = Object.freeze({
  wait: '',
  'skip locked': ' skip locked',
  nowait: ' nowait',
});
const SELECT = 'select ';
const UNKNOWN = 'The query holds a part this renderer does not know, so it was not sent.';

function word<Table extends Readonly<Record<string, string>>, Key extends keyof Table & string>(
  table: Table,
  key: Key,
): Table[Key] {
  // A string only: anything else is turned into one for the lookup and again for the text.
  if (typeof key !== 'string' || !Object.hasOwn(table, key)) throw new TypeError(UNKNOWN);

  return table[key];
}

/** What a query with a name is while it is being written. */
const NOTHING: NamedQuery = Object.freeze({ reads: { named: '' }, columns: new Map(), reveals: true, picks: true, hashes: true });
const BOOLEAN: ColumnType = { class: 'boolean' };
const COUNT: ColumnType = { class: 'integer', min: 0n, max: (1n << 63n) - 1n };
const SUM: ColumnType = { class: 'integer', min: -(1n << 63n), max: (1n << 63n) - 1n, summed: true };
/** What every database finds a least and a largest of, and the same one. */
const ORDERED: ReadonlySet<ColumnClass> = new Set(['integer', 'float', 'decimal', 'text', 'time', 'date', 'sql']);
/** Stands for a parameter until the whole text is there: a query in `from` is written before what comes ahead of it. No name and no text of the app holds NUL. */
const PLACE = '\0';
/** The names a statement gives what it wraps. An app cannot give one that starts so. */
const WRAPPED = '__marmeon_q';
const OPERAND = '__marmeon_o';
const FORMS = '__marmeon_f';
const ROWS = '__marmeon_r';
const PLACED = '__marmeon_position';
const RELATED = '__marmeon_t';
const PIVOT = '__marmeon_p';
const COPY = '__marmeon_w';
const CHOSEN = '__marmeon_c';
const WHOLE = '__marmeon_s';
const NAMED = '__marmeon_cte_';
const NO_HASH_JOIN = 'NO_BNL()';
const NO_PUSHDOWN = 'NO_DERIVED_CONDITION_PUSHDOWN()';
// SECURITY: without these MySQL may give a query in a group the key of the group before, so rows of another owner. Held by
// optimizer.test.ts, "gives each group …", and random-queries.test.ts. The `having` is enough for a select without an order; one
// whose own `order by` sorts its groups needs the window too, or its first group can be wrong.
/** A `having` that every group passes. Added beside an aggregate of the app too, which MySQL may fold away with its condition. */
const EACH_GROUP = 'count(*) >= 0';
/** A window behind the order, which decides nothing. */
const EACH_ROW = 'row_number() over ()';
/** MySQL ends a recursion of more than 1000 steps with an error. The hint holds for the one statement; the setting of the connection stays. */
const EVERY_STEP = 'SET_VAR(cte_max_recursion_depth = 4294967295)';
/** The hints of a select: MySQL reads only its first comment. */
const HINT = '/*+ ';
const hinted = (hints: readonly string[]): string => (hints.length ? `${HINT}${hints.join(' ')} */ ` : '');

/** A select with one more hint, in its one comment. */
function withHint(text: string, hint: string): string {
  const rest = text.slice(SELECT.length);

  return `${SELECT}${rest.startsWith(HINT) ? `${HINT}${hint} ${rest.slice(HINT.length)}` : `${hinted([hint])}${rest}`}`;
}

/** The limit of MySQL that leaves out nothing. */
const EVERY_ROW = '18446744073709551615';
const MAX_LETTERS = 64;

/** What stands beside an operator as it is: a name, a call, or a text with brackets of its own. */
const BRACKETED: ReadonlySet<ExpressionNode['kind']> = new Set([
  'column',
  'revealed',
  'select',
  'sql',
  'aggregate',
  'coalesce',
  'constant',
  'exists',
  'count-of',
  'has',
]);

interface Piece {
  readonly text: string;
  readonly type: ColumnType;
  readonly nullable: boolean;
  /** What a message calls it. */
  readonly label: string;
  /** A secret column the query asked for is part of it. */
  readonly secret: boolean;
  /** A condition that leaves out nothing. Required, so that it is never read from the prototype, as no part of a piece is. */
  readonly always: boolean;
}

/**
 * A source as a select reads it. `source` is what a column is matched by; its words are copied once, so that what is checked
 * is what is written.
 */
interface Entry {
  readonly source: Source;
  readonly alias: string;
  readonly reads: { readonly kind: 'table'; readonly table: string; readonly named: boolean } | DerivedTable;
  nullable: boolean;
}

/** A query in `from`, written before the select that reads it: its columns have to be known by then. */
interface DerivedTable {
  readonly kind: 'derived';
  readonly text: string;
  readonly parameters: readonly unknown[];
  readonly columns: ReadonlyMap<string, Piece>;
  /** Anything in it was asked for with `reveal()`: also what only chooses its rows. */
  readonly asked: boolean;
  /** What a `reveal()` says can decide which rows it has: see {@link WrittenSelect.picks}. */
  readonly picks: boolean;
  /** Of a query with a name, where that name of the text stands in place of it. */
  readonly named?: string;
}

/** A query with a name, once it is written. */
interface NamedQuery {
  /** What stands where it is read: the name it has in the text, or all of its text. */
  readonly reads: { readonly named: string } | Pick<DerivedTable, 'text' | 'parameters'>;
  /** Those that `all()` and a query without `select()` leave out are secret to the types too. */
  readonly columns: ReadonlyMap<string, Piece & { readonly marked: boolean }>;
  readonly reveals: boolean;
  /** See {@link WrittenSelect.picks}. */
  readonly picks: boolean;
  readonly hashes: boolean;
}

/** The queries with a name of one select that stands in no other: each is written once, in front of it. */
interface Frame {
  readonly named: Map<CteNode, NamedQuery>;
  readonly parts: { readonly named: string; readonly text: string; readonly parameters: readonly unknown[] }[];
  recursive: boolean;
  /** The statement is for MySQL and has an outer join, in any part of it. */
  readonly outer: boolean;
  /** Where it has one, the names of the columns that any `on`, `where` or `having` of it compares with another column. */
  readonly linked: ReadonlySet<string>;
}

interface Scope {
  readonly sources: readonly Entry[];
  /** How many of them the part being written may name: an `on` sees no later join. */
  visible: number;
  /** A row of it stands for many: what it selects, its `having` and its order read grouped columns only. */
  readonly grouped: boolean;
  readonly groups: readonly ExpressionNode[];
  /** One of those three is written, where an aggregate may stand. */
  result: boolean;
  /** Its `having` is written. */
  having: boolean;
  /** Above 0 in a grouped expression, and in SQL of the app, where nobody can tell whether it aggregates. */
  free: number;
  /** In an aggregate of this select: whose columns its argument read so far. */
  argument: { own: boolean; outer: boolean } | undefined;
  /**
   * How often one of its grouped columns was written as the smallest value of its group, also by a query inside it. Also how
   * often one of a select inside it was, inside an aggregate.
   */
  leasts: number;
}

interface Selected {
  readonly name: string;
  readonly piece: Piece;
}

/** What compares the rows of a select with others. */
type Compared = 'set' | 'recursion';

/** What a select is written for. */
interface Use {
  /** Each row says its place in the order. */
  readonly placed?: boolean;
  /** The statement itself. */
  readonly top?: boolean;
  readonly paging?: Paging;
  /** Other rows are compared with its own: those of a query beside it, or of a recursion. */
  readonly compared?: Compared | undefined;
  /** It is read in the `from` of the select around it, or is one of the queries put together there. */
  readonly read?: boolean;
  /** What a repository adds for a read of its own. */
  readonly lookup?: Lookup | undefined;
  /** It is what `next` gives: only it reads the recursion. */
  readonly self?: SelfNode;
}

/** One value of a selection before it has its name: what puts queries together may have to give it another form. */
interface Item {
  readonly name: string;
  readonly text: string;
  readonly of: ExpressionNode | undefined;
  /** Where the first of its parameters is. */
  readonly at: number;
}

interface WrittenSelect {
  readonly text: string;
  readonly outputs: readonly Selected[];
  /**
   * SECURITY: a `reveal()` stands where it can decide which rows the query has: in an `on`, `where`, `groupBy` or `having`, beside
   * `distinct`, or in what it reads. A `reveal()` that the query only selects decides none.
   */
  readonly picks: boolean;
  /** The selection of `text`, which stands between the two others. `undefined` where it is not one list any more. */
  readonly open?: { readonly before: string; readonly items: readonly Item[]; readonly after: string } | undefined;
}

/** A page while it is written: `columns` are found once its selection is. */
interface Paging extends Seek {
  readonly found: SeekColumn[];
  /** The values of the cursor as they were bound. */
  readonly bound: unknown[];
}

export interface Rendered extends Written {
  /**
   * The output names whose value a revealed column is part of: all of them where a select with an outer join has one in any
   * `on`, which can decide what is NULL.
   */
  readonly secrets: ReadonlySet<string>;
}

export function render(query: SelectNode, metadata: SchemaMetadata): Rendered {
  return new Rendering(metadata).statement(query);
}

/** A page of the query, in the order of `seek` and after its values, with what a cursor for the next one is read from. */
export function renderPage(
  query: SelectNode,
  seek: Seek,
  metadata: SchemaMetadata,
): Rendered & { readonly columns: readonly SeekColumn[]; readonly cursorBound: readonly unknown[] } {
  return new Rendering(metadata).page(query, seek);
}

/** The query with what a repository adds to it for a read of its own. */
export function renderLookup(query: SelectNode, lookup: Lookup, metadata: SchemaMetadata): Rendered {
  return new Rendering(metadata).statement(query, lookup);
}

/** The conditions of a repository's query, for the `where` of an update or a delete of its table. */
export interface RenderedScope {
  /** The text, cut where the values stand. */
  readonly texts: readonly string[];
  readonly parameters: readonly unknown[];
  /** On MySQL: the text reads the table it narrows, and locks all of its rows. */
  readonly readsItself: boolean;
  /** A value was asked for by name: {@link Written.askedSecret}. */
  readonly askedSecret: boolean;
}

export function renderScope(query: SelectNode, metadata: SchemaMetadata): RenderedScope {
  return new Rendering(metadata).scope(query);
}

/** An insert, update or delete, with the rows of its `returning()`. */
export function renderWrite(node: WriteNode, metadata: SchemaMetadata): Rendered {
  return new Rendering(metadata).write(node);
}

/** A whole statement of the app. Its rows come as the driver gives them; `writes` is false where it cannot write one. */
export function renderSql(statement: SqlNode, metadata: SchemaMetadata): Written & { readonly writes: boolean } {
  return new Rendering(metadata).whole(statement);
}

/** One run. Everything it collects is its own, and nothing is kept on the nodes. */
class Rendering {
  readonly #metadata: SchemaMetadata;
  readonly #dialect: Dialect;
  #parameters: unknown[] = [];
  readonly #tables = new Set<string>();
  #scopes: Scope[] = [];
  #frame: Frame | undefined;
  /** While `next` is written: the rows of the recursion as it reads them. */
  #self: { readonly of: SelfNode; readonly as: NamedQuery } | undefined;
  /** How often a column asked for with `reveal()` was written, or a query with a name read that asked for one. */
  #reveals = 0;
  /** The same for `equalsHash()`. */
  #hashes = 0;
  /** How often a query with a name was read. */
  #reads = 0;
  /** A value was asked for by name: with `reveal()`, or compared with `equalsHash()`. */
  #asked = false;
  /** What the source of a relation reads, for as long as the relation is written. */
  readonly #related = new Map<Source, { readonly table: string; readonly alias: string }>();
  /** How many relations were written: each names its tables apart from every other. */
  #relations = 0;
  /** How many wholes of several queries were written: each has a name of its own, since one can stand in the order of another. */
  #wholes = 0;
  /** An `on` that decides whether a side of a join has a row is being written, and no select inside it. */
  #outerOn = false;
  /** What is written may decide that, at any depth: the values in it are hidden from MySQL, see #hiding. */
  #opaque = false;
  /** A comparison of a column with a value stands as written where #opaque holds: no other one may. */
  #bared = false;
  /** The names of the columns that the clauses around compare with another column: a value beside one reaches that one too. */
  #linked: ReadonlySet<string> = new Set();
  /** How deep what is written stands on a side of a join that may have no row. */
  #emptyable = 0;
  /** How deep what is written stands in queries put together. */
  #combining = 0;
  /** MySQL may keep the rows of the written select in a temporary table: a long value there needs its length said. */
  #kept = false;
  /** How deep it stands in what compares or judges it. */
  #judging = 0;
  /** How deep it stands in `sql` of the app, whose text is not ours to add to. */
  #inSql = 0;
  /** What is written is joined again for each row outside, over two joins or more of which one is outer. */
  #rejoins = false;
  /** What is written stands in a list that the `on` of an outer join asks for with `in`. */
  #listed = false;
  /** What is written is a query with a name that MySQL may write into each query that reads it. */
  #copied = false;
  /** The sources that an outer join can leave without a row, of the selects around what is written, on MySQL. */
  #emptiable: ReadonlySet<Source> = new Set();
  /** Whether what is written stands under an `or` or a `not` of an `on`, `where` or `having`; `undefined` outside of those. */
  #choice: boolean | undefined;
  /** Whether this select runs once for the statement: the statement itself, and what it reads like a table. */
  #once = false;
  /** What is written belongs to a value or a `having` with an aggregate, of a select that gives a row where it finds none. */
  #rowless = false;
  /** Above 0 while the query of a list of UUIDs is written a second time: how many selects stand around that `in()`. */
  #aroundList = 0;
  /** That query has an outer join: no select written for it may be hash-joined. */
  #outerList = false;
  /** How many selects were written: one inside a part shows by it. */
  #selects = 0;
  #appText = false;
  /** The table a write is on, its name read once from the tree. */
  #into: { readonly source: TableSource; readonly table: string } | undefined;
  /** Set while a part of a write is written: what a query in it reads instead of the table that is written. */
  #copy: { readonly table: string; readonly text: () => string } | undefined;
  /** Set while the condition of a delete is written: whether it reads anything but these columns of the written row, its primary key. */
  #beyond: { readonly keys: ReadonlySet<string>; found: boolean } | undefined;
  /** Set while one assignment is written: the columns of the written row it reads. */
  #reading: { readonly source: Source; readonly columns: Set<string> } | undefined;

  /** The row an insert could not write, and the columns that every row of it gives. */
  #excluded: { readonly source: Source; readonly given: ReadonlySet<string> } | undefined;

  constructor(metadata: SchemaMetadata) {
    this.#metadata = metadata;
    this.#dialect = dialectOf(metadata.driver);
  }

  statement(query: SelectNode, lookup?: Lookup): Rendered {
    const { text, outputs } = this.#select(query, 'output', { top: true, lookup });

    return this.#finished(text, outputs);
  }

  page(query: SelectNode, seek: Seek): Rendered & { columns: readonly SeekColumn[]; cursorBound: readonly unknown[] } {
    const found: SeekColumn[] = [];
    const bound: unknown[] = [];
    const { text, outputs } = this.#select(query, 'output', { top: true, paging: { ...seek, found, bound } });

    return { ...this.#finished(text, outputs), columns: found, cursorBound: bound };
  }

  #finished(text: string, outputs: readonly Selected[]): Rendered {
    return {
      sql: this.#placed(text),
      parameters: this.#parameters,
      ...decoding(
        outputs.map(({ name, piece }) => ({ name, type: piece.type, nullable: piece.nullable })),
        this.#dialect,
      ),
      tables: [...this.#tables],
      appText: this.#appText,
      askedSecret: this.#asked,
      secrets: new Set(outputs.filter(({ piece }) => piece.secret).map(({ name }) => name)),
    };
  }

  whole(statement: SqlNode): Written & { writes: boolean } {
    // The parts stand where a row is selected: nobody reads what the text around them does with one.
    const text = this.#sqlText(statement, 'output');

    return {
      sql: this.#placed(text),
      parameters: this.#parameters,
      decode: (row) => row,
      decoded: new Set(),
      tables: [...this.#tables],
      appText: true,
      askedSecret: this.#asked,
      // Read again with its parts written: the body of a common table expression can be one.
      writes: writesRows(checkSql([text], this.#metadata.driver, 'written')),
    };
  }

  scope({ from, where }: SelectNode): RenderedScope {
    if (!where || from.kind !== 'source') throw new TypeError(UNKNOWN);
    const scope: Scope = {
      sources: [this.#written(from)],
      visible: 1,
      grouped: false,
      groups: [],
      result: false,
      having: false,
      free: 0,
      argument: undefined,
      leasts: 0,
    };
    const rows = `(select * from ${this.#table(scope.sources[0]!)} limit ${EVERY_ROW} for update)`;
    let readsItself = false;

    // MySQL takes no query on the table that is written: each reader has a copy of its own.
    if (this.#metadata.driver === 'mysql')
      this.#copy = {
        table: from.table,
        text: () => {
          readsItself = true;

          return rows;
        },
      };
    this.#scopes.push(scope);
    const condition = this.#where(where, 'condition', 'where') ?? '1 = 1';

    this.#scopes.pop();
    this.#copy = undefined;
    // The count locks every row before the first one is written, in one order: two writes that lock as they go deadlock.
    const filled = readsItself ? ` and (select count(*) from ${rows} as ${this.#dialect.quote(COPY)}) >= 0` : '';

    return {
      texts: `(${condition}${filled})`.split(PLACE),
      parameters: this.#parameters,
      readsItself,
      askedSecret: this.#asked,
    };
  }

  /** A whole insert, update or delete. */
  write(node: WriteNode): Rendered {
    // Read once: what is checked is what is written.
    const { kind, table: into, returning } = node;
    const { driver } = this.#metadata;

    if (returning && !writeDialectOf(driver).returning)
      throw new TypeError(
        'MySQL has no returning, so the query was not sent: call run() and read the rows, or use a repository, whose insert() and update() give the row back.',
      );
    const scope: Scope = {
      sources: [this.#written(into)],
      visible: 1,
      grouped: false,
      groups: [],
      result: false,
      having: false,
      free: 0,
      argument: undefined,
      leasts: 0,
    };
    const table = this.#table(scope.sources[0]!);
    let text: string;

    if (kind === 'insert') text = this.#insert(node, scope, table);
    else {
      this.#scopes.push(scope);
      text = this.#change(node, table);
      this.#scopes.pop();
    }

    const outputs = returning ? this.#returned(returning, scope) : [];
    const list = outputs.map(({ name, piece }) => `${piece.text} as ${this.#dialect.quote(name)}`).join(', ');
    const limit = parameterLimit(driver);

    if (this.#parameters.length > limit)
      throw new TypeError(
        `This ${kind} binds ${this.#parameters.length} values and the database takes at most ${limit} in one statement, so the query was not sent. Write it in parts in one transaction; insertMany() of a repository does that for an insert.`,
      );

    return this.#finished(outputs.length ? `${text} returning ${list}` : text, outputs);
  }

  #written(source: TableSource): Entry {
    const { kind, table, alias, named } = source;

    if (kind !== 'source' || named || alias !== table) throw new TypeError(UNKNOWN);
    this.#into = { source, table };

    return { source, alias, reads: { kind: 'table', table, named }, nullable: false };
  }

  /** A column of the written table as a list of it names one, and what may be written into it. */
  #target(name: string): Piece & { readonly position: Position } {
    const { source, table } = this.#into!;
    const piece = this.#column({ kind: 'column', source, name }, 'column', 'target');
    const secret = this.#metadata.secrets.get(table)?.has(name);

    return { ...piece, position: secret ? 'assign-secret' : 'assign-plain' };
  }

  #insert({ rows, part, omitted, conflict }: InsertNode, scope: Scope, table: string): string {
    const written = this.#into!.table;
    const dialect = writeDialectOf(this.#metadata.driver);
    // Every column that any row names, each once and in the order of the rows.
    const names = [...new Set(rows.flatMap((row) => row.map(({ column }) => column)))];

    this.#scopes.push(scope);
    const targets = names.map((name) => this.#target(name));

    for (const name of omitted) this.#target(name);
    if (!rows.length) throw new TypeError(UNKNOWN);
    const checked =
      conflict &&
      judge(conflict, rows, {
        metadata: this.#metadata,
        dialect: this.#dialect,
        table: written,
        text: table,
        targets: conflict.columns.map((name) => this.#target(name)),
        bind: (value) => this.#bind(value),
      });

    if (!names.length) {
      const any = [...tableOf(this.#metadata, written).keys()][0];

      if (any === undefined) throw new TypeError(UNKNOWN);
      const text = dialect.onlyDefaults(rows.length, this.#target(any).text);

      this.#scopes.pop();

      return `insert into ${table} ${text}`;
    }

    // The values see no row of the table: there is none yet.
    this.#scopes.pop();
    const { copiedInRow } = dialect;
    const inOrder = part || (dialect.rowsInOrder && rows.length > 1);

    if (inOrder || copiedInRow)
      this.#copy = {
        table: written,
        text: () => {
          if (inOrder)
            throw new TypeError(
              `A value of this insert reads ${quotedName(written)}, the table it writes to. On ${part ? 'SQLite, where rows that name different columns are written one after the other' : 'MySQL'}, a row would see the ones before it. Read the value first, or insert one row at a time. The query was not sent.`,
            );

          return copiedInRow!(table);
        },
      };
    const lines = rows.map((row, at) => {
      const given = new Map(row.map((assigned) => [assigned.column, assigned]));

      if (given.size !== row.length || (given.size !== names.length && !dialect.defaultWord)) throw new TypeError(UNKNOWN);

      const value = (name: string, index: number) =>
        given.has(name) ? this.#assigned(given.get(name)!, targets[index]!) : 'default';

      return `(${names
        .map((name, index) =>
          !at && checked?.column === name ? `case when ${checked.test()} then ${value(name, index)} end` : value(name, index),
        )
        .join(', ')})`;
    });

    this.#copy = undefined;
    const action = conflict ? this.#onConflict(conflict, rows, part, scope) : '';

    return `insert ${checked?.hint ?? ''}into ${table} (${targets.map(({ text }) => text).join(', ')}) values ${lines.join(', ')}${action}`;
  }

  /** What stands behind the values of an insert. */
  #onConflict({ columns, set, omitted, excluded }: ConflictNode, rows: InsertNode['rows'], part: boolean, scope: Scope): string {
    const dialect = upsertDialectOf(this.#metadata.driver);
    const { source: into, table: written } = this.#into!;
    const { kind, table: of, alias, named } = excluded;

    if (kind !== 'source' || of !== written || alias !== EXCLUDED || !named) throw new TypeError(UNKNOWN);
    this.#scopes.push({
      ...scope,
      sources: [...scope.sources, { source: excluded, alias, reads: { kind: 'table', table: of, named: true }, nullable: false }],
      visible: 2,
    });
    const targets = columns.map((name) => this.#target(name).text).join(', ');

    // Nothing to set is no `do nothing`: that is said with no list at all.
    if (set && !set.length) throw new TypeError(UNKNOWN);
    const [first] = set ?? [];
    let sets: string | undefined;
    let check: string | undefined;

    if (first) {
      const everywhere = rows[0]!
        .map(({ column }) => column)
        .filter((name) => rows.every((row) => row.some(({ column }) => column === name)));

      this.#excluded = { source: excluded, given: new Set(everywhere) };
      if (dialect.checksInSet || part || rows.length > 1) this.#copy = this.#unreadable(written);
      sets = this.#assignments({ set: set!, omitted }, 'doUpdate()');
      // Only compared, or put back where it came from: no `reveal()` is needed for a secret one.
      const held = (source: Source, name: string) =>
        this.#column({ kind: 'column', source, name }, 'equals-hash', 'condition').text;

      check = sameRow(
        dialect,
        columns.map((name) => [held(into, name), held(excluded, name)] as const),
      );
      if (dialect.checksInSet) {
        // A column of the key is what gets it back: the statement wrote that value, so the strict mode takes it. Any other column can
        // hold one it refuses now, such as a zero date.
        const key = columns[0]!;

        sets = `${this.#target(key).text} = case when ${check} then ${held(into, key)} end, ${sets}`;
      }

      this.#copy = undefined;
      this.#excluded = undefined;
    }

    this.#scopes.pop();

    return dialect.clause(targets, sets, check);
  }

  /** The written table in a query of `doUpdate()`, where a row would see what happened to those before it. */
  #unreadable(table: string): { readonly table: string; readonly text: () => string } | undefined {
    if (this.#metadata.driver === 'pgsql') return undefined;

    return {
      table,
      text: () => {
        throw new TypeError(
          `A value of doUpdate() reads ${quotedName(table)}, the table it writes to, in a query. ${this.#metadata.driver === 'mysql' ? 'MySQL takes no such query' : 'On SQLite, a row would see what became of the ones before it'}: read the value first${this.#metadata.driver === 'mysql' ? '' : ', or insert one row at a time'}. The query was not sent.`,
        );
      },
    };
  }

  #change(node: UpdateNode | DeleteNode, table: string): string {
    const { copied, copy, chosenFirst } = writeDialectOf(this.#metadata.driver);
    const { quote } = this.#dialect;
    let used = false;
    const reading = {
      table: this.#into!.table,
      text: () => {
        used = true;

        return this.#metadata.driver === 'mysql' ? `(${this.#copyOf(COPY)})` : quote(COPY);
      },
    };

    this.#copy = copied.set ? reading : undefined;
    const verb = node.kind === 'update' ? `update ${table} set ${this.#assignments(node)}` : `delete from ${table}`;

    this.#copy = copied.where ? reading : undefined;
    const name = this.#into!.table;
    const keys = this.#metadata.primaryKeys.get(name) ?? [];
    const beyond = { keys: new Set(keys), found: false };

    this.#beyond = beyond;
    const where = this.#chosen(node);

    this.#beyond = undefined;
    this.#copy = undefined;
    // SQLite and MySQL fill the copy when they first read it, which would be after rows were changed, or locked one by one: two such
    // statements then deadlock. A count of it in the condition is computed before that, and is never below 0.
    const filled = used ? `(select count(*) from ${quote(COPY)}) >= 0` : undefined;
    const condition = [where, filled].filter((text) => text !== undefined).join(' and ');
    const before = used ? copy(quote(COPY), table) : '';

    // SECURITY: read while the rows go one by one, what a foreign key changes would choose rows that nobody did. The metadata does not
    // know every foreign key (`schema.raw()`, another database), so the condition alone decides. On a managed connection the primary
    // key is the one of the migrations: docs/query-builder.md#which-rows warns of one that `schema.raw()` changed.
    if (node.kind === 'delete' && chosenFirst && beyond.found) {
      // A query in it on the written table still reads the copy: beside a part that never holds, such as `1 = 0`, MySQL refuses the
      // table itself in here too.
      if (keys.length) return `${before}${chosenFirst(keys.map(quote), quote(CHOSEN), table, condition)}`;
      if (this.#referredTo(name))
        throw new TypeError(
          `This delete reads ${quotedName(name)} or a table that refers to it, which foreign keys change while MySQL still chooses the rows. They have to be chosen by their primary key first, and ${quotedName(name)} has none: give it one, or delete with your own SQL. The query was not sent.`,
        );
    }

    return `${before}${verb}${condition ? ` where ${condition}` : ''}`;
  }

  /** Whether a relation shows a foreign key that leads to the table: every kind but a `belongsTo` of another one. */
  #referredTo(table: string): boolean {
    const relations = this.#metadata.relations.get(table)?.values() ?? [];

    return [...relations].some((relation) => relation.kind !== 'belongsTo' || relation.table === table);
  }

  /** The condition of an update or a delete. SECURITY: one that leaves out no row is refused, unless the app said that it means every row. */
  #chosen({ kind, where, all }: UpdateNode | DeleteNode): string | undefined {
    const { source, table } = this.#into!;
    const effect = kind === 'update' ? 'change' : 'delete';

    if (all && where) throw new TypeError(UNKNOWN);
    if (!where) {
      if (all) return undefined;

      throw new TypeError(
        `This ${kind} has no condition and would ${effect} every row of ${quotedName(table)}: call where(), or all() where every row is meant. The query was not sent.`,
      );
    }

    const text = this.#where(where, 'condition', 'where');

    if (!leavesOut(where, rowOf(this.#metadata, table, source)))
      throw new TypeError(
        gaveUp()
          ? // SECURITY: no word of `all()`, which would write every row.
            `The condition of this ${kind} asks too many queries to be judged, so it may hold for every row of ${quotedName(table)}: ask fewer queries in it, or select the ids first and compare with in(). The query was not sent.`
          : `The condition of this ${kind} may hold for every row of ${quotedName(table)}, and would then ${effect} them all: a part that always holds, or that names no column of the row, leaves out none (contains(''), notIn([]), an exists() that does not name the row). Compare a column of the row, or call all() instead of where() where every row is meant. The query was not sent.`,
      );

    return text;
  }

  #assignments({ set, omitted }: Pick<UpdateNode, 'set' | 'omitted'>, method = 'set()'): string {
    if (!set.length || new Set(set.map(({ column }) => column)).size !== set.length) throw new TypeError(UNKNOWN);
    for (const name of omitted) this.#target(name);
    const outside = this.#parameters;
    const written = set.map((assigned) => {
      const target = this.#target(assigned.column);
      const parameters: unknown[] = [];
      const columns = new Set<string>();

      this.#parameters = parameters;
      this.#reading = { source: this.#into!.source, columns };
      try {
        return {
          column: assigned.column,
          text: `${target.text} = ${this.#assigned(assigned, target)}`,
          parameters,
          reads: columns,
        };
      } finally {
        this.#parameters = outside;
        this.#reading = undefined;
      }
    });
    const ordered = writeDialectOf(this.#metadata.driver).setsInOrder ? readersFirst(written) : written;

    if (!ordered)
      throw new TypeError(
        `MySQL carries out the assignments of ${method} one after the other, and these read each other's columns, so that one would read a value that is changed already. Read the row first, or use two updates in one transaction. The query was not sent.`,
      );
    for (const { parameters } of ordered) this.#append(parameters);

    return ordered.map(({ text }) => text).join(', ');
  }

  /** One by one: spread into one call, a long list overflows the stack before the limit of the database is reported. */
  #append(parameters: readonly unknown[]): void {
    for (const parameter of parameters) this.#parameters.push(parameter);
  }

  /** What goes into one column. */
  #assigned({ value: given }: AssignNode, { type, label, nullable, position }: Piece & { readonly position: Position }): string {
    // As the value it is, so that what a column takes is checked.
    const value = given?.kind === 'constant' ? (given.value === null ? null : param(given.value)) : given;

    if (value === null) {
      // MySQL and SQLite would put a new number into a primary key, and MySQL a value of its own into some others.
      if (!nullable)
        throw new TypeError(
          `${label} cannot be null, so the query was not sent. Leave the column out of an insert where it has a default.`,
        );

      return 'null';
    }

    if (value.kind === 'param') return this.#bind(stored(value.value, type, label, this.#dialect));
    const from = this.#operand(value, position);

    checkStored(from.type, type, [from.label, label]);
    const { quote, instant, uuidAsText, decimalDigits } = this.#dialect;
    const column = `${quote(OPERAND)}.${quote('x')}`;
    const once = (text: string) => `(select ${text} from (select ${from.text} as ${quote('x')}) as ${quote(OPERAND)})`;

    // What is stored has one form, whoever wrote it: a time sorts by its text, and a UUID is found by it.
    if (instant && type.class === 'time') return once(`coalesce(${instant(() => column)}, ${column})`);
    if (uuidAsText && type.class === 'uuid') return `lower(${from.text})`;
    // SQLite computes with doubles and keeps all of their digits, where the others round to those of the column.
    // A plain column of a table holds what its scale lets in; anything else may hand on what `sql` computed.
    const rounded = value.kind === 'column' && value.source.kind === 'source' && from.type.scale === type.scale;

    if (decimalDigits !== undefined && !rounded && (type.class === 'decimal' || type.class === 'integer'))
      return once(`case when typeof(${column}) = 'real' then round(${column}, ${type.scale ?? 0}) else ${column} end`);

    return from.text;
  }

  #returned(columns: readonly OutputNode[], scope: Scope): readonly Selected[] {
    const selects = this.#selects;

    if (!columns.length) throw new TypeError(UNKNOWN);
    const { columns: named } = this.#spread(select({ from: this.#into!.source, columns }));

    if (named === 'all') throw new TypeError(UNKNOWN);
    this.#scopes.push(scope);
    const outputs = named.map(({ name, of }) => {
      this.#checkKept(name);
      const piece = this.#expression(of, 'output');

      return { name, piece: { ...piece, text: this.#document(piece.text, piece, of) } };
    });

    this.#scopes.pop();
    if (this.#selects > selects)
      throw new TypeError(
        'returning() gives columns of the written rows and what is computed from them. A query in it would see the tables before the write on one database and after it on another: run it on its own. The query was not sent.',
      );

    return outputs;
  }

  #bind(value: unknown): string {
    this.#parameters.push(value);

    return PLACE;
  }

  /** The text with the placeholders of the driver, in the order of the parameters. */
  #placed(text: string): string {
    const texts = text.split(PLACE);

    if (texts.length !== this.#parameters.length + 1) throw new TypeError(UNKNOWN);

    return texts.reduce((before, after, index) => `${before}${this.#dialect.placeholder(index)}${after}`);
  }

  /** A query inside another one. */
  #nested(query: SelectNode, position: Position, use?: Use): WrittenSelect {
    this.#checkOrigin(query);

    return this.#select(query, position, use);
  }

  #checkOrigin({ origin }: SelectNode): void {
    if (origin && usableMetadata(origin()) !== this.#metadata)
      throw new TypeError(
        'A query built on another connection cannot be a part of this one, which would read its tables here. Read its rows first and pass their values. The query was not sent.',
      );
  }

  /** A query used as one value, and whether a secret decides any part of it: its conditions decide the value too. */
  #oneColumn(query: SelectNode, position: Position): { text: string; name: string; piece: Piece } {
    const reveals = this.#reveals;
    const { text, outputs } = this.#nested(query, position);

    // Without a select(), the columns of its table that can be read: known only here.
    if (outputs.length !== 1)
      throw new TypeError(
        `A query used as a value selects exactly one column${query.columns === 'all' && query.from.kind !== 'combined' ? ': call select()' : ''}.`,
      );
    const { name, piece } = outputs[0]!;

    return { text, name, piece: { ...piece, nullable: true, secret: this.#reveals > reveals, always: false } };
  }

  /** Without a `select()` it stands for every column of its table. */
  #select(given: SelectNode, position: Position, use?: Use): WrittenSelect {
    const outerOn = this.#outerOn;
    const outside = this.#frame;
    const frame = (this.#frame ??= this.#frameOf(given));
    const mark = this.#parameters.length;
    const [kept, judging, inSql, rejoins] = [this.#kept, this.#judging, this.#inSql, this.#rejoins];
    const { distinct, group, joins, order } = given;

    const [runsOnce, rowless] = [this.#once, this.#rowless];

    this.#rowless = false;
    this.#once = use?.top === true || (use?.read === true && runsOnce);
    this.#outerOn = false;
    // Every select but the statement, and that one where MySQL sorts or groups it in a table of its own.
    this.#kept =
      !use?.top || distinct || group.length > 0 || (joins.length > 0 && (order.length > 0 || use.paging !== undefined));
    // What it selects are values of rows again, also where the select stands in a condition or in `sql`.
    this.#judging = this.#inSql = 0;
    try {
      if (!use?.read) this.#rejoins = this.#metadata.driver === 'mysql' && this.#scopes.length > 0 && joinsOuter(given);
      const written = this.#selected(given, position, use);

      return outside || !frame.parts.length ? written : this.#headed(frame, written, mark);
    } finally {
      this.#kept = kept;
      this.#rejoins = rejoins;
      this.#once = runsOnce;
      this.#rowless = rowless;
      this.#judging = judging;
      this.#inSql = inSql;
      this.#outerOn = outerOn;
      this.#frame = outside;
    }
  }

  #frameOf(query: SelectNode): Frame {
    const outer = this.#metadata.driver === 'mysql' && hasOuterJoin(query);
    const linked = new Set<string>();

    // SECURITY: a value in one `on` also counts for a column of another `on` or of the `where()` that is compared with its own, see
    // #hiding.
    if (outer)
      eachQuery(query, ({ joins, where, having }) => {
        for (const clause of [...joins.map((join) => join.on), where, having]) linkedColumns(clause, linked);
      });

    return { named: new Map(), parts: [], recursive: false, outer, linked };
  }

  /** The select behind the queries with a name that it reads, at any depth. */
  #headed({ parts, recursive }: Frame, written: WrittenSelect, mark: number): WrittenSelect {
    const own = this.#parameters.splice(mark);
    let { text } = written;

    for (const { parameters } of parts) this.#append(parameters);
    this.#append(own);
    if (recursive && this.#metadata.driver === 'mysql') {
      // Anywhere but behind the first word MySQL takes a hint for a comment.
      if (!text.startsWith(SELECT)) throw new TypeError(UNKNOWN);
      text = withHint(text, EVERY_STEP);
    }

    const list = parts.map(({ named, text }) => `${this.#dialect.quote(named)} as (${text})`).join(', ');

    return { ...written, text: `with ${recursive ? 'recursive ' : ''}${list} ${text}`, open: undefined };
  }

  /**
   * A query with a name, written when the first one asks for it. It stands in front of the outermost select and not where it is read. So it sees
   * nothing around it, a select inside another needs no form of its own for it, and one that many read can be written once.
   */
  #named(of: CteNode): NamedQuery {
    const frame = this.#frame;
    const { kind, name, query, recursion } = of;

    if (!frame || kind !== 'named') throw new TypeError(UNKNOWN);
    const known = frame.named.get(of);

    if (known) return known;
    const around = [this.#scopes, this.#parameters, this.#emptyable, this.#combining, this.#judging, this.#inSql] as const;
    const [opaque, rejoins, copied, emptiable] = [this.#opaque, this.#rejoins, this.#copied, this.#emptiable];
    const [beyond, self, reveals, hashes, reads] = [this.#beyond, this.#self, this.#reveals, this.#hashes, this.#reads];
    const parameters: unknown[] = [];
    // The next one written gets another number, also while this one is not done.
    const named = `${NAMED}${frame.named.size + 1}`;

    this.#scopes = [];
    this.#parameters = parameters;
    // Who reads it is not known here, and one text stands for all of them: written as for a reader in queries put together, and in a
    // statement with an outer join, on the side of a join that may have no row. Elsewhere it is written like a query without a name,
    // held by optimizer.test.ts, "finds each row of … over a named query".
    this.#combining = this.#metadata.driver === 'mysql' ? 1 : 0;
    this.#emptyable = frame.outer ? 1 : 0;
    this.#judging = this.#inSql = 0;
    // One text for every reader: what hides an answer in a joined query of it is set where its `where` is written.
    this.#opaque = this.#rejoins = false;
    this.#copied = frame.outer && !recursion && mayBeMerged(query);
    this.#emptiable = new Set();
    this.#beyond = undefined;
    this.#self = undefined;
    // Its place is taken: a part of it that reads the query itself finds nothing.
    frame.named.set(of, NOTHING);
    try {
      const { text, columns, apart, picks } = recursion ? this.#recursion(name, query, recursion, named) : this.#namedText(query);
      const reads = apart ? { text, parameters } : { named };
      const written = { reads, columns, reveals: this.#reveals > reveals, picks, hashes: this.#hashes > hashes };

      frame.named.set(of, written);
      if (!apart) frame.parts.push({ named, text, parameters });

      return written;
    } finally {
      [this.#scopes, this.#parameters, this.#emptyable, this.#combining, this.#judging, this.#inSql] = around;
      this.#opaque = opaque;
      this.#rejoins = rejoins;
      this.#copied = copied;
      this.#emptiable = emptiable;
      this.#beyond = beyond;
      this.#self = self;
      // Counted where it is read: one that nobody reads decides nothing.
      this.#reveals = reveals;
      this.#hashes = hashes;
      this.#reads = reads;
    }
  }

  /** `apart`: each query that reads it has it to itself. */
  #namedText(query: SelectNode): { text: string; columns: NamedQuery['columns']; picks: boolean; apart?: boolean } {
    const reads = this.#reads;
    const { text, outputs, picks } = this.#nested(query, 'output');

    checkFolded(outputs);
    const columns = new Map(outputs.map(({ name, piece }) => [name, { ...piece, marked: isMarked(query, name) }] as const));

    if (this.#metadata.driver !== 'mysql') return { text, columns, picks };
    const { limit, offset } = query;
    // MySQL would merge such a one into each query that reads it, and a setting of the server decides whether it does. One that reads another
    // query with a name is written once all the same: each that reads the one before it twice would double the text.
    const apart = mayBeMerged(query) && this.#reads === reads;

    if (apart || limit !== undefined || offset !== undefined) return { text, columns, picks, apart };

    // Merged into each, it would be computed by each. The limit stands in its own select where it can: MySQL nests 63 at most.
    return {
      text: query.from.kind === 'combined' ? this.#sealed([...columns.keys()], text) : `${text} limit ${EVERY_ROW}`,
      columns,
      picks,
    };
  }

  /**
   * The rows of `start`, and then in each step those that `next` finds for the rows of the step before, each once. Both give every column with the
   * same cast.
   */
  #recursion(
    name: string,
    start: SelectNode,
    { self, next: given, maxDepth }: NonNullable<CteNode['recursion']>,
    named: string,
  ): { text: string; columns: NamedQuery['columns']; picks: boolean; apart?: boolean } {
    const { quote, driver } = this.#dialect;
    const reveals = this.#reveals;
    const outside = this.#parameters;
    const refuse = (what: string): never => {
      throw new TypeError(`next of recursiveCte(${quotedName(name)}) ${what} ${NOT_SENT}`);
    };
    const written = (query: SelectNode, use: Use): WrittenSelect & { readonly parameters: unknown[] } => {
      const parameters: unknown[] = (this.#parameters = []);
      const one = this.#nested(query, 'output', { ...use, compared: 'recursion' });

      if (one.outputs.some(({ piece }) => piece.secret)) refuseChosen('recursion');

      return { ...one, parameters };
    };

    // Its values stand in what a union compares, where MySQL cuts a long one.
    this.#combining++;
    checkNext(name, self, given);
    const first = written(start, {});

    checkFolded(first.outputs);
    const names = first.outputs.map((out) => out.name);

    if (maxDepth !== undefined && names.some((one) => foldAlias(one) === DEPTH))
      throw new TypeError(
        `recursiveCte(${quotedName(name)}) selects ${quotedName(names.find((one) => foldAlias(one) === DEPTH)!)}, and maxDepth adds a column of that name: give it another one. ${NOT_SENT}`,
      );

    const type = (index: number): Side => first.outputs[index]!.piece;
    let columns = this.#selfColumns(
      name,
      names.map((one, index) => ({ name: one, piece: type(index) as Piece })),
      maxDepth,
    );
    let asked = this.#reveals > reveals;
    let { picks } = first;

    this.#self = { of: self, as: { reads: { named }, columns, reveals: asked, picks, hashes: false } };
    // SECURITY: before the schema is asked for the columns of its tables, which is that of this connection.
    this.#checkOrigin(given);
    const spread = this.#spread(given);
    const other = this.#namesOf(spread);
    const missing = names.filter((one) => !other.includes(one));
    const more = other.filter((one) => !names.includes(one));

    if (missing.length || more.length)
      refuse(
        `selects ${[...(missing.length ? [`no ${missing.map(quotedName).join(', ')}`] : []), ...(more.length ? [`${more.map(quotedName).join(', ')} beside what start does`] : [])].join(', and ')}: both give the same names${more.some((one) => foldAlias(one) === DEPTH) && maxDepth !== undefined ? `, and maxDepth adds ${quotedName(DEPTH)} by itself` : ''}.`,
      );
    const arranged = this.#arranged(spread, names);
    const of = (index: number) =>
      arranged.columns === 'all' ? column(arranged.from, names[index]!) : arranged.columns[index]!.of;
    const computed = maxDepth === undefined ? names.find((_, index) => !handsOn(of(index))) : undefined;

    if (computed !== undefined)
      refuse(
        `computes ${quotedName(computed)}, so that rows which form a circle would give a new one in every step and the query would not end: hand on columns, or say with maxDepth how many steps there are at most.`,
      );
    const source = [arranged.from, ...arranged.joins.map((joined) => joined.source)].find((one) => readsSelf(one, self))!;
    const next =
      maxDepth === undefined
        ? arranged
        : select({
            ...arranged,
            where: logic('and', [
              ...(arranged.where ? [arranged.where] : []),
              compare('lt', column(source, DEPTH), param(maxDepth)),
            ]),
          });

    // What `next` gives can hang on what it reads: a type, NULL or a `reveal()` that it adds is one of the rows it reads, too.
    for (let round = 0; round <= 3 * names.length + 1; round++) {
      const step = written(next, { self });
      const met = names.map((one, index) =>
        agreed(
          one,
          name,
          [type(index), step.outputs[index]!.piece],
          this.#dialect,
          this.#metadata.managed,
          maxDepth !== undefined,
        ),
      );
      const found = this.#selfColumns(
        name,
        names.map((one, index) => {
          const pieces = [first, step].map(({ outputs }) => outputs[index]!.piece);

          return { name: one, piece: { type: met[index]!.type, nullable: pieces.some(({ nullable }) => nullable) } };
        }),
        maxDepth,
      );
      const before = columns;
      const settled =
        asked === this.#reveals > reveals &&
        picks === (picks || step.picks) &&
        names.every((one) => sameType(before.get(one)!, found.get(one)!));

      columns = found;
      asked = this.#reveals > reveals;
      picks ||= step.picks;
      if (!settled) {
        this.#self = { of: self, as: { reads: { named }, columns, reveals: asked, picks, hashes: false } };
        continue;
      }

      if (!step.open) throw new TypeError(UNKNOWN);
      const cast = (text: string) =>
        driver === 'sqlite' ? text : `cast(${text} as ${driver === 'pgsql' ? 'bigint' : 'signed'})`;
      const depth = maxDepth === undefined ? [] : [cast('0'), `${quote(source.alias)}.${quote(DEPTH)} + 1`];
      const items = step.open.items.map(({ text }, index) => {
        const form = met[index]!.forms[1];
        const node = of(index);

        if (!form) return text;
        if (form.kind === 'text') return form.text;
        if (form.kind !== 'cast') throw new TypeError(UNKNOWN);
        if (form.once || isBare(node)) return form.write(text);
        const read = `${quote(OPERAND)}.${quote('x')}`;

        return `(select ${form.write(read)} from (select ${text} as ${quote('x')}) as ${quote(OPERAND)})`;
      });
      const list = [
        ...items.map((text, index) => `${text} as ${quote(names[index]!)}`),
        ...depth.slice(1).map((text) => `${text} as ${quote(DEPTH)}`),
      ];
      const begun = this.#read(
        names,
        first.text,
        met.map(({ forms }) => forms[0]),
        depth.slice(0, 1).map((text) => `${text} as ${quote(DEPTH)}`),
      );

      this.#parameters = outside;
      this.#append(first.parameters);
      this.#append(step.parameters);
      this.#frame!.recursive = true;

      return { text: `${begun} union ${step.open.before}${list.join(', ')}${step.open.after}`, columns, picks };
    }

    throw new TypeError(UNKNOWN);
  }

  #selfColumns(
    name: string,
    outputs: readonly { readonly name: string; readonly piece: Pick<Piece, 'type' | 'nullable'> }[],
    maxDepth: number | undefined,
  ): NamedQuery['columns'] {
    const all = [...outputs, ...(maxDepth === undefined ? [] : [{ name: DEPTH, piece: { type: COUNT, nullable: false } }])];

    return new Map(
      all.map(({ name: one, piece: { type, nullable } }) => [
        one,
        { text: '', type, nullable, label: `${name}.${one}`, secret: false, always: false, marked: false },
      ]),
    );
  }

  /** What a source reads that is a query with a name, by its columns. */
  #readNamed({ of, alias }: CteSource): NamedQuery {
    if (of.kind === 'named') return this.#named(of);

    return this.#self?.of === of ? this.#self.as : misplaced(of.name, alias);
  }

  /** The columns `all()` and a query without `select()` stand for. */
  #readableOf(source: CteSource): readonly string[] {
    const names = [...this.#readNamed(source).columns].filter(([, { marked }]) => !marked).map(([name]) => name);

    if (!names.length)
      throw new TypeError(
        `The query ${quotedName(source.of.name)} gives no column that can be read without reveal(): name what to select. ${NOT_SENT}`,
      );

    return names;
  }

  #selected(
    given: SelectNode,
    position: Position,
    { placed = false, top = false, paging, compared, lookup, self }: Use = {},
  ): WrittenSelect {
    // Also those that nobody reads: an app does not find out later that one was wrong.
    for (const cte of given.ctes) if (cte.kind !== 'self') this.#named(cte);
    if (isBareWhole(given) && !paging && !placed && !lookup) {
      const whole = this.#combined(given.from, position, compared, top);

      this.#append(whole.parameters);

      const outputs = this.#allOf(whole, '', compared ? below(position, compared) : position);

      return { text: whole.text, outputs, picks: whole.picks };
    }

    const node = paging ? this.#paged(this.#spread(given), paging) : this.#spread(given);
    const scope = this.#scopeOf(node, position, compared, self);
    const conditions = below(position, 'condition');
    const sorting = below(position, 'order');

    if (node.lock) this.#checkLock(node, scope, top);
    const [around, choice] = [this.#emptiable, this.#choice];

    this.#choice = undefined;
    if (this.#metadata.driver === 'mysql') this.#emptiable = new Set([...around, ...emptiable(node)]);
    this.#selects++;
    this.#scopes.push(scope);
    try {
      // The list comes first in the text and may name every source.
      scope.visible = scope.sources.length;
      scope.result = true;
      const comparing = node.distinct ? 'distinct' : compared;
      const listed = this.#reveals;
      const outputs = this.#outputs(node, comparing ? below(position, comparing) : position);
      const { columns } = node;
      const items = outputs.map(({ name, piece, at }, index): Item => {
        const of = columns === 'all' ? undefined : columns[index]!.of;

        const text = this.#document(of ? this.#ownRow(of, piece.text) : piece.text, piece, of);
        // MySQL cuts JSON it cannot hold, which the driver would fail to parse with a part of it in its error: read as text,
        // `decode.ts` parses it. Only what the statement gives, since rows inside rows stay JSON.
        const asText = top && piece.type.class === 'rows' && this.#metadata.driver === 'mysql';

        return { name, text: asText ? `cast(${text} as char)` : text, of, at };
      });
      const list = items.map(({ name, text }) => `${text} as ${this.#dialect.quote(name)}`);
      const sorted = (ofRow = false) => node.order.map((by) => this.#order(by, sorting, ofRow)).join(', ');

      if (node.distinct)
        for (const { piece } of outputs) if (piece.type.class !== 'null') assertComparable(piece.type, piece.label);
      if (placed && !node.distinct) list.push(this.#place(sorted(true)));
      const exact = paging ? this.#exact(node, outputs, paging, sorting) : [];

      if (!node.distinct) list.push(...exact.map(({ text, name }) => `${text} as ${this.#dialect.quote(name)}`));
      const keys = (lookup?.keys ?? []).map(({ column, alias }) => ({ name: alias, piece: this.#sought(node.from, column) }));

      list.push(...keys.map(({ name, piece }) => `${piece.text} as ${this.#dialect.quote(name)}`));
      // A statement selects something, also where only whether there is a row is asked.
      if (!list.length) list.push(`1 as ${this.#dialect.quote('found')}`);
      scope.result = false;
      scope.visible = 1;
      // SECURITY: without this hint MySQL may give other rows than the query asks for. It stands in every select that MySQL may join
      // once for each row outside, one of a single table too. Held by optimizer.test.ts, "tells MySQL not to hash …".
      const unhashed = this.#rejoins || this.#listed || this.#copied || this.#outerList ? [NO_HASH_JOIN] : [];
      // SECURITY: needed for the right rows where an outer join stands in a query that MySQL computes on its own. Held by
      // optimizer.test.ts, "keeps a condition outside … with an outer join inside".
      const unpushed = this.#metadata.driver === 'mysql' && readsHoles(node) ? [NO_PUSHDOWN] : [];
      const hint = hinted([...unhashed, ...unpushed]);
      const head = `select ${hint}${node.distinct ? 'distinct ' : ''}`;
      const parts = [`from ${this.#table(scope.sources[0]!)}`];
      // With an outer join, a secret in any `on` can decide which columns are NULL: in that of an inner join too, whose rows a
      // later join keeps or fills up. Then every output tells something about it.
      let outer = false;
      // A query that is joined so is one more place that decides it.
      const asks = scope.sources.map(({ reads }) => reads.kind === 'derived' && reads.picks);
      let asked = scope.sources.some(({ reads }) => reads.kind === 'derived' && reads.asked);
      // Of two equal rows `distinct` gives one, so a value that is only selected decides there how many there are.
      let picks = asks.includes(true) || (node.distinct && this.#reveals > listed);
      // SECURITY: the sources that a join leaves empty for some rows by what a secret says, so that a term about one of them tells
      // it. `chose` says that a secret decides which rows there are so far.
      let emptied = new Set<Source>();
      let chose = asks[0]!;

      for (const [index, join] of node.joins.entries()) {
        const { type } = join;
        const keyword = word(JOINS, type);

        if (type === 'full' && !this.#dialect.fullJoin)
          throw new TypeError('MySQL has no full join, so the query was not sent: use a left join, or two queries.');
        const table = this.#table(scope.sources[index + 1]!);

        scope.visible++;
        const reveals = this.#reveals;

        // Also an inner join that a later right or full join follows.
        const missing =
          type !== 'inner' || node.joins.slice(index + 1).some((later) => later.type === 'right' || later.type === 'full');

        this.#outerOn = missing;
        const on = this.#hiding(missing || this.#emptyable > 0, join.on, () =>
          this.#clause(join.on, conditions, `${type}Join() takes a condition for on`),
        );

        this.#outerOn = false;

        if (type !== 'inner') outer = true;
        if (this.#reveals > reveals) asked = picks = true;
        const decided = this.#reveals > reveals || asks[index + 1]! || mentions(join.on, emptied);

        if (type === 'left' && decided) emptied.add(join.source);
        // Which rows there are before the join decides here which of them stay empty.
        if ((type === 'right' || type === 'full') && (decided || chose)) {
          const earlier = [node.from, ...node.joins.slice(0, type === 'full' ? index + 1 : index).map(({ source }) => source)];

          emptied = new Set([...emptied, ...earlier]);
        }

        chose ||= decided;

        parts.push(`${keyword} ${table} on ${on.text}`);
      }

      const reveals = this.#reveals;
      // The rows of a page before are left out with an `or`.
      const after = () => {
        if (!paging?.after) return [];
        const text = this.#after(node, paging, sorting);

        return [node.order.some(({ by }) => namesOneOf(by, this.#emptiable)) ? this.#hidden(text) : text];
      };
      const chosenBy = this.#hiding(this.#emptyable > 0, node.where, () => this.#where(node.where, conditions, 'where'));
      const looked = (lookup?.where ?? []).map((condition) =>
        lookedUp(
          condition,
          (name) => this.#lookedAt(node.from, name, condition),
          (value) => this.#bind(value),
          this.#dialect,
          'json' in condition && condition.json === true && this.#sought(node.from, condition.column).type.class === 'json',
        ),
      );
      const where = [...(chosenBy ? [chosenBy] : []), ...looked, ...(scope.grouped ? [] : after())].join(' and ');
      // Which rows there are was chosen by a secret. A `having` chooses groups only and leaves what is in each.
      const chosen = asked || this.#reveals > reveals;

      if (where) parts.push(`where ${where}`);
      if (node.group.length)
        parts.push(`group by ${node.group.map((by) => this.#group(by, below(position, 'group'))).join(', ')}`);
      scope.result = true;
      let having: string;

      scope.having = true;
      try {
        this.#rowless = this.#isRowless(node) && mayAggregate(node.having);
        const groups = this.#hiding(this.#emptyable > 0, node.having, () => this.#where(node.having, conditions, 'having'));

        having = [...(groups ? [groups] : []), ...(scope.grouped ? after() : [])].join(' and ');
      } finally {
        scope.having = false;
        this.#rowless = false;
      }

      const asksGroup = this.#asksGroup(node);

      if (asksGroup) having = having ? `${having} and ${EACH_GROUP}` : EACH_GROUP;
      if (having) parts.push(`having ${having}`);
      picks ||= this.#reveals > reveals;
      this.#checkGroups(node, scope);
      // An aggregate over rows chosen so tells the secret: nothing sorts or compares by it here, and it stays one outside.
      const totals = chosen && node.columns !== 'all' ? node.columns.map(({ of }) => holdsAggregate(of)) : [];
      const selection = node.columns === 'all' ? node.from : node.columns;

      if (node.order.some(({ by }) => (chosen && holdsAggregate(by)) || mentions(by, emptied))) refuseChosen('order');
      if (node.group.some((by) => mentions(by, emptied))) refuseChosen('group');
      if (node.distinct && (totals.includes(true) || mentions(selection, emptied))) refuseChosen('distinct');
      const sortsDistinct = node.distinct && node.order.length > 0;

      if (sortsDistinct) {
        parts.unshift(`${head}${list.join(', ')}`);
        this.#wrapDistinct(node, parts, outputs, sorting, placed, exact);
      }
      // Where each row says its place, the order is only for what a limit leaves.
      else if (node.order.length && (!placed || node.limit !== undefined || node.offset !== undefined))
        parts.push(`order by ${sorted()}${asksGroup && !placed ? `, ${EACH_ROW}` : ''}`);
      const page = this.#limitsOneRow(node) ? '' : this.#page(node);

      if (page) parts.push(page);
      if (node.lock && this.#dialect.locks) parts.push(`${word(LOCKS, node.lock.strength)}${word(WAITS, node.lock.wait)}`);

      const rest = ` ${parts.join(' ')}`;

      return {
        text: sortsDistinct ? parts.join(' ') : `${head}${list.join(', ')}${rest}`,
        outputs: [...outputs, ...exact, ...keys].map(({ name, piece }, index) => ({
          name,
          piece: (outer && asked) || totals[index] ? { ...piece, secret: true } : piece,
        })),
        picks,
        open: sortsDistinct || list.length > items.length ? undefined : { before: head, items, after: rest },
      };
    } finally {
      this.#emptiable = around;
      this.#choice = choice;
      this.#scopes.pop();
    }
  }

  /**
   * SECURITY: MySQL may read a side of an outer join too early. `write` hides the values in what it writes from its optimizer, so
   * the condition holds for the rows that come out. Do not remove it: random-queries.test.ts on MySQL 9.7 holds it.
   */
  #hiding<Text>(hidden: boolean, clause: ExpressionNode | undefined, write: () => Text): Text {
    const [opaque, linked] = [this.#opaque, this.#linked];

    this.#opaque ||= hidden && this.#metadata.driver === 'mysql';
    this.#linked = linkedColumns(clause, new Set(linked));
    try {
      return write();
    } finally {
      this.#opaque = opaque;
      this.#linked = linked;
    }
  }

  #page({ limit, offset }: SelectNode): string {
    // MySQL knows that `limit 0` leaves no row, also with the value bound: no offset is beyond the largest.
    if (limit === 0 && this.#metadata.driver === 'mysql' && (this.#opaque || this.#emptyable > 0))
      return `limit 1 offset ${EVERY_ROW}`;

    return this.#dialect.page(
      limit === undefined ? undefined : this.#bind(limit),
      offset === undefined ? undefined : this.#bind(offset),
    );
  }

  /** A column of its table that a repository looks a row up by, or compares in JavaScript: a secret key too, which it shows nobody. */
  #sought(source: Source, name: string): Piece {
    return this.#column({ kind: 'column', source, name }, 'column', 'lookup');
  }

  #lookedAt(source: Source, name: string, condition: LookupCondition): string {
    const { text, type, label } = this.#sought(source, name);

    // The other classes no expression compares, an enum say, are compared as the database does it.
    if (type.class === 'json' && !('isNull' in condition) && !('json' in condition && condition.json))
      assertComparable(type, label);

    return text;
  }

  /** The query in the order of the page: by what its selection holds under the names. */
  #paged(node: SelectNode, { columns, direction }: Paging): SelectNode {
    const { from, columns: selected } = node;
    const readable = selected === 'all' ? this.#namesOf(node) : [];

    return select({
      ...node,
      order: columns.map((name, index) => {
        const by =
          selected === 'all'
            ? readable.includes(name)
              ? column(from, name)
              : undefined
            : selected.find((out) => out.name === name)?.of;

        if (by) return order(by, direction, 'last');
        if (index === columns.length - 1) throw keyNotSelected(name);
        throw new TypeError(
          `cursorPaginate() orders by ${quotedName(name)}, but the query does not select it: a cursor is made from the last row. The query was not sent.`,
        );
      }),
    });
  }

  /** What a page is ordered by, where the row the app gets does not hold it exactly: an output of its own for each. */
  #exact(
    node: SelectNode,
    outputs: readonly Selected[],
    { columns, found, inProcess }: Paging,
    sorting: Position,
  ): (Selected & { readonly text: string })[] {
    const { quote, driver } = this.#dialect;

    return columns.flatMap((name, index) => {
      const { by } = node.order[index]!;
      const { type, nullable, label } = outputs.find((out) => out.name === name)!.piece;

      checkSeekable(name, by, type, label, inProcess);
      // `only_full_group_by` does not take a grouped expression inside a cast for the one of `group by`.
      const { grouped } = this.#scopes.at(-1)!;
      const operand = () => {
        const { text } = this.#operand(by, sorting);

        return grouped && driver === 'mysql' ? `any_value(${text})` : text;
      };
      const write = node.distinct ? () => `${quote(WRAPPED)}.${quote(name)}` : operand;
      const text = exactOf(write, type, driver);
      const exact = text === undefined ? undefined : exactName(index);

      found.push({ name, type, nullable, exact });
      if (text === undefined || exact === undefined) return [];

      return [
        {
          name: exact,
          text,
          piece: { text, type: { class: 'sql' }, nullable, label, secret: false, always: false },
        },
      ];
    });
  }

  /** The condition that a row comes after the ones of the pages before. */
  #after(node: SelectNode, { after, direction, found, bound }: Paging, sorting: Position): string {
    const { driver } = this.#metadata;
    const scope = this.#scopes.at(-1)!;
    const { grouped } = scope;
    const parts = found.map(({ type, nullable }, index) => {
      const value = after![index];
      const at = value === null || value === undefined ? null : placedAt(value, type, driver);

      // Not one of this list's: it is told before the database would.
      if (at === undefined || (at === null && !nullable)) throw new InvalidCursorError();

      const { by } = node.order[index]!;
      // A column does so itself where it is written.
      const least = grouped && driver === 'mysql' && by.kind !== 'column' && !holdsAggregate(by);
      const write = () => {
        const { leasts } = scope;
        const { text } = this.#operand(by, sorting);

        // An aggregate takes no other one inside it: where a grouped column in it is written as the smallest already, the
        // value is the group's. A grouped column of a query inside it counts only inside an aggregate.
        return least && scope.leasts === leasts ? smallest(text) : text;
      };

      return { write, nullable, placed: at };
    });

    return rowsAfter(
      parts,
      direction,
      (value) => {
        bound.push(value);

        return this.#bind(value);
      },
      (text) => `${text} is null`,
    );
  }

  /** SECURITY: a lock that one database holds and another drops without a word is no lock, so what they differ in is refused on each. */
  #checkLock({ joins, distinct, lock }: SelectNode, { sources, grouped }: Scope, top: boolean): void {
    const method = lock!.strength === 'share' ? 'forShare()' : 'forUpdate()';
    const refuse = (why: string): never => {
      throw new TypeError(`${method} ${why} The query was not sent.`);
    };

    if (!top)
      refuse(
        `stands in a query that is a part of another one, where the databases lock different rows or none: ${
          this.#combining
            ? 'lock the rows with a query of their own first'
            : 'call it on the whole query, or run this one on its own first'
        }.`,
      );
    if (sources.some(({ reads }) => reads.kind === 'derived'))
      refuse(
        'locks the rows of tables, and this query reads another query with from() or a join, whose rows MySQL would not lock: join the tables themselves.',
      );
    if (grouped || distinct)
      refuse(
        `locks rows, and ${distinct ? 'distinct()' : 'groupBy() or an aggregate'} gives none of a table: lock the rows with a query of their own first, then compute.`,
      );
    if (joins.some(({ type }) => type !== 'inner'))
      refuse(
        'cannot lock the side of an outer join that may have no row: use innerJoin(), or read the other table with a query of its own.',
      );
  }

  /**
   * Without `groupBy()`, only the selection makes a query one of a single row on every database: an aggregate in `having` or in
   * the order alone fails on one, or gives every row on another. SQL of the app in the selection may be an aggregate.
   */
  #checkGroups({ columns, group, having, order }: SelectNode, { grouped }: Scope): void {
    if (!grouped || group.length) return;
    if (columns !== 'all' && columns.some(({ of }) => holdsAggregate(of) || holdsSql(of))) return;
    if (!holdsAggregate(having) && !order.some(({ by }) => holdsAggregate(by))) return;

    throw new TypeError(
      'A query without groupBy() is aggregated by what select() computes, and here only having() or orderBy() hold an aggregate: select it, or call groupBy(). The query was not sent.',
    );
  }

  /**
   * Whether MySQL may answer a query in a group of the select by the row of the group before: where the select runs once for each
   * row outside, or `sql` of the app adds a window. In doubt it does.
   */
  #asksGroup({ group, columns, order, having }: SelectNode): boolean {
    if (this.#metadata.driver !== 'mysql' || !group.length) return false;
    const parts = [having, ...order.map(({ by }) => by), ...(columns === 'all' ? [] : columns.map(({ of }) => of))];

    return parts.some(asksRow) && (!this.#once || parts.some(mayHoldWindow));
  }

  /**
   * A distinct query with an order is read by another select that sorts it by its output: Postgres and MySQL take no other order
   * there, and compare the text of the two, in which every value is a parameter of its own.
   */
  #wrapDistinct(
    node: SelectNode,
    parts: string[],
    outputs: readonly Selected[],
    sorting: Position,
    placed: boolean,
    exact: readonly { readonly name: string; readonly text: string }[],
  ): void {
    const { quote } = this.#dialect;
    const read = (name: string) => `${quote(WRAPPED)}.${quote(name)}`;

    checkFolded(outputs);
    const inner = parts.splice(0).join(' ');
    const by = node.order.map(({ by, direction, nulls }) => {
      const mark = this.#parameters.length;

      // Checked like every part, and dropped: what is sorted by is the output.
      this.#operand(by, sorting);
      this.#parameters.length = mark;
      const found = node.columns === 'all' ? undefined : node.columns.findIndex(({ of }) => of === by || same(of, by));
      const output =
        found === undefined
          ? outputs.find(({ name }) => by.kind === 'column' && by.source === node.from && by.name === name)
          : outputs[found];

      if (!output)
        throw new TypeError(
          'A query with distinct() is sorted by what it selects, or a database would pick a row for each value: let orderBy() name a selected column or a selected expression without a value or a query in it, or leave out distinct(). The query was not sent.',
        );

      // The select around it has no groups.
      return this.#sorted(() => read(output.name), output.piece, direction, nulls, false);
    });

    const order = by.join(', ');
    const more = exact.map(({ name, text }) => `${text} as ${quote(name)}`);
    const list = [
      ...outputs.map(({ name }) => `${read(name)} as ${quote(name)}`),
      ...more,
      ...(placed ? [this.#place(order)] : []),
    ];

    parts.push(`select ${list.join(', ')} from (${inner}) as ${quote(WRAPPED)}`, `order by ${order}`);
  }

  /**
   * On MySQL, a column of the row outside that a select inside another gives as it is, or sorts its window by, has to be an
   * expression: `coalesce` of it alone is the same value. SQL of the app that may name one is taken for it. Not what names
   * none, whose type and spelling stay (an `enum` sorts by its own order), nor what the select is grouped by, which would
   * no longer be the expression of `group by`.
   */
  #ownRow(node: ExpressionNode, text: string): string {
    const { groups } = this.#scopes.at(-1)!;

    if (this.#metadata.driver !== 'mysql' || this.#scopes.length < 2) return text;
    const column = node.kind === 'revealed' ? node.of : node;
    const taken =
      (column.kind === 'column' || (column.kind === 'sql' && !groups.some((by) => same(by, column)))) &&
      this.#mayNameOutside(column);

    return taken ? `coalesce(${text})` : text;
  }

  /** Whether a part may name a column of a row outside. In doubt it may. */
  #mayNameOutside(node: ExpressionNode | ParamNode | null): boolean {
    if (node === null || node.kind === 'param') return false;
    const { sources } = this.#scopes.at(-1)!;

    if (node.kind === 'column') return !sources.some(({ source }) => source === node.source);
    if (node.kind === 'null-check') return this.#mayNameOutside(node.of);
    if (node.kind !== 'sql') return true;
    const own = sources.map(({ alias }) => alias);

    return (
      mayNameColumn(checkSql(node.texts, this.#metadata.driver), own) || node.parts.some((part) => this.#mayNameOutside(part))
    );
  }

  #place(order: string): string {
    return `row_number() over (order by ${order}) as ${this.#dialect.quote(PLACED)}`;
  }

  /** `all()` as the columns it stands for. One of the same name that comes later takes the place, as in an object. */
  #spread(node: SelectNode): SelectNode {
    if (node.columns === 'all' || !node.columns.some(({ of }) => of.kind === 'all')) return node;
    const columns = new Map<string, OutputNode>();

    for (const out of node.columns) {
      const { of } = out;

      if (of.kind !== 'all') {
        columns.set(out.name, out);
        continue;
      }

      const named = of.of.kind === 'cte' ? this.#readableOf(of.of) : undefined;
      const table = this.#tableOf(of.of);

      if (table === undefined && !named)
        throw new TypeError(
          `all() takes the columns of a table, and ${quotedName(of.of.alias)} is a query: name the ones to read. The query was not sent.`,
        );
      for (const name of of.except)
        if (table !== undefined) columnTypeName(this.#metadata, table, name);
        else if (!named!.includes(name))
          throw new TypeError(
            `The query ${quotedName(of.of.alias)} selects no column ${quotedName(name)} that all() could leave out, so the query was not sent.`,
          );
      const given = (named ?? this.#readable(table!)).filter((name) => !of.except.includes(name));
      const early = of.before.find((name) => given.includes(name));

      // An object keeps a key's first place, so which of the two was meant to win cannot be told.
      if (early !== undefined)
        throw new TypeError(
          `${quotedName(early)} is written before all(), which gives that column, and an object keeps the first place of a key: write it after all() only, or leave the column out with { except: [${quotedName(early)}] }. The query was not sent.`,
        );
      for (const name of given)
        if (of.without.includes(name)) columns.delete(name);
        else columns.set(name, output(name, column(of.of, name)));
    }

    if (!columns.size) throw new TypeError('all() leaves out every column, so the query was not sent.');

    return select({ ...node, columns: [...columns.values()] });
  }

  /** The table a source reads, `undefined` for a query. Whether it is part of this one shows where a column of it is written. */
  #tableOf(source: Source): string | undefined {
    if (source.kind !== 'related') return source.kind === 'source' ? source.table : undefined;

    return (this.#related.get(source) ?? leaked(quotedName(source.alias))).table;
  }

  /** The columns of a table that are not secret. */
  #readable(table: string): readonly string[] {
    tableOf(this.#metadata, table);
    const names = this.#metadata.columns.get(table) ?? [];

    if (!names.length) throw new TypeError(`The table "${table}" has no column that can be read, so the query was not sent.`);
    for (const name of names) checkOutputName(name);

    return names;
  }

  /** A query in `from`. It is written while the select that reads it is not open yet, so it sees none of the sources beside it. */
  #derived(query: SelectNode, position: Position): DerivedTable {
    const outside = this.#parameters;
    const reveals = this.#reveals;
    const parameters: unknown[] = [];

    this.#parameters = parameters;
    try {
      const { text, outputs, picks } = this.#nested(query, position, { read: true });

      checkFolded(outputs);
      const columns = new Map(outputs.map(({ name, piece }) => [name, piece]));
      // A column is NULL where the join finds nothing. A value made here would not be, once MySQL has merged the two.
      const sealed = this.#metadata.driver === 'mysql' && this.#emptyable > 0 && !selectsColumns(query);

      return {
        kind: 'derived',
        text: sealed ? this.#sealed([...columns.keys()], text) : text,
        parameters,
        columns,
        asked: this.#reveals > reveals,
        picks,
      };
    } finally {
      this.#parameters = outside;
    }
  }

  /** The names a query gives, before it is written. */
  #namesOf(query: SelectNode): readonly string[] {
    let node = query;

    while (node.columns === 'all' && node.from.kind === 'combined') node = node.from.left;
    if (node.columns !== 'all') {
      const { columns } = this.#spread(node);

      return columns === 'all' ? [] : columns.map(({ name }) => name);
    }

    if (node.from.kind === 'cte') return this.#readableOf(node.from);
    const table = this.#tableOf(node.from);

    if (table === undefined) throw new TypeError(UNKNOWN);

    return this.#readable(table);
  }

  /**
   * The rows of several queries put together, read like a table. They are written in one form for every database: SQLite takes no brackets
   * around one and no order or limit in one, so such a query is read by a select of its own, and it carries them out from left to right,
   * where the others take `intersect` first.
   */
  #combined(source: CombinedSource, position: Position, within?: Compared, top = false): DerivedTable {
    const { queries, operators } = chainOf(source);
    const outside = this.#parameters;
    const reveals = this.#reveals;
    const judging = this.#judging;
    const inSql = this.#inSql;
    /** Up to here the rows are compared: by the operator in front of a query, or by a later one. */
    const last = operators.findLastIndex(comparesRows) + 1;
    // `within`: a later operator compares the rows of the whole, so those of each of its queries, however deep it stands.
    const isCompared = (index: number) => within ?? (last > 0 && index <= last ? 'set' : undefined);

    // SECURITY: before the schema is asked for the columns of its tables, which is that of this connection.
    for (const query of queries) this.#checkOrigin(query);
    const names = sameNames(
      queries.map((query) => this.#namesOf(query)),
      operators,
    );

    this.#combining++;
    // Its rows are values again, also where the whole stands in a condition.
    this.#judging = 0;
    this.#inSql = 0;
    try {
      const written = queries.map((query, index) => {
        const parameters: unknown[] = (this.#parameters = []);
        const compared = isCompared(index);
        const { text, outputs, open, picks } = this.#nested(this.#arranged(query, names), position, { compared, read: true });
        const byName = new Map(outputs.map((out) => [out.name, out.piece]));

        if (compared && outputs.some(({ piece }) => piece.secret)) refuseChosen(compared);

        // The columns of a whole stand in an order of their own.
        return { query, text, byName, open: query.from.kind === 'combined' ? undefined : open, parameters, compared, picks };
      });
      const forms: (Form | undefined)[][] = queries.map(() => []);
      const columns = new Map<string, Piece>();

      for (const [column, name] of names.entries()) {
        const pieces = written.map(({ byName }) => byName.get(name)!);
        const met = meet(
          written.map(({ open, compared }, index) => {
            const of = open?.items[column]?.of;
            const { type, label } = pieces[index]!;

            return { type, label, compared: compared !== undefined, constant: of?.kind === 'constant' ? of : undefined };
          }),
          { name, operators, dialect: this.#dialect, managed: this.#metadata.managed },
        );

        for (const [index, form] of met.forms.entries()) forms[index]!.push(form);
        columns.set(name, {
          text: '',
          type: met.type,
          // What except() leaves, and what intersect() finds, are rows of the queries before it.
          nullable: pieces.slice(1).reduce((nullable, piece, index) => {
            const operator = operators[index]!;

            return operator === 'except'
              ? nullable
              : operator === 'intersect'
                ? nullable && piece.nullable
                : nullable || piece.nullable;
          }, pieces[0]!.nullable),
          label: `${quotedName(name)} of ${source.operator}()`,
          secret: pieces.some(({ secret }) => secret),
          always: false,
        });
      }

      const texts = written.map((one, index) => this.#formed(one, names, forms[index]!));
      const parameters: unknown[] = [];

      for (const one of written) for (const parameter of one.parameters) parameters.push(parameter);

      const text = joinedTexts(texts, operators, (text) => this.#read(names, text, []));
      // Also a later `intersect` or `except` loses rows, after a query of at most one: the whole chain is sealed, not one part.
      const sealed = !top && this.#metadata.driver === 'mysql' && operators.some(losesRows);

      return {
        kind: 'derived',
        text: sealed ? this.#sealed(names, text) : text,
        parameters,
        columns,
        asked: this.#reveals > reveals,
        picks: written.some(({ picks }) => picks),
      };
    } finally {
      this.#parameters = outside;
      this.#combining--;
      this.#judging = judging;
      this.#inSql = inSql;
    }
  }

  /** The query with its columns in the order of the names, where its own selection stands in the text. */
  #arranged(query: SelectNode, names: readonly string[]): SelectNode {
    if (query.from.kind === 'combined') return query;
    const spread = this.#spread(query);
    const { columns, from } = spread;

    if (columns === 'all')
      return this.#namesOf(query).every((name, index) => name === names[index])
        ? spread
        : select({ ...spread, columns: names.map((name) => output(name, column(from, name))) });

    return select({ ...spread, columns: names.map((name) => columns.find((out) => out.name === name)!) });
  }

  /** One of the queries as it stands between the operators, each value in the form that was found for its column. */
  #formed(
    { query, text, open, parameters }: Pick<WrittenSelect, 'text' | 'open'> & { query: SelectNode; parameters: unknown[] },
    names: readonly string[],
    forms: readonly (Form | undefined)[],
  ): string {
    const { quote } = this.#dialect;
    const { from, order: by, limit, offset, distinct } = query;
    const alone = from.kind === 'combined' || by.length > 0 || limit !== undefined || offset !== undefined;
    // A cast of what a query groups or compares is another expression to a database.
    const settled =
      alone ||
      distinct ||
      query.group.length > 0 ||
      (query.columns !== 'all' && query.columns.some(({ of }) => holdsAggregate(of)));
    const outside: (Form | undefined)[] = [];
    const items = open?.items.map((item, index): string => {
      const form = forms[index];
      const { of } = item;

      if (form?.kind === 'value') {
        parameters[item.at] = form.value;

        return form.write(PLACE);
      }

      // A text in place of what binds a value would leave the value without its placeholder: only what binds none.
      if (form?.kind === 'text' && (of?.kind === 'constant' || (!settled && (!of || of.kind === 'column')))) return form.text;
      if (form?.kind === 'cast' && !settled && (form.once || !of || of.kind === 'column')) return form.write(item.text);
      outside[index] = form;

      return item.text;
    });
    const inner =
      open && items
        ? `${open.before}${items.map((item, index) => `${item} as ${quote(names[index]!)}`).join(', ')}${open.after}`
        : text;
    const left = items ? outside : forms;

    return alone || left.some((form) => form) ? this.#read(names, inner, left) : inner;
  }

  /**
   * SECURITY: keeps MySQL from merging the query into the one around it, which the rows of `intersect`, `except` and of what an
   * outer join did not find need. Held by optimizer.test.ts.
   */
  #sealed(names: readonly string[], text: string): string {
    return `${this.#read(names, text, [])} limit ${EVERY_ROW}`;
  }

  /**
   * SECURITY: inside `if()` MySQL does not turn `exists` or `in` into a join of its own. Where one of these forms stands, the right
   * rows need that: optimizer.test.ts holds it, for a query left of in() in "keeps MySQL from turning in() …".
   */
  #matching(text: string, query: SelectNode, left: ExpressionNode | null = null): string {
    if (this.#metadata.driver !== 'mysql') return text;
    // The same for a query that hides a value with `rand()`, in a statement with an outer join.
    // A write has no frame of its own here.
    const hidden = (this.#frame?.outer ?? hasOuterJoin(query)) && text.includes('rand()');

    return this.#outerOn || readsSet(query) || holdsQuery(left) || hidden ? `if(true, ${text}, null)` : text;
  }

  /**
   * SECURITY: as {@link #matching}, for a query inside `sql`, where the app may write `exists` or `in` in front of it. Its own
   * hint keeps MySQL from turning it into a join.
   */
  #unjoined(text: string, query: SelectNode): string {
    const hidden = this.#metadata.driver === 'mysql' && (this.#frame?.outer ?? hasOuterJoin(query)) && text.includes('rand()');

    return hidden && text.startsWith(SELECT) ? withHint(text, 'NO_SEMIJOIN()') : text;
  }

  /**
   * SECURITY: on MySQL each reader of a `with` reads a copy of its own, which the right rows of a read and of a write need.
   * Held by optimizer.test.ts.
   */
  #copyOf(named: string): string {
    return `select * from ${this.#dialect.quote(named)} limit ${EVERY_ROW}`;
  }

  /** A select that reads the rows of a text under their names. */
  #read(names: readonly string[], text: string, forms: readonly (Form | undefined)[], more: readonly string[] = []): string {
    const { quote } = this.#dialect;
    const list = names.map((name, index) => {
      const read = `${quote(WRAPPED)}.${quote(name)}`;
      const form = forms[index];

      return `${form?.kind === 'cast' ? form.write(read) : form?.kind === 'text' ? form.text : read} as ${quote(name)}`;
    });

    return `select ${[...list, ...more].join(', ')} from (${text}) as ${quote(WRAPPED)}`;
  }

  /** Every column of a whole. A secret one was asked for in the query it comes from, and what the whole gives is what that query does. */
  #allOf({ columns }: DerivedTable, alias: string, position: Position): readonly (Selected & { readonly at: number })[] {
    return [...columns].map(([name, piece]) => {
      this.#checkKept(name);
      checkNamed(piece.secret, piece.label, piece.secret ? 'revealed' : 'column', position);

      return { name, piece: { ...piece, text: `${alias}${this.#dialect.quote(name)}` }, at: this.#parameters.length };
    });
  }

  #scopeOf(node: SelectNode, position: Position, compared?: Compared, self?: SelfNode): Scope {
    const entry = (source: Source, nullable: boolean): Entry => {
      if (nullable) this.#emptyable++;
      try {
        return written(source, nullable);
      } finally {
        if (nullable) this.#emptyable--;
      }
    };
    const written = (source: Source, nullable: boolean): Entry => {
      if (source.kind === 'combined')
        return { source, alias: `${WHOLE}${++this.#wholes}`, reads: this.#combined(source, position, compared), nullable };
      if (source.kind === 'derived')
        return { source, alias: source.alias, reads: this.#derived(source.query, position), nullable };
      if (source.kind === 'cte') {
        const { of, alias } = source;

        if (of.kind === 'self' && of !== self) misplaced(of.name, alias);
        const { reads, columns, reveals, picks, hashes } = this.#readNamed(source);

        checkRead(of.name, { reveals, hashes }, position);
        if (reveals) this.#reveals++;
        if (hashes) this.#hashes++;
        this.#reads++;
        // The tables it reads are written elsewhere.
        if (this.#beyond) this.#beyond.found = true;
        const text =
          'text' in reads
            ? reads
            : this.#metadata.driver === 'mysql' && of.kind === 'named'
              ? { text: this.#copyOf(reads.named), parameters: [] }
              : { named: reads.named, text: '', parameters: [] };

        return { source, alias, reads: { kind: 'derived', ...text, columns, asked: reveals, picks }, nullable };
      }

      if (source.kind === 'related') {
        const found = this.#related.get(source);

        // Only a relation gives it its table.
        if (!found) throw new TypeError(UNKNOWN);

        return { source, alias: found.alias, reads: { kind: 'table', table: found.table, named: true }, nullable };
      }

      const { kind, table, alias, named } = source;

      // The second is written by its table and its columns by its alias: checked against one table, read from another.
      if (kind !== 'source' || (!named && alias !== table)) throw new TypeError(UNKNOWN);

      return { source, alias, reads: { kind: 'table', table, named }, nullable };
    };
    // Known before any of them is written: a later right or full join leaves the earlier sources without a row too.
    const keeps = node.joins.findLastIndex(({ type }) => type === 'right' || type === 'full');
    const sources = [
      entry(node.from, keeps >= 0),
      ...node.joins.map(({ type, source }, index) => entry(source, type === 'left' || type === 'full' || index < keeps)),
    ];

    const taken = new Map<string, string>();

    for (const open of this.#scopes) for (const { alias } of open.sources) taken.set(foldAlias(alias), alias);
    for (const { alias } of sources) {
      const folded = foldAlias(alias);
      const other = taken.get(folded);

      // SQLite reads an outer `"u"` inside a select on `"U"` as the inner table.
      if (other !== undefined)
        throw new TypeError(
          `The alias ${quotedName(alias)} is used twice in what this query can see (${quotedName(other)}), in any letter case: give one of them another name.`,
        );
      taken.set(folded, alias);
    }

    const aggregates =
      (node.columns !== 'all' && node.columns.some(({ of }) => holdsAggregate(of))) ||
      node.order.some(({ by }) => holdsAggregate(by)) ||
      holdsAggregate(node.having);

    if (node.having && !aggregates && !node.group.length)
      throw new TypeError(
        'having() chooses among groups: call groupBy(), or use where() for a condition on rows. The query was not sent.',
      );

    return {
      sources,
      visible: 1,
      grouped: aggregates || node.group.length > 0,
      groups: node.group,
      result: false,
      having: false,
      free: 0,
      argument: undefined,
      leasts: 0,
    };
  }

  /** The only place that brings a table into the statement, so every one is recorded. */
  #table({ alias, reads }: Entry): string {
    if (reads.kind === 'derived') {
      if (reads.named !== undefined) return `${this.#dialect.quote(reads.named)} as ${this.#dialect.quote(alias)}`;
      this.#append(reads.parameters);

      return `(${reads.text}) as ${this.#dialect.quote(alias)}`;
    }

    const { table, named } = reads;

    tableOf(this.#metadata, table);
    // The query of that name would be read in its place.
    if (foldAlias(table).startsWith(NAMED))
      throw new TypeError(
        `The table ${quotedName(table)} cannot be read: names that start with "${NAMED}" are reserved for the queries of cte(). ${NOT_SENT}`,
      );
    if (foldAlias(table) === COPY)
      throw new TypeError(
        `The table ${quotedName(table)} cannot be read: the name is reserved for the copy that an update or a delete makes of its table. ${NOT_SENT}`,
      );
    this.#tables.add(table);
    if (this.#beyond) this.#beyond.found = true;
    const copied = this.#copy?.table === table ? this.#copy.text() : undefined;
    const name = copied ?? this.#dialect.quote(table);

    if (copied !== undefined) return `${name} as ${this.#dialect.quote(alias)}`;

    return named ? `${name} as ${this.#dialect.quote(alias)}` : name;
  }

  #checkKept(name: string): void {
    if (this.#dialect.keepsName(name, this.#metadata.serverEncoding)) return;

    throw new TypeError(
      `${quotedName(name)} cannot be the name of a selected value: Postgres may cut it at 63 bytes of the encoding of this database, so the query was not sent. Use a shorter name, or one of ASCII.`,
    );
  }

  /**
   * A JSON column as it is selected. SQLite gives a document that is a whole number as a number, which no read takes beyond 2^53:
   * it is read as its text. Computed values stay as they are, whose parameters would stand in the text twice.
   */
  #document(text: string, { type }: Piece, of: ExpressionNode | undefined): string {
    if (!this.#dialect.parsesJson || type.class !== 'json' || (of && !isBare(of))) return text;

    return `case typeof(${text}) when 'integer' then cast(${text} as text) else ${text} end`;
  }

  #outputs(node: SelectNode, position: Position): readonly (Selected & { readonly at: number })[] {
    if (node.columns !== 'all') {
      const rowless = this.#isRowless(node);

      return node.columns.map((out) => {
        const at = this.#parameters.length;

        this.#checkKept(out.name);
        this.#rowless = rowless;
        try {
          return { name: out.name, piece: this.#expression(out.of, position), at };
        } finally {
          this.#rowless = false;
        }
      });
    }

    const { source, alias, reads } = this.#scopes.at(-1)!.sources[0]!;

    if (reads.kind === 'derived') {
      if (source.kind === 'combined') return this.#allOf(reads, `${this.#dialect.quote(alias)}.`, position);
      if (source.kind === 'cte')
        return this.#readableOf(source).map((name) => {
          this.#checkKept(name);

          return { name, piece: this.#column({ kind: 'column', source, name }, 'column', position), at: this.#parameters.length };
        });
      // The columns of a query are not all of a table's: it is read by name.
      throw new TypeError(UNKNOWN);
    }

    return this.#readable(reads.table).map((name) => {
      this.#checkKept(name);

      return {
        name,
        piece: this.#column({ kind: 'column', source, name }, 'column', position),
        at: this.#parameters.length,
      };
    });
  }

  #expression(node: ExpressionNode, position: Position): Piece {
    const scope = this.#scopes.at(-1);

    // What it was grouped by may stand in the result as a whole. A column is judged where it is written.
    if (!scope?.result || !scope.grouped || scope.free || node.kind === 'column' || !scope.groups.some((by) => same(by, node)))
      return this.#part(node, position);
    scope.free++;
    try {
      return this.#part(node, position);
    } finally {
      scope.free--;
    }
  }

  /**
   * Whether the select stands in another one and gives a row where it finds none, on MySQL: it has no groups and may hold an
   * aggregate in a column, a `having` or an order.
   */
  #isRowless(node: SelectNode): boolean {
    return (
      this.#metadata.driver === 'mysql' &&
      this.#scopes.length > 1 &&
      !node.group.length &&
      (this.#scopes.at(-1)!.grouped ||
        (node.columns !== 'all' && node.columns.some(({ of }) => mayAggregate(of))) ||
        node.order.some(({ by }) => mayAggregate(by)))
    );
  }

  /**
   * Whether the select, on MySQL in another one, has a limit of 1 beside an aggregate without groups: such a select has one row,
   * so the limit decides nothing.
   */
  #limitsOneRow({ limit, offset, group, columns, having, order, from, joins }: SelectNode): boolean {
    // SECURITY: with the limit, MySQL keeps the aggregate empty for every row outside that comes after one that finds nothing, and
    // an update would write that. Without an aggregate for sure the limit stays, or the select gives all its rows. Held by
    // optimizer.test.ts, "gives each row its own aggregate beside a condition on a key …", and random-queries.test.ts.
    if (this.#metadata.driver !== 'mysql' || this.#scopes.length < 2 || group.length || limit !== 1 || offset) return false;
    const own = new Set([from, ...joins.map((joined) => joined.source)]);
    const parts = [...(columns === 'all' ? [] : columns.map(({ of }) => of)), having, ...order.map(({ by }) => by)];

    return parts.some((part) => surelyAggregates(part, own));
  }

  #part(node: ExpressionNode, position: Position): Piece {
    const rowless = this.#rowless;
    // SECURITY: MySQL gives NULL for a query beside an aggregate that finds no row, in a column and in `having`, and an update
    // would write it. An expression around the query keeps its value: around a query of the builder, and around `sql` of the app
    // that may hold one; a row of several values in such `sql` is an error then. Inside `sql` none is added, where `in` may stand
    // before it, which takes no expression. Held by optimizer.test.ts, "keeps a query beside an aggregate …", and
    // random-queries.test.ts.
    const bare = rowless && !this.#inSql && (asksOutside(node) || (node.kind === 'sql' && asksRow(node)));

    // An expression without an aggregate keeps the value of each query in it.
    this.#rowless = rowless && mayAggregate(node);
    try {
      const piece = this.#judged(node, position);

      return bare ? { ...piece, text: `coalesce(${piece.text})` } : piece;
    } finally {
      this.#rowless = rowless;
    }
  }

  #judged(node: ExpressionNode, position: Position): Piece {
    if (HANDS_ON.has(node.kind) || node.kind === 'sql') return this.#kind(node, position);
    this.#judging++;
    try {
      return this.#kind(node, position);
    } finally {
      this.#judging--;
    }
  }

  #kind(node: ExpressionNode, position: Position): Piece {
    // Read once: what is checked is what is written.
    const { kind } = node;

    // The column names itself in the refusal of the two that ask for one.
    if (kind === 'revealed') return this.#revealed(node, position);
    if (kind === 'equals-hash') return this.#equalsHash(node, position);
    if (!mayStand(position, kind)) throw new TypeError(UNKNOWN);

    switch (kind) {
      case 'column':
        return this.#column(node, 'column', position);
      case 'constant':
        return this.#constant(node);
      case 'compare':
        return this.#compare(node, position);
      case 'logic':
        return this.#logic(node, position);
      case 'null-check': {
        const of = this.#operand(node.of, position);

        // Without a row it is an empty list, which is not NULL.
        if (of.type.class === 'rows') assertComparable(of.type, of.label);

        return condition(`${of.text} is ${node.not ? 'not ' : ''}null`, false, [of]);
      }

      case 'in':
        return this.#in(node, position);
      case 'contains':
        return this.#contains(node, position);
      case 'not': {
        const of = this.#condition(node.of, position, 'not() takes a condition');

        return condition(`not (${of.text})`, of.nullable, [of]);
      }

      case 'exists': {
        const reveals = this.#reveals;
        const { text } = this.#counted(node.query, position);

        // Whether it finds a row tells about every secret that any part of it reads.
        return { ...condition(this.#matching(`exists (${text})`, node.query), false, []), secret: this.#reveals > reveals };
      }

      case 'in-query': {
        const listed = this.#listed;

        this.#listed ||= this.#outerOn && this.#metadata.driver === 'mysql';
        try {
          const piece = this.#inQuery(node, position);

          return { ...piece, text: this.#matching(piece.text, node.query, node.left) };
        } finally {
          this.#listed = listed;
        }
      }

      case 'aggregate':
        return this.#aggregate(node, position);
      case 'coalesce':
        return this.#coalesce(node, position);
      case 'sql': {
        const reveals = this.#reveals;
        const text = this.#sqlText(node, position);

        return {
          text: `(${text})`,
          type: { class: 'sql' },
          nullable: true,
          label: 'your SQL',
          secret: this.#reveals > reveals,
          always: false,
        };
      }

      case 'select': {
        const { text, piece } = this.#oneColumn(node, position);

        return { ...piece, text: `(${text})` };
      }

      case 'related':
      case 'count-of':
      case 'has':
        return this.#relation(node, position);
      case 'rows':
        return this.#rows(node.list, node.query, node.list ? 'many()' : 'one()', position);

      case 'key':
        return this.#key(node, position);
      case 'alive':
        return this.#alive(node, position);
      case 'all':
        throw new TypeError(UNKNOWN);

      default:
        node satisfies never;
        throw new TypeError(UNKNOWN);
    }
  }

  /**
   * The query of `exists()`. SECURITY: MySQL drops the grouping there and keeps the offset, which would then skip rows and not
   * groups; SQLite does so with `distinct`. Read like a table, it keeps both.
   */
  #counted(query: SelectNode, position: Position): { readonly text: string } {
    const { text } = this.#nested(query, position);
    const { offset, distinct, group } = query;
    const grouped = offset !== undefined && (distinct || group.length > 0);

    const { driver } = this.#metadata;
    const dropped = driver === 'mysql' ? grouped : driver === 'sqlite' && distinct && offset !== undefined;

    return dropped ? { text: `select 1 from (${text}) as ${this.#dialect.quote(WRAPPED)}` } : { text };
  }

  /**
   * The rows a relation of the schema has for one row, linked by the keys the schema names. The tables get names no app can give, so
   * nothing in it hides the row outside.
   */
  #relation({ kind, of, name, trashed, query }: RelationNode, position: Position): Piece {
    const metadata = this.#metadata;
    const call = `${RELATION_CALLS[kind]}(${quotedName(name)})`;
    const outer = this.#tableOf(of);
    const found = relationIn(metadata, of, outer, name, call, kind);
    const target = query.from;

    if (target.kind !== 'related') throw new TypeError(UNKNOWN);
    const number = ++this.#relations;
    const pivot = found.pivot === undefined ? undefined : tableSource(found.pivot, `${PIVOT}${number}`, true);

    // SQLite compares by the collation of the left side, so the referenced key stands there, as in its own foreign keys. MySQL
    // needs text keys compared by the letter said, and keys of one kind; Postgres takes no foreign key between others.
    if (metadata.driver === 'sqlite') this.#checkKeys(found, outer!, call);
    const [first = false, second = false] = metadata.driver === 'mysql' ? joinKeys(found, { table: outer! }, metadata, call) : [];
    // A belongsTo refers from the row outside; every other relation to it.
    const link = pivot
      ? key(column(of, found.localKey), column(pivot, found.foreignKey), first)
      : found.kind === 'belongsTo'
        ? key(column(target, found.targetKey), column(of, found.localKey), first)
        : key(column(of, found.localKey), column(target, found.targetKey), first);
    const alive = [
      [target, found.table],
      [pivot, found.pivot],
    ] as const;
    const kept = trashed
      ? []
      : alive.flatMap(([source, table]) =>
          source && table !== undefined && metadata.softDeletes.has(table)
            ? [nullCheck(false, column(source, 'deleted_at'))]
            : [],
        );
    const linked: SelectNode = select({
      ...query,
      joins: pivot
        ? [join('inner', pivot, key(column(target, found.targetKey), column(pivot, found.relatedKey!), second)), ...query.joins]
        : query.joins,
      where: logic('and', [link, ...kept, ...(query.where ? [query.where] : [])]),
    });

    this.#related.set(target, { table: found.table, alias: `${RELATED}${number}` });
    try {
      if (kind === 'related') {
        const list = found.kind === 'hasMany' || found.kind === 'belongsToMany';
        const order = list ? [...linked.order, ...this.#byKey(target, found.table, linked.order)] : linked.order;

        return this.#rows(list, select({ ...linked, order }), call, position);
      }

      const reveals = this.#reveals;
      // Which rows are counted, and in which order they were, is no matter of a number.
      const of = kind === 'count-of' ? aggregate('count') : column(target, found.targetKey);
      const { text } = this.#select(select({ ...linked, columns: [output('n', of)], order: [] }), position);
      // A number of rows, or whether there is one, tells about every secret that chose them.
      const secret = this.#reveals > reveals;

      return kind === 'count-of'
        ? { text: `(${text})`, type: COUNT, nullable: false, label: call, secret, always: false }
        : { ...condition(this.#matching(`exists (${text})`, query), false, []), secret };
    } finally {
      this.#related.delete(target);
    }
  }

  /**
   * The primary key after the order that was asked for: rows equal in that come the same way on every database, and under a limit.
   * A part of it that nothing sorts by, a secret among them, is left out: the app asked for no order by it.
   */
  #byKey(target: Source, table: string, given: readonly OrderNode[]): OrderNode[] {
    const { primaryKeys, secrets } = this.#metadata;

    return (primaryKeys.get(table) ?? [])
      .filter((name) => !secrets.get(table)?.has(name) && this.#sortable(table, name))
      .map((name) => order(column(target, name), 'asc'))
      .filter(({ by }) => !given.some((other) => same(other.by, by)));
  }

  #sortable(table: string, name: string): boolean {
    const { managed, driver } = this.#metadata;
    const { class: of } = columnTypeOf(columnTypeName(this.#metadata, table, name), managed ? 'pgsql' : driver);

    return of !== 'json' && of !== 'other';
  }

  /** What a select finds, as one value. Every cell goes in by its place, so no name of the app becomes a key of the JSON. */
  #rows(list: boolean, query: SelectNode, label: string, position: Position): Piece {
    const { quote, json } = this.#dialect;
    const placed = list && query.order.length > 0;
    const opaque = this.#opaque;

    // Loaded rows decide nothing, and MySQL takes no `rand()` in the order of a window.
    this.#opaque = false;
    const { text, outputs } = this.#nested(
      list ? query : select({ ...query, limit: Math.min(query.limit ?? 1, 1) }),
      below(position, 'relation'),
      { placed },
    );

    this.#opaque = opaque;
    const read = (name: string) => `${quote(ROWS)}.${quote(name)}`;

    checkFolded(outputs);
    const cells = outputs.map(({ name, piece }) => json.value(read(name), piece.type.class));
    const row = json.list(placed ? [read(PLACED), ...cells] : cells);

    return {
      text: `(select ${json.rows(row)} from (${text}) as ${quote(ROWS)})`,
      type: {
        class: 'rows',
        rows: { list, placed, outputs: outputs.map(({ name, piece }) => ({ name, type: piece.type, nullable: piece.nullable })) },
      },
      nullable: false,
      label,
      secret: false,
      always: false,
    };
  }

  /**
   * Where the key that references is a number and the referenced one is not, SQLite reads the text of the second as a number,
   * so '05' and '5.0' would both find the row of 5. The other way round its foreign keys read it so themselves.
   */
  #checkKeys(relation: Relation, outer: string, call: string): void {
    const declared = ([table, column]: [string, string]) => columnTypeName(this.#metadata, table, column);
    // A managed connection names the Postgres type, and SQLite declared the same word but for bytes.
    const numeric = (type: string) => sqliteAffinity(this.#metadata.managed && type === 'bytea' ? 'blob' : type) === 'numeric';
    const { kind, pivot, table, foreignKey, relatedKey, localKey, targetKey } = relation;
    const inside: [string, string] = [table, targetKey];
    const outside: [string, string] = [outer, localKey];
    /** Each the key that references and the one it references. */
    const pairs: [[string, string], [string, string]][] =
      pivot !== undefined
        ? [
            [[pivot, foreignKey], outside],
            [[pivot, relatedKey!], inside],
          ]
        : [kind === 'belongsTo' ? [outside, inside] : [inside, outside]];
    const refuse = (message: string): never => {
      throw new UnsupportedDriverError(withCode('D29', `${message} Give both columns the same type.`));
    };

    for (const [child, referenced] of pairs) {
      const [a, b] = [declared(child), declared(referenced)];
      const joins = `${call} joins ${child.join('.')} to ${referenced.join('.')} on SQLite,`;

      // A STRICT table keeps the text of such a column, any other takes it for a number: the type alone does not say which.
      if ([a, b].some((type) => type.toLowerCase() === 'any'))
        refuse(`${joins} and a key declared any is refused: the type alone does not say whether SQLite keeps its text.`);
      if (numeric(a) && !numeric(b))
        refuse(
          `${joins} where ${child.join('.')} is a number by its declared type and ${referenced.join('.')} is not: '05' and '5.0' there would both find 5, so the join could attach the rows of another owner.`,
        );
    }
  }

  /** Two key columns of a relation. What a foreign key joins is of one kind where the database compares it so; `#relation` sees to the rest. */
  #key({ left: a, right: b, exact }: KeyNode, position: Position): Piece {
    const [left, right] = [this.#column(columnNode(a), 'column', position), this.#column(columnNode(b), 'column', position)];
    const letters = ({ text }: Piece) => `${EXACT_KEY[0]}${text}${EXACT_KEY[1]}`;
    // Each column stands bare on one side, so an index on either serves.
    const text = exact
      ? `(${left.text} = ${letters(right)} and ${letters(left)} = ${right.text})`
      : `${left.text} = ${right.text}`;

    return condition(text, left.nullable || right.nullable, [left, right]);
  }

  #alive({ of }: AliveNode, position: Position): Piece {
    if (!this.#metadata.softDeletes.has(of.table)) return { ...condition('1 = 1', false, []), always: true };
    const deleted = this.#column({ kind: 'column', source: of, name: 'deleted_at' }, 'column', position);

    return condition(`${deleted.text} is null`, false, [deleted]);
  }

  #constant({ value }: ConstantNode): Piece {
    const type = typeOfConstant(value);
    const form = value === null ? undefined : valueForm(value, type, this.#dialect);
    // A truth value and NULL are known without a row, unlike a bound value.
    const known = this.#opaque && this.#judging > 0;
    const text = !form
      ? known
        ? 'if(rand() < 0, 0, null)'
        : 'null'
      : form.kind === 'value'
        ? form.write(this.#bind(form.value))
        : known && typeof value === 'boolean'
          ? unread(value)
          : form.kind === 'text'
            ? form.text
            : '';

    return { text, type, nullable: value === null, label: 'constant()', secret: false, always: false };
  }

  /** The one part a query reads a secret with. */
  #revealed({ of }: RevealedNode, position: Position): Piece {
    const piece = this.#column(columnNode(of), 'revealed', position);

    this.#reveals++;
    this.#asked = true;

    return { ...piece, secret: true };
  }

  #equalsHash({ of, hash }: EqualsHashNode, position: Position): Piece {
    const column = this.#column(columnNode(of), 'equals-hash', position);
    const { value } = hash;

    if (column.type.class !== 'text' && column.type.class !== 'bytes')
      throw new TypeError(
        `equalsHash() compares a hash kept as text or bytes, and ${column.label} holds ${holds(column.type)}, so the query was not sent.`,
      );
    checkHash(value);
    this.#asked = true;
    this.#hashes++;

    const same = `${column.text} = ${this.#bind(bound(value, column.type, column.label, this.#dialect))}`;

    // No part of it is a secret: whoever asks holds the hash, and nobody can work towards one. Never NULL, which would tell
    // that the column holds nothing, whatever the schema says: SQLite takes NULL in a text primary key.
    return condition(`(${column.text} is not null and ${this.#alone(of, same, true, position)})`, false, []);
  }

  #sqlText({ texts, parts }: SqlNode, position: Position): string {
    this.#appText = true;
    // What the text reads is not known.
    if (this.#beyond) this.#beyond.found = true;
    checkSql(texts, this.#metadata.driver);
    const scope = this.#scopes.at(-1);

    if (texts.length !== parts.length + 1) throw new TypeError(UNKNOWN);
    if (scope) scope.free++;
    this.#inSql++;
    try {
      let text = texts[0]!;

      for (const [index, part] of parts.entries()) {
        const after = texts[index + 1]!;

        // SECURITY: only a length that the app says right around the value counts for it, see #uncut.
        const sized = SIZED.test(texts[index]!) && LENGTH.test(after);

        text += joined(text, this.#sqlPart(part, position, sized), after) + after;
      }

      return text;
    } finally {
      this.#inSql--;
      if (scope) scope.free--;
    }
  }

  #sqlPart(part: ExpressionNode | ParamNode | null, position: Position, sized: boolean): string {
    if (part === null) return this.#bind(null);
    if (part.kind === 'param') {
      const value = unchecked(part.value, this.#dialect);

      if (!sized && this.#cuts(value)) refuseLong();

      return this.#bind(value);
    }

    // A cast of MySQL has a collation of its own, which the column beside it in the app's text would have to give way to.
    if (part.kind === 'constant' && part.value !== null && this.#metadata.driver === 'mysql') {
      const form = valueForm(part.value, typeOfConstant(part.value), this.#dialect);

      if (form.kind === 'value') {
        if (!sized && this.#cuts(form.value)) refuseLong();

        return this.#bind(form.value);
      }
    }

    // The app's text can read a query like a table or as a list, so any number of columns is right.
    if (part.kind === 'select' && mayStand(position, 'select')) {
      const { text, outputs } = this.#nested(part, position);

      for (const { piece } of outputs) if (piece.type.class === 'rows') assertComparable(piece.type, piece.label);
      // MySQL takes no limit in what `in` or `any` reads, and a sealed one has one: read by a select of its own it stands there too.
      const list = this.#metadata.driver === 'mysql' && isBareWhole(part) && chainOf(part.from).operators.some(losesRows);

      return `(${
        list
          ? this.#read(
              outputs.map(({ name }) => name),
              text,
              [],
            )
          : this.#unjoined(text, part)
      })`;
    }

    const { written: piece, outers } = this.#watched(() => this.#operand(part, position));

    // The form they travel in is ours, and may be another tomorrow.
    if (piece.type.class === 'rows') assertComparable(piece.type, piece.label);

    // SECURITY: the app's text may put it left of `in`, where MySQL finds nothing by the bare `min()`. Held by groups.test.ts.
    return part.kind === 'column' && outers ? `if(true, ${piece.text}, null)` : piece.text;
  }

  /**
   * What `write` gives, and whether it wrote a grouped column of one of the `outside` selects as the smallest of its group: by
   * default those around this one.
   */
  #watched<Written>(write: () => Written, outside = this.#scopes.slice(0, -1)): { written: Written; outers: boolean } {
    const leasts = outside.map((scope) => scope.leasts);
    const written = write();

    return { written, outers: outside.some((scope, index) => scope.leasts !== leasts[index]) };
  }

  #aggregate({ name: given, of }: AggregateNode, position: Position): Piece {
    const name = word(AGGREGATES, given);
    const scope = this.#scopes.at(-1);

    if (!scope?.result)
      throw new TypeError(
        `${name}() is computed from the rows that where(), on and groupBy() choose, so it cannot stand there: use having(). The query was not sent.`,
      );
    if (scope.argument)
      throw new TypeError(
        `${name}() stands inside another aggregate: compute the inner one in a query of its own and read that with from(). The query was not sent.`,
      );
    if (!of) {
      if (name !== 'count') throw new TypeError(UNKNOWN);

      return { text: 'count(*)', type: COUNT, nullable: false, label: 'count()', secret: false, always: false };
    }

    const argument = (scope.argument = { own: false, outer: false });
    let piece: Piece;

    try {
      piece = this.#expression(of, below(position, 'aggregate'));
    } finally {
      scope.argument = undefined;
    }

    // It would be an aggregate of the outer query, or fail, by the database.
    if (argument.outer && !argument.own)
      throw new TypeError(
        `${name}() names only columns of the query around its own, whose rows it would not read. The query was not sent.`,
      );
    // Counted, the rows of a relation are one value that is always there.
    if (piece.type.class === 'rows') assertComparable(piece.type, piece.label);
    const label = `${name}() of ${piece.label}`;
    const made = { text: `${name}(${piece.text})`, label, secret: piece.secret, always: false };

    if (name === 'count') return { ...made, type: COUNT, nullable: false };
    // Without a group there can be no row to compute from.
    const nullable = piece.nullable || !scope.groups.length;
    const { type } = piece;

    if (name === 'sum') {
      if (type.class !== 'integer' && type.class !== 'decimal' && type.class !== 'float')
        throw new TypeError(
          type.class === 'sql'
            ? 'sum() takes a column, since the databases give a sum in different forms and nobody knows what your SQL gives. Write the whole sum in sql`…`, with a cast. The query was not sent.'
            : `sum() adds numbers, and ${piece.label} holds ${holds(type)}. The query was not sent.`,
        );

      // SQLite adds decimals as floating point numbers: rounded here, the sum compares and groups as the decimal it stands for.
      // Whole ones it adds exactly, and `round()` would make a floating point number of them.
      const text =
        type.class === 'decimal' && type.scale && this.#dialect.decimalDigits ? `round(${made.text}, ${type.scale})` : made.text;

      return { ...made, text, type: type.class === 'integer' ? SUM : summedType(type), nullable };
    }

    if (!ORDERED.has(type.class))
      throw new TypeError(
        `${name}() takes numbers, text, times and dates, and ${piece.label} holds ${holds(type)}. The query was not sent.`,
      );

    return { ...made, type, nullable };
  }

  /**
   * A value bound beside another one in `coalesce()`. Where a select keeps its rows, a long one needs its
   * length said to stay whole, which columns.test.ts holds. The collation is said too: that of the cast would not go with every column, and there text is compared by it anyway.
   */
  #uncut(value: unknown): string {
    if (!this.#cuts(value)) return this.#bind(value);
    if (this.#inSql) refuseLong();
    const placeholder = this.#bind(value);

    return value instanceof Uint8Array
      ? `cast(${placeholder} as binary(${value.length}))`
      : `cast(${placeholder} as char(${[...(value as string)].length})) collate utf8mb4_0900_bin`;
  }

  /** Whether the value needs its length said where it stands, in what a select keeps. */
  #cuts(value: unknown): boolean {
    if (this.#metadata.driver !== 'mysql' || !this.#kept || this.#judging) return false;
    if (value instanceof Uint8Array) return value.length > 65_535;

    // Code points, of 4 bytes each at most; the length is at least their number.
    return typeof value === 'string' && value.length > MOST_LETTERS && [...value].length > MOST_LETTERS;
  }

  #coalesce({ of, fallback: given }: CoalesceNode, position: Position): Piece {
    // As in a comparison, a `constant()` is the value it is.
    const fallback = given.kind === 'constant' && given.value !== null ? param(given.value) : given;
    const left = this.#expression(of, position);

    assertComparable(left.type, left.label);
    if (fallback.kind === 'param') {
      const value = bound(fallback.value, left.type, left.label, this.#dialect);
      const { scale } = left.type;
      let { type } = left;
      let second: string;

      if (type.class === 'decimal') {
        const text = decimalText(value as string, scale!, left.label);
        const digits = wholeDigits(text) + scale!;

        // The cast below would clamp it without a word.
        if (this.#metadata.driver === 'mysql' && digits > MOST_DIGITS)
          throw new TypeError(
            `${left.label} has ${scale} digits after the point, and MySQL keeps ${MOST_DIGITS - scale!} before it: the value beside it has more than the ${MOST_DIGITS - scale!} digits before the point, so the query was not sent.`,
          );
        type = { ...type, digits: Math.max(type.digits!, digits) };
        second = this.#dialect.decimal(this.#bind(text), scale!);
      } else second = this.#uncut(value);

      return {
        ...left,
        type,
        text: `coalesce(${left.text}, ${second})`,
        nullable: false,
        label: `coalesce() of ${left.label}`,
        always: false,
      };
    }

    const right = this.#expression(fallback, position);

    return {
      text: `coalesce(${left.text}, ${right.text})`,
      type: merged(left.type, right.type, [left.label, right.label]),
      nullable: left.nullable && right.nullable,
      label: `coalesce() of ${left.label}`,
      secret: left.secret || right.secret,
      always: false,
    };
  }

  #inQuery({ left: of, query }: InQueryNode, position: Position): Piece {
    const mark = this.#parameters.length;
    const { written, outers } = this.#watched(() => this.#operand(of, position));
    // SECURITY: a query left of `in` stands in `if()` for the right rows, also where MySQL makes no join of the `in`. So does a
    // grouped column of a query around this one: MySQL finds nothing by its bare `min()`. Held by groups.test.ts.
    const nulled = this.#metadata.driver === 'mysql' && (holdsQuery(of) || (of.kind === 'column' && outers));
    const kept = (piece: Piece): Piece => (nulled ? { ...piece, text: `if(true, ${piece.text}, null)` } : piece);
    let left = kept(written);
    const [between, bared, named] = [this.#parameters.length, this.#bared, this.#frame?.named.size];
    // Seen from the query of the list, the select with this `in()` is outside too.
    const listed = this.#watched(() => this.#oneColumn(query, position), [...this.#scopes]);
    let inner = listed.written;
    const { quote, instant, limitInList, uuidAsText } = this.#dialect;
    const [type, other] = alike(left.type, inner.piece.type);

    comparable(type, other, [left.label, inner.piece.label]);
    const from: readonly Piece[] = [left, inner.piece];
    const wrapped = (select: string) => `select ${select} from (${inner.text}) as ${quote(WRAPPED)}`;
    // SECURITY: needed for the right rows of `not()` around it: what may be NULL is compared as SQL says. Held by sets-writes.test.ts,
    // "finds what in() and its not() say of queries put together …".
    const unsure = this.#metadata.driver === 'mysql' && readsWhole(query);
    const read = `${quote(WRAPPED)}.${quote(inner.name)}`;
    const column = unsure ? `if(true, ${read}, null)` : read;

    if (instant && type.class === 'time') {
      this.#parameters.length = mark;
      left = kept({ ...left, text: this.#instant(of, position) });
      inner = this.#oneColumn(query, position);

      return condition(`${left.text} in (${wrapped(instant(() => column))})`, true, from);
    }

    // The forms a list looks for, made of what the query gives: it is written once, and the left side stays bare for its index.
    if (uuidAsText && type.class === 'uuid') {
      // SECURITY: over such a list of UUIDs, MySQL finds no row by the bare `min()` of a group outside that is grouped by two
      // columns or more. So each `min()` of a group around this `in()` stands in `if()` inside the query of the list, and not the `in`
      // itself, which would then read its table for each group without the index of the column. Held by groups.test.ts and random-queries.test.ts.
      if (listed.outers) {
        const [around, outerList] = [this.#aroundList, this.#outerList];

        this.#parameters.length = between;
        // The first writing took the one comparison that stays as written, and the second is the one that is sent. A query with a
        // name that the first one wrote is kept, and that comparison may stand in it.
        if (this.#frame?.named.size === named) this.#bared = bared;
        this.#aroundList = this.#scopes.length;
        // SECURITY: MySQL 8.4 hash-joins an outer join of such a list again for each row outside and misses rows: groups.test.ts.
        this.#outerList ||= hasOuterJoin(query);
        inner = this.#oneColumn(query, position);
        this.#aroundList = around;
        this.#outerList = outerList;
      }

      const form = `${quote(FORMS)}.${quote('n')}`;
      const forms = `case ${form} when 0 then ${column} when 1 then lower(${column}) else upper(${column}) end`;
      const numbers = `(select 0 as ${quote('n')} union all select 1 union all select 2) as ${quote(FORMS)}`;

      return condition(`${left.text} in (${wrapped(forms)} cross join ${numbers})`, true, from);
    }

    const limited = !limitInList && (query.limit !== undefined || query.offset !== undefined);

    return condition(`${left.text} in (${limited || unsure ? wrapped(column) : inner.text})`, true, from);
  }

  #operand(node: ExpressionNode, position: Position): Piece {
    const piece = this.#expression(node, position);

    return BRACKETED.has(node.kind) ? piece : { ...piece, text: `(${piece.text})` };
  }

  #compare(node: CompareNode, position: Position): Piece {
    let { operator, left: of, right } = node;

    // A `constant()` beside something is the value it is, bound as for the other side: a cast would bring a collation of its own on
    // MySQL, and the comparison would not be the one of the column.
    if (of.kind === 'constant' && of.value !== null && right.kind !== 'param' && right.kind !== 'constant')
      [operator, of, right] = [MIRRORED[operator], right, of];
    if (right.kind === 'constant' && right.value !== null) right = param(right.value);
    const sign = word(OPERATORS, operator);
    const mark = this.#parameters.length;
    const left = this.#operand(of, position);
    const { instant, uuidAsText } = this.#dialect;

    if (right.kind === 'param') {
      const type: ColumnType = left.type.class === 'sql' && right.value instanceof Date ? { class: 'time' } : left.type;

      if (instant && type.class === 'time') {
        const value = bound(right.value, type, left.label, this.#dialect) as string;

        this.#parameters.length = mark;

        return this.#instants(of, left, operator, value, position);
      }

      const uuids = uuidAsText && type.class === 'uuid';
      const value = bound(right.value, type, left.label, this.#dialect) as string;

      if (uuids && operator === 'eq') {
        const any = this.#anyForm(left, [[right.value as string, value]]);

        return { ...any, text: this.#alone(of, any.text, true, position) };
      }

      if (uuids && operator === 'ne') return condition(`lower(${left.text}) <> ${this.#bind(value)}`, left.nullable, [left]);
      // The stored text sorts by its letter case, and lower case is what an order can be written against.
      if (uuids && operator !== 'eq' && right.value !== value)
        throw new TypeError(
          `${left.label} holds UUIDs kept as text and cannot be ordered against a UUID with capitals: write it in lower case. The query was not sent.`,
        );

      const serves = operator !== 'ne' && fits(type, value);
      const text = this.#alone(of, `${left.text} ${sign} ${this.#operandOf(type, value)}`, serves, position);

      return condition(text, left.nullable, [left]);
    }

    const other = this.#operand(right, position);
    const [type, otherType] = alike(left.type, other.type);
    const nullable = left.nullable || other.nullable;

    comparable(type, otherType, [left.label, other.label]);
    if (instant && type.class === 'time') {
      this.#parameters.length = mark;
      const first = this.#instant(of, position);

      return condition(`${first} ${sign} ${this.#instant(right, position)}`, true, [left, other]);
    }

    return uuidAsText && type.class === 'uuid' && operator === 'ne'
      ? condition(`lower(${left.text}) <> lower(${other.text})`, nullable, [left, other])
      : condition(`${left.text} ${sign} ${other.text}`, nullable, [left, other]);
  }

  /** A value beside what it is compared with. */
  #operandOf(type: ColumnType, value: unknown): string {
    const placeholder = this.#bind(value);

    return type.class === 'decimal' ? this.#dialect.decimalOperand(placeholder) : placeholder;
  }

  /** A UUID may be stored in either letter case: the given form, lower case and upper case are each looked for. */
  #anyForm(left: Piece, values: readonly (readonly [given: string, lower: string])[]): Piece {
    const forms = [...new Set(values.flatMap(([given, lower]) => [given, lower, lower.toUpperCase()]))];
    const list = forms.map((form) => this.#bind(form)).join(', ');

    return condition(`${left.text} ${forms.length === 1 ? `= ${list}` : `in (${list})`}`, left.nullable, [left]);
  }

  /** A comparison of a time with a value by their instant. A stored text that is no time gives NULL. */
  #instants(of: ExpressionNode, left: Piece, operator: Comparison, value: string, position: Position): Piece {
    const bounds = this.#bounds(of, position, operator === 'ne' ? [] : [value], {
      from: operator === 'eq' || operator === 'gt' || operator === 'gte',
      until: operator === 'eq' || operator === 'lt' || operator === 'lte',
    });
    const test = `${this.#instant(of, position)} ${word(OPERATORS, operator)} ${this.#bind(value)}`;

    return condition(`(${[...bounds, test].join(' and ')})`, true, [left]);
  }

  /**
   * The instant of a time. The dialect writes what it reads many times over: a column as it is, so that nothing stands between it
   * and the row, and anything else once, in a select of its own, or a query in it would grow with every level.
   */
  #instant(of: ExpressionNode, position: Position): string {
    const { quote, instant } = this.#dialect;

    if (isBare(of)) return instant!(() => this.#operand(of, position).text);
    const column = `${quote(OPERAND)}.${quote('x')}`;

    return `(select ${instant!(() => column)} from (select ${this.#expression(of, position).text} as ${quote('x')}) as ${quote(OPERAND)})`;
  }

  /**
   * Coarse bounds on the bare column, so that an index still serves. A stored offset is below a day, so the day of the stored
   * text is at most one off the day of its instant, and a day that does not exist is read as up to three later (February 31 is
   * March 3): from four days before the earliest value to before the second day after the latest.
   */
  #bounds(of: ExpressionNode, position: Position, values: readonly string[], sides: { from: boolean; until: boolean }): string[] {
    // No index serves what is computed.
    if (!values.length || !isBare(of)) return [];
    const write = () => this.#operand(of, position).text;
    const sorted = values.toSorted();
    const low = sides.from ? dayFrom(sorted[0]!, -4) : undefined;
    const high = sides.until ? dayFrom(sorted.at(-1)!, 2) : undefined;
    const bounds: string[] = [];

    if (low !== undefined) bounds.push(`${write()} >= ${this.#bind(low)}`);
    if (high !== undefined) bounds.push(`${write()} < ${this.#bind(high)}`);

    return bounds;
  }

  /** The only place that writes a column, so every one is checked: also one of a part that is dropped again, or written twice. */
  #column({ source, name }: ColumnNode, naming: Naming, position: Position): Piece {
    let found: Entry | undefined;
    let level = this.#scopes.length;

    while (level > 0 && !found) {
      const { sources, visible } = this.#scopes[--level]!;

      found = sources.slice(0, visible).find((entry) => entry.source === source);
    }

    if (!found) leaked(quotedName(`${source.kind === 'source' ? source.table : source.alias}.${name}`));
    const { alias, reads, nullable } = found;
    // In the lists of an insert and an update a column stands without its table.
    const plain = `${position === 'target' ? '' : `${this.#dialect.quote(alias)}.`}${this.#dialect.quote(name)}`;
    const text = this.#metadata.driver === 'mysql' ? this.#inHaving(plain, level, source, name) : plain;

    if (this.#reading?.source === source) this.#reading.columns.add(name);
    if (this.#beyond && !(this.#into?.source === source && this.#beyond.keys.has(name))) this.#beyond.found = true;

    if (reads.kind === 'derived') {
      const inner = reads.columns.get(name);
      const label = source.kind === 'combined' ? `${quotedName(name)} of ${source.operator}()` : `${alias}.${name}`;

      if (!inner && source.kind === 'combined') unknownOutput(source.operator, name, reads.columns);
      if (!inner)
        throw new TypeError(
          `The query ${quotedName(alias)} selects no column ${quotedName(name)}, so the query was not sent.${hint(reads.columns, name)}`,
        );
      checkNamed(inner.secret, label, naming, position, 'from a query');
      this.#judge(level, source, name, label);

      return { text, type: inner.type, nullable: nullable || inner.nullable, label, secret: false, always: false };
    }

    const metadata = this.#metadata;
    const { table } = reads;
    const type = columnTypeName(metadata, table, name);

    checkColumn(metadata, table, name, naming, position);
    if (this.#excluded?.source === source && !this.#excluded.given.has(name))
      throw new TypeError(
        `${quotedName(`${EXCLUDED}.${name}`)} is read by doUpdate(), and a row of this insert leaves that column out: give it a value in every row. The query was not sent.`,
      );
    this.#judge(level, source, name, `${table}.${name}`);

    return {
      text,
      // A managed connection names the Postgres type, whatever its driver.
      type: columnTypeOf(type, metadata.managed ? 'pgsql' : metadata.driver),
      nullable: nullable || (metadata.nullable.get(table)?.has(name) ?? true),
      label: `${table}.${name}`,
      secret: false,
      always: false,
    };
  }

  /**
   * A column on MySQL where a `having` is written: it finds no grouped one that is not selected beside another of its name, and
   * none of a row outside that is selected later.
   */
  #inHaving(text: string, level: number, source: Source, name: string): string {
    const scope = this.#scopes[level]!;
    const { having, groups, argument } = scope;
    const grouped = groups.some((by) => by.kind === 'column' && by.source === source && by.name === name);

    // An aggregate takes no other one inside it: one of the column's own select. Inside one of a query in it, the column
    // without `min()` would be that of another group.
    if (having && grouped && !argument) {
      // Inside an aggregate of a query in it, this `min()` stands inside that one: also for the selects around this one, which
      // then take no aggregate around what holds it.
      const within = this.#scopes.slice(level + 1).some((inner) => inner.argument);

      for (const counted of within ? this.#scopes.slice(0, level + 1) : [scope]) counted.leasts++;

      return level < this.#aroundList ? `if(true, ${smallest(text)}, null)` : smallest(text);
    }

    return this.#scopes.slice(level + 1).some((inner) => inner.having) ? `(select ${text})` : text;
  }

  /** Refuses a column that a group does not have one value of: SQLite would answer with that of any row. */
  #judge(level: number, source: Source, name: string, label: string): void {
    for (const [at, { argument }] of this.#scopes.entries()) {
      if (!argument) continue;
      if (level === at) argument.own = true;
      else if (level < at) argument.outer = true;
    }

    const { result, grouped, groups, free, argument } = this.#scopes[level]!;

    if (!result || !grouped || free || argument) return;
    if (groups.some((by) => by.kind === 'column' && by.source === source && by.name === name)) return;
    throw new TypeError(
      `${label} has many values in one row of a query with groupBy() or an aggregate: name it in groupBy(), or compute one value with fn.min(), fn.max() or fn.sum(). The query was not sent.`,
    );
  }

  #condition(node: ExpressionNode, position: Position, takes: string): Piece {
    let piece: Piece;
    const choice = this.#choice;

    if (choice === false) this.#choice = node.kind === 'not' || (node.kind === 'logic' && node.operator === 'or');
    this.#judging++;
    try {
      piece = this.#expression(node, position);
    } finally {
      this.#judging--;
      this.#choice = choice;
    }

    // MySQL and SQLite would take a number as true.
    if (piece.type.class !== 'boolean' && piece.type.class !== 'sql')
      throw new TypeError(`${takes}, and ${piece.label} holds ${holds(piece.type)}.`);

    // SECURITY: a query in an `on` of an outer join is hidden too, see #hiding. `exists` and `in` of a query have their own `if`,
    // and the parts of the others pass here by themselves.
    const answered = this.#outerOn && !['exists', 'in-query', 'has', 'not', 'logic'].includes(node.kind) && holdsQuery(node);

    // A boolean column is compared with `true` by standing there.
    const text =
      answered && this.#metadata.driver === 'mysql'
        ? `if(true, ${piece.text}, null)`
        : this.#alone(node, piece.text, false, position);

    return { ...piece, text: this.#unjudged(node, text) };
  }

  /**
   * SECURITY: hides a comparison of a column with a value, see #hiding. One comparison of a statement stays as written, which is
   * what an index can serve.
   */
  #alone(of: ExpressionNode, text: string, serves: boolean, position: Position): string {
    if (!this.#opaque || position !== 'condition' || !isBare(of)) return text;
    // Only a column of a table has an index to serve it, and a name of a query may stand for a linked column.
    if (
      serves &&
      !this.#bared &&
      of.kind === 'column' &&
      of.source.kind === 'source' &&
      !this.#linked.has(of.name) &&
      !this.#frame!.linked.has(of.name)
    ) {
      this.#bared = true;

      return text;
    }

    return unknowable(text);
  }

  /**
   * The parts of the outer `and`. `where` leaves out those that leave out nothing; `having` keeps them, or a query that only
   * they aggregate would be one of rows.
   */
  #where(node: ExpressionNode | undefined, position: Position, method: 'where' | 'having'): string | undefined {
    if (!node) return undefined;
    // An `and` without a part stays whole, so that it is refused and not left out.
    const parts = node.kind === 'logic' && node.operator === 'and' && node.parts.length ? node.parts : [node];
    const texts = parts
      .map((part) => {
        const piece = this.#clause(part, position, `${method}() takes a condition`);

        // SECURITY: a query that names no row outside is hidden with more than `if(true, …)`, which the right rows of a joined query
        // need, see #hiding.
        const alone = this.#emptyable > 0 && this.#metadata.driver === 'mysql' && runsAlone(part);

        return alone ? { ...piece, text: unknowable(piece.text) } : piece;
      })
      .filter((piece) => method === 'having' || !piece.always)
      .map((piece) => piece.text);

    return texts.length > 1 ? `(${texts.join(' and ')})` : texts[0];
  }

  /** A condition of an `on`, `where` or `having`, or a part of its outer `and`. */
  #clause(node: ExpressionNode, position: Position, takes: string): Piece {
    const choice = this.#choice;

    this.#choice = false;
    try {
      return this.#condition(node, position, takes);
    } finally {
      this.#choice = choice;
    }
  }

  /**
   * SECURITY: an `or` or a `not` that asks a side an outer join can leave without a row needs this for the right rows, see
   * #hiding. The comparison is hidden and not the `or` around it. SQL of the app may hold an `or` itself. Held by
   * random-queries.test.ts on MySQL 9.7.
   */
  #unjudged(node: ExpressionNode, text: string): string {
    const hidden =
      this.#choice !== undefined &&
      node.kind !== 'logic' &&
      node.kind !== 'not' &&
      (this.#choice || holdsSql(node)) &&
      this.#emptiable.size > 0 &&
      namesOneOf(node, this.#emptiable);

    return hidden && !text.startsWith(UNKNOWABLE) ? this.#hidden(text) : text;
  }

  /**
   * The text inside an `if()` that MySQL does not look into. `rand()` stands in it only where the select runs once; elsewhere the
   * condition of the `if()` is one that is the same for the whole statement. Writes need that: optimizer.test.ts, "hides with
   * rand() only in a select that runs once".
   */
  #hidden(text: string): string {
    return this.#once ? unknowable(text) : unjudged(text);
  }

  /**
   * The text of a condition that holds always or never, for one whose operand is left out. An aggregate in that operand makes
   * the query one of a single row, so the text has to hold one too.
   */
  #constantly(of: ExpressionNode, holds: boolean): string {
    if (holdsAggregate(of)) return holds ? 'count(*) >= 0' : 'count(*) < 0';
    if (this.#opaque) return unread(holds);

    return holds ? '1 = 1' : '1 = 0';
  }

  #logic({ operator: given, parts }: LogicNode, position: Position): Piece {
    const operator = word(LOGIC, given);

    if (!parts.length) throw new TypeError(`An "${operator}" without a part is no condition, so the query was not sent.`);
    const pieces = parts.map((part) => this.#condition(part, position, `${operator}() takes a condition`));
    const text = pieces.map((piece) => piece.text).join(` ${operator} `);

    return condition(
      pieces.length > 1 ? `(${text})` : text,
      pieces.some((piece) => piece.nullable),
      pieces,
    );
  }

  #in(node: InNode, position: Position): Piece {
    const { left: of, values, not } = node;
    const mark = this.#parameters.length;
    const left = this.#operand(of, position);

    assertComparable(left.type, left.label);
    if (writesNoOperand(node)) {
      // Postgres and MySQL take no empty list. The left side was written to be checked, and is dropped.
      this.#parameters.length = mark;

      return condition(this.#constantly(of, not), false, [left]);
    }

    // Beside SQL of the app a `Date` says that it is a time: then every value has to be one.
    const type: ColumnType =
      left.type.class === 'sql' && values.some(({ value }) => value instanceof Date) ? { class: 'time' } : left.type;
    const checked = values.map(({ value }) => bound(value, type, left.label, this.#dialect));
    const keyword = not ? 'not in' : 'in';
    const list = (given: readonly unknown[]) => given.map((value) => this.#operandOf(type, value)).join(', ');

    if (this.#dialect.instant && type.class === 'time') {
      this.#parameters.length = mark;
      const bounds = this.#bounds(of, position, not ? [] : (checked as string[]), { from: true, until: true });
      const test = `${this.#instant(of, position)} ${keyword} (${list(checked)})`;

      return condition(`(${[...bounds, test].join(' and ')})`, true, [left]);
    }

    if (this.#dialect.uuidAsText && left.type.class === 'uuid') {
      const lower = checked as string[];

      if (!not) {
        const any = this.#anyForm(
          left,
          values.map(({ value }, index) => [value as string, lower[index]!]),
        );

        return { ...any, text: this.#alone(of, any.text, true, position) };
      }

      return condition(`lower(${left.text}) not in (${list([...new Set(lower)])})`, left.nullable, [left]);
    }

    const serves = !not && checked.every((value) => fits(type, value));
    const text = this.#alone(of, `${left.text} ${keyword} (${list(checked)})`, serves, position);

    return condition(text, left.nullable, [left]);
  }

  #contains(node: ContainsNode, position: Position): Piece {
    const { of, text } = node;
    const mark = this.#parameters.length;
    const column = this.#operand(of, position);

    assertComparable(column.type, column.label);
    if (column.type.class !== 'text' && column.type.class !== 'sql')
      throw new TypeError(`contains() searches text, and ${column.label} holds ${holds(column.type)}.`);
    if (writesNoOperand(node)) {
      this.#parameters.length = mark;

      return { ...condition(this.#constantly(of, true), false, [column]), always: true };
    }

    const { needle, pairs } = foldSearch(text);
    // The small letters outside ASCII that have capitals, with these.
    const letters = new Map<string, string[]>();

    for (const [capital, small] of pairs) {
      if (small.codePointAt(0)! < 0x80) continue;
      const capitals = letters.get(small);

      if (capitals) capitals.push(capital);
      else letters.set(small, [capital]);
    }

    // Each one nests the column deeper in `replace`, which costs for every row.
    if (letters.size > MAX_LETTERS)
      throw new TypeError(
        `contains() searches at most ${MAX_LETTERS} different letters outside ASCII that have a capital, so the query was not sent.`,
      );
    this.#parameters.length = mark;
    const write = () => this.#operand(of, position).text;
    // A row without one of the letters is turned down before its text is folded.
    const tests = [...letters].map(([small, capitals]) => {
      const found = [small, ...capitals].map((letter) => this.#dialect.holds(write, () => this.#bind(letter)));

      return `(${found.join(' or ')})`;
    });
    const searched = write();
    const cuts = this.#dialect.cutsAt.filter(([letter]) => !pairs.some(([capital]) => capital === letter));
    const placed = [...pairs, ...cuts].map(([capital, small]) => [this.#bind(capital), this.#bind(small)] as const);
    const pattern = this.#bind(`%${needle.replace(/[!%_]/g, '!$&')}%`);
    const like = this.#dialect.contains(searched, placed, pattern);

    return condition(tests.length ? `(${[...tests, like].join(' and ')})` : like, column.nullable, [column]);
  }

  #group(by: ExpressionNode, position: Position): string {
    const [values, selects] = [this.#parameters.length, this.#selects];
    const { text, type, label } = this.#operand(by, position);

    assertComparable(type, label);
    if (this.#parameters.length === values) this.#checkNoPosition(by, text, 'groupBy');
    // The select list writes it again, and a database takes the two for one only where no parameter stands in them.
    if (this.#parameters.length > values || this.#selects > selects || holdsConstant(by))
      throw new TypeError(
        'groupBy() takes a column, or what is computed from columns alone, and this one holds a value or a query. Select it in a query of its own and group that: db.from({ q: query }).groupBy(({ q }) => q.name). The query was not sent.',
      );

    return text;
  }

  /**
   * A bare number there is the position of a selected column to every database. Judged as written, without a parameter in it:
   * only SQL of the app writes a number.
   */
  #checkNoPosition(node: ExpressionNode, text: string, method: 'groupBy' | 'orderBy'): void {
    if (holdsSql(node) && isPosition(checkSql([text], this.#metadata.driver, 'written')))
      throw new TypeError(
        `${method}() got SQL that is only a number, which a database reads as the position of a selected column: name the column. The query was not sent.`,
      );
  }

  #order({ by, direction, nulls }: OrderNode, position: Position, ofRow = false): string {
    const mark = this.#parameters.length;
    let first: Piece | undefined = this.#operand(by, position);
    const piece = first;

    assertComparable(piece.type, piece.label);
    if (this.#parameters.length === mark) this.#checkNoPosition(by, piece.text, 'orderBy');
    const write = () => {
      // Written again where the dialect needs the expression twice, so that its values are bound twice.
      const text = (first ?? this.#operand(by, position)).text;

      first = undefined;

      return ofRow ? this.#ownRow(by, text) : text;
    };

    return this.#sorted(write, piece, direction, nulls, this.#scopes.at(-1)!.grouped);
  }

  #sorted(
    write: () => string,
    { nullable }: Piece,
    direction: OrderDirection,
    nulls: OrderNode['nulls'],
    grouped: boolean,
  ): string {
    const sorted = word(DIRECTIONS, direction);
    const placed = word(NULLS, nulls);

    return this.#dialect.order(write, sorted, nullable ? placed : undefined, grouped);
  }
}

/** Whether a column says the same of its values as the one before. */
const sameType = (a: Piece, b: Piece): boolean =>
  a.nullable === b.nullable &&
  (['class', 'min', 'max', 'digits', 'scale', 'length', 'summed', 'sumScale', 'declared'] as const).every(
    (key) => a.type[key] === b.type[key],
  );

/** MySQL finds no column of a grouped expression in `having`. Its smallest value of a group is the one of the group. */
const smallest = (text: string): string => `min(${text})`;

function misplaced(name: string, alias: string): never {
  throw new TypeError(
    `${quotedName(alias)} reads the rows of ${quotedName(name)} as next of recursiveCte() gets them, and stands inside another query of next, or outside of it: read them in the from() or in a join of the query that next returns. ${NOT_SENT}`,
  );
}

function leaked(column: string): never {
  throw new TypeError(
    `The column ${column} belongs to a source that is not part of this query, or is joined later: use the sources its own callback gets.`,
  );
}

/** Whether MySQL can write the query into the ones that read it, where it reads no other query with a name. */
function mayBeMerged(query: SelectNode): boolean {
  const { distinct, group, having, limit, offset } = query;

  return (
    selectsColumns(query) && !distinct && !group.length && having === undefined && limit === undefined && offset === undefined
  );
}

/** Whether it selects nothing but columns of what it reads itself. */
function selectsColumns({ columns, from, joins }: SelectNode): boolean {
  if (columns === 'all') return true;
  const own = new Set([from, ...joins.map(({ source }) => source)]);

  return columns.every(({ of }) => of.kind === 'column' && own.has(of.source));
}

/** SQLite and MySQL read two names that fold to one as one column, and one of them can be a secret. */
function checkFolded(outputs: readonly Selected[]): void {
  const folded = new Map<string, string>();

  for (const { name } of outputs) {
    const other = folded.get(foldAlias(name));

    if (other !== undefined)
      throw new TypeError(
        `A query that another one reads like a table, that distinct() sorts, or whose rows go into one value, selects ${quotedName(other)} and ${quotedName(name)}, which a database takes for one name: give one of them another name. The query was not sent.`,
      );
    folded.set(foldAlias(name), name);
  }
}

/**
 * A condition that holds always or never, in a form that MySQL does not answer before it reads rows. Do not shorten it to `1 = 0`,
 * see #hiding.
 */
function unread(holds: boolean): string {
  return holds ? '(rand() >= 0)' : '(rand() < 0)';
}

/** A condition as it is, hidden from the optimizer of MySQL. `if(true, …)` is not enough in a `where`, see #hiding. */
const UNKNOWABLE = 'if(rand() < 0, null, ';
/** As {@link unknowable}, for a query that stands in a condition or a value: without `rand()`, so that MySQL may still run it once. */
const unjudged = (text: string): string => `if(connection_id() < 0, null, ${text})`;
const unknowable = (text: string): string => `${UNKNOWABLE}${text})`;

/** The names of the columns that a clause compares with another column, its queries left out: those have clauses of their own. */
function linkedColumns(node: ExpressionNode | undefined, names: Set<string>): Set<string> {
  if (node?.kind === 'logic') for (const part of node.parts) linkedColumns(part, names);
  else if (node?.kind === 'not') linkedColumns(node.of, names);
  else if (node?.kind === 'compare' && node.right.kind !== 'param' && isBare(node.left) && isBare(node.right))
    for (const side of [node.left, node.right]) names.add(columnName(side as ColumnNode | RevealedNode));

  return names;
}

const columnName = (node: ColumnNode | RevealedNode): string => (node.kind === 'revealed' ? columnNode(node.of) : node).name;

/** Whether a query in the condition names no row outside it, so that MySQL can run it on its own. */
function runsAlone(node: ExpressionNode | ParamNode | null | undefined): boolean {
  if (!node || node.kind === 'param') return false;
  switch (node.kind) {
    case 'select':
      return !namesOutside(node);
    case 'exists':
      return runsAlone(node.query);
    case 'in-query':
      return runsAlone(node.query) || runsAlone(node.left);
    case 'count-of':
    case 'has':
      return false;
    default:
      return partsOf(node).some(runsAlone);
  }
}

/** Whether a column of this type has room for the value: a negative one may not, in a column that is unsigned. */
function fits({ class: kind, digits, scale }: ColumnType, value: unknown): boolean {
  if (kind !== 'decimal') return true;
  const text = value as string;

  return !text.startsWith('-') && wholeDigits(text) <= digits! - scale! && (text.split('.')[1]?.length ?? 0) <= scale!;
}

/** A column itself: short to write, and what an index can serve. */
const isBare = (node: ExpressionNode): boolean => node.kind === 'column' || node.kind === 'revealed';

/** A secret is asked for by the name of its column, never of something computed: a node made by hand holds anything. */
function columnNode(of: ColumnNode): ColumnNode {
  if (of.kind !== 'column') throw new TypeError(UNKNOWN);

  return of;
}

/** The day `days` from the one of an ISO text, or `undefined` outside the years 1 to 9999. */
function dayFrom(iso: string, days: number): string | undefined {
  const day = new Date(Date.parse(iso.slice(0, 10)) + days * 86_400_000);
  const year = day.getUTCFullYear();

  return year >= 1 && year <= 9999 ? day.toISOString().slice(0, 10) : undefined;
}

/**
 * Whether a part of the tree is about one of the sources, in the queries inside it too: columns, `has()`, `countOf()`, `related()`
 * and `all()` each hold their source. The text of the app's SQL is not read.
 */
function mentions(part: unknown, sources: ReadonlySet<Source>, seen = new Set<object>()): boolean {
  if (!sources.size || typeof part !== 'object' || part === null || part instanceof Date || part instanceof Uint8Array)
    return false;
  if (seen.has(part)) return false;
  seen.add(part);

  return (sources as ReadonlySet<object>).has(part) || Object.values(part).some((inner) => mentions(inner, sources, seen));
}

/** `from`: every piece it was computed from. An answer about a secret is one itself: enough of them spell it out. */
function condition(text: string, nullable: boolean, from: readonly Piece[]): Piece {
  return { text, type: BOOLEAN, nullable, label: 'this condition', secret: from.some((piece) => piece.secret), always: false };
}
