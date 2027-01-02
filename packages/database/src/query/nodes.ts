/**
 * A read query as data. Every node and list is frozen: a query is shared between callers, and its writer may run more than
 * once.
 */

import type { Kysely } from 'kysely';

/** One table as a query reads it. Identity is the object: a column belongs to the source it holds, never to an alias. */
export interface TableSource {
  readonly kind: 'source';
  readonly table: string;
  readonly alias: string;
  /** `from({ u: 'users' })` or a join, not `from('users')`. */
  readonly named: boolean;
}
/** A query that another one reads like a table. */
export interface DerivedSource {
  readonly kind: 'derived';
  readonly query: SelectNode;
  readonly alias: string;
}
/**
 * The rows of a relation, as its callback names them. Which table holds them is looked up when the text is written; `alias` is the
 * relation's name, for messages only.
 */
export interface RelatedSource {
  readonly kind: 'related';
  readonly alias: string;
}
/**
 * The rows of two queries put together. Only the select that stands for the whole reads it: the order and the limit of the whole are
 * those of that select. `alias` is the method, for messages only; the renderer gives it a name of its own.
 */
export interface CombinedSource {
  readonly kind: 'combined';
  readonly alias: string;
  readonly operator: SetOperator;
  readonly left: SelectNode;
  readonly right: SelectNode;
}
export type SetOperator = 'union' | 'unionAll' | 'intersect' | 'except';
/** The rows of a query with a name, wherever it is read. */
export interface CteSource {
  readonly kind: 'cte';
  readonly of: CteNode | SelfNode;
  readonly alias: string;
}
export type Source = TableSource | DerivedSource | RelatedSource | CombinedSource | CteSource;

/**
 * A query with a name. It is itself, not its name: whoever reads it holds this object. The database knows it by a name the renderer
 * makes, so it can never stand in front of a table, not even of one the schema does not know.
 */
export interface CteNode {
  readonly kind: 'named';
  /** For messages, and for the app to find it by. */
  readonly name: string;
  /** Of a recursion, the rows it starts with. */
  readonly query: SelectNode;
  readonly recursion: Recursion | undefined;
}
export interface Recursion {
  readonly self: SelfNode;
  readonly next: SelectNode;
  readonly maxDepth: number | undefined;
}
/** What `next` reads as the rows of the recursion so far. The {@link CteNode} holds `next`, so that one cannot hold it. */
export interface SelfNode {
  readonly kind: 'self';
  readonly name: string;
}

export type Bound = string | number | bigint | boolean | Date | Uint8Array;
export type Comparison = 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte';
export type JoinType = 'inner' | 'left' | 'right' | 'full';
export type OrderDirection = 'asc' | 'desc';
export type AggregateName = 'count' | 'min' | 'max' | 'sum';

export interface ColumnNode {
  readonly kind: 'column';
  readonly source: Source;
  readonly name: string;
}
export interface ParamNode {
  readonly kind: 'param';
  readonly value: Bound;
}
/** A value of the app that a query selects. Its class is that of its column where queries are put together. */
export interface ConstantNode {
  readonly kind: 'constant';
  readonly value: string | number | boolean | Date | null;
}
export interface CompareNode {
  readonly kind: 'compare';
  readonly operator: Comparison;
  readonly left: ExpressionNode;
  readonly right: ExpressionNode | ParamNode;
}
export interface LogicNode {
  readonly kind: 'logic';
  readonly operator: 'and' | 'or';
  /** At least one. */
  readonly parts: readonly ExpressionNode[];
}
export interface NullCheckNode {
  readonly kind: 'null-check';
  readonly not: boolean;
  readonly of: ExpressionNode;
}
export interface InNode {
  readonly kind: 'in';
  readonly not: boolean;
  readonly left: ExpressionNode;
  readonly values: readonly ParamNode[];
}
export interface InQueryNode {
  readonly kind: 'in-query';
  readonly left: ExpressionNode;
  readonly query: SelectNode;
}
export interface NotNode {
  readonly kind: 'not';
  readonly of: ExpressionNode;
}
export interface ExistsNode {
  readonly kind: 'exists';
  readonly query: SelectNode;
}
export interface AggregateNode {
  readonly kind: 'aggregate';
  readonly name: AggregateName;
  /** `undefined` counts the rows. */
  readonly of: ExpressionNode | undefined;
}
export interface CoalesceNode {
  readonly kind: 'coalesce';
  readonly of: ExpressionNode;
  readonly fallback: ExpressionNode | ParamNode;
}
/** A piece of the app's own SQL: `texts` around `parts`, one more than them. `null` is NULL, sent as a value. */
export interface SqlNode {
  readonly kind: 'sql';
  readonly texts: readonly string[];
  readonly parts: readonly (ExpressionNode | ParamNode | null)[];
}
export interface ContainsNode {
  readonly kind: 'contains';
  readonly of: ExpressionNode;
  readonly text: string;
}
/** A column whose value the query asks for by name, although it is secret. */
export interface RevealedNode {
  readonly kind: 'revealed';
  readonly of: ColumnNode;
}
/**
 * A column compared with a hash. Whoever asks holds the hash already, and the answer is true or false, also where the column
 * holds NULL, so it does not tell whether a secret is set.
 */
