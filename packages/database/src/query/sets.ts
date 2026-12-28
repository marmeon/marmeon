/** Queries put together by their rows: the tree of `union()` and its siblings. */
import { foldAlias, hint, quotedName } from './names.ts';
import {
  below,
  combined,
  select,
  type CombinedSource,
  type ExpressionNode,
  type ParamNode,
  type SelectNode,
  type SetOperator,
  type Source,
} from './nodes.ts';
import { NOT_SENT } from './guard.ts';

/** What SQLite takes in one chain; the same everywhere, so that a query runs on every database or on none. */
export const MOST_QUERIES = 500;

const WORDS: Readonly<Record<SetOperator, string>> = Object.freeze({
  union: 'union',
  unionAll: 'union all',
  intersect: 'intersect',
  except: 'except',
});

/** Whether the operator compares the rows of its two sides, all that was put together before it included. */
export const comparesRows = (operator: SetOperator): boolean => operator !== 'unionAll';
/** Whether it gives a row of the query before it only by what the one after it holds. */
export const losesRows = (operator: SetOperator): boolean => operator === 'intersect' || operator === 'except';

/** The select that stands for the rows of both. Everything a query does with a select it does with this one. */
export function wholeOf(operator: SetOperator, left: SelectNode, right: SelectNode): SelectNode {
  for (const { order, limit, offset } of [left, right])
    if (order.length && limit === undefined && offset === undefined)
      throw new TypeError(
        `${operator}() puts rows together in no order, so the orderBy() of ${left.order === order ? 'the query before it' : 'its query'} would be lost without a limit() or an offset(): order the whole after ${operator}(). ${NOT_SENT}`,
      );

  // The origin of the other one is checked where it is written, and the queries with a name only it can read are.
  return select({ origin: left.origin, ctes: left.ctes, from: combined(operator, left, right) });
}

/** Whether the select adds nothing to the queries it reads, so that their text stands for it. */
export function isBareWhole(node: SelectNode): node is SelectNode & { readonly from: CombinedSource } {
  const { from, columns, distinct, joins, where, group, having, order, limit, offset, lock } = node;

  return (
    from.kind === 'combined' &&
    columns === 'all' &&
    !distinct &&
    !joins.length &&
    !where &&
    !group.length &&
    !having &&
    !order.length &&
    limit === undefined &&
    offset === undefined &&
    !lock
  );
}

/**
 * The queries of one chain, from left to right, and what stands between each two of them. Without a recursion: a chain can be as long as
 * the app makes it.
 */
export function chainOf(source: CombinedSource): {
  readonly queries: readonly SelectNode[];
  readonly operators: readonly SetOperator[];
} {
  const queries: SelectNode[] = [];
  const operators: SetOperator[] = [];
  let at = source;

  for (;;) {
    queries.push(at.right);
    operators.push(at.operator);
    if (!isBareWhole(at.left)) break;
    at = at.left.from;
  }

  queries.push(at.left);
  if (queries.length > MOST_QUERIES)
    throw new TypeError(
      `${source.operator}() puts together ${queries.length} queries, and SQLite takes at most ${MOST_QUERIES} in one: use a condition with in(), or read them in parts. ${NOT_SENT}`,
    );

  return { queries: queries.reverse(), operators: operators.reverse() };
}

const wholeReaders = new WeakMap<SelectNode, boolean>();

/** Whether the rows the query reads like a table are, at any depth, those of queries put together, as those of a recursion are. */
export function readsWhole(query: SelectNode): boolean {
  let found = wholeReaders.get(query);

  if (found === undefined) {
    found = [query.from, ...query.joins.map((joined) => joined.source)].some((source) => {
      if (source.kind === 'cte') return source.of.kind === 'self' || !!source.of.recursion || readsWhole(source.of.query);

      return source.kind === 'combined' || (source.kind === 'derived' && readsWhole(source.query));
    });
    wholeReaders.set(query, found);
  }

  return found;
}

const setReaders = new WeakMap<SelectNode, boolean>();

