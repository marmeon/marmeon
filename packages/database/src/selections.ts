import {
  AliasNode,
  type AggregateFunctionNode,
  type FromNode,
  type JoinNode,
  ReferenceNode,
  SelectionNode,
  AndNode,
  IdentifierNode,
  ParensNode,
  SelectQueryNode,
  TableNode,
  type Expression,
  type KyselyPlugin,
  type OperationNode,
  type RootOperationNode,
  type SqlBool,
} from 'kysely';
import { splitMarks } from './placeholders.ts';
import { isSecretSelection, outputName } from './secret-guard.ts';
import type { SelectQuery } from './builder.ts';

/**
 * The names of the values a query selects itself under an alias (`withCount(…, { as })`, `eb.fn(…).as(…)`): a column of such a name
 * reads that value, and SQL refers to it by name only in `ORDER BY`. A `secret()` is never one of them: it is in `secret`.
 */
export function selectionsOf(query: SelectQuery<any, any, any>): { selected: ReadonlySet<string>; secret: ReadonlySet<string> } {
  const selected = new Set<string>();
  const secret = new Set<string>();

  for (const { selection } of query.toOperationNode().selections ?? []) {
    if (AliasNode.is(selection) && IdentifierNode.is(selection.alias))
      (isSecretSelection(selection) ? secret : selected).add(selection.alias.name);
  }

  return { selected, secret };
}

/**
 * The expression a query selects under `name` (without the alias), to order by in place of the name: MySQL may read a column of that
 * name instead of the alias inside the NULL test of `nullsLast()`, which the expression itself cannot be mistaken for. `undefined`
 * when the query does not select `name` under an alias (a `secret()` is none), or selects it more than once.
 */
export function selectedExpression(query: SelectQuery<any, any, any>, name: string): Expression<unknown> | undefined {
  const found: OperationNode[] = [];

  for (const { selection } of query.toOperationNode().selections ?? []) {
    if (
      AliasNode.is(selection) &&
      IdentifierNode.is(selection.alias) &&
      selection.alias.name === name &&
      !isSecretSelection(selection)
    )
      found.push(selection.node);
  }

  const [node] = found;

  return found.length === 1 && node !== undefined ? { expressionType: undefined, toOperationNode: () => node } : undefined;
}

/** What a query's `orderBy()` says, item by item. */
export interface QueryOrder {
  /** The direction of the last item. */
  readonly last: 'asc' | 'desc';
  readonly items: readonly QueryOrderItem[];
}

/** One item of a query's `orderBy()`. */
export interface QueryOrderItem {
  /** The one name the item is, when it is nothing but a name. */
  readonly name: string | undefined;
  /** No collation, and a direction that is none but `asc` or `desc`. */
  readonly plain: boolean;
  /** `name` is a value the query selects. */
  readonly selected: boolean;
  /** What to select to hold the item's value; `undefined` when it cannot be held. */
  readonly value: Expression<unknown> | undefined;
  readonly direction: 'asc' | 'desc';
  readonly nulls: 'first' | 'last' | undefined;
}

/** The order of a query as its `orderBy()` gives it; `undefined` without one. */
export function orderOf(query: SelectQuery<any, any, any>): QueryOrder | undefined {
  const node = query.toOperationNode();
  const items = node.orderBy?.items;

  if (!items?.length) return undefined;
  const { selected, secret } = selectionsOf(query);
  // One more selected value changes what a distinct() query or a set operation returns, so nothing of theirs can be held.
  const closed =
    node.setOperations !== undefined || node.frontModifiers?.some((modifier) => modifier.modifier === 'Distinct') === true;

  const read = items.map(({ orderBy, direction, nulls, collation }): QueryOrderItem => {
    const name = referenceName(orderBy);
    // A name without a table is the value the query selects under it, where it selects one.
    const own = name !== undefined && !name.includes('.') ? name : undefined;
    const isSelected = own !== undefined && selected.has(own);
    const text = direction === undefined ? 'asc' : rawText(direction);
    const plain = collation === undefined && (text === 'asc' || text === 'desc');

    let value: Expression<unknown> | undefined;

    if (closed || !plain) value = undefined;
    else if (isSelected) value = selectedExpression(query, own);
    else if (name !== undefined && !(own !== undefined && secret.has(own)))
      value = { expressionType: undefined, toOperationNode: () => orderBy };

    return { name, plain, selected: isSelected, value, direction: text === 'desc' ? 'desc' : 'asc', nulls };
  });

  return { last: read.at(-1)!.direction, items: read };
}

/** The text of a raw node that holds nothing else, such as a direction. */
function rawText(node: OperationNode): string | undefined {
  const { sqlFragments, parameters } = node as { sqlFragments?: readonly string[]; parameters?: readonly unknown[] };

  return node.kind === 'RawNode' && parameters?.length === 0 && sqlFragments?.length === 1 ? sqlFragments[0] : undefined;
}

