/**
 * The rows that belong to a row: the relations of the schema, loaded, counted or asked for, and the rows of any query. Nothing is looked
 * up here. `render.ts` finds the relation when the text is written, and links its rows to the row outside.
 */
import {
  BuilderObject,
  checkOwn,
  columnsOf,
  Expression,
  filtered,
  isQuery,
  ordered,
  OWN,
  refuseForeign,
  returned,
  selected,
  selecting,
  sources,
  wholeNumber,
  type Columns,
  type Computed,
  type Condition,
  type Members,
} from './builder.ts';
import { quotedName } from './names.ts';
import {
  allOf,
  holdsAggregate,
  relatedSource,
  relation,
  rowsOf,
  select,
  type RelationNode,
  type SelectNode,
  type Source,
} from './nodes.ts';
import { RELATION_CALLS } from './relation-names.ts';
import type {
  ListRelation,
  Loaded,
  RelatedFilter as FilterType,
  RelatedQuery as QueryType,
  RelationsOf,
  RowIn,
  Sees,
  Target,
  Unfiltered,
} from './relation-types.ts';
import type { Condition as ConditionType, Expr, NamesOf, ReadableOf, RelatedValue, SelectQuery, SourceOf } from './types.ts';

interface State {
  readonly node: SelectNode;
  readonly trashed: boolean;
}

let stateOf: (value: unknown) => State | undefined;

/** The related rows a number or a condition asks for: which of them. */
class RelatedFilter extends BuilderObject implements Members<FilterType<Record<string, unknown>, string>> {
  readonly #state: State;

  constructor(own: typeof OWN, state: State) {
    checkOwn(own);
    super();
    this.#state = state;
    Object.freeze(this);
  }

  static {
    stateOf = (value) => (typeof value === 'object' && value !== null && #state in value ? value.#state : undefined);
  }

  where(condition: Condition): this {
    return next(this, (node, columns) => filtered(node, columns, condition));
  }

  whereIf(value: unknown, condition: (columns: Columns, value: unknown) => unknown): this {
    return value === undefined || value === null ? this : this.where((columns) => condition(columns, value));
  }

  withTrashed(): this {
    return next(this, (node) => node, true);
  }
}

/** The related rows to load: also in which order, how many and what of them. */
class RelatedQuery extends RelatedFilter implements Members<QueryType<Record<string, unknown>, string, unknown, unknown>> {
  orderBy(by: Computed, direction?: unknown, options?: unknown): this {
    return next(this, (node, columns) => ordered(node, columns, by, direction, options));
  }

  limit(count: number): this {
    return next(this, (node) => select({ ...node, limit: wholeNumber('limit', count) }));
  }

  offset(count: number): this {
    return next(this, (node) => select({ ...node, offset: wholeNumber('offset', count) }));
  }

