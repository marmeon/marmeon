/**
 * Whether the condition of an update or a delete can leave out a row. Judged by its tree, on the safe side: what cannot be told
 * counts as holding for every row. The text of the app's SQL is not read.
 */
import type { SchemaMetadata } from '../metadata.ts';
import { holdsAggregate, holdsSql } from './nodes.ts';
import type { Comparison, ExpressionNode, ParamNode, RelationNode, SelectNode, Source } from './nodes.ts';

/**
 * For which rows of a table a condition is true: for `every` one, for `none` (it is false or NULL), or for `some`, where it hangs on
 * the row. `unknown` may be true for every one. The first two are said only where they are certain: `not()` turns them round.
 *
 * SECURITY: a negation is judged part by part. Turning an answer round would keep `some` for an `and()` with a part that names no
 * column, whose negation may hold for every row.
 */
type Holds = 'every' | 'none' | 'some' | 'unknown';

/** The table whose rows are asked about. */
export interface Row {
  readonly source: Source;
  readonly nullable: (column: string) => boolean;
  /** Of a source that does not name it. */
  readonly table?: string;
  /** The table of a relation, and whether it finds a row there for every one by its foreign key, unless a filter leaves it out. */
  readonly relation?: (name: string, trashed: boolean) => { readonly table: string; readonly required: boolean } | undefined;
  /** The related row in the filter of a relation, where the row it is asked for can be named too. */
  readonly beside?: Row | undefined;
  /** What the schema says about a row of another table, which `source` names. */
  readonly related?: (table: string, source: Source) => Row;
}

/** A row of `table` as the schema describes it. What the schema does not say for certain is never `required`. */
export const rowOf = (metadata: SchemaMetadata, table: string, source: Source): Row => ({
  source,
  table,
  nullable: (column) => metadata.nullable.get(table)?.has(column) ?? true,
  relation: (name, trashed) => {
    const found = metadata.relations.get(table)?.get(name);

    if (!found) return undefined;
    // The relations are those of the foreign keys, so a key that is not NULL has its row. A soft-deleted one is left out.
    const required =
      found.kind === 'belongsTo' &&
      metadata.nullable.get(table)?.has(found.localKey) === false &&
      (trashed || !metadata.softDeletes.has(found.table));

    return { table: found.table, required };
  },
  related: (other, of) => rowOf(metadata, other, of),
});

/** The row a source stands for: the one asked about, or in the filter of a relation the one beside it. */
function rowAt(source: Source, row: Row): Row | undefined {
  for (let at: Row | undefined = row; at; at = at.beside) if (at.source === source) return at;

  return undefined;
}

/** What was answered for the parts of one condition, so that a query that many columns refer to is visited once. */
interface Memo {
  readonly truth: Map<object, Holds>;
  /** Of the negation of a part. */
  readonly negated: Map<object, Holds>;
  readonly hangs: Map<object, boolean>;
  /** Of a query: whether what rows it finds hangs on the row. Its value is remembered in `hangs`. */
  readonly exists: Map<object, boolean>;
  readonly finds: Map<object, Holds>;
  readonly neverNull: Map<object, boolean>;
  /** The row of a query on the table itself, one for each source, so that its answers are remembered too. */
  readonly rows: Map<object, Row>;
}

const memos = new WeakMap<Row, Memo>();

function memoOf(row: Row): Memo {
  let memo = memos.get(row);

  if (!memo) {
    memo = {
      truth: new Map(),
      negated: new Map(),
      hangs: new Map(),
      exists: new Map(),
      finds: new Map(),
      neverNull: new Map(),
      rows: new Map(),
    };
    memos.set(row, memo);
  }

  return memo;
}

function once<V>(answers: Map<object, V>, part: object, answer: () => V): V {
  let found = answers.get(part);

  if (found === undefined) answers.set(part, (found = answer()));

  return found;
}

/** `false` where the condition may hold for every row whatever the table holds. One that holds for none leaves out all of them. */
export function leavesOut(condition: ExpressionNode | undefined, row: Row): boolean {
  const holds = condition ? truth(condition, row) : 'every';

  return holds === 'some' || holds === 'none';
}

/** What its `not()` holds for. `sure` says that it is never NULL, which `not()` leaves as it is. */
const opposite = (holds: Holds, sure: boolean): Holds =>
  holds === 'every' ? 'none' : holds === 'none' ? (sure ? 'every' : 'unknown') : holds;

