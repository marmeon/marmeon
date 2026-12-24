/**
 * The read builder: a call returns a new object around a frozen tree (a skipped `whereIf` returns the same one), and nothing
 * is sent before `rows()`, `first()` or `firstOrThrow()`.
 */
import type { Kysely } from 'kysely';
import { checkAlias, checkOutputName, quotedName } from './names.ts';
import {
  column,
  compare,
  contains,
  equalsHash,
  inList,
  join,
  logic,
  nullCheck,
  order,
  output,
  revealed,
  select,
  source,
  type ColumnNode,
  type Comparison,
  type ExpressionNode,
  type JoinType,
  type ParamNode,
  type SelectNode,
  type Source,
} from './nodes.ts';
import { asJson, checkText, hashParam, mixedIn, mixedOut, paramOf, rootAsJson } from './operands.ts';
import { render } from './render.ts';
import { runStatement } from './statement.ts';
import type {
  Expr,
  QueryFrom as FromType,
  Reads,
  SecretColumn,
  SelectQuery as QueryType,
  TableSelectQuery as TableQueryType,
} from './types.ts';

type Columns = object;
type Condition = (columns: Columns) => unknown;
/** The method names of an interface of `types.ts`: the casts to it would hide a method that is missing or renamed. */
type Members<T> = { readonly [K in keyof T & string]: unknown };

/**
 * SECURITY: every object of the builder reaches its class through `constructor`. Without this key, and with the classes frozen
 * and their trees in `#` fields, no tree of another maker gets to the renderer: a mistake, a cast or data from outside cannot
 * name a secret without `reveal()` or `equalsHash()`. The promise ends there: code in the same process that patches built-ins,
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

// The trees are read by functions of this module: a method or a static that gives or takes one could be called by anyone.
let nodeOf: (value: unknown) => ExpressionNode | undefined;
let nodeIn: (query: Unawaited) => SelectNode;
let connectionOf: (query: Unawaited) => Connection;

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
    if (!nodeOf(value)) throw new TypeError('A query cannot be used as a value of another query.');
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
    refuseForeign(values);
    if (!Array.isArray(values)) throw new TypeError('in() and notIn() take a list.');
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

function expressionOf(value: unknown, method: string, takes: string, place = ''): ExpressionNode {
  const node = nodeOf(value);

  if (node) return node;
  refuseForeign(value);
  throw new TypeError(`${method}() takes ${takes}${place}: the callback returned ${returned(value)}.`);
}

function filtered(node: SelectNode, columns: Columns, condition: Condition): SelectNode {
  const part = expressionOf(condition(columns), 'where', 'a condition');
  const { where } = node;
  const parts = where?.kind === 'logic' && where.operator === 'and' ? where.parts : where ? [where] : [];

  return select({ ...node, where: logic('and', [...parts, part]) });
}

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

function ordered(node: SelectNode, columns: Columns, by: Condition, direction: unknown = 'asc', options?: unknown): SelectNode {
  // The direction becomes text of the statement.
  if (direction !== 'asc' && direction !== 'desc') throw new TypeError("orderBy() takes the direction 'asc' or 'desc'.");
  const nulls = placedNulls(options);
  const expression = expressionOf(by(columns), 'orderBy', 'a column or a condition');

  return select({ ...node, order: [...node.order, order(expression, direction, nulls)] });
}

function selected(node: SelectNode, columns: Columns, choose: Condition): SelectNode {
  const chosen = choose(columns);

  if (typeof chosen !== 'object' || chosen === null || Array.isArray(chosen) || BuilderObject.is(chosen) || sources.has(chosen)) {
    refuseForeign(chosen);
    throw new TypeError(`select() takes an object of the columns to read: the callback returned ${returned(chosen)}.`);
  }

  if (hasNode(chosen)) mixedIn();
  const outputs = Object.entries(chosen)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => {
      checkOutputName(name);
      const of = nodeOf(value);

      if (of) return output(name, of);
      refuseForeign(value);
      throw new TypeError(`${quotedName(name)} is no expression of this query.`);
    });

  if (!outputs.length) throw new TypeError('select() takes at least one column.');

  return select({ ...node, columns: outputs });
}

function countOf(method: 'limit' | 'offset', count: unknown): number {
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

/** The one table of `from()` or a join, named by the app. */
function namedSource(given: unknown, method: string): Source {
  refuseForeign(given);
  const keys = typeof given === 'object' && given !== null && !Array.isArray(given) ? Reflect.ownKeys(given) : [];
  const alias = keys.length === 1 ? keys[0] : undefined;
  const table = typeof alias === 'string' ? (given as Record<string, unknown>)[alias] : undefined;

  if (typeof alias !== 'string' || typeof table !== 'string')
    throw new TypeError(`${method}() takes one alias for one table: { u: 'users' }.`);
  checkAlias(alias);

  return source(table, alias, true);
}