export interface EqualsHashNode {
  readonly kind: 'equals-hash';
  readonly of: ColumnNode;
  readonly hash: ParamNode;
}
/** The rows a relation has for a row of `of`: loaded, counted, or asked for. */
export interface RelationNode {
  readonly kind: 'related' | 'count-of' | 'has';
  readonly of: Source;
  readonly name: string;
  /** Soft-deleted rows too. */
  readonly trashed: boolean;
  /** Its `from` is a {@link RelatedSource}: the link to the row of `of` is not part of it. */
  readonly query: SelectNode;
}
/** The rows of any query as one value: a list, or its first row. */
export interface RowsNode {
  readonly kind: 'rows';
  readonly list: boolean;
  readonly query: SelectNode;
}
/** Two key columns of a relation. `exact`: letter for letter, where the database compares text by a collation. */
export interface KeyNode {
  readonly kind: 'key';
  readonly left: ColumnNode;
  readonly right: ColumnNode;
  readonly exact: boolean;
}
/** Every column of a table that can be read. It stands for its columns until the text is written, and nowhere but in a selection. */
export interface AllNode {
  readonly kind: 'all';
  readonly of: Source;
  readonly except: readonly string[];
  /** The keys of the selection written before it, and those after it that hold `undefined`: what it gives is known only later. */
  readonly before: readonly string[];
  readonly without: readonly string[];
}
/**
 * That the row of a repository's table is not soft-deleted. Which tables have such rows is known when the text is written: where
 * the table has none, the condition leaves out nothing.
 */
export interface AliveNode {
  readonly kind: 'alive';
  readonly of: TableSource;
}
export interface OutputNode {
  readonly kind: 'output';
  readonly name: string;
  readonly of: ExpressionNode;
}
export interface JoinNode {
  readonly kind: 'join';
  readonly type: JoinType;
  readonly source: Source;
  readonly on: ExpressionNode;
}
export interface OrderNode {
  readonly kind: 'order';
  readonly by: ExpressionNode;
  readonly direction: OrderDirection;
  readonly nulls: 'first' | 'last';
}
/** The handle a query was built on. What it knows of the schema is compared with what the text is written from. */
export type Origin = () => Kysely<any>;
/** Holds the rows a query reads until its transaction ends. */
export interface Lock {
  readonly strength: 'update' | 'share';
  /** What it does about a row that another transaction holds. */
  readonly wait: 'wait' | 'skip locked' | 'nowait';
}
export interface SelectNode {
  readonly kind: 'select';
  readonly origin: Origin | undefined;
  /** The queries with a name that it can read, the first one first, and in `next` the recursion itself. */
  readonly ctes: readonly (CteNode | SelfNode)[];
  readonly distinct: boolean;
  readonly columns: 'all' | readonly OutputNode[];
  readonly from: Source;
  readonly joins: readonly JoinNode[];
  readonly where: ExpressionNode | undefined;
  readonly group: readonly ExpressionNode[];
  readonly having: ExpressionNode | undefined;
  readonly order: readonly OrderNode[];
  readonly limit: number | undefined;
  readonly offset: number | undefined;
  readonly lock: Lock | undefined;
}