const all = (parts: readonly Holds[]): Holds => {
  if (parts.includes('none')) return 'none';
  if (parts.includes('some')) return 'some';

  return parts.includes('unknown') || !parts.length ? 'unknown' : 'every';
};

/** One part that may hold for every row is enough. */
const any = (parts: readonly Holds[]): Holds => {
  if (parts.includes('every')) return 'every';
  if (parts.includes('unknown') || !parts.length) return 'unknown';

  return parts.includes('some') ? 'some' : 'none';
};

/** Of the condition, or of its negation. Exported for its test: `every` and `none` are checked against the databases there. */
export function truth(node: ExpressionNode, row: Row, negated = false): Holds {
  const memo = memoOf(row);

  return once(negated ? memo.negated : memo.truth, node, () => judge(node, row, negated));
}

function judge(node: ExpressionNode, row: Row, negated: boolean): Holds {
  const hanging = (...parts: Below[]): Holds => (parts.some((part) => hangs(part, row)) ? 'some' : 'unknown');
  /** For a node whose negation is told by its own answer. */
  const turned = (holds: Holds): Holds => (negated ? opposite(holds, neverNull(node, row)) : holds);

  switch (node.kind) {
    case 'column':
    case 'revealed':
    case 'equals-hash':
    case 'sql':
      return hanging(node);
    case 'logic':
      // A negated `and` is the `or` of the negated parts, and the other way round.
      return ((node.operator === 'and') === !negated ? all : any)(node.parts.map((part) => truth(part, row, negated)));
    case 'not':
      return truth(node.of, row, !negated);
    case 'null-check': {
      const isNull = neverNull(node.of, row) ? 'none' : hanging(node.of);

      return node.not === negated ? isNull : opposite(isNull, true);
    }

    case 'contains':
      return node.text === '' ? turned('every') : hanging(node.of);
    case 'compare': {
      const { left, right } = node;
      // Where a side is NULL, both the comparison and its opposite are.
      const operator = negated ? NEGATED[node.operator] : node.operator;

      if (right.kind === 'param' && typeof right.value === 'boolean') return besideBoolean(operator, right.value, left, row);
      if (equal(left, right)) return besideItself(operator, left, neverNull(left, row));
      // A constant condition on a side is written without its column: the other side is compared with `true` or `false`.
      const fixed = constantValue(right, row);

      if (fixed !== undefined) return besideBoolean(operator, fixed, left, row);
      const before = right.kind === 'param' ? undefined : constantValue(left, row);

      if (before !== undefined && right.kind !== 'param') return besideBoolean(MIRRORED[operator], before, right, row);

      return hanging(left, right);
    }

    case 'in': {
      const { left, values } = node;
      const not = node.not !== negated;

      if (!values.length) return not ? 'every' : 'none';
      if (values.some(({ value }) => typeof value !== 'boolean')) return hanging(left);
      const both = values.some(({ value }) => value) && values.some(({ value }) => !value);

      if (both) return not ? 'none' : neverNull(left, row) ? 'every' : 'unknown';

      return besideBoolean(not ? 'ne' : 'eq', values[0]!.value as boolean, left, row);
    }

    case 'in-query': {
      const itself = inItself(node.left, node.query, row);

      if (itself) return turned(itself);
      const found = finds(node.query, row);

      return turned(found === 'none' || found === 'some' ? found : hanging(node.left, ...outputs(node.query)));
    }

    case 'exists':
      return turned(finds(node.query, row));
    case 'has': {
      // The keys that link its rows to the row are written later, and are no part of the tree. Where one is NULL it finds none.
      const found = findsRelated(node, row);

      if (found === 'none' || !linked(node, row)) return turned(found);

      // The negation of one that every row has finds rows whose key leads nowhere.
      return !negated && hasEvery(node, row) ? 'unknown' : 'some';
    }

    case 'coalesce': {
      // Its negation is `coalesce()` of the two negations.
      const holds = truth(node.of, row, negated);
      const { fallback } = node;

      if (neverNull(node.of, row) || holds !== 'none') return holds;

      // Where it is NULL, the other one decides.
      return fallback.kind === 'param' && fallback.value === negated ? 'none' : 'unknown';
    }

    case 'select':
    case 'count-of':
    case 'key':
      return hanging(node);
    // No condition: the renderer refuses them where one stands.
    case 'aggregate':
    case 'related':
    case 'rows':
    case 'all':
      return 'unknown';
    default:
      node satisfies never;

      return 'unknown';
  }
}

