/**
 * A read query as data. Every node and list is frozen: a query is shared between callers, and its writer may run more than
 * once.
 */

/** One table as a query reads it. Identity is the object: a column belongs to the source it holds, never to an alias. */
export interface Source {
  readonly kind: 'source';
  readonly table: string;
  readonly alias: string;
  /** `from({ u: 'users' })` or a join, not `from('users')`. */
  readonly named: boolean;
}

export type Bound = string | number | bigint | boolean | Date | Uint8Array;
export type Comparison = 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte';
export type JoinType = 'inner' | 'left' | 'right' | 'full';
export type OrderDirection = 'asc' | 'desc';

export interface ColumnNode {
  readonly kind: 'column';
  readonly source: Source;
  readonly name: string;
}
export interface ParamNode {
  readonly kind: 'param';
  readonly value: Bound;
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
export interface SelectNode {
  readonly kind: 'select';
  readonly columns: 'all' | readonly OutputNode[];
  readonly from: Source;
  readonly joins: readonly JoinNode[];
  readonly where: ExpressionNode | undefined;
  readonly order: readonly OrderNode[];
  readonly limit: number | undefined;
  readonly offset: number | undefined;
}

/** A select among them is a query used as a value. */
export type ExpressionNode =
  | ColumnNode
  | CompareNode
  | LogicNode
  | NullCheckNode
  | InNode
  | ContainsNode
  | RevealedNode
  | EqualsHashNode
  | SelectNode;
export type Node = ExpressionNode | ParamNode | OutputNode | JoinNode | OrderNode | Source;

export const source = (table: string, alias: string, named: boolean): Source =>
  Object.freeze({ kind: 'source', table, alias, named });

export const column = (of: Source, name: string): ColumnNode => Object.freeze({ kind: 'column', source: of, name });

/** A `Date` and bytes are copied: the app may change its object after the call, and the writer runs later. */
export function param(value: Bound): ParamNode {
  const copy = value instanceof Date ? new Date(value.getTime()) : value instanceof Uint8Array ? new Uint8Array(value) : value;

  return Object.freeze({ kind: 'param', value: copy });
}

export const compare = (operator: Comparison, left: ExpressionNode, right: ExpressionNode | ParamNode): CompareNode =>
  Object.freeze({ kind: 'compare', operator, left, right });

export const logic = (operator: 'and' | 'or', parts: readonly ExpressionNode[]): LogicNode =>
  Object.freeze({ kind: 'logic', operator, parts: Object.freeze([...parts]) });

export const nullCheck = (not: boolean, of: ExpressionNode): NullCheckNode => Object.freeze({ kind: 'null-check', not, of });

export const inList = (not: boolean, left: ExpressionNode, values: readonly ParamNode[]): InNode =>
  Object.freeze({ kind: 'in', not, left, values: Object.freeze([...values]) });

export const contains = (of: ExpressionNode, text: string): ContainsNode => Object.freeze({ kind: 'contains', of, text });

export const revealed = (of: ColumnNode): RevealedNode => Object.freeze({ kind: 'revealed', of });

export const equalsHash = (of: ColumnNode, hash: ParamNode): EqualsHashNode => Object.freeze({ kind: 'equals-hash', of, hash });

export const output = (name: string, of: ExpressionNode): OutputNode => Object.freeze({ kind: 'output', name, of });

export const join = (type: JoinType, of: Source, on: ExpressionNode): JoinNode =>
  Object.freeze({ kind: 'join', type, source: of, on });

/** Unless it is placed, NULL counts as the largest value, so it comes last going up and first going down. */
export const order = (
  by: ExpressionNode,
  direction: OrderDirection,
  nulls: OrderNode['nulls'] = direction === 'asc' ? 'last' : 'first',
): OrderNode => Object.freeze({ kind: 'order', by, direction, nulls });

export function select(parts: Partial<Omit<SelectNode, 'kind' | 'from'>> & { readonly from: Source }): SelectNode {
  // Defaults of its own: a part that is not given must not be found on the prototype of the object.
  const {
    columns,
    from,
    joins,
    where,
    order: by,
    limit,
    offset,
  } = {
    columns: 'all' as const,
    joins: [],
    where: undefined,
    order: [],
    limit: undefined,
    offset: undefined,
    ...parts,
  };

  return Object.freeze({
    kind: 'select',
    columns: columns === 'all' ? columns : Object.freeze([...columns]),
    from,
    joins: Object.freeze([...joins]),
    where,
    order: Object.freeze([...by]),
    limit,
    offset,
  });
}