/** A select among them is a query used as a value. */
export type ExpressionNode =
  | ColumnNode
  | ConstantNode
  | CompareNode
  | LogicNode
  | NullCheckNode
  | InNode
  | InQueryNode
  | NotNode
  | ExistsNode
  | AggregateNode
  | CoalesceNode
  | SqlNode
  | ContainsNode
  | RevealedNode
  | EqualsHashNode
  | RelationNode
  | RowsNode
  | KeyNode
  | AllNode
  | AliveNode
  | SelectNode;
export type Node = ExpressionNode | ParamNode | OutputNode | JoinNode | OrderNode | Source;

export const source = (table: string, alias: string, named: boolean): TableSource =>
  Object.freeze({ kind: 'source', table, alias, named });

export const derived = (query: SelectNode, alias: string): DerivedSource => Object.freeze({ kind: 'derived', query, alias });

export const combined = (operator: SetOperator, left: SelectNode, right: SelectNode): CombinedSource =>
  Object.freeze({ kind: 'combined', alias: `${operator}()`, operator, left, right });

export const cteSource = (of: CteNode | SelfNode, alias: string): CteSource => Object.freeze({ kind: 'cte', of, alias });

export const cteNode = (name: string, query: SelectNode, recursion?: Recursion): CteNode =>
  Object.freeze({ kind: 'named', name, query, recursion: recursion && Object.freeze({ ...recursion }) });

export const selfNode = (name: string): SelfNode => Object.freeze({ kind: 'self', name });

const NONE: SelectNode['ctes'] = Object.freeze([]);

export const relatedSource = (name: string): RelatedSource => Object.freeze({ kind: 'related', alias: name });

export const column = (of: Source, name: string): ColumnNode => Object.freeze({ kind: 'column', source: of, name });

/** A `Date` and bytes are copied: the app may change its object after the call, and the writer runs later. */
export function param(value: Bound): ParamNode {
  const copy = value instanceof Date ? new Date(value.getTime()) : value instanceof Uint8Array ? new Uint8Array(value) : value;

  return Object.freeze({ kind: 'param', value: copy });
}

/** A `Date` is copied, as in {@link param}. */
export const constantOf = (value: ConstantNode['value']): ConstantNode =>
  Object.freeze({ kind: 'constant', value: value instanceof Date ? new Date(value.getTime()) : value });

export const compare = (operator: Comparison, left: ExpressionNode, right: ExpressionNode | ParamNode): CompareNode =>
  Object.freeze({ kind: 'compare', operator, left, right });

export const logic = (operator: 'and' | 'or', parts: readonly ExpressionNode[]): LogicNode =>
  Object.freeze({ kind: 'logic', operator, parts: Object.freeze([...parts]) });

export const nullCheck = (not: boolean, of: ExpressionNode): NullCheckNode => Object.freeze({ kind: 'null-check', not, of });

export const inList = (not: boolean, left: ExpressionNode, values: readonly ParamNode[]): InNode =>
  Object.freeze({ kind: 'in', not, left, values: Object.freeze([...values]) });

export const inQuery = (left: ExpressionNode, query: SelectNode): InQueryNode => Object.freeze({ kind: 'in-query', left, query });

export const not = (of: ExpressionNode): NotNode => Object.freeze({ kind: 'not', of });

export const exists = (query: SelectNode): ExistsNode => Object.freeze({ kind: 'exists', query });

export const aggregate = (name: AggregateName, of?: ExpressionNode): AggregateNode =>
  Object.freeze({ kind: 'aggregate', name, of });

export const coalesce = (of: ExpressionNode, fallback: ExpressionNode | ParamNode): CoalesceNode =>
  Object.freeze({ kind: 'coalesce', of, fallback });

export const sqlPiece = (texts: readonly string[], parts: SqlNode['parts']): SqlNode =>
  Object.freeze({ kind: 'sql', texts: Object.freeze([...texts]), parts: Object.freeze([...parts]) });

export const contains = (of: ExpressionNode, text: string): ContainsNode => Object.freeze({ kind: 'contains', of, text });

export const revealed = (of: ColumnNode): RevealedNode => Object.freeze({ kind: 'revealed', of });