/** Whether the relation is one of the row itself, not of a source inside a query. */
const linked = ({ of }: RelationNode, row: Row): boolean => rowAt(of, row) !== undefined;

/** The row a relation finds, beside the one it is asked for: what the schema says of it counts in the filter. */
function relatedTo({ of, name, trashed, query }: RelationNode, row: Row): { inner: Row; required: boolean } | undefined {
  const own = rowAt(of, row);
  const found = own?.relation?.(name, trashed);
  const { related } = own ?? {};

  if (!found || !related) return undefined;
  const inner = once(memoOf(row).rows, query.from, (): Row => ({ ...related(found.table, query.from), beside: row }));

  return { inner, required: found.required };
}

/** What `finds()` says of its query. Judged for the one row alone: for both in turn, each level inside would double the work. */
const findsRelated = (node: RelationNode, row: Row): Holds => finds(node.query, relatedTo(node, row)?.inner ?? row);

/** Whether every row may have one: by its foreign key, and by a filter that is none for the related rows and the row alike. */
function hasEvery(node: RelationNode, row: Row): boolean {
  const found = relatedTo(node, row);

  return !!found?.required && !leavesOut(node.query.where, found.inner);
}

/** The same comparison with its sides changed. */
const MIRRORED: Readonly<Record<Comparison, Comparison>> = { eq: 'eq', ne: 'ne', lt: 'gt', lte: 'gte', gt: 'lt', gte: 'lte' };

const NEGATED: Readonly<Record<Comparison, Comparison>> = { eq: 'ne', ne: 'eq', lt: 'gte', lte: 'gt', gt: 'lte', gte: 'lt' };

/** What a side that is the same for every row stands for, where that is certain: a condition that never holds can be NULL. */
function constantValue(side: ExpressionNode | ParamNode, row: Row): boolean | undefined {
  if (side.kind === 'param') return undefined;
  const holds = truth(side, row);

  if (holds === 'every') return true;

  return holds === 'none' && neverNull(side, row) ? false : undefined;
}

/**
 * Whether what is written for the part depends on a column of the row. A condition that is constant does not, whatever it names:
 * `contains('')` and an empty list are written without their column.
 */
function hangs(node: Below, row: Row): boolean {
  if (!node || node.kind === 'param') return false;

  return once(memoOf(row).hangs, node, () => {
    switch (node.kind) {
      case 'column': {
        const { source, name } = node;

        if (rowAt(source, row)) return true;
        if (source.kind !== 'derived') return false;

        return outputsNamed(source.query, name).some((of) => hangs(of, row));
      }

      case 'revealed':
      case 'equals-hash':
        return hangs(node.of, row);
      case 'sql':
        return node.parts.some((part) => hangs(part, row));
      case 'aggregate':
        return hangs(node.of, row);
      case 'select':
        return reaches(node, row, 'value');
      case 'count-of':
      case 'has':
        // Of no row it is 0, or false, for every one.
        if (node.kind === 'has' && linked(node, row) && hasEvery(node, row)) return false;

        return findsRelated(node, row) !== 'none' && (linked(node, row) || reaches(node.query, row, 'exists'));
      case 'key':
        return hangs(node.left, row) || hangs(node.right, row);
      // Rows are only selected, where nothing hangs on them, and `all` stands for columns that are not known yet.
      case 'related':
      case 'rows':
      case 'all':
        return false;
      case 'logic':
      case 'not':
      case 'compare':
      case 'in':
      case 'in-query':
      case 'exists':
      case 'contains':
      case 'null-check':
      case 'coalesce': {
        const holds = truth(node, row);

        return holds === 'unknown' ? partHangs(node, row) : holds === 'some';
      }

      default:
        node satisfies never;

        return false;
    }
  });
}

type ConditionNode = Extract<
  ExpressionNode,
  { kind: 'logic' | 'not' | 'compare' | 'in' | 'in-query' | 'exists' | 'contains' | 'null-check' | 'coalesce' }
>;

