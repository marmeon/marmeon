/** Queries put together by their rows: the tree of `union()` and its siblings. */
import { foldAlias, hint, quotedName } from './names.ts';
import {
  below,
  combined,
  holdsAggregate,
  writesNoOperand,
  select,
  type CombinedSource,
  type ExpressionNode,
  type ParamNode,
  type SelectNode,
  type SetOperator,
  type Source,
  type SqlNode,
} from './nodes.ts';
import { NOT_SENT } from './guard.ts';
import { checkSql, mayNameColumn } from './sql.ts';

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

type Asked = (query: SelectNode) => boolean;

/** Whether the query, or any that stands in it at any depth, is one that `holds`. */
function anyQuery(query: SelectNode, holds: Asked, known: WeakMap<SelectNode, boolean>): boolean {
  let found = known.get(query);

  if (found === undefined) {
    const { from, columns, joins, where, group, having, order } = query;
    const inSource = (source: Source): boolean => {
      if (source.kind === 'derived') return anyQuery(source.query, holds, known);
      if (source.kind === 'combined') return chainOf(source).queries.some((one) => anyQuery(one, holds, known));
      if (source.kind !== 'cte' || source.of.kind === 'self') return false;
      const { query: start, recursion } = source.of;

      return anyQuery(start, holds, known) || (!!recursion && anyQuery(recursion.next, holds, known));
    };
    const inExpression = (node: ExpressionNode | ParamNode | null | undefined): boolean => {
      if (!node || node.kind === 'param') return false;
      switch (node.kind) {
        case 'select':
          return anyQuery(node, holds, known);
        case 'exists':
        case 'related':
        case 'count-of':
        case 'has':
        case 'rows':
          return anyQuery(node.query, holds, known);
        case 'in-query':
          return inExpression(node.left) || anyQuery(node.query, holds, known);
        default:
          return below(node).some(inExpression);
      }
    };

    found =
      holds(query) ||
      [from, ...joins.map((joined) => joined.source)].some(inSource) ||
      [
        where,
        having,
        ...group,
        ...joins.map((joined) => joined.on),
        ...order.map(({ by }) => by),
        ...(columns === 'all' ? [] : columns.map(({ of }) => of)),
      ].some(inExpression);
    known.set(query, found);
  }

  return found;
}

const setReaders = new WeakMap<SelectNode, boolean>();
const readsCombined: Asked = ({ from, joins }) =>
  [from, ...joins.map((joined) => joined.source)].some(
    (source) => source.kind === 'combined' || (source.kind === 'cte' && (source.of.kind === 'self' || !!source.of.recursion)),
  );

/** Whether any part of the query, a query inside one of its conditions or values too, puts queries together. */
export const readsSet = (query: SelectNode): boolean => anyQuery(query, readsCombined, setReaders);

const outerJoiners = new WeakMap<SelectNode, boolean>();
const joinsSideways: Asked = ({ joins }) => joins.some(({ type }) => type !== 'inner');

/** Whether any part of the query has a left, right or full join. */
export const hasOuterJoin = (query: SelectNode): boolean => anyQuery(query, joinsSideways, outerJoiners);

/** Calls `visit` with the query and with every one that stands in it, at any depth. */
export function eachQuery(query: SelectNode, visit: (query: SelectNode) => void): void {
  anyQuery(query, (one) => (visit(one), false), new WeakMap());
}

/** Whether what the source reads like a table may have a row that a join of its own left partly empty. */
function readsEmptied(source: Source): boolean {
  if (source.kind === 'derived') return emptiable(source.query).length > 0;
  if (source.kind === 'combined') return chainOf(source).queries.some((query) => emptiable(query).length > 0);

  // The rows of a recursion are collected before they are read.
  return source.kind === 'cte' && source.of.kind === 'named' && !source.of.recursion && emptiable(source.of.query).length > 0;
}

/** Whether the select reads the rows of a query of which an outer join can leave a part empty. */
export const readsHoles = ({ from, joins }: SelectNode): boolean =>
  readsEmptied(from) || joins.some(({ source }) => readsEmptied(source));

/** By query: a chain of named queries, each reading the one before twice, would be walked twice as often with every name. */
const emptiedSources = new WeakMap<SelectNode, readonly Source[]>();

