/**
 * Whether the condition of an update or a delete can leave out a row. Judged by its tree, on the safe side: what cannot be told
 * counts as holding for every row. The text of the app's SQL is not read.
 */
import type { SchemaMetadata } from '../metadata.ts';
import { column, combined, constantOf, holdsAggregate, holdsSql, logic, output, select } from './nodes.ts';
import { DEPTH } from './ctes.ts';
import type {
  AggregateNode,
  ColumnNode,
  CombinedSource,
  Comparison,
  ExpressionNode,
  ParamNode,
  RelationNode,
  SelectNode,
  Source,
  CteSource,
} from './nodes.ts';
import { chainOf, readsWhole } from './sets.ts';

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
  /** Whether rows of it can be soft-deleted. */
  readonly softDeletes?: boolean;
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
  softDeletes: metadata.softDeletes.has(table),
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
  /** Of a query: whether what rows it finds hangs on the row. */
  readonly exists: Map<object, boolean>;
  /** The same where what it gives counts too. */
  readonly value: Map<object, boolean>;
  readonly finds: Map<object, Holds>;
  readonly wholes: Map<object, WholeHangs>;
  /** Of queries put together, by the column that is looked for: `null` for no answer. */
  readonly itself: Map<object, Map<string, 'every' | 'unknown' | null>>;
  readonly neverNull: Map<object, boolean>;
  /** The row of a query on the table itself, one for each source, so that its answers are remembered too. */
  readonly rows: Map<object, Row>;
  /** How often a `where()` was put into a query that is read, see {@link MOST_PUSHED}. */
  pushed: number;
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
      value: new Map(),
      finds: new Map(),
      wholes: new Map(),
      itself: new Map(),
      neverNull: new Map(),
      rows: new Map(),
      pushed: 0,
    };
    memos.set(row, memo);
  }

  return memo;
}

function once<K, V>(answers: Map<K, V>, part: K, answer: () => V): V {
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
    // Only true, false and NULL are a condition. Any other value stands beside something, and what a comparison says of two of
    // them only the database knows.
    case 'constant':
      if (typeof node.value === 'boolean') return turned(node.value ? 'every' : 'none');

      return node.value === null ? turned('none') : 'unknown';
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
      // A column of queries put together may give the other side itself.
      if (right.kind !== 'param' && (mayGive(left, right, row) || mayGive(right, left, row))) return 'unknown';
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

    case 'alive': {
      const own = rowAt(node.of, row);

      return turned(own?.softDeletes ? 'some' : own?.softDeletes === false ? 'every' : 'unknown');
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

        // A column of queries put together stands only in their own order, which what they give is judged with.
        return source.kind === 'derived' && columnHangs(source.query, name, row);
      }

      case 'revealed':
      case 'equals-hash':
        return hangs(node.of, row);
      case 'sql':
        return node.parts.some((part) => hangs(part, row));
      // Computed from many rows: one of the queries that gives the row in one of them is enough.
      case 'aggregate':
        return hangs(node.of, row) || anyColumnHangs(node.of, row);
      case 'select':
        return reaches(node, row, 'value');
      case 'count-of':
      case 'has':
        // Of no row it is 0, or false, for every one.
        if (node.kind === 'has' && linked(node, row) && hasEvery(node, row)) return false;

        return findsRelated(node, row) !== 'none' && (linked(node, row) || reaches(node.query, row, 'exists'));
      case 'key':
        return hangs(node.left, row) || hangs(node.right, row);
      case 'alive':
        return truth(node, row) === 'some';
      // Rows are only selected, where nothing hangs on them, and `all` stands for columns that are not known yet.
      case 'related':
      case 'rows':
      case 'all':
      // The same for every row.
      case 'constant':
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
      // The second counts only where the first can be NULL.
      return anyHangs(node.of) || (!neverNull(node.of, row) && anyHangs(node.fallback));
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
      sources.some(
        (source) =>
          (source.kind === 'derived' && reaches(source.query, row, 'exists')) ||
          (source.kind === 'combined' && wholeReaches(source, row, use)),
      ) ||
      anyHangs([where, having, ...group, ...joins.map((joined) => joined.on)]) ||
      ((use === 'value' || aggregated) && anyHangs(outputs(query))) ||
      (use === 'value' && (limit !== undefined || !!offset) && anyHangs(order.map(({ by }) => by)))
    );
  };

  // A query that another one reads like a table is asked for by each that does.
  return once(memoOf(row)[use], query, judged);
}

