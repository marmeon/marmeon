import {
  AliasNode,
  IdentifierNode,
  type Expression,
  type KyselyPlugin,
  type OperationNode,
  type RootOperationNode,
} from 'kysely';
import { isSecretSelection } from './secret-guard.ts';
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
