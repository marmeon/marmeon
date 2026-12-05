import { AliasNode, IdentifierNode, type KyselyPlugin, type OperationNode, ParensNode, type RootOperationNode, SelectQueryNode, type SelectionNode } from 'kysely';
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
    if (AliasNode.is(selection) && IdentifierNode.is(selection.alias)) (isSecretSelection(selection) ? secret : selected).add(selection.alias.name);
  }
  return { selected, secret };
}

/** The `returning` or select list of the statement at its top level. */
function listOf(node: RootOperationNode): readonly SelectionNode[] {
  return SelectQueryNode.is(node) ? (node.selections ?? []) : ((node as { returning?: { selections: readonly SelectionNode[] } }).returning?.selections ?? []);
}

/** Whether a statement reads a value with `secret()` at its top level, in any operand of a set operation (an `explain` returns a plan, not rows). */
export function readsSecret(node: RootOperationNode): boolean {
  if ((node as { explain?: unknown }).explain !== undefined) return false;
  const lists = SelectQueryNode.is(node) ? operandsOf(node).map((operand) => operand.selections ?? []) : [listOf(node)];
  return lists.some((list) => list.some(({ selection }) => isSecretSelection(selection)));
}

/** The names under which the rows of a statement carry a value read with `secret()`, as `convert` found them for the statement that ran (keyed by the compiled query). */
export const hiddenOf = new WeakMap<object, readonly string[]>();

/** The select and its set operations' selects, at every depth. */
function operandsOf(node: SelectQueryNode): SelectQueryNode[] {
  const operands = [node];
  for (const { expression } of node.setOperations ?? []) {
    let operand: OperationNode = expression;
    // A node of another shape is for the secret guard to refuse.
    while (typeof operand === 'object' && operand !== null && ParensNode.is(operand)) operand = operand.node;
    if (typeof operand === 'object' && operand !== null && SelectQueryNode.is(operand)) operands.push(...operandsOf(operand));
  }
  return operands;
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
    const kept = node.selections.filter(({ selection }) => !(AliasNode.is(selection) && IdentifierNode.is(selection.alias) && this.#names.has(selection.alias.name)));
    return kept.length === node.selections.length ? node : { ...node, selections: kept };
  }

  async transformResult<R>({ result }: { result: R }): Promise<R> {
    return result;
  }
}