/** Of queries put together: for which of them a condition on their rows, or on one of their columns, hangs on the row. */
interface WholeHangs {
  /** Whether the rows do, after each of the queries. */
  readonly rows: readonly boolean[];
  readonly value: (name: string) => boolean;
}

/**
 * SECURITY: after `union()` and `unionAll()` what hangs on the row is what every query that can find a row hangs on: one that does not
 * gives its rows for every row. After `intersect()` and `except()` one side is enough, but not by a value both sides select: `u.id`
 * beside `u.id` is always the same.
 */
function wholeHangs(source: CombinedSource, row: Row): WholeHangs {
  return once(memoOf(row).wholes, source, () => {
    const { queries, operators } = chainOf(source);
    const names = [...new Set(queries.flatMap((query) => namesOfOutputs(query)))];
    let found = finds(queries[0]!, row) !== 'none';
    /** What the queries before give under the name. */
    const given = new Map(names.map((name) => [name, found ? behind(outputsNamed(queries[0]!, name)) : []]));
    const values = new Map(names.map((name) => [name, columnHangs(queries[0]!, name, row)]));
    let hanging = reaches(queries[0]!, row, 'exists');
    const rows = [hanging];

    for (const [index, operator] of operators.entries()) {
      const query = queries[index + 1]!;
      const other = finds(query, row) !== 'none';
      const compared = operator === 'intersect' || operator === 'except';
      const either = (before: boolean, after: boolean): boolean => (!found || before) && (!other || after);

      // What leaves out nothing changes nothing.
      if (operator === 'except' && !other) {
        rows.push(hanging);
        continue;
      }

      hanging = compared ? hanging || reaches(query, row, 'exists') : either(hanging, reaches(query, row, 'exists'));

      for (const name of names) {
        const before = given.get(name)!;
        const more = other ? behind(outputsNamed(query, name)) : [];
        const shared = compared && before.some((one) => more.some((two) => equal(one, two)));
        const value = columnHangs(query, name, row);

        values.set(name, compared ? !shared && (values.get(name)! || value) : either(values.get(name)!, value));
        given.set(name, [...before, ...more]);
        if (compared && values.get(name)) hanging = true;
      }

      if (operator === 'intersect') found &&= other;
      else if (operator !== 'except') found ||= other;
      rows.push(hanging);
    }

    return { rows, value: (name) => values.get(name) ?? false };
  });
}

/** Whether a column of a query that is read like a table hangs on the row. */
function columnHangs({ columns, from }: SelectNode, name: string, row: Row): boolean {
  if (columns !== 'all') return columns.some((out) => out.name === name && hangs(out.of, row));

  return from.kind === 'combined' && wholeHangs(from, row).value(name);
}

/** Whether any query that a column in the expression comes from makes it hang on the row. */
const anyColumnHangs = (node: Below, row: Row): boolean =>
  some(node, (part) => {
    const { source, name } = part as Partial<ColumnNode>;

    if (part.kind !== 'column') return false;
    if (source!.kind === 'combined') return chainOf(source!).queries.some((query) => givenHangs(query, name!, row));

    return source!.kind === 'derived' && givenHangs(source!.query, name!, row);
  });

const givenHangs = (query: SelectNode, name: string, row: Row): boolean => outputsNamed(query, name).some((of) => hangs(of, row));

/** Of the query itself, or of the first one it puts together: all of them give the same names. */
function namesOfOutputs(query: SelectNode): readonly string[] {
  let node = query;

  while (node.columns === 'all' && node.from.kind === 'combined') node = node.from.left;

  return node.columns === 'all' ? [] : node.columns.map(({ name }) => name);
}

/**
 * The expressions that the values of these come from: a column of a query that is read like a table, or of queries put together, is
 * what is selected there.
 */
function behind(of: readonly ExpressionNode[]): readonly ExpressionNode[] {
  // A set grows while it is gone through, and holds what is asked for twice once. What a query with a name gives never names the row.
  const all = new Set(of);

  for (const one of all) {
    if (one.kind !== 'column') continue;
    const { source, name } = one;
    const queries = source.kind === 'combined' ? chainOf(source).queries : source.kind === 'derived' ? [source.query] : [];

    for (const query of queries) for (const next of outputsNamed(query, name)) all.add(next);
  }

  return [...all];
}