  select(columns: Computed): this {
    return next(this, (node, source) => selected(node, source, columns));
  }
}

function next<Q extends RelatedFilter>(rows: Q, change: (node: SelectNode, columns: Columns) => SelectNode, trashed = false): Q {
  const { node, trashed: before } = stateOf(rows)!;
  const Kind = rows instanceof RelatedQuery ? RelatedQuery : RelatedFilter;

  return new Kind(OWN, { node: change(node, columnsOf(node.from)), trashed: before || trashed }) as RelatedFilter as Q;
}

// SECURITY: as for the classes of `builder.ts`.
for (const made of [RelatedFilter, RelatedQuery]) {
  Object.freeze(made);
  Object.freeze(made.prototype);
}

function sourceOf(given: unknown, call: string): Source {
  const source = typeof given === 'object' && given !== null ? sources.get(given) : undefined;

  if (source) return source;
  refuseForeign(given);
  throw new TypeError(`${call} takes the columns of a table first, as a callback gets them, not ${returned(given)}.`);
}

function related_(kind: RelationNode['kind'], given: unknown, name: unknown, build: unknown): Expression {
  const call = RELATION_CALLS[kind];
  const of = sourceOf(given, `${call}()`);

  if (typeof name !== 'string') throw new TypeError(`${call}() takes the name of a relation as text, not ${returned(name)}.`);
  if (build !== undefined && typeof build !== 'function')
    throw new TypeError(`${call}() takes a callback for which rows it means, not ${returned(build)}.`);
  const from = relatedSource(name);
  const Kind = kind === 'related' ? RelatedQuery : RelatedFilter;
  const rows = new Kind(OWN, { node: select({ from }), trashed: false });
  const state = stateOf(build ? (build as (rows: RelatedFilter) => unknown)(rows) : rows);

  // Another query, or the rows of another relation: conditions written on these would be lost.
  if (state?.node.from !== from)
    throw new TypeError(
      `The callback of ${call}(${quotedName(name)}) returns something else than the rows it was given: return them, (rows) => rows.where(…).`,
    );
  const { node, trashed } = state;

  if (
    (node.columns !== 'all' && node.columns.some((out) => holdsAggregate(out.of))) ||
    node.order.some(({ by }) => holdsAggregate(by))
  )
    throw new TypeError(
      `${call}(${quotedName(name)}) loads rows and computes nothing from many: count them with countOf(), or read a query that aggregates with one() or many().`,
    );

  return new Expression(OWN, relation(kind, of, name, trashed, node));
}

// The names are written out in each constraint and not behind an alias: the message for a wrong name then lists the right ones.
/**
 * The rows a relation has for the row, inside it: a list, or one row. `related(u, 'posts', (posts) => posts.orderBy((p) => p.id))`. See
 * `docs/query-builder.md#relations`.
 */
export function related<
  DB,
  Name extends keyof DB,
  N,
  const K extends {
    [R in keyof RelationsOf<Name>]: Sees<DB, RelationsOf<Name>[R], Name> extends true ? R : never;
  }[keyof RelationsOf<Name>],
>(source: SourceOf<DB, Name, N>, name: K): RelatedValue<Loaded<Name, K, N, RowIn<DB, Target<DB, Name, K>>, never>>;
// Of its own: with a default for `Row`, a call without a callback would take it from the selection around it.
export function related<
  DB,
  Name extends keyof DB,
  N,
  const K extends {
    [R in keyof RelationsOf<Name>]: Sees<DB, RelationsOf<Name>[R], Name> extends true ? R : never;
  }[keyof RelationsOf<Name>],
  Row,
  Maybe,
>(
  source: SourceOf<DB, Name, N>,
  name: K,
  build: (
    rows: QueryType<DB, Target<DB, Name, K>, RowIn<DB, Target<DB, Name, K>>, Unfiltered<Name, K>>,
  ) => QueryType<DB, Target<DB, Name, K>, Row, Maybe>,
): RelatedValue<Loaded<Name, K, N, Row, Maybe>>;
export function related(source: unknown, name: unknown, build?: unknown): unknown {
  return related_('related', source, name, build);
}

/** How many rows a relation that holds a list has for the row: `countOf(u, 'posts')`. See `docs/query-builder.md#relations`. */
export function countOf<
  DB,
  Name extends keyof DB,
  N,
  const K extends {
    [R in keyof RelationsOf<Name>]: RelationsOf<Name>[R] extends ListRelation
      ? Sees<DB, RelationsOf<Name>[R], Name> extends true
        ? R
        : never
      : never;
  }[keyof RelationsOf<Name>],
>(
  source: SourceOf<DB, Name, N>,
  name: K,
  build?: (rows: FilterType<DB, Target<DB, Name, K>>) => FilterType<DB, Target<DB, Name, K>>,
): Expr<number> {
  return related_('count-of', source, name, build) as unknown as Expr<number>;
}

/** Whether a relation has a row for the row; `not(has(…))` asks for none. See `docs/query-builder.md#relations`. */
export function has<
  DB,
  Name extends keyof DB,
  N,
  const K extends {
    [R in keyof RelationsOf<Name>]: Sees<DB, RelationsOf<Name>[R], Name> extends true ? R : never;
  }[keyof RelationsOf<Name>],
>(
  source: SourceOf<DB, Name, N>,
  name: K,
  build?: (rows: FilterType<DB, Target<DB, Name, K>>) => FilterType<DB, Target<DB, Name, K>>,
): ConditionType {
  return related_('has', source, name, build) as unknown as ConditionType;
}

function rowsIn(list: boolean, query: unknown): Expression {
  const call = list ? 'many()' : 'one()';

  if (!isQuery(query)) {
    refuseForeign(query);
    throw new TypeError(`${call} takes a query, not ${returned(query)}.`);
  }

  return new Expression(OWN, rowsOf(list, selecting(query, call)));
}

/**
 * The rows of a query inside a row, as a list: for rows no relation of the schema describes. The query can name the columns around it.
 * See `docs/query-builder.md#relations`.
 */
export const many = <Row>(query: SelectQuery<Row, any>): RelatedValue<Row[]> =>
  rowsIn(true, query) as unknown as RelatedValue<Row[]>;

/** The first row of a query inside a row, or `null`. See `docs/query-builder.md#relations`. */
export const one = <Row>(query: SelectQuery<Row, any>): RelatedValue<Row | null> =>
  rowsIn(false, query) as unknown as RelatedValue<Row | null>;

let spreads = 0;

/** The columns of a query were named in it. */
type OfTable<Name> = [Name] extends [never] ? { readonly 'all() takes the columns of a table': never } : unknown;

/**
 * Every column of a table that can be read, for a selection: `{ ...all(u), posts: related(u, 'posts') }`. Secret columns are not among
 * them. Only `except`, or `undefined` under a key written after it, leaves a column out: taking the key off the object does not. See
 * `docs/query-builder.md#reading`.
 */
export function all<T, DB, Name extends keyof DB, N, const X extends keyof ReadableOf<T, N> = never>(
  source: SourceOf<DB, Name, N, T> & OfTable<Name>,
  options?: { readonly except?: readonly X[] },
): { [C in keyof ReadableOf<T, N> as Exclude<C, X>]: ReadableOf<T, N>[C] } & {
  readonly [Symbol.toStringTag]?: NamesOf<{ [C in keyof ReadableOf<T, N> as Exclude<C, X>]: ReadableOf<T, N>[C] }>;
};
export function all(source: unknown, options: unknown = {}): unknown {
  const of = sourceOf(source, 'all()');
  const given = options ?? {};
  const prototype: unknown = typeof given === 'object' ? Object.getPrototypeOf(given) : undefined;
  // Only a plain object with no other key: `{ exept: […] }` would otherwise load what was to be left out.
  const plain = (prototype === Object.prototype || prototype === null) && Reflect.ownKeys(given).every((key) => key === 'except');
  const { except = [] } = (plain ? given : {}) as { except?: unknown };

  if (!plain || !Array.isArray(except) || !except.every((name): name is string => typeof name === 'string'))
    throw new TypeError("all() takes the columns to leave out as { except: ['created_at'] }.");
  // Which columns there are is known when the text is written. A string, which keeps its place among the keys of the selection.
  const key = `\0all ${++spreads}`;
  const value = new Expression(OWN, allOf(of, except));

  return new Proxy(Object.freeze({ [key]: value }), {
    get: (_, name) => {
      if (name === key) return value;
      if (typeof name === 'symbol' || name === 'toOperationNode') return undefined;
      // `const { id, ...rest } = all(u)` would leave `id` in the rest.
      throw new TypeError(
        `all() stands for all of the columns and has no ${quotedName(name)}: name the column on the source, or leave it out with { except: [${quotedName(name)}] }.`,
      );
    },
  });
}