/** For a condition nobody can tell: whether a part of it hangs on the row. Forms that are so only because of NULL do not. */
function partHangs(node: ConditionNode, row: Row): boolean {
  const anyHangs = (...parts: Below[]): boolean => parts.some((part) => hangs(part, row));

  switch (node.kind) {
    case 'logic':
      return anyHangs(...node.parts);
    case 'not':
    case 'null-check':
    case 'contains':
      return anyHangs(node.of);
    case 'compare':
      return !equal(node.left, node.right) && anyHangs(node.left, node.right);
    case 'in': {
      const both = node.values.some(({ value }) => value === true) && node.values.some(({ value }) => value === false);

      return !both && anyHangs(node.left);
    }

    case 'in-query':
      return !inItself(node.left, node.query, row) && (anyHangs(node.left) || reaches(node.query, row, 'value'));
    case 'exists':
      return reaches(node.query, row, 'exists');
    case 'coalesce':
      return anyHangs(node.of, node.fallback);
    default:
      node satisfies never;

      return false;
  }
}

/**
 * Whether what the query gives depends on the row. Under `exists()`, and for one that is read like a table, only whether it finds
 * rows counts: what it selects and how it sorts do not, unless it is an aggregate.
 */
function reaches(query: SelectNode, row: Row, use: 'value' | 'exists'): boolean {
  const judged = (): boolean => {
    const { from, joins, where, group, having, order, limit, offset, columns } = query;
    const anyHangs = (parts: readonly Below[]): boolean => parts.some((part) => hangs(part, row));
    const aggregated = columns !== 'all' && columns.some(({ of }) => holdsAggregate(of));

    // Without a row it gives NULL for every row: a count behind an offset has none.
    if (finds(query, row) === 'none' || (aggregated && !group.length && offset)) return false;
    const sources = [from, ...joins.map((joined) => joined.source)];

    return (
      sources.some((source) => source.kind === 'derived' && reaches(source.query, row, 'exists')) ||
      anyHangs([where, having, ...group, ...joins.map((joined) => joined.on)]) ||
      ((use === 'value' || aggregated) && anyHangs(outputs(query))) ||
      (use === 'value' && (limit !== undefined || !!offset) && anyHangs(order.map(({ by }) => by)))
    );
  };

  // A query that another one reads like a table is asked for by each that does.
  return use === 'exists' ? once(memoOf(row).exists, query, judged) : judged();
}

const outputsNamed = (query: SelectNode, name: string): readonly ExpressionNode[] =>
  query.columns === 'all' ? [] : query.columns.filter((out) => out.name === name).map(({ of }) => of);

/** A comparison with `true` or `false`; `false` is the smaller one. */
function besideBoolean(operator: Comparison, value: boolean, of: ExpressionNode, row: Row): Holds {
  const left = (): Holds => truth(of, row);
  const turned = (): Holds => truth(of, row, true);
  const every = (): Holds => (neverNull(of, row) ? 'every' : 'unknown');

  switch (operator) {
    case 'eq':
      return value ? left() : turned();
    case 'ne':
      return value ? turned() : left();
    case 'lt':
      return value ? turned() : 'none';
    case 'lte':
      return value ? every() : turned();
    case 'gt':
      return value ? 'none' : left();
    case 'gte':
      return value ? left() : every();
    default:
      operator satisfies never;

      return 'unknown';
  }
}

/** `x = x`. Where `x` can be NULL it leaves out those rows, but nobody asks for them so. */
function besideItself(operator: Comparison, of: ExpressionNode, sure: boolean): Holds {
  if (operator === 'eq' || operator === 'lte' || operator === 'gte')
    return sure && !holdsSql(of) && !holdsQuery(of) ? 'every' : 'unknown';

  // Written twice, SQL such as `random()` and a query need not give the same.
  return holdsSql(of) || holdsQuery(of) ? 'unknown' : 'none';
}

/** Whether the query finds a row, asked for each row of the table around it. */
function finds(query: SelectNode, row: Row): Holds {
  return once(memoOf(row).finds, query, () => {
    if (query.limit === 0) return 'none';
    const holds = findsAny(query, row);

    return query.offset && holds === 'every' ? 'unknown' : holds;
  });
}

function findsAny(query: SelectNode, row: Row): Holds {
  const { group, columns, joins } = query;
  const from = (source: Source): Holds => (source.kind === 'derived' ? finds(source.query, row) : 'unknown');
  let sources = from(query.from);

  for (const { type, source, on } of joins) {
    const joined = from(source);

    // Only an inner join leaves out rows of both sides.
    if (type === 'inner') sources = all([sources, joined, truth(on, row)]);
    else if (type === 'right') sources = joined;
    else if (type === 'full') sources = any([sources, joined]);
  }

  const rows = query.where ? all([sources, truth(query.where, row)]) : sources;
  const having = query.having && truth(query.having, row);

  if (group.length || columns === 'all') return having ? all([rows, having]) : rows;

  // One row, whatever it is computed from. SQL of the app may be an aggregate too.
  if (columns.some(({ of }) => holdsAggregate(of) || holdsSql(of))) {
    if (!having) return columns.some(({ of }) => holdsAggregate(of)) ? 'every' : 'unknown';

    return having === 'unknown' && rows === 'some' ? 'some' : having;
  }

  return having ? all([rows, having]) : rows;
}