/** Whether the side is a column of queries put together that one of them may fill with `other`, which names the row. */
function mayGive(side: ExpressionNode, other: ExpressionNode, row: Row): boolean {
  if (side.kind !== 'column' || !hangs(other, row)) return false;
  const { source } = side;
  const whole = source.kind === 'combined' || (source.kind === 'derived' && readsWhole(source.query));

  return whole && behind([side]).some((of) => equal(of, other));
}

/** What the queries find hangs on the row, and where their values count, what they give. */
function wholeReaches(source: CombinedSource, row: Row, use: 'value' | 'exists'): boolean {
  const { rows, value } = wholeHangs(source, row);

  return rows.at(-1)! || (use === 'value' && namesOfOutputs(source.left).some(value));
}

/** Of a query that puts others together, what each of them gives. */
function outputsNamed(query: SelectNode, name: string): readonly ExpressionNode[] {
  // A set grows while it is gone through, and holds a query that is asked for twice once.
  const queries = new Set([query]);
  const found: ExpressionNode[] = [];

  for (const { columns, from } of queries)
    if (columns !== 'all') found.push(...columns.filter((out) => out.name === name).map(({ of }) => of));
    else if (from.kind === 'combined') for (const of of chainOf(from).queries) queries.add(of);

  return found;
}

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
  // Written twice, SQL such as `random()` and a query need not give the same.
  const open = some(of, ({ kind }) => kind === 'sql' || kind === 'select');

  if (operator === 'eq' || operator === 'lte' || operator === 'gte') return sure && !open ? 'every' : 'unknown';

  return open ? 'unknown' : 'none';
}

/**
 * Whether a query with a name has a row. Nothing in it names the row, so it never hangs on it: what only a value of a table decides may hold
 * for every one.
 */