/** `table.column` or `column` of a reference to a column, else `undefined`. */
function referenceName(node: unknown): string | undefined {
  const { kind, column, table } = (node ?? {}) as {
    kind?: unknown;
    column?: { kind?: unknown; column?: { name?: unknown } };
    table?: { table?: { identifier?: { name?: unknown } } };
  };
  const name = kind === 'ReferenceNode' && column?.kind === 'ColumnNode' ? column.column?.name : undefined;

  if (typeof name !== 'string') return undefined;
  if (table === undefined) return name;
  const of = table.table?.identifier?.name;

  return typeof of === 'string' ? `${of}.${name}` : undefined;
}

/** What a query selects under `name` reads: its columns and tables, subqueries included, and whether some of that is unnamed. */
export function selectedReads(query: SelectQuery<any, any, any>, name: string): Reads {
  const found = (query.toOperationNode().selections ?? []).flatMap(({ selection }) =>
    AliasNode.is(selection) && IdentifierNode.is(selection.alias) && selection.alias.name === name
      ? [readsOf(selection.node)]
      : [],
  );

  return {
    names: found.flatMap((read) => read.names),
    sources: found.flatMap((read) => read.sources),
    raw: found.some((read) => read.raw),
  };
}

/** Whether a query asks for a column with `secret()` anywhere, subqueries and `with()` included. */
export function holdsSecret(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(holdsSecret);
  const kind = (node as { kind?: unknown } | null | undefined)?.kind;

  // A value node holds the app's own data.
  if (typeof kind !== 'string' || kind === 'ValueNode' || kind === 'PrimitiveValueListNode') return false;

  return isSecretSelection(node as OperationNode) || Object.values(node as object).some(holdsSecret);
}

/** What a node reads. */
interface Reads {
  /** The columns it refers to, `table.column` or `column`. */
  readonly names: readonly string[];
  /** What its subqueries select from: a table with the name they give it, or `undefined` for anything else (or a `with()`). */
  readonly sources: readonly ({ readonly table: string; readonly as: string } | undefined)[];
  /** It holds raw SQL, a whole table or every column: what it reads is not all among them. */
  readonly raw: boolean;
}

/** Holds against a node built by hand: only nodes and lists are followed. */
function readsOf(node: unknown): Reads {
  const names: string[] = [];
  const sources: Reads['sources'][number][] = [];
  let raw = false;
  const visitSource = (item: OperationNode) => {
    if (!TableNode.is(AliasNode.is(item) ? item.node : item)) visit(item);
  };
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit);
    const kind = (node as { kind?: unknown } | null | undefined)?.kind;

    // A value node holds the app's own data, which is no part of the statement's names.
    if (typeof kind !== 'string' || kind === 'ValueNode' || kind === 'PrimitiveValueListNode') return;
    if (kind === 'ReferenceNode') {
      const name = referenceName(node);

      if (name !== undefined) {
        names.push(name);

        return;
      }
    }

    // `count(*)` counts rows and reads none of their columns.
    if (kind === 'AggregateFunctionNode' && countsRows(node as AggregateFunctionNode)) {
      const { aggregated: _rows, ...rest } = node as AggregateFunctionNode;

      return Object.values(rest).forEach(visit);
    }

    // A table as a value (`toJson('users')`) and `selectAll()` name no column they read.
    if (kind === 'TableNode' || kind === 'SelectAllNode') raw = true;
    // A table a query reads from is no such value.
    if (kind === 'FromNode') return (node as FromNode).froms.forEach(visitSource);
    if (kind === 'JoinNode') {
      visitSource((node as JoinNode).table);

      return visit((node as JoinNode).on);
    }

    if (kind === 'SelectQueryNode') sources.push(...sourcesOf(node as SelectQueryNode));
    if (kind === 'RawNode' && writesSql(node as OperationNode)) raw = true;
    // A direction is the word asc or desc, which names nothing.
    for (const [key, child] of Object.entries(node as object))
      if (kind !== 'OrderByItemNode' || key !== 'direction') visit(child);
  };

  visit(node);

  return { names, sources, raw };
}

function sourcesOf({ from, joins, with: withs }: SelectQueryNode): Reads['sources'] {
  const items = [...(from?.froms ?? []), ...(joins ?? []).map((join) => join.table)];

  return [
    ...items.map((item) => {
      const source = AliasNode.is(item) ? item.node : item;

      if (!TableNode.is(source)) return undefined;
      const table = source.table.identifier.name;

      return { table, as: AliasNode.is(item) && IdentifierNode.is(item.alias) ? item.alias.name : table };
    }),
    ...(withs ? [undefined] : []),
  ];
}

