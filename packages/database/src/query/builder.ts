/**
 * The read builder: a call returns a new object around a frozen tree (a skipped `whereIf` returns the same one), and nothing
 * is sent before `rows()`, `first()`, `firstOrThrow()` or `stream()`, or before `paginate()` or `cursorPaginate()` get the query.
 */
import type { Kysely } from 'kysely';
import { checkCteName, recursionOptions } from './ctes.ts';
import { checkAlias, checkOutputName, quotedName } from './names.ts';
import {
  aggregate,
  alive,
  allOf,
  coalesce as coalesced,
  column,
  compare,
  contains,
  cteNode,
  cteSource,
  derived,
  equalsHash,
  exists as existing,
  holdsAggregate,
  inList,
  inQuery,
  join,
  logic,
  not as negated,
  nullCheck,
  order,
  output,
  revealed,
  select,
  selfNode,
  source,
  sqlPiece,
  type AggregateName,
  type ColumnNode,
  type Comparison,
  type ExpressionNode,
  type JoinType,
  type OutputNode,
  type ParamNode,
  type SelectNode,
  type SetOperator,
  type Source,
  type SqlNode,
} from './nodes.ts';
import { asJson, checkText, hashParam, mixedIn, mixedOut, paramOf, partOf, rootAsJson } from './operands.ts';
import { lockOf, signalOf } from './options.ts';
import { render, renderSql } from './render.ts';
import type { Combined as CombinedType, Selected as SelectedType } from './set-types.ts';
import { wholeOf } from './sets.ts';
import { templateTexts } from './sql.ts';
import { runStatement, usableMetadata } from './statement.ts';
import { checkStreams, optional, streamedRows } from './stream.ts';
import type { RepositoryQuery as RepositoryQueryType } from './repository-types.ts';
import type {
  Condition as ConditionType,
  Expr,
  Fallback,
  Present,
  QueryFrom as FromType,
  Reads,
  SecretColumn,
  Revealed,
  SelectQuery as QueryType,
  SqlExpr,
  SqlPart,
  TableSelectQuery as TableQueryType,
} from './types.ts';

type Columns = object;
type Condition = (columns: Columns) => unknown;
type Computed = (columns: Columns, fn: typeof aggregates) => unknown;
/** The method names of an interface of `types.ts`: the casts to it would hide a method that is missing or renamed. */
type Members<T> = { readonly [K in keyof T & string]: unknown };

/**
 * SECURITY: every object of the builder reaches its class through `constructor`. Without this key, and with the classes frozen
 * and their trees in `#` fields, no tree of another maker gets to the renderer: a mistake, a cast or data from outside cannot
 * read, compare, sort or group by a secret without `reveal()` or `equalsHash()`. The column that `values()` or `set()` writes to
 * needs neither, so those take validated fields only. The promise ends there: code in the same process that patches built-ins,
 * publishes another schema or uses the connection directly is not stopped.
 */
const OWN = Symbol('own');

function checkOwn(own: unknown): void {
  if (own !== OWN) throw new TypeError('The objects of a query are made by its methods.');
}

/** By the proxy a callback got, so that a source used where a column was meant is told apart. */
const sources = new WeakMap<object, Source>();

/**
 * What every object of the builder is. Kysely takes a value with `expressionType` for an expression and asks it for its node,
 * so each refuses there instead of being bound as a value, and `toJSON` keeps it from being serialized into one.
 */
abstract class BuilderObject {
  readonly #own = true;

  static is(value: unknown): value is BuilderObject {
    return typeof value === 'object' && value !== null && #own in value;
  }

  get expressionType(): undefined {
    return undefined;
  }

  toOperationNode(): never {
    return mixedOut();
  }

  toJSON(): never {
    return asJson();
  }
}

// The trees are read by functions of this package: a method or a static that gives or takes one could be called by anyone.
let nodeOf: (value: unknown) => ExpressionNode | undefined;
let nodeIn: (query: Unawaited) => SelectNode;
let connectionOf: (query: Unawaited) => Connection;
let rootConnection: (root: Root) => Connection;

const sourceMessage = (value: object) => `${quotedName(sources.get(value)!.alias)} is a source: name one of its columns.`;

const hasNode = (value: unknown): boolean =>
  (typeof value === 'object' || typeof value === 'function') &&
  value !== null &&
  typeof (value as { toOperationNode?: unknown }).toOperationNode === 'function';