function findsNamed({ of }: CteSource, row: Row): Holds {
  // A recursion has the rows it starts with. What it finds of its own is asked for in no condition outside it.
  const found = of.kind === 'self' ? 'unknown' : finds(of.query, row);

  return found === 'some' ? 'unknown' : found;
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
  const from = (source: Source): Holds =>
    source.kind === 'derived'
      ? finds(source.query, row)
      : source.kind === 'combined'
        ? findsWhole(source, row)
        : source.kind === 'cte'
          ? findsNamed(source, row)
          : 'unknown';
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

/** Whether several queries put together find a row. */
function findsWhole(source: CombinedSource, row: Row): Holds {
  const { queries, operators } = chainOf(source);
  let found = finds(queries[0]!, row);

  for (const [index, operator] of operators.entries()) {
    const query = queries[index + 1]!;
    const other = finds(query, row);

    if (operator === 'intersect' || operator === 'except') {
      if (found === 'none' || (operator === 'except' && other === 'none')) continue;
      // Which rows both have, or only one, is not known.
      const hanging = wholeHangs(source, row).rows[index + 1]!;

      found = operator === 'intersect' && other === 'none' ? 'none' : hanging ? 'some' : 'unknown';
    } else found = any([found, other]);
  }

  return found;
}

const outputs = (query: SelectNode): readonly ExpressionNode[] =>
  query.columns === 'all' ? [] : query.columns.map(({ of }) => of);

/** `t.id.in(<every id of t>)`, or perhaps every one: `undefined` where the query leaves out some, or is about something else. */
function inItself(left: ExpressionNode, query: SelectNode, row: Row): 'every' | 'unknown' | undefined {
  const { from, columns, joins, where, having, limit, offset } = query;

  // Its order, or an offset of 0, leaves out nothing.
  if (from.kind === 'combined' && columns === 'all' && !joins.length && !where && limit === undefined && !offset) {
    // Remembered by the name alone, so only for the columns of the one row.
    if (left.kind !== 'column' || left.source !== row.source) return wholeItself(left, from, row);
    const answers = once(memoOf(row).itself, query, () => new Map());

    return once(answers, left.name, () => wholeItself(left, from, row) ?? null) ?? undefined;
  }

  const own = left.kind === 'column' ? rowAt(left.source, row) : undefined;

  if (left.kind !== 'column' || !own) return undefined;
  // A query with a name, and one that is read like a table, are what they are on their own. A recursion has every row that it starts with.
  const read = from.kind === 'derived' ? from.query : from.kind === 'cte' && from.of.kind === 'named' ? from.of.query : undefined;

  if (read) return joins.length || having || limit !== undefined || offset ? undefined : inRead(left, query, read, row);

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

/** {@link inItself} for a query that reads `read` like a table, or by its name. */
function inRead(
  left: ColumnNode,
  { from, columns, where }: SelectNode,
  read: SelectNode,
  row: Row,
): 'every' | 'unknown' | undefined {
  const [only, ...more] = columns === 'all' ? [] : columns;
  const named = only?.of.kind === 'column' && only.of.source === from ? only.of.name : undefined;

  if (more.length || (only && named === undefined && only.of.kind !== 'all')) return undefined;
  // Which column it gives is not always known by its name: any of them may be the row's own.
  const names = named === undefined ? [...givenNames(read)].map((name) => name ?? left.name) : [named];
  const answers = names.map((name) => {
    if (!where) return inItself(left, oneOf(read, name), row);

    // SECURITY: in doubt every row.
    return ++memoOf(row).pushed > MOST_PUSHED ? 'unknown' : inItself(left, pushed(read, name, where, from), row);
  });
  const found = answers.includes('unknown') ? 'unknown' : answers.find((answer) => answer !== undefined);

  if (!found) return undefined;

  // Which rows `intersect()` and `except()` leave of one column alone says nothing about those of all of them.
  return found === 'every' && named !== undefined && neverNull(left, row) && !readsWhole(read) ? 'every' : 'unknown';
}

/**
 * How often one condition is put into a query. A chain of queries, each of which puts the one before together with itself, doubles that with
 * every name.
 */
const MOST_PUSHED = 256;

/**
 * The query with the one column alone, and with the `where()` of its reader in its own words: each column of `source` there is what the query
 * gives under that name. So the condition is judged as one that is written on the query itself, for each of the queries it puts together.
 */
function pushed(read: SelectNode, name: string, where: ExpressionNode, source: Source): SelectNode {
  const { columns, from } = read;

  if (columns === 'all' && from.kind === 'combined') {
    if (ignoresRight(from)) return withinPage(read, pushed(from.left, name, where, source));
    const [left, right] = [from.left, from.right].map((side) => pushed(side, name, where, source));

    return select({ ...read, from: combined(from.operator, left!, right!) });
  }

  const plainly = (asked: string) =>
    columns === 'all' ? undefined : columns.find((out) => out.of.kind !== 'all' && out.name === asked)?.of;
  const counted = plainly(name) ?? column(from, name);
  const grouped = new Map<object, unknown>();
  const give = (asked: string): ExpressionNode => {
    const plain = plainly(asked);

    if (plain) return ofGroups(plain, counted, grouped) as ExpressionNode;
    // SECURITY: a tree starts with rows of depth 0, whatever it goes on with, so the depth alone chooses none of them.
    if (isDepth(source, asked)) return constantOf(0);
    const whole = columns === 'all' ? undefined : columns.find(({ of }) => of.kind === 'all')?.of;

    return column(whole?.kind === 'all' ? whole.of : from, asked);
  };
  const condition = replaced(where, source, give, new Map()) as ExpressionNode;
  const both = (own: ExpressionNode | undefined): ExpressionNode => (own ? logic('and', [own, condition]) : condition);
  const chosen = (query: SelectNode): SelectNode => {
    const { from } = query;

    // Several `all()` may hold the name: then the condition stands in each of the queries that {@link oneOf} put together.
    if (query.columns === 'all' && from.kind === 'combined')
      return select({ ...query, from: combined(from.operator, chosen(from.left), chosen(from.right)) });

    // Also one on an aggregate: a `having()` counts as a filter whatever it says, and this query is only judged.
    return select({ ...query, where: both(query.where) });
  };

  return chosen(oneOf(read, name));
}

/** What a condition can read a column of: {@link rebuilt} keeps it as it is. */
const KEPT: ReadonlySet<unknown> = new Set(['source', 'cte', 'related', 'self', 'named']);

/**
 * The part with what `change` puts in place of its nodes, `undefined` for a node it leaves to its own parts. What nothing changes stays the
 * same object, and each object is gone through once.
 */
function rebuilt(
  part: unknown,
  change: (node: object, again: (part: unknown) => unknown) => unknown,
  done: Map<object, unknown>,
): unknown {
  if (typeof part !== 'object' || part === null || part instanceof Date || part instanceof Uint8Array) return part;
  let made = done.get(part);

  if (made !== undefined) return made;
  made = change(part, (one) => rebuilt(one, change, done));

  if (made === undefined) {
    made = part;

    if (!KEPT.has((part as { readonly kind?: unknown }).kind)) {
      const entries = Object.entries(part).map(([key, one]) => [key, rebuilt(one, change, done)] as const);

      if (entries.some(([key, one]) => one !== (part as Record<string, unknown>)[key]))
        made = Object.freeze(Array.isArray(part) ? entries.map(([, one]) => one) : Object.fromEntries(entries));
    }
  }

  done.set(part, made);

  return made;
}

/** The part with each column of `source` replaced, also in the queries inside it, those it reads like a table too. */
const replaced = (part: unknown, source: Source, give: (name: string) => ExpressionNode, done: Map<object, unknown>): unknown =>
  rebuilt(
    part,
    (node, again) => {
      if ((node as ColumnNode).kind !== 'column') return undefined;
      const { source: of, name } = node as ColumnNode;

      if (of === source) return give(name);
      // A derived table that reads the row is another one now, and so are its columns.
      const now = again(of) as Source;

      return now === of ? node : column(now, name);
    },
    done,
  );

/**
 * A column of a query as a condition outside it reads it. `count()` counts `counted`, the column that is read, so that it hangs on the row
 * like that one, and `min()`, `max()` and `sum()` are a value of theirs, which is never NULL where that is never.
 */
const ofGroups = (part: ExpressionNode, counted: ExpressionNode, done: Map<object, unknown>): unknown =>
  rebuilt(
    part,
    (node, again) => {
      const { kind } = node as ExpressionNode;

      // What a query inside computes is of its own groups.
      if (kind === 'select') return node;
      if (kind !== 'aggregate') return undefined;
      const { name, of } = node as AggregateNode;

      if (name !== 'count') return again(of);

      return of ? node : Object.freeze({ ...(node as AggregateNode), of: counted });
    },
    done,
  );

/** The column `maxDepth` adds, which is in no query of the tree. */
const isDepth = (source: Source, name: string): boolean =>
  name === DEPTH && source.kind === 'cte' && source.of.kind === 'named' && source.of.recursion?.maxDepth !== undefined;

const namesGiven = new WeakMap<SelectNode, ReadonlySet<string | null>>();

/** The names of the columns a query gives, `null` for those of a table. */
function givenNames(query: SelectNode): ReadonlySet<string | null> {
  let found = namesGiven.get(query);

  if (!found) {
    const { columns, from } = query;
    const of = (source: Source): Iterable<string | null> =>
      source.kind === 'derived'
        ? givenNames(source.query)
        : source.kind === 'combined'
          ? givenNames(source.left)
          : source.kind === 'cte' && source.of.kind === 'named'
            ? givenNames(source.of.query)
            : [null];

    found = new Set(
      columns === 'all' ? of(from) : columns.flatMap((out) => (out.of.kind === 'all' ? [...of(out.of.of)] : [out.name])),
    );
    namesGiven.set(query, found);
  }

  return found;
}

const narrowed = new WeakMap<SelectNode, Map<string, SelectNode>>();

/**
 * SECURITY: `except()` takes away what is the same in every column. Read by one column of several, it may take nothing away: then only its
 * left side says what is found. A filter on one side of `intersect()` narrows it, however many columns are read.
 */
const ignoresRight = ({ operator, left }: CombinedSource): boolean => operator === 'except' && !givesOne(left);

/** `only` with the limit and offset that `whole` has around it, which leave out rows of their own. */
const withinPage = ({ limit, offset }: SelectNode, only: SelectNode): SelectNode =>
  limit === undefined && !offset ? only : select({ ...only, limit: limit ?? only.limit, offset: offset ?? only.offset });

/** Whether a query gives one column for certain. Of what `all()` takes from a table nobody says. */
function givesOne({ columns, from }: SelectNode): boolean {
  const single = (source: Source): boolean => {
    if (source.kind === 'derived') return givesOne(source.query);
    if (source.kind === 'combined') return givesOne(source.left);

    return source.kind === 'cte' && source.of.kind === 'named' && givesOne(source.of.query);
  };

  if (columns === 'all') return single(from);
  const [only, ...more] = columns;

  return !!only && !more.length && (only.of.kind !== 'all' || single(only.of.of));
}

/** The query with the one column alone: the same object for the same name, so that what was answered for it is found again. */
function oneOf(query: SelectNode, name: string): SelectNode {
  const known = narrowed.get(query) ?? new Map<string, SelectNode>();
  let found = known.get(name);

  if (!found) {
    const { columns, from } = query;

    if (columns === 'all' && from.kind === 'combined')
      found = ignoresRight(from)
        ? withinPage(query, oneOf(from.left, name))
        : select({ ...query, from: combined(from.operator, oneOf(from.left, name), oneOf(from.right, name)) });
    else {
      const named = columns === 'all' ? [] : columns.filter((out) => out.of.kind !== 'all' && out.name === name);
      const all = columns === 'all' ? [from] : columns.flatMap(({ of }) => (of.kind === 'all' ? [of.of] : []));
      const chosen = named.length ? named : all.map((source) => output(name, column(source, name)));
      const [first, ...rest] = chosen.map((one) => select({ ...query, columns: [one] }));

      // More than one `all()` may hold it: any of them may be the row's own.
      found = rest.length
        ? rest.reduce((left, right) => select({ from: combined('union', left, right) }), first!)
        : (first ?? select({ ...query, columns: [] }));
    }

    known.set(name, found);
    narrowed.set(query, known);
  }

  return found;
}

/** {@link inItself} for several queries put together. */
function wholeItself(left: ExpressionNode, source: CombinedSource, row: Row): 'every' | 'unknown' | undefined {
  const { queries, operators } = chainOf(source);

  // One of them gives the value of the row itself, so the row may always be in the list, or never.
  const itself = (query: SelectNode): boolean =>
    namesOfOutputs(query).some((name) => behind(outputsNamed(query, name)).some((of) => equal(of, left)));

  if (queries.some(itself)) return 'unknown';
  let found = inItself(left, queries[0]!, row);

  for (const [index, operator] of operators.entries()) {
    const query = queries[index + 1]!;
    const other = inItself(left, query, row);

    if (operator === 'intersect') found = found && other && (found === other ? found : 'unknown');
    // Every row but some, unless there are none of these.
    else if (operator === 'except') found = finds(query, row) === 'none' ? found : undefined;
    else found = found === 'every' || other === 'every' ? 'every' : (found ?? other);
  }

  return found;
}

type Below = ExpressionNode | ParamNode | null | undefined;

/**
 * Every object of a tree, those of the queries in it too, each one once: one that stands in it twice over would double the work with each
 * level. A tree holds no circle: it is frozen from the leaves up. A query with a name is passed by: nothing in it names the row.
 */
function some(node: unknown, test: (part: { readonly kind?: unknown }) => boolean, seen = new Set<object>()): boolean {
  if (typeof node !== 'object' || node === null || node instanceof Date || node instanceof Uint8Array) return false;
  if ((node as { kind?: unknown }).kind === 'named' || seen.has(node)) return false;
  // What was found once ended the search, so what is seen again holds nothing.
  seen.add(node);

  return test(node) || Object.values(node).some((part) => some(part, test, seen));
}

/** Whether two parts say the same, values and queries included. `alike` holds the pairs that were found to, so each is gone through once. */
function equal(a: unknown, b: unknown, alike = new Map<object, Set<object>>()): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (a instanceof Date || b instanceof Date) return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  // A query with a name is itself.
  if ((a as { kind?: unknown }).kind === 'named') return false;
  const known = alike.get(a) ?? new Set<object>();

  if (known.has(b)) return true;
  const [keys, others] = [Object.keys(a), Object.keys(b)];
  const same =
    keys.length === others.length &&
    keys.every(
      (key) => Object.hasOwn(b, key) && equal((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], alike),
    );

  if (same) alike.set(a, known.add(b));

  return same;
}

function neverNull(node: Below, row: Row): boolean {
  return !!node && once(memoOf(row).neverNull, node, () => judgeNeverNull(node, row));
}

function judgeNeverNull(node: ExpressionNode | ParamNode, row: Row): boolean {
  switch (node.kind) {
    case 'constant':
      return node.value !== null;
    case 'param':
    case 'null-check':
    case 'exists':
    case 'equals-hash':
    case 'has':
    case 'count-of':
    case 'alive':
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