/** Whether any part of the query, a query inside one of its conditions or values too, puts queries together. */
export function readsSet(query: SelectNode): boolean {
  let found = setReaders.get(query);

  if (found === undefined) {
    const { from, columns, joins, where, group, having, order } = query;

    found =
      [from, ...joins.map((joined) => joined.source)].some(sourceReadsSet) ||
      [
        where,
        having,
        ...group,
        ...joins.map((joined) => joined.on),
        ...order.map(({ by }) => by),
        ...(columns === 'all' ? [] : columns.map(({ of }) => of)),
      ].some(expressionReadsSet);
    setReaders.set(query, found);
  }

  return found;
}

function sourceReadsSet(source: Source): boolean {
  if (source.kind === 'cte') return source.of.kind === 'self' || !!source.of.recursion || readsSet(source.of.query);

  return source.kind === 'combined' || (source.kind === 'derived' && readsSet(source.query));
}

function expressionReadsSet(node: ExpressionNode | ParamNode | null | undefined): boolean {
  if (!node || node.kind === 'param') return false;
  switch (node.kind) {
    case 'select':
      return readsSet(node);
    case 'exists':
    case 'related':
    case 'count-of':
    case 'has':
    case 'rows':
      return readsSet(node.query);
    case 'in-query':
      return expressionReadsSet(node.left) || readsSet(node.query);
    default:
      return below(node).some(expressionReadsSet);
  }
}

/** Whether a query gives a part of the expression: as a value, or as what a condition asks. */
export function holdsQuery(node: ExpressionNode | ParamNode | null): boolean {
  if (!node || node.kind === 'param') return false;
  switch (node.kind) {
    case 'select':
    case 'exists':
    case 'in-query':
    case 'count-of':
    case 'has':
      return true;
    default:
      return below(node).some((part) => holdsQuery(part ?? null));
  }
}

/** The names of the first query, where every other one gives the same ones. */
export function sameNames(given: readonly (readonly string[])[], operators: readonly SetOperator[]): readonly string[] {
  const [first, ...others] = given as readonly [readonly string[], ...(readonly string[])[]];
  const folded = new Map<string, string>();

  for (const name of first) {
    const other = folded.get(foldAlias(name));

    if (other !== undefined)
      throw new TypeError(
        `The queries of ${operators[0]}() select ${quotedName(other)} and ${quotedName(name)}, which a database takes for one name: give one of them another name. ${NOT_SENT}`,
      );
    folded.set(foldAlias(name), name);
  }

  for (const [index, names] of others.entries()) {
    const call = `${operators[index]}()`;
    const missing = first.filter((name) => !names.includes(name));
    const more = names.filter((name) => !first.includes(name));

    if (!missing.length && !more.length) continue;
    const list = (of: readonly string[]) => of.map(quotedName).join(', ');
    const parts = [
      ...(missing.length ? [`its query does not select ${list(missing)}`] : []),
      ...(more.length ? [`the one before it does not select ${list(more)}`] : []),
    ];

    throw new TypeError(
      `${call} puts columns together by their name, and ${parts.join(', and ')}: select the same names in both, constant(null) where one has no such column. ${NOT_SENT}`,
    );
  }

  return first;
}

export function unknownOutput(operator: SetOperator, name: string, known: ReadonlyMap<string, unknown>): never {
  throw new TypeError(`The queries of ${operator}() select no column ${quotedName(name)}.${hint(known, name)} ${NOT_SENT}`);
}

/** The texts of a chain. `read` makes one select of what stands before an `intersect()`, which would go first everywhere but on SQLite. */
export function joinedTexts(texts: readonly string[], operators: readonly SetOperator[], read: (text: string) => string): string {
  let text = texts[0]!;
  let mixed = false;

  for (const [index, operator] of operators.entries()) {
    if (operator === 'intersect' && mixed) {
      text = read(text);
      mixed = false;
    }

    if (operator !== 'intersect') mixed = true;
    // It becomes text of the statement, and a node made by hand holds any.
    if (!Object.hasOwn(WORDS, operator)) throw new TypeError(`The query puts rows together in a way nobody knows. ${NOT_SENT}`);
    text += ` ${WORDS[operator]} ${texts[index + 1]!}`;
  }

  return text;
}
