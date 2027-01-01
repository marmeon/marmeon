import {
  AliasNode,
  AndNode,
  IdentifierNode,
  ParensNode,
  SelectQueryNode,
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