/** Whether an aggregate is `count(*)`, or `count()` of a table's `*`. */
function countsRows({ func, aggregated }: AggregateFunctionNode): boolean {
  return (
    func === 'count' &&
    aggregated.every((item) => {
      const counted = SelectionNode.is(item) ? item.selection : item;

      return counted.kind === 'SelectAllNode' || (ReferenceNode.is(counted) && counted.column.kind === 'SelectAllNode');
    })
  );
}

/** Whether a raw node writes text of its own, or a name as an identifier (`sql.id()`): neither is read as a column. */
function writesSql(node: OperationNode): boolean {
  const { sqlFragments, parameters } = node as { sqlFragments?: readonly string[]; parameters?: readonly { kind?: unknown }[] };

  return (
    (sqlFragments ?? []).some((fragment) => fragment.trim() !== '') ||
    (parameters ?? []).some((parameter) => parameter?.kind === 'IdentifierNode')
  );
}

/**
 * The parts of a query that a condition or a limit added from outside does not respect: `limits` are its own `limit()`, `offset()` and
 * `fetch()`, which a second limit replaces; `shapes` are `distinctOn()` and the set operations, which a `where()` runs before or past.
 * `distinct()` is neither: a condition added to it narrows the same rows. `groupBy()` is not listed either; whether a condition
 * narrows a grouped query depends on the columns it reads.
 */
export function rowBoundsOf(query: SelectQuery<any, any, any>): {
  readonly limits: readonly string[];
  readonly shapes: readonly string[];
} {
  const node = query.toOperationNode();

  return {
    limits: (['limit', 'offset', 'fetch'] as const).filter((part) => node[part] !== undefined).map((part) => `${part}()`),
    shapes: [
      ...(node.distinctOn !== undefined ? ['distinctOn()'] : []),
      ...(node.setOperations ?? []).map(({ operator, all }) => `${operator}${all ? 'All' : ''}()`),
    ],
  };
}

/**
 * The names each part of a set operation gives its columns, by position, the query's own part first, a part's own parts after it —
 * nothing without a set operation. `undefined` stands for a name that cannot be read: `selectAll()`, or an expression without an alias.
 */
export function partNamesOf(query: SelectQuery<any, any, any>): readonly (readonly (string | undefined)[])[] {
  const node = query.toOperationNode();

  if (!node.setOperations?.length) return [];
  const parts = (part: OperationNode): (readonly (string | undefined)[])[] => {
    if (ParensNode.is(part)) return parts(part.node);
    if (!SelectQueryNode.is(part)) return [[undefined]];

    return [
      (part.selections ?? []).map(({ selection }) => outputName(selection)),
      ...(part.setOperations ?? []).flatMap(({ expression }) => parts(expression)),
    ];
  };

  return parts(node);
}

/**
 * The query with its `where()` in parentheses, so that a condition added after it narrows all of it: raw SQL with an `or` would else
 * take the condition into its last alternative. A soft-delete placeholder stays outside them: `SchemaResolver` looks for it in the
 * top-level AND chain and brackets the conditions next to it.
 */
export function groupWhere<Q extends SelectQuery<any, any, any>>(query: Q): Q {
  const where = query.toOperationNode().where?.where;

  if (where === undefined) return query;
  const { marks, rest } = splitMarks(where);

  if (rest.length === 0) return query;
  const conditions = ParensNode.create(rest.reduce((left, right) => AndNode.create(left, right)));
  const operands: OperationNode[] = [...marks, conditions];
  const node = operands.reduce((left, right) => AndNode.create(left, right));
  const grouped: Expression<SqlBool> = { expressionType: undefined, toOperationNode: () => node };

  return query.clearWhere().where(grouped) as Q;
}

/** The query without the values it selects under these names — whatever builds on it, as a subquery too. */
export function leaveOutSelections<Q extends SelectQuery<any, any, any>>(query: Q, names: ReadonlySet<string>): Q {
  return names.size > 0 ? (query.withPlugin(new LeaveOut(names)) as Q) : query;
}

/** Leaves the values of hidden columns out of the base query's own selections — whatever builds on it, as a subquery too. */
class LeaveOut implements KyselyPlugin {
  readonly #names: ReadonlySet<string>;

  constructor(names: ReadonlySet<string>) {
    this.#names = names;
  }

  transformQuery({ node }: { node: RootOperationNode }): RootOperationNode {
    if (node.kind !== 'SelectQueryNode' || !node.selections) return node;
    const kept = node.selections.filter(
      ({ selection }) =>
        !(AliasNode.is(selection) && IdentifierNode.is(selection.alias) && this.#names.has(selection.alias.name)),
    );

    return kept.length === node.selections.length ? node : { ...node, selections: kept };
  }

  async transformResult<R>({ result }: { result: R }): Promise<R> {
    return result;
  }
}
