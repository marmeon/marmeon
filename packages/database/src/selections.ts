import { withCode } from '@marmeon/core/internal';
import { AliasNode, IdentifierNode, type KyselyPlugin, type OperationNode, ParensNode, ReferenceNode, type RootOperationNode, SelectAllNode, SelectQueryNode, type SelectionNode } from 'kysely';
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

/**
 * The names under which a statement as it ran outputs a value read with `secret()` at its top level: a select's selections, a write's
 * `returning`. In a set operation a column takes the name of the first operand, so a `secret()` in any operand hides that name. The
 * rows get these as non-enumerable properties (`RelationsPlugin.convert`). A statement with `explain` has none: its rows are a plan.
 * Throws when a column of a set operation that reads with `secret()` has no name in the first operand, since its value could not be
 * hidden. The secret guard refuses a column with no name first (D9); a wildcard before the column may reach this backstop (D10).
 */
export function hiddenAliases(node: RootOperationNode): string[] {
  if ((node as { explain?: unknown }).explain !== undefined) return [];
  if (!SelectQueryNode.is(node)) {
    return listOf(node).flatMap(({ selection }) => {
      const name = isSecretSelection(selection) ? outputName(selection) : undefined;
      return name === undefined ? [] : [name];
    });
  }
  const operands = operandsOf(node);
  const first = operands[0]!.selections ?? [];
  const hidden = new Set<string>();
  const width = Math.max(...operands.map((operand) => operand.selections?.length ?? 0));
  for (let at = 0; at < width; at++) {
    if (!operands.some((operand) => operand.selections?.[at] && isSecretSelection(operand.selections[at]!.selection))) continue;
    // In a set operation, a wildcard at or before the position makes the column it lines up with unknown.
    const name = operands.length > 1 && first.slice(0, at + 1).some(({ selection }) => isWildcard(selection)) ? undefined : first[at] && outputName(first[at]!.selection);
    if (name === undefined) {
      throw new Error(withCode('D10', `A set operation (union, intersect, except) reads a value with secret() in column ${at + 1}, but the first select has no name for that column, so the value cannot be hidden from the rows. Read the value with secret() in the first select of the set operation, under a name. See docs/migrations.md#secret-columns.`));
    }
    hidden.add(name);
  }
  return [...hidden];
}

/** The rows of a statement with these aliases, as `convert` computed them for the statement that ran (keyed by the compiled query). */
export const hiddenOf = new WeakMap<object, readonly string[]>();

const isWildcard = (selection: OperationNode): boolean => SelectAllNode.is(selection) || (ReferenceNode.is(selection) && SelectAllNode.is(selection.column));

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