/** The sources of a select that an outer join can leave without a row: its own, or one of a query that it reads. */
export function emptiable(select: SelectNode): readonly Source[] {
  let found = emptiedSources.get(select);

  if (!found) {
    const { from, joins } = select;

    found = [from, ...joins.map((joined) => joined.source)].filter((source, index) => {
      const own = joins[index - 1]?.type;

      return (
        own === 'left' ||
        own === 'full' ||
        joins.slice(index).some(({ type }) => type === 'right' || type === 'full') ||
        readsEmptied(source)
      );
    });
    emptiedSources.set(select, found);
  }

  return found;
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

const codeHas = (node: ExpressionNode, word: RegExp): boolean => node.kind === 'sql' && word.test(checkSql(node.texts, 'mysql'));

/** Whether the part may read the rows of a query for each row: one that {@link holdsQuery} finds, a relation, or a `select` or `values` in `sql`. */
export function asksRow(node: ExpressionNode | ParamNode | null | undefined): boolean {
  if (!node || node.kind === 'param') return false;

  return (
    node.kind === 'related' ||
    node.kind === 'rows' ||
    holdsQuery(node) ||
    codeHas(node, /\b(?:select|values)\b/i) ||
    below(node).some(asksRow)
  );
}

/** Whether `sql` of the app in the part may hold a window function. */
export function mayHoldWindow(node: ExpressionNode | ParamNode | null | undefined): boolean {
  if (!node || node.kind === 'param') return false;

  return codeHas(node, /\bover\b/i) || below(node).some(mayHoldWindow);
}

const AGGREGATE_WORDS =
  'count|sum|avg|min|max|group_concat|json_arrayagg|json_objectagg|bit_and|bit_or|bit_xor|std|stddev|stddev_pop|stddev_samp|var_pop|var_samp|variance|st_collect';
const AGGREGATES = new RegExp(`\\b(?:${AGGREGATE_WORDS})\\s*\\(`, 'i');
/** The name of an aggregate and its bracket as MySQL takes them: nothing between the two. */
const CALL = new RegExp(`^\\s*(?:${AGGREGATE_WORDS})\\(`, 'i');

/** Whether the part may hold an aggregate, in `sql` of the app too. One that the server loaded itself is not known. */
export function mayAggregate(node: ExpressionNode | ParamNode | null | undefined): boolean {
  if (!node || node.kind === 'param') return false;

  return holdsAggregate(node) || codeHas(node, AGGREGATES) || below(node).some(mayAggregate);
}

/** Words of `sql` after which a column in it may be read by a query or a window of the text. */
const ELSEWHERE = /\b(?:select|with|values|table|over)\b/i;

/**
 * Whether a column of `own` stands in the part as a value that the builder writes: outside any query, and in `sql` only where its
 * text holds none of the words of {@link ELSEWHERE}. Nothing that the renderer leaves out counts.
 */
function holdsOwn(node: ExpressionNode | ParamNode | null | undefined, own: ReadonlySet<Source>): boolean {
  if (!node || node.kind === 'param' || writesNoOperand(node)) return false;
  if (node.kind === 'sql' && ELSEWHERE.test(checkSql(node.texts, 'mysql'))) return false;
  if (node.kind === 'column') return own.has(node.source);
  if (node.kind === 'revealed') return holdsOwn(node.of, own);

  return below(node).some((part) => holdsOwn(part, own));
}

/** Whether the text of `sql` is one call of an aggregate, over the rows of the select that has `own` as its sources. */
function isCall({ texts, parts }: SqlNode, own: ReadonlySet<Source>): boolean {
  // `_` stands for each part, so that one behind the call is seen.
  const code = checkSql(
    texts.map((text, index) => (index < parts.length ? `${text} _ ` : text)),
    'mysql',
  );
  const call = CALL.exec(code);

  if (!call) return false;
  let end = call[0].length;

  for (let depth = 1; depth && end < code.length; end++) depth += code[end] === '(' ? 1 : code[end] === ')' ? -1 : 0;
  const inner = code.slice(call[0].length, end - 1);

  if (code.slice(end).trim() || ELSEWHERE.test(inner)) return false;
  // `*`, which only `count` takes, or a whole number alone: the aggregate names no column, so it is of this select.
  if (/^\s*(?:\*|\d+)\s*$/.test(inner)) return true;

  return parts.some((part) => holdsOwn(part, own));
}

/**
 * Whether the part makes the select that has `own` as its sources aggregate, by proof. An aggregate of `fn` does where it
 * counts rows, reads a column of `own` as a value, or reads a `constant()`. `sql` does where it is as a whole one call of an
 * aggregate over `*`, a whole number or a column of `own` as a value, without a word of {@link ELSEWHERE} inside. A
 * column is read as a value also in `sql` without those words, not where its text names it. Nothing that the renderer leaves out
 * proves anything, see {@link writesNoOperand}. A part of `sql` that is no such call proves nothing either: it may stand in a query or a
 * window of the text. Unlike {@link mayAggregate}, no guess.
 */
export function surelyAggregates(node: ExpressionNode | ParamNode | null | undefined, own: ReadonlySet<Source>): boolean {
  if (!node || node.kind === 'param' || writesNoOperand(node)) return false;
  if (node.kind === 'sql') return isCall(node, own);
  // A column that `sql` or a query names may be one of the query outside, which the aggregate is then of.
  if (node.kind === 'aggregate') return !node.of || node.of.kind === 'constant' || holdsOwn(node.of, own);

  return below(node).some((part) => surelyAggregates(part, own));
}

/**
 * Whether the part is the value of a query or of a relation that reads a row outside. Not `exists()`, `has()` or `in()`,
 * which ask for a row and are never NULL by an aggregate beside them.
 */
export function asksOutside(node: ExpressionNode): boolean {
  switch (node.kind) {
    case 'select':
      return namesOutside(node);
    case 'rows':
      return namesOutside(node.query);
    case 'related':
    case 'count-of':
      return true;
    default:
      return false;
  }
}

/**
 * Whether what the query reads like a table is joined twice or more, with an outer join among them, through the queries in its
 * `from` and those with a name, which MySQL may write into it.
 */
export function joinsOuter(query: SelectNode): boolean {
  const { joins, outer } = joined(query);

  return outer && joins > 1;
}

interface Joined {
  readonly joins: number;
  readonly outer: boolean;
}

/** By query, as for {@link emptiable}. */
const joinsOf = new WeakMap<SelectNode, Joined>();

function joined(node: SelectNode): Joined {
  let found = joinsOf.get(node);

  if (!found) {
    let joins = node.joins.length;
    let outer = node.joins.some(({ type }) => type !== 'inner');
    const count = (query: SelectNode): void => {
      const within = joined(query);

      joins += within.joins;
      outer ||= within.outer;
    };

    for (const source of [node.from, ...node.joins.map((one) => one.source)]) {
      if (source.kind === 'derived') count(source.query);
      if (source.kind === 'combined') chainOf(source).queries.forEach(count);
      if (source.kind === 'cte' && source.of.kind === 'named' && !source.of.recursion) count(source.of.query);
    }

    // Past two the number decides nothing, and it doubles with every name of a chain.
    found = { joins: Math.min(joins, 2), outer };
    joinsOf.set(node, found);
  }

  return found;
}

/** Stands for a row that the app's SQL may name. */
const SOMETHING = Symbol('a row that SQL of the app may name');

type Name = Source | typeof SOMETHING;
const outsides = new WeakMap<SelectNode, ReadonlySet<Name>>();

/** Whether the query names a row that it does not read itself, at any depth. In doubt it does. */
export const namesOutside = (query: SelectNode): boolean => outsideOf(query).size > 0;

/**
 * The sources that a part names, through the queries in it too. `aliases` are those whose columns SQL of the app may write as
 * `alias.column`: what else it may name is not known.
 */
function collect(node: ExpressionNode | ParamNode | null | undefined, aliases: readonly string[], named: Set<Name>): void {
  if (!node || node.kind === 'param') return;
  const visit = (part: ExpressionNode | ParamNode | null | undefined): void => collect(part, aliases, named);
  const add = (query: SelectNode): void => {
    for (const one of outsideOf(query)) named.add(one);
  };

  switch (node.kind) {
    case 'column':
      named.add(node.source);
      break;
    case 'revealed':
    case 'equals-hash':
      visit(node.of);
      break;
    case 'alive':
      named.add(node.of);
      break;
    case 'select':
      add(node);
      break;
    case 'related':
    case 'count-of':
    case 'has':
      named.add(node.of);
      add(node.query);
      break;
    case 'exists':
    case 'rows':
      add(node.query);
      break;
    case 'in-query':
      visit(node.left);
      add(node.query);
      break;
    case 'sql':
      if (mayNameColumn(node.texts.join(' ? '), aliases)) named.add(SOMETHING);
      node.parts.forEach(visit);
      break;
    default:
      below(node).forEach(visit);
  }
}

/** Whether the part may name a column of one of the sources. In doubt it does. */
export function namesOneOf(node: ExpressionNode, sources: ReadonlySet<Source>): boolean {
  const named = new Set<Name>();

  collect(node, [], named);

  return [...named].some((one) => one === SOMETHING || sources.has(one));
}

function outsideOf(query: SelectNode): ReadonlySet<Name> {
  const known = outsides.get(query);

  if (known) return known;
  const { from, columns, joins, where, group, having, order } = query;
  const own = [from, ...joins.map((joined) => joined.source)];
  const aliases = own.map((source) => source.alias);
  const named = new Set<Name>();
  const add = (given: Iterable<Name>): void => {
    for (const one of given) named.add(one);
  };
  const visit = (node: ExpressionNode | ParamNode | null | undefined): void => collect(node, aliases, named);

  for (const source of own) {
    if (source.kind === 'derived') add(outsideOf(source.query));
    if (source.kind === 'combined') for (const one of chainOf(source).queries) add(outsideOf(one));
  }

  [
    where,
    having,
    ...group,
    ...joins.map((joined) => joined.on),
    ...order.map(({ by }) => by),
    ...(columns === 'all' ? [] : columns.map(({ of }) => of)),
  ].forEach(visit);
  for (const source of own) named.delete(source);
  outsides.set(query, named);

  return named;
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