type Connection = () => Kysely<any>;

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
  const Kind = query instanceof TableQuery ? TableQuery : query instanceof FromQuery ? FromQuery : SelectQuery;

  return new Kind(OWN, connectionOf(query), node) as Unawaited as Q;
}

class SelectQuery extends Unawaited implements Members<QueryType<unknown>> {
  limit(count: number): this {
    return next<this>(this, select({ ...nodeIn(this), limit: countOf('limit', count) }));
  }

  offset(count: number): this {
    return next<this>(this, select({ ...nodeIn(this), offset: countOf('offset', count) }));
  }

  rows(): Promise<Record<string, unknown>[]> {
    return this.#run(nodeIn(this));
  }

  async first(): Promise<Record<string, unknown> | undefined> {
    const rows = await this.#run(select({ ...nodeIn(this), limit: Math.min(nodeIn(this).limit ?? 1, 1) }));

    return rows[0];
  }

  async firstOrThrow(): Promise<Record<string, unknown>> {
    const row = await this.first();

    if (!row)
      throw new Error(
        'firstOrThrow() found no row. It is for a query that always finds one: use first() where a row can be missing.',
      );

    return row;
  }

  // Async, so a refusal is a rejection; the statement is started before the first `await`.
  async #run(node: SelectNode): Promise<Record<string, unknown>[]> {
    const result = await runStatement(connectionOf(this)(), 'select', (metadata) => render(node, metadata));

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

  select(columns: Condition): TableQuery {
    return next<TableQuery>(this, selected(nodeIn(this), this.#columns(), columns));
  }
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
    const added = namedSource(given, method);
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

  orderBy(by: Condition, direction?: unknown, options?: unknown): this {
    return next<this>(this, ordered(nodeIn(this), this.#views(), by, direction, options));
  }

  select(columns: Condition): SelectQuery {
    return new SelectQuery(OWN, connectionOf(this), selected(nodeIn(this), this.#views(), columns));
  }
}

/** Where a query starts. A `Database` is one of these, so it is refused where a value is meant, as every object of the builder is. */
class Root extends BuilderObject {
  readonly #connection: Connection;

  constructor(own: typeof OWN, connection: Connection) {
    checkOwn(own);
    super();
    this.#connection = connection;
    Object.freeze(this);
  }

  override toJSON(): never {
    return rootAsJson();
  }

  from(given: unknown): TableQuery | FromQuery {
    if (typeof given === 'string') return new TableQuery(OWN, this.#connection, select({ from: source(given, given, false) }));

    return new FromQuery(OWN, this.#connection, select({ from: namedSource(given, 'from') }));
  }
}

// SECURITY: nobody puts a method or a `constructor` of their own in front of one of the builder's.
for (const made of [BuilderObject, Expression, Unawaited, SelectQuery, TableQuery, FromQuery, Root]) {
  Object.freeze(made);
  Object.freeze(made.prototype);
}

/**
 * `connection` is asked for every run: after `connections.destroy()` a query then says that the app shut down. Joining a
 * transaction does not depend on it.
 */
export function readsOn<DB>(connection: Connection): Reads<DB> {
  return new Root(OWN, connection) as unknown as Reads<DB>;
}