const outputs = (query: SelectNode): readonly ExpressionNode[] =>
  query.columns === 'all' ? [] : query.columns.map(({ of }) => of);

/** `t.id.in(<every id of t>)`, or perhaps every one: `undefined` where the query leaves out some, or is about something else. */
function inItself(left: ExpressionNode, query: SelectNode, row: Row): 'every' | 'unknown' | undefined {
  const { from, columns, joins, where, having, limit, offset } = query;

  const own = left.kind === 'column' ? rowAt(left.source, row) : undefined;

  if (left.kind !== 'column' || !own) return undefined;
  const table = own.source.kind === 'source' ? own.source.table : own.table;

  if (from.kind !== 'source' || from.table !== table) return undefined;
  if (joins.length || having || limit !== undefined || offset) return undefined;
  if (columns !== 'all') {
    const of = columns[0]?.of;

    // It may stand for that one column alone, by its `except`.
    if (columns.length === 1 && of?.kind === 'all' && of.of === from) return 'unknown';
    if (columns.length !== 1 || of?.kind !== 'column' || of.source !== from || of.name !== left.name) return undefined;
  }

  const inner = once(memoOf(row).rows, from, (): Row => ({ ...own, source: from, beside: undefined }));
  const chosen = where ? truth(where, inner) : 'every';

  if (chosen === 'some' || chosen === 'none') return undefined;

  return chosen === 'every' && neverNull(left, row) ? 'every' : 'unknown';
}

type Below = ExpressionNode | ParamNode | null | undefined;

const holdsQuery = (node: Below): boolean => some(node, (part) => part.kind === 'select');

/** Every object of a tree, those of the queries in it too. A tree holds no circle: it is frozen from the leaves up. */
function some(node: unknown, test: (part: { readonly kind?: unknown }) => boolean): boolean {
  if (typeof node !== 'object' || node === null || node instanceof Date || node instanceof Uint8Array) return false;

  return test(node) || Object.values(node).some((part) => some(part, test));
}

/** Whether two parts say the same, values and queries included. */
function equal(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (a instanceof Date || b instanceof Date) return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  const [keys, others] = [Object.keys(a), Object.keys(b)];

  return (
    keys.length === others.length &&
    keys.every((key) => Object.hasOwn(b, key) && equal((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]))
  );
}

function neverNull(node: Below, row: Row): boolean {
  return !!node && once(memoOf(row).neverNull, node, () => judgeNeverNull(node, row));
}

function judgeNeverNull(node: ExpressionNode | ParamNode, row: Row): boolean {
  switch (node.kind) {
    case 'param':
    case 'null-check':
    case 'exists':
    case 'equals-hash':
    case 'has':
    case 'count-of':
      return true;
    case 'column':
      return rowAt(node.source, row)?.nullable(node.name) === false;
    case 'revealed':
    case 'not':
      return neverNull(node.of, row);
    // The empty search and the empty list are written as a comparison of two numbers.
    case 'contains':
      return node.text === '' || neverNull(node.of, row);
    case 'compare':
    case 'key':
      return neverNull(node.left, row) && neverNull(node.right, row);
    case 'logic':
      return node.parts.every((part) => neverNull(part, row));
    case 'in':
      return !node.values.length || neverNull(node.left, row);
    case 'coalesce':
      return neverNull(node.of, row) || neverNull(node.fallback, row);
    case 'aggregate':
      return node.name === 'count';
    case 'select':
      // A count of its own always has a row.
      return !node.group.length && !node.having && node.limit !== 0 && !node.offset && outputs(node).some((of) => countsRows(of));
    case 'in-query':
    case 'sql':
    case 'related':
    case 'rows':
    case 'all':
      return false;
    default:
      node satisfies never;

      return false;
  }
}

const countsRows = (of: ExpressionNode): boolean => of.kind === 'aggregate' && of.name === 'count';