/** The builder's own objects first: they answer `toOperationNode` too. */
function refuseForeign(value: unknown): void {
  if (typeof value === 'object' && value !== null && sources.has(value)) throw new TypeError(sourceMessage(value));
  if (value instanceof Root)
    throw new TypeError(
      'The `Database` of `@marmeon/database/query` cannot be used as a value of a query: a query starts with its from().',
    );
  if (BuilderObject.is(value)) {
    if (!nodeOf(value))
      throw new TypeError(
        isQuery(value)
          ? 'A query cannot be used as a value of another query: call asValue() on it, pass it to in() or exists(), or read it with from().'
          : 'An insert, update or delete cannot be a part of another query: run it, and pass what it gave.',
      );
  } else if (hasNode(value)) mixedIn();
}

class Expression extends BuilderObject implements Members<Expr<unknown>>, Members<SecretColumn<unknown, unknown>> {
  readonly #node: ExpressionNode;

  constructor(own: typeof OWN, node: ExpressionNode) {
    checkOwn(own);
    super();
    this.#node = node;
    Object.freeze(this);
  }

  static {
    nodeOf = (value) => (typeof value === 'object' && value !== null && #node in value ? value.#node : undefined);
  }

  #compare(operator: Comparison, other: unknown): Expression {
    refuseForeign(other);

    return new Expression(OWN, compare(operator, this.#node, nodeOf(other) ?? paramOf(other)));
  }

  eq(other: unknown): Expression {
    return this.#compare('eq', other);
  }

  ne(other: unknown): Expression {
    return this.#compare('ne', other);
  }

  lt(other: unknown): Expression {
    return this.#compare('lt', other);
  }

  lte(other: unknown): Expression {
    return this.#compare('lte', other);
  }

  gt(other: unknown): Expression {
    return this.#compare('gt', other);
  }

  gte(other: unknown): Expression {
    return this.#compare('gte', other);
  }

  in(values: unknown): Expression {
    return this.#in(false, values);
  }

  notIn(values: unknown): Expression {
    return this.#in(true, values);
  }

  #in(not: boolean, values: unknown): Expression {
    if (isQuery(values)) {
      if (not)
        throw new TypeError(
          'notIn() takes a list: beside a query that finds one NULL it would match no row at all. Use not(exists(…)) with a condition that compares the two.',
        );

      return new Expression(OWN, inQuery(this.#node, selecting(values, 'in()')));
    }

    refuseForeign(values);
    if (!Array.isArray(values)) throw new TypeError('in() and notIn() take a list, and in() a query of one column.');
    // `Array.from` visits a hole, which `map` would skip.
    const list = Array.from(values, (value): ParamNode => {
      refuseForeign(value);
      if (value === null) throw new TypeError('A list for in() or notIn() cannot hold null: use isNull() or isNotNull().');
      if (nodeOf(value)) throw new TypeError('A list for in() or notIn() holds values, not expressions.');

      return paramOf(value);
    });

    return new Expression(OWN, inList(not, this.#node, list));
  }

  contains(text: unknown): Expression {
    refuseForeign(text);
    if (typeof text !== 'string') throw new TypeError('contains() takes text.');
    checkText(text);

    return new Expression(OWN, contains(this.#node, text));
  }

  /** Only a column itself is asked for. A column inside a computed value is checked when the query is written. */
  #column(method: string): ColumnNode {
    if (this.#node.kind !== 'column')
      throw new TypeError(`${method}() is called on a column itself, before anything is computed from it.`);

    return this.#node;
  }

  reveal(): Expression {
    return new Expression(OWN, revealed(this.#column('reveal')));
  }

  equalsHash(hash: unknown): Expression {
    refuseForeign(hash);

    return new Expression(OWN, equalsHash(this.#column('equalsHash'), hashParam(hash)));
  }

  isNull(): Expression {
    return new Expression(OWN, nullCheck(false, this.#node));
  }

  isNotNull(): Expression {
    return new Expression(OWN, nullCheck(true, this.#node));
  }
}

const isQuery = (value: unknown): value is Unawaited => value instanceof Unawaited;

/** Whether a query puts the rows of several together, so that a row of it is not one of a table. */
const isCombined = (query: Unawaited): boolean => query instanceof CombinedQuery;

/** The tree of a query that has its columns: on named sources a query is none before its `select()`. */
function selecting(query: Unawaited, taker: string): SelectNode {
  if (query instanceof FromQuery) throw new TypeError(`${taker} takes a query that knows what it selects: call select() first.`);

  return nodeIn(query);
}

/** What `select()`, `having()` and `orderBy()` compute from many rows. */
const aggregates = (() => {
  const of = (name: AggregateName) => (value: unknown) =>
    new Expression(OWN, aggregate(name, expressionIn(value, `${name}() takes a column or an expression`)));

  return Object.freeze({
    count: (...values: unknown[]) => (values.length ? of('count')(values[0]) : new Expression(OWN, aggregate('count'))),
    min: of('min'),
    max: of('max'),
    sum: of('sum'),
  });
})();

/** The columns of a source, by any name: the schema is asked when the query is written. */
function columnsOf(of: Source): Columns {
  const refuse = (): never => {
    throw new TypeError('A source is not a list of columns: name each one, { id: u.id }.');
  };
  const proxy = new Proxy(Object.create(null) as object, {
    get: (_, key) => {
      if (typeof key === 'symbol') return undefined;
      if (key === 'toOperationNode') return mixedOut;
      if (key === 'toJSON') return asJson;

      return new Expression(OWN, column(of, key));
    },
    has: (_, key) => key === 'expressionType',
    ownKeys: refuse,
    set: refuse,
    defineProperty: refuse,
    deleteProperty: refuse,
  });

  sources.set(proxy, of);

  return proxy;
}

const returned = (value: unknown) => (value === null ? 'null' : Array.isArray(value) ? 'a list' : typeof value);

function expressionIn(value: unknown, takes: string): ExpressionNode {
  const node = nodeOf(value);

  if (node) return node;
  refuseForeign(value);
  throw new TypeError(`${takes}, not ${returned(value)}.`);
}

export function expressionOf(value: unknown, method: string, takes: string, place = ''): ExpressionNode {
  const node = nodeOf(value);

  if (node) return node;
  refuseForeign(value);
  throw new TypeError(`${method}() takes ${takes}${place}: the callback returned ${returned(value)}.`);
}

/** Both conditions. The parts of an `and` the app wrote itself stay one part. */
export const both = (before: ExpressionNode | undefined, part: ExpressionNode): ExpressionNode =>
  logic('and', [...(before?.kind === 'logic' && before.operator === 'and' ? before.parts : before ? [before] : []), part]);

const filtered = (node: SelectNode, columns: Columns, condition: Condition): SelectNode =>
  select({ ...node, where: both(node.where, expressionOf(condition(columns), 'where', 'a condition')) });

function placedNulls(options: unknown): 'first' | 'last' | undefined {
  if (options === undefined) return undefined;

  const prototype: unknown = typeof options === 'object' && options !== null ? Object.getPrototypeOf(options) : undefined;

  // Only a plain object with no other key: `{ null: 'last' }` would otherwise place NULL where nobody asked.
  if (
    (prototype === Object.prototype || prototype === null) &&
    Reflect.ownKeys(options as object).every((key) => key === 'nulls')
  ) {
    const { nulls } = options as { nulls?: unknown };

    // It becomes text of the statement.
    if (nulls === undefined || nulls === 'first' || nulls === 'last') return nulls;
  }

  throw new TypeError("orderBy() takes where NULL goes as { nulls: 'first' } or { nulls: 'last' }.");
}

function ordered(node: SelectNode, columns: Columns, by: Computed, direction: unknown = 'asc', options?: unknown): SelectNode {
  // The direction becomes text of the statement.
  if (direction !== 'asc' && direction !== 'desc') throw new TypeError("orderBy() takes the direction 'asc' or 'desc'.");
  const nulls = placedNulls(options);
  const expression = expressionOf(by(columns, aggregates), 'orderBy', 'a column or a condition');

  return select({ ...node, order: [...node.order, order(expression, direction, nulls)] });
}

const selected = (node: SelectNode, columns: Columns, choose: Computed): SelectNode =>
  select({ ...node, columns: chosenOutputs(choose(columns, aggregates), 'select') });

/** What `select()` and `returning()` give, by name. */
export function chosenOutputs(chosen: unknown, method: 'select' | 'returning'): OutputNode[] {
  if (typeof chosen !== 'object' || chosen === null || Array.isArray(chosen) || BuilderObject.is(chosen) || sources.has(chosen)) {
    refuseForeign(chosen);
    throw new TypeError(`${method}() takes an object of the columns to read: the callback returned ${returned(chosen)}.`);
  }

  if (hasNode(chosen)) mixedIn();
  const entries = Object.entries(chosen);
  const outputs = entries.flatMap(([name, value], index) => {
    if (value === undefined) return [];
    const of = nodeOf(value);

    // The key `all()` gave it, which no column has.
    if (of?.kind === 'all') {
      const before = entries.slice(0, index).filter(([, earlier]) => nodeOf(earlier)?.kind !== 'all');
      const without = entries.slice(index + 1).filter(([, later]) => later === undefined);
      const names = (keys: typeof entries) => keys.map(([key]) => key);

      return [output(name, allOf(of.of, of.except, names(before), names(without)))];
    }

    checkOutputName(name);
    if (of) return [output(name, of)];
    refuseForeign(value);
    throw new TypeError(`${quotedName(name)} is no expression of this query.`);
  });

  if (!outputs.length) throw new TypeError(`${method}() takes at least one column.`);

  return outputs;
}

function wholeNumber(method: 'limit' | 'offset', count: unknown): number {
  if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) return count;
  const given =
    typeof count !== 'number'
      ? returned(count)
      : count < 0
        ? 'a negative one'
        : Number.isInteger(count)
          ? 'one that is too large'
          : 'one that is no whole number';

  throw new TypeError(`${method}() takes a whole number from 0, not ${given}.`);
}

/** What a name stands for: a query with that name where there is one, letter for letter, or else a table. */
function tableOrNamed(name: string, alias: string, named: boolean, ctes: SelectNode['ctes']): Source {
  const of = ctes.find((one) => one.name === name);

  return of ? cteSource(of, alias) : source(name, alias, named);
}

/** The one table or query of `from()` or a join, named by the app. `ctes`: the queries with a name it can read. */
function namedSource(given: unknown, method: string, ctes: SelectNode['ctes']): Source {
  refuseForeign(given);
  const keys = typeof given === 'object' && given !== null && !Array.isArray(given) ? Reflect.ownKeys(given) : [];
  const alias = keys.length === 1 ? keys[0] : undefined;
  const table = typeof alias === 'string' ? (given as Record<string, unknown>)[alias] : undefined;

  if (typeof alias === 'string' && isQuery(table)) {
    checkAlias(alias);

    return derived(selecting(table, `${method}()`), alias);
  }

  if (hasNode(table)) refuseForeign(table);
  if (typeof alias !== 'string' || typeof table !== 'string')
    throw new TypeError(`${method}() takes one alias for one table: { u: 'users' }, or for one query.`);
  checkAlias(alias);

  return tableOrNamed(table, alias, true, ctes);
}

export type Connection = () => Kysely<any>;

/** A query as it stands: it is never awaited itself. */
abstract class Unawaited extends BuilderObject {
  readonly #connection: Connection;
  readonly #node: SelectNode;

  constructor(own: typeof OWN, connection: Connection, node: SelectNode) {
    checkOwn(own);
    super();
    this.#connection = connection;
    this.#node = node;
    Object.freeze(this);
  }

  static {
    nodeIn = (query) => query.#node;
    connectionOf = (query) => query.#connection;
  }

  // A thenable would run when an async function returns it, so this one only refuses.
  // oxlint-disable-next-line unicorn/no-thenable -- the getter throws: a query is never awaited
  get then(): never {
    throw new TypeError(
      `A query does not run by itself: call ${this.runsBy}. Awaiting it, or returning it from an async function, sends nothing.`,
    );
  }

  protected get runsBy(): string {
    return 'rows(), first() or firstOrThrow()';
  }
}

/** The same kind of query over another tree. */
function next<Q extends Unawaited>(query: Q, node: SelectNode): Q {
  const Kind =
    query instanceof RepositoryQuery
      ? RepositoryQuery
      : query instanceof TableQuery
        ? TableQuery
        : query instanceof FromQuery
          ? FromQuery
          : query instanceof CombinedQuery
            ? CombinedQuery
            : SelectQuery;

  return new Kind(OWN, connectionOf(query), node) as Unawaited as Q;
}

/** Whether a query gives one row at most, whatever the tables hold. */
const givesOneRow = ({ limit, group, columns }: SelectNode): boolean =>
  (limit !== undefined && limit <= 1) || (!group.length && columns !== 'all' && columns.some(({ of }) => holdsAggregate(of)));

class SelectQuery extends Unawaited implements Members<QueryType<unknown>>, Members<SelectedType<unknown, unknown>> {
  distinct(): this {
    return next<this>(this, select({ ...nodeIn(this), distinct: true }));
  }

  asValue(): Expression {
    const node = nodeIn(this);

    // Without a select() the renderer counts: it knows the table.
    if (node.columns !== 'all' && node.columns.length !== 1)
      throw new TypeError('A query used as a value selects exactly one column.');
    // SQLite takes the first of several rows where the others refuse the query.
    if (!givesOneRow(node))
      throw new TypeError(
        'A query used as a value gives one row at most: select an aggregate without groupBy(), or call limit(1), in an order that says which row is meant.',
      );

    return new Expression(OWN, node);
  }

  limit(count: number): this {
    return next<this>(this, select({ ...nodeIn(this), limit: wholeNumber('limit', count) }));
  }

  offset(count: number): this {
    return next<this>(this, select({ ...nodeIn(this), offset: wholeNumber('offset', count) }));
  }

  forUpdate(options?: unknown): this {
    return this.#lock('update', options);
  }

  forShare(options?: unknown): this {
    return this.#lock('share', options);
  }

  #lock(strength: 'update' | 'share', options: unknown): this {
    const lock = lockOf(strength, options);

    // Postgres takes several, MySQL one.
    if (nodeIn(this).lock) throw new TypeError('A query takes one lock: call forUpdate() or forShare() once.');

    return next<this>(this, select({ ...nodeIn(this), lock }));
  }

  union(branch: unknown): CombinedQuery {
    return this.#with('union', branch);
  }

  unionAll(branch: unknown): CombinedQuery {
    return this.#with('unionAll', branch);
  }

  intersect(branch: unknown): CombinedQuery {
    return this.#with('intersect', branch);
  }

  except(branch: unknown): CombinedQuery {
    return this.#with('except', branch);
  }

  /** The other query starts on the connection of this one. */
  #with(operator: SetOperator, branch: unknown): CombinedQuery {
    const connection = connectionOf(this);

    const node = nodeIn(this);

    return new CombinedQuery(OWN, connection, wholeOf(operator, node, branchOf(operator, branch, connection, node.ctes)));
  }

  rows(options?: unknown): Promise<Record<string, unknown>[]> {
    return this.#run(nodeIn(this), 'rows', options);
  }

  first(options?: unknown): Promise<Record<string, unknown> | undefined> {
    return this.#first('first', options);
  }

  async #first(method: string, options: unknown): Promise<Record<string, unknown> | undefined> {
    const node = select({ ...nodeIn(this), limit: Math.min(nodeIn(this).limit ?? 1, 1) });

    return (await this.#run(node, method, options))[0];
  }

  stream(options?: unknown): AsyncGenerator<Record<string, unknown>, void, undefined> {
    const signal = signalOf(options, 'stream');
    const db = connectionOf(this)();
    const node = nodeIn(this);

    checkStreams(db);

    return streamedRows(db, (metadata) => render(node, metadata), signal);
  }

  async firstOrThrow(options?: unknown): Promise<Record<string, unknown>> {
    const row = await this.#first('firstOrThrow', options);

    if (!row)
      throw new Error(
        'firstOrThrow() found no row. It is for a query that always finds one: use first() where a row can be missing.',
      );

    return row;
  }

  // Async, so a refusal is a rejection; the statement is started before the first `await`.
  async #run(node: SelectNode, method: string, options: unknown): Promise<Record<string, unknown>[]> {
    const signal = optional(signalOf(options, method));
    const result = await runStatement(connectionOf(this)(), 'select', (metadata) => render(node, metadata), signal);

    return result.rows;
  }
}

class TableQuery extends SelectQuery implements Members<TableQueryType<Record<string, unknown>, string, unknown>> {
  #columns(): Columns {
    return columnsOf(nodeIn(this).from);
  }

  where(condition: Condition): this {
    return next<this>(this, filtered(nodeIn(this), this.#columns(), condition));
  }

  whereIf(value: unknown, condition: (columns: Columns, value: unknown) => unknown): this {
    return value === undefined || value === null ? this : this.where((columns) => condition(columns, value));
  }

  orderBy(by: Condition, direction?: unknown, options?: unknown): this {
    return next<this>(this, ordered(nodeIn(this), this.#columns(), by, direction, options));
  }

  select(columns: Computed): TableQuery {
    return next<TableQuery>(this, selected(nodeIn(this), this.#columns(), columns));
  }
}

/** The parts of a condition that all have to hold. */
const conditionsOf = (where: ExpressionNode | undefined): readonly ExpressionNode[] =>
  where?.kind === 'logic' && where.operator === 'and' ? where.parts : where ? [where] : [];

/** The tree without the condition that keeps soft-deleted rows out. */
function trashedToo(node: SelectNode): SelectNode {
  const kept = conditionsOf(node.where).filter(({ kind }) => kind !== 'alive');

  return select({ ...node, where: kept.length > 1 ? logic('and', kept) : kept[0] });
}

/** The same kind of query over another tree, for a repository that adds conditions to what its `query()` gave. */
const withTree = <Q extends object>(query: Q, node: SelectNode): Q => next(query as Q & Unawaited, node);

/** What `query()` of a repository gives: the rows of its table that are not soft-deleted. */
class RepositoryQuery extends TableQuery implements Members<RepositoryQueryType<any, any, unknown>> {
  withTrashed(): this {
    return next<this>(this, trashedToo(nodeIn(this)));
  }
}

/** The query a repository starts with. Its table is looked up when the text is written, and so is whether rows of it can be soft-deleted. */
function repositoryQuery(connection: Connection, table: string): RepositoryQuery {
  const from = source(table, table, false);

  return new RepositoryQuery(OWN, connection, select({ origin: () => usableMetadata(connection()), from, where: alive(from) }));
}

/** What `union()` and its siblings give: its order and its limit are those of the whole. */
class CombinedQuery extends SelectQuery implements Members<CombinedType<unknown, unknown, unknown>> {
  orderBy(by: Condition, direction?: unknown, options?: unknown): this {
    const node = nodeIn(this);

    return next<this>(this, ordered(node, columnsOf(node.from), by, direction, options));
  }

  override distinct(): never {
    throw new TypeError(
      'distinct() is no part of queries put together: union(), intersect() and except() give each row once already. After unionAll(), use union() instead.',
    );
  }

  override forUpdate(): never {
    return unlocked('forUpdate');
  }

  override forShare(): never {
    return unlocked('forShare');
  }
}

function unlocked(method: string): never {
  throw new TypeError(
    `${method}() locks the rows of one query, and this one puts those of several together: lock them with a query of their own first.`,
  );
}

/** The query a callback of `union()` or a sibling gives. */
function branchOf(operator: SetOperator, branch: unknown, connection: Connection, ctes: SelectNode['ctes']): SelectNode {
  if (typeof branch !== 'function')
    throw new TypeError(
      `${operator}() takes a function that gives the other query, ${operator}((db) => db.from('users')), not ${isQuery(branch) ? 'the query itself' : returned(branch)}.`,
    );

  return givenBy(branch, `${operator}()`, 'the other query', new Root(OWN, connection, ctes));
}

/** The query that a callback gives which starts one on `root`. */
function givenBy(build: Function, method: string, what: string, root: Root): SelectNode {
  const given: unknown = build(root);

  if (isQuery(given)) return selecting(given, method);
  if (given instanceof Promise) {
    // Its rejection is nobody's: the refusal is what the caller gets.
    given.catch(() => undefined);
    throw new TypeError(`The function of ${method} is async, or runs its query: it gives the query itself, without rows().`);
  }

  refuseForeign(given);
  throw new TypeError(`The function of ${method} gives ${what}: it returned ${returned(given)}.`);
}

class FromQuery extends Unawaited implements Members<FromType<unknown, {}>> {
  protected override get runsBy(): string {
    return 'select() first, then rows(), first() or firstOrThrow()';
  }

  #views(...more: Source[]): Columns {
    const views: Record<string, Columns> = Object.create(null);

    const { from, joins } = nodeIn(this);

    for (const of of [from, ...joins.map((joined) => joined.source), ...more]) views[of.alias] = columnsOf(of);

    return Object.freeze(views);
  }

  #join(type: JoinType, given: unknown, on: Condition, method: string): this {
    const added = namedSource(given, method, nodeIn(this).ctes);
    const condition = expressionOf(on(this.#views(added)), method, 'a condition', ' for on');

    const node = nodeIn(this);

    return next<this>(this, select({ ...node, joins: [...node.joins, join(type, added, condition)] }));
  }

  innerJoin(given: unknown, on: Condition): this {
    return this.#join('inner', given, on, 'innerJoin');
  }

  leftJoin(given: unknown, on: Condition): this {
    return this.#join('left', given, on, 'leftJoin');
  }

  rightJoin(given: unknown, on: Condition): this {
    return this.#join('right', given, on, 'rightJoin');
  }

  fullJoin(given: unknown, on: Condition): this {
    return this.#join('full', given, on, 'fullJoin');
  }

  where(condition: Condition): this {
    return next<this>(this, filtered(nodeIn(this), this.#views(), condition));
  }

  whereIf(value: unknown, condition: (columns: Columns, value: unknown) => unknown): this {
    return value === undefined || value === null ? this : this.where((columns) => condition(columns, value));
  }

  groupBy(by: Condition): this {
    const given = by(this.#views());
    const added = (Array.isArray(given) ? Array.from(given as unknown[]) : [given]).map((value) =>
      expressionOf(value, 'groupBy', 'a column or a list of them'),
    );

    if (!added.length) throw new TypeError('groupBy() takes at least one column: the callback returned an empty list.');
    const node = nodeIn(this);

    return next<this>(this, select({ ...node, group: [...node.group, ...added] }));
  }

  having(condition: Computed): this {
    const node = nodeIn(this);
    const part = expressionOf(condition(this.#views(), aggregates), 'having', 'a condition');

    return next<this>(this, select({ ...node, having: both(node.having, part) }));
  }

  orderBy(by: Computed, direction?: unknown, options?: unknown): this {
    return next<this>(this, ordered(nodeIn(this), this.#views(), by, direction, options));
  }

  select(columns: Computed): SelectQuery {
    return new SelectQuery(OWN, connectionOf(this), selected(nodeIn(this), this.#views(), columns));
  }
}

const NO_CTES: SelectNode['ctes'] = Object.freeze([]);

/** Where a query starts. A `Database` is one of these, so it is refused where a value is meant, as every object of the builder is. */
export class Root extends BuilderObject implements Members<Reads<unknown>> {
  readonly #connection: Connection;
  readonly #ctes: SelectNode['ctes'];

  constructor(own: typeof OWN, connection: Connection, ctes: SelectNode['ctes'] = NO_CTES) {
    checkOwn(own);
    super();
    this.#connection = connection;
    this.#ctes = ctes;
    Object.freeze(this);
  }

  static {
    rootConnection = (root) => root.#connection;
  }

  override toJSON(): never {
    return rootAsJson();
  }

  from(given: unknown): TableQuery | FromQuery {
    // Asked when the text is written, as the connection of the query is.
    const origin = () => usableMetadata(this.#connection());

    const ctes = this.#ctes;

    if (typeof given === 'string')
      return new TableQuery(OWN, this.#connection, select({ origin, ctes, from: tableOrNamed(given, given, false, ctes) }));

    return new FromQuery(OWN, this.#connection, select({ origin, ctes, from: namedSource(given, 'from', ctes) }));
  }

  /** Only for reads: the root it gives has no write of the `Database`. */
  cte(name: unknown, build: unknown): Root {
    checkCteName('cte', name, this.#ctes);
    if (typeof build !== 'function')
      throw new TypeError(
        `cte() takes a function that gives the query, cte(${quotedName(name)}, (db) => db.from('users')), not ${isQuery(build) ? 'the query itself' : returned(build)}.`,
      );

    return this.#withNamed(
      cteNode(name, givenBy(build, `cte(${quotedName(name)}, …)`, 'the query', new Root(OWN, this.#connection, this.#ctes))),
    );
  }

  recursiveCte(name: unknown, given: unknown): Root {
    checkCteName('recursiveCte', name, this.#ctes);
    const { start, next, maxDepth } = recursionOptions(name, given);
    const call = `recursiveCte(${quotedName(name)}, …)`;
    const self = selfNode(name);
    const query = givenBy(start, `start of ${call}`, 'the first rows', new Root(OWN, this.#connection, this.#ctes));
    const step = givenBy(next, `next of ${call}`, 'the rows of the next step', this.#withNamed(self));

    return this.#withNamed(cteNode(name, query, { self, next: step, maxDepth }));
  }

  #withNamed(one: SelectNode['ctes'][number]): Root {
    return new Root(OWN, this.#connection, Object.freeze([...this.#ctes, one]));
  }

  async rows(statement: unknown, options?: unknown): Promise<Record<string, unknown>[]> {
    return (await this.#run('rows', statement, options)).rows;
  }

  async first(statement: unknown, options?: unknown): Promise<Record<string, unknown> | undefined> {
    return (await this.#run('first', statement, options)).rows[0];
  }

  async run(statement: unknown, options?: unknown): Promise<number> {
    const { count } = await this.#run('run', statement, options);

    return count;
  }

  /** Sent as a write, whatever it is: a select in it is not known, a schema change has to be seen, and the log reads its text. */
  async #run(method: string, statement: unknown, options: unknown): Promise<{ rows: Record<string, unknown>[]; count: number }> {
    if (this.#ctes.length)
      throw new TypeError(
        `${method}() sends a statement as you wrote it, which knows none of the names of cte(): call it on the database itself, and write such a query into the statement as a part, sql\`… \${named.from('recent')}\`, where named is what cte() returned.`,
      );
    const node = nodeOf(statement);

    if (node?.kind !== 'sql') {
      refuseForeign(statement);
      throw new TypeError(`${method}() takes a whole statement in sql\`…\` of \`@marmeon/database/query\`.`);
    }

    const signal = optional(signalOf(options, method));
    let writes = true;
    const write = (metadata: Parameters<typeof renderSql>[1]) => {
      const written = renderSql(node, metadata);

      writes = written.writes;

      return written;
    };
    const { rows, numAffectedRows } = await runStatement(this.#connection(), 'write', write, signal);

    // SQLite counts no rows of a statement that returns them.
    return { rows, count: writes ? Number(numAffectedRows ?? rows.length) : 0 };
  }
}

// SECURITY: nobody puts a method or a `constructor` of their own in front of one of the builder's.
for (const made of [
  BuilderObject,
  Expression,
  Unawaited,
  SelectQuery,
  TableQuery,
  RepositoryQuery,
  CombinedQuery,
  FromQuery,
  Root,
]) {
  Object.freeze(made);
  Object.freeze(made.prototype);
}

/**
 * The reads without the writes; an app gets both, from `databaseOf()`. `connection` is asked for every run: after `connections.destroy()` a query then says that the app shut down. Joining a
 * transaction does not depend on it.
 */
export function readsOn<DB>(connection: Connection): Reads<DB> {
  return new Root(OWN, connection) as unknown as Reads<DB>;
}

function joinedBy(operator: 'and' | 'or', conditions: readonly unknown[]): ConditionType {
  if (!conditions.length) throw new TypeError(`${operator}() takes at least one condition.`);
  const parts = conditions.map((part) => expressionIn(part, `${operator}() takes conditions`));

  return new Expression(OWN, logic(operator, parts)) as unknown as ConditionType;
}

/** All of the conditions hold. See `docs/query-builder.md#conditions`. */
export const and = (...conditions: readonly [ConditionType, ...ConditionType[]]): ConditionType => joinedBy('and', conditions);

/** At least one of the conditions holds. See `docs/query-builder.md#conditions`. */
export const or = (...conditions: readonly [ConditionType, ...ConditionType[]]): ConditionType => joinedBy('or', conditions);

/** The condition does not hold. Where it is NULL, this is NULL too. See `docs/query-builder.md#conditions`. */
export const not = (condition: ConditionType): ConditionType =>
  new Expression(OWN, negated(expressionIn(condition, 'not() takes a condition'))) as unknown as ConditionType;

/** Whether the query finds a row. It can name the columns around it: `docs/query-builder.md#subqueries`. */
export function exists(query: QueryType<any, any>): ConditionType {
  if (!isQuery(query)) {
    refuseForeign(query);
    throw new TypeError(`exists() takes a query, not ${returned(query)}.`);
  }

  return new Expression(OWN, existing(selecting(query, 'exists()'))) as unknown as ConditionType;
}

/** The value, or `fallback` where it is NULL: `coalesce(p.views, 0)`. See `docs/query-builder.md#groups-and-counts`. */
export function coalesce<T, A, const F extends Fallback<T, A>>(
  value: Revealed<T, A>,
  fallback: F,
): Revealed<Present<T> | NullIn<F>, A>;
export function coalesce<T, A, const F extends Fallback<T, A>>(
  value: Expr<T, A>,
  // Also where only one of several fallbacks is revealed. Not an `any`, which would mark every result.
  fallback: 0 extends 1 & F ? never : [Extract<F, Revealed<unknown>>] extends [never] ? never : F,
): Revealed<Present<T> | NullIn<F>, A>;
export function coalesce<T, A, const F extends Fallback<T, A>>(value: Expr<T, A>, fallback: F): Expr<Present<T> | NullIn<F>, A>;
export function coalesce(value: unknown, fallback: unknown): unknown {
  const of = expressionIn(value, 'coalesce() takes a column or an expression');

  if (fallback === null || fallback === undefined)
    throw new TypeError(`coalesce() takes a value or an expression to put in the place of NULL, not ${returned(fallback)}.`);
  refuseForeign(fallback);

  return new Expression(OWN, coalesced(of, nodeOf(fallback) ?? paramOf(fallback)));
}

type NullIn<F> = F extends Expr<infer S> ? Extract<S, null> : never;

/**
 * A piece of your own SQL as an expression, or a whole statement for `db.rows()`, `db.first()` and `db.run()`. Each `${part}` is an
 * expression, a query, or a value, which is always sent as a parameter. `T` is what you say it gives: nobody checks it. Called as
 * a function it throws a `TypeError`. See `docs/query-builder.md#your-own-sql`.
 */
export function sql<T = unknown>(strings: TemplateStringsArray, ...parts: readonly SqlPart[]): SqlExpr<T> {
  const texts = templateTexts(strings, parts.length);
  const nodes = parts.map((part: unknown): SqlNode['parts'][number] => {
    const node = nodeOf(part);

    if (node) return node;
    if (isQuery(part)) return selecting(part, 'sql`…`');
    refuseForeign(part);

    return partOf(part);
  });

  return new Expression(OWN, sqlPiece(texts, nodes)) as unknown as SqlExpr<T>;
}

// For `relations.ts`, `pages.ts`, `writes.ts`, `repository.ts` and their tests alone. SECURITY: `index.ts` exports none of them, so an app reaches no tree and cannot make one.
export {
  BuilderObject,
  checkOwn,
  columnsOf,
  conditionsOf,
  connectionOf,
  Expression,
  filtered,
  isCombined,
  isQuery,
  nodeOf,
  ordered,
  OWN,
  refuseForeign,
  RepositoryQuery,
  repositoryQuery,
  returned,
  rootConnection,
  selected,
  selecting,
  withTree,
  sources,
  trashedToo,
  wholeNumber,
};
export type { Columns, Computed, Condition, Members };