export const equalsHash = (of: ColumnNode, hash: ParamNode): EqualsHashNode => Object.freeze({ kind: 'equals-hash', of, hash });

export const relation = (
  kind: RelationNode['kind'],
  of: Source,
  name: string,
  trashed: boolean,
  query: SelectNode,
): RelationNode => Object.freeze({ kind, of, name, trashed, query });

export const rowsOf = (list: boolean, query: SelectNode): RowsNode => Object.freeze({ kind: 'rows', list, query });

export const key = (left: ColumnNode, right: ColumnNode, exact: boolean): KeyNode =>
  Object.freeze({ kind: 'key', left, right, exact });

export const allOf = (
  of: Source,
  except: readonly string[],
  before: readonly string[] = [],
  without: readonly string[] = [],
): AllNode =>
  Object.freeze({
    kind: 'all',
    of,
    except: Object.freeze([...except]),
    before: Object.freeze([...before]),
    without: Object.freeze([...without]),
  });

export const alive = (of: TableSource): AliveNode => Object.freeze({ kind: 'alive', of });

export const output = (name: string, of: ExpressionNode): OutputNode => Object.freeze({ kind: 'output', name, of });

export const join = (type: JoinType, of: Source, on: ExpressionNode): JoinNode =>
  Object.freeze({ kind: 'join', type, source: of, on });

/** Unless it is placed, NULL counts as the largest value, so it comes last going up and first going down. */
export const order = (
  by: ExpressionNode,
  direction: OrderDirection,
  nulls: OrderNode['nulls'] = direction === 'asc' ? 'last' : 'first',
): OrderNode => Object.freeze({ kind: 'order', by, direction, nulls });

/**
 * `node` with every mention of the source `from` as one of `to`: a condition of one query, said of the rows of another. What does
 * not mention it stays as it is, and a part mentioned twice stays one part.
 */
export function rebased<N>(node: N, from: Source, to: Source): N {
  const made = new Map<unknown, unknown>([[from, to]]);
  const walk = (value: unknown): unknown => {
    const array = Array.isArray(value);

    // Nodes are plain objects and arrays. A `Date`, bytes and the function of an origin are none.
    if (!array && (typeof value !== 'object' || value === null || Object.getPrototypeOf(value) !== Object.prototype))
      return made.get(value) ?? value;
    if (made.has(value)) return made.get(value);
    const entries = Object.entries(value as object).map(([name, part]) => [name, part, walk(part)] as const);
    const same = entries.every(([, before, after]) => before === after);
    const copy = same
      ? value
      : Object.freeze(
          array ? entries.map(([, , after]) => after) : Object.fromEntries(entries.map(([name, , after]) => [name, after])),
        );

    made.set(value, copy);

    return copy;
  };

  return walk(node) as N;
}

export function select(parts: Partial<Omit<SelectNode, 'kind' | 'from'>> & { readonly from: Source }): SelectNode {
  // Defaults of its own: a part that is not given must not be found on the prototype of the object.
  const {
    origin,
    ctes,
    distinct,
    columns,
    from,
    joins,
    where,
    group,
    having,
    order: by,
    limit,
    offset,
    lock,
  } = {
    origin: undefined,
    ctes: NONE,
    distinct: false,
    columns: 'all' as const,
    joins: [],
    where: undefined,
    group: [],
    having: undefined,
    order: [],
    limit: undefined,
    offset: undefined,
    lock: undefined,
    ...parts,
  };

  return Object.freeze({
    kind: 'select',
    origin,
    // Shared by every query of a root: a list of its own for each would grow with their number.
    ctes: Object.isFrozen(ctes) ? ctes : Object.freeze([...ctes]),
    distinct,
    columns: columns === 'all' ? columns : Object.freeze([...columns]),
    from,
    joins: Object.freeze([...joins]),
    where,
    group: Object.freeze([...group]),
    having,
    order: Object.freeze([...by]),
    limit,
    offset,
    lock,
  });
}

type Below = ExpressionNode | ParamNode | null | undefined;

