/** An insert, update or delete as data, frozen like the tree of a read. */
import type { ExpressionNode, OutputNode, ParamNode, TableSource } from './nodes.ts';
import { withoutKeys, type ConflictNode } from './upsert.ts';

/** What is written into one column. `null` is NULL. */
export interface AssignNode {
  readonly kind: 'assign';
  readonly column: string;
  readonly value: ExpressionNode | ParamNode | null;
}
interface Written {
  readonly table: TableSource;
  readonly returning: readonly OutputNode[] | undefined;
}
export interface InsertNode extends Written {
  readonly kind: 'insert';
  /** A column a row does not name gets its default. */
  readonly rows: readonly (readonly AssignNode[])[];
  readonly conflict?: ConflictNode | undefined;
  /** One of several statements for what the app wrote as one insert. */
  readonly part: boolean;
  /** Columns the app named with `undefined`: nothing is written for them, and the table has to have them. */
  readonly omitted: readonly string[];
}
interface Chosen extends Written {
  readonly where: ExpressionNode | undefined;
  /** The app said that every row is meant. */
  readonly all: boolean;
}
export interface UpdateNode extends Chosen {
  readonly kind: 'update';
  readonly set: readonly AssignNode[];
  readonly omitted: readonly string[];
}
export interface DeleteNode extends Chosen {
  readonly kind: 'delete';
}
export type WriteNode = InsertNode | UpdateNode | DeleteNode;

export const assign = (column: string, value: AssignNode['value']): AssignNode =>
  Object.freeze({ kind: 'assign', column, value });

export const insert = (node: Omit<InsertNode, 'kind'>): InsertNode =>
  Object.freeze({
    kind: 'insert',
    table: node.table,
    rows: Object.freeze(node.rows.map((row) => Object.freeze([...row]))),
    conflict: node.conflict,
    part: node.part,
    omitted: Object.freeze([...node.omitted]),
    returning: node.returning && Object.freeze([...node.returning]),
  });

export const update = (node: Omit<UpdateNode, 'kind'>): UpdateNode =>
  Object.freeze({
    kind: 'update',
    table: node.table,
    set: Object.freeze([...node.set]),
    where: node.where,
    all: node.all,
    omitted: Object.freeze([...node.omitted]),
    returning: node.returning && Object.freeze([...node.returning]),
  });

export const remove = (node: Omit<DeleteNode, 'kind'>): DeleteNode =>
  Object.freeze({
    kind: 'delete',
    table: node.table,
    where: node.where,
    all: node.all,
    returning: node.returning && Object.freeze([...node.returning]),
  });

/**
 * An insert as statements whose rows name the same columns each, for a database that has no word for a default among the values.
 * Only neighbours go together, so the rows keep their order. A row that names no column is a statement of its own.
 */
export function sameColumns(node: InsertNode): readonly InsertNode[] {
  const groups: { readonly key: string; readonly rows: (readonly AssignNode[])[] }[] = [];

  for (const row of node.rows) {
    const key = JSON.stringify(row.map(({ column }) => column).toSorted());
    const last = groups.at(-1);

    if (last && row.length && last.key === key) last.rows.push(row);
    else groups.push({ key, rows: [row] });
  }

  return groups.length > 1
    ? groups.map(({ rows }, index) =>
        insert({ ...node, rows, part: true, conflict: index ? withoutKeys(node.conflict) : node.conflict }),
      )
    : [node];
}

/**
 * The order of assignments that are carried out one after the other: one that reads a column comes before the one that writes it.
 * `undefined` where there is none. Reading the column it writes itself is no reason to wait.
 */
export function readersFirst<A extends { readonly column: string; readonly reads: ReadonlySet<string> }>(
  assignments: readonly A[],
): readonly A[] | undefined {
  const left = [...assignments];
  const sorted: A[] = [];

  while (left.length) {
    const next = left.findIndex((one) => !left.some((other) => other !== one && other.reads.has(one.column)));

    if (next < 0) return undefined;
    sorted.push(...left.splice(next, 1));
  }

  return sorted;
}