/** The expressions right below one, those of a query inside it left out: its columns and aggregates are its own. */
export function below(node: ExpressionNode): readonly Below[] {
  switch (node.kind) {
    case 'compare':
    case 'key':
      return [node.left, node.right];
    case 'logic':
    case 'sql':
      return node.parts;
    case 'in':
    case 'in-query':
      return [node.left];
    case 'coalesce':
      return [node.of, node.fallback];
    case 'not':
    case 'null-check':
    case 'contains':
    case 'aggregate':
      return [node.of];
    case 'column':
    case 'constant':
    case 'revealed':
    case 'equals-hash':
    case 'select':
    case 'exists':
    case 'related':
    case 'count-of':
    case 'has':
    case 'rows':
    case 'all':
    case 'alive':
      return [];
    default:
      node satisfies never;

      // A node made by hand: the renderer refuses it.
      return [];
  }
}

/**
 * Whether the text holds nothing of what the node has below it: the renderer writes a condition that holds always or never. The
 * renderer and `surelyAggregates()` both go by this, so a node that is left out proves nothing.
 */
export const writesNoOperand = (node: ExpressionNode): boolean =>
  (node.kind === 'in' && !node.values.length) || (node.kind === 'contains' && node.text === '');

/** Whether an aggregate stands in the expression, so that it is computed from many rows. The text of the app's SQL is not read. */
export const holdsAggregate = (node: Below): boolean => holds(node, 'aggregate');

/** Whether a `constant()` stands in the expression. */
export const holdsConstant = (node: Below): boolean => holds(node, 'constant');

/** Whether SQL of the app stands in the expression: what it computes, nobody knows. */
export const holdsSql = (node: Below): boolean => holds(node, 'sql');

const holds = (node: Below, kind: 'aggregate' | 'constant' | 'sql'): boolean =>
  !!node && node.kind !== 'param' && (node.kind === kind || below(node).some((part) => holds(part, kind)));

/**
 * Whether two expressions are one and the same to every database. A value never is: each writing of it is a parameter of its
 * own. Nor is a query, or what holds a value.
 */
export function same(a: Below, b: Below): boolean {
  if (!a || !b) return false;
  switch (a.kind) {
    case 'column':
      return b.kind === 'column' && a.source === b.source && a.name === b.name;
    case 'compare':
      return b.kind === 'compare' && a.operator === b.operator && same(a.left, b.left) && same(a.right, b.right);
    case 'logic':
      return b.kind === 'logic' && a.operator === b.operator && allSame(a.parts, b.parts);
    case 'null-check':
      return b.kind === 'null-check' && a.not === b.not && same(a.of, b.of);
    case 'not':
      return b.kind === 'not' && same(a.of, b.of);
    case 'coalesce':
      return b.kind === 'coalesce' && same(a.of, b.of) && same(a.fallback, b.fallback);
    case 'aggregate':
      // `count()` has no operand.
      return b.kind === 'aggregate' && a.name === b.name && ((!a.of && !b.of) || same(a.of, b.of));
    case 'sql':
      return b.kind === 'sql' && a.texts.join('\0') === b.texts.join('\0') && allSame(a.parts, b.parts);
    default:
      return false;
  }
}

const allSame = (a: readonly Below[], b: readonly Below[]): boolean =>
  a.length === b.length && a.every((part, index) => same(part, b[index]));

const origins = new WeakMap<object, ReadonlySet<Origin>>();

/** Where the queries of a tree were built, each of them once. */
export function originsIn(node: object): ReadonlySet<Origin> {
  let found = origins.get(node);

  if (found) return found;
  const all = new Set<Origin>();
  const seen = new Set<object>();
  // A list, not recursion: a chain of thousands of queries is refused by the writer of the text, which runs after this.
  const open: unknown[] = [node];

  while (open.length) {
    const value = open.pop();

    // Nodes are plain objects and arrays. A part mentioned twice is walked once.
    if (typeof value !== 'object' || value === null || seen.has(value)) continue;
    if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) continue;
    seen.add(value);
    const { kind, origin } = value as { readonly kind?: unknown; readonly origin?: Origin };

    // Values of the app: nothing of them is a node.
    if (kind === 'param' || kind === 'constant') continue;
    if (kind === 'select' && origin) all.add(origin);
    for (const part of Object.values(value)) open.push(part);
  }

  origins.set(node, (found = all));

  return found;
}
