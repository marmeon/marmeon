/**
 * The read builder: a call returns a new object around a frozen tree (a skipped `whereIf` returns the same one), and nothing
 * is sent before `rows()`, `first()` or `firstOrThrow()`.
 */
import type { Kysely } from 'kysely';
import { checkAlias, checkOutputName } from './names.ts';
import {
  column,
  compare,
  contains,
  inList,
  join,
  logic,
  nullCheck,
  order,
  output,
  select,
  source,
  type Comparison,
  type ExpressionNode,
  type JoinType,
  type ParamNode,
  type SelectNode,
  type Source,
} from './nodes.ts';
import { asJson, checkText, mixedIn, mixedOut, paramOf } from './operands.ts';
import { render } from './render.ts';
import { runStatement } from './statement.ts';
import type { Expr, From as FromType, Query as QueryType, Reads, TableQuery as TableQueryType } from './types.ts';

type Columns = object;
type Condition = (columns: Columns) => unknown;
/** The method names of an interface of `types.ts`: the casts to it would hide a method that is missing or renamed. */
type Members<T> = { readonly [K in keyof T & string]: unknown };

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

const sourceMessage = (value: object) => `"${sources.get(value)!.alias}" is a source: name one of its columns.`;

const hasNode = (value: unknown): boolean =>
  (typeof value === 'object' || typeof value === 'function') &&
  value !== null &&
  typeof (value as { toOperationNode?: unknown }).toOperationNode === 'function';

/** The builder's own objects first: they answer `toOperationNode` too. */
function refuseForeign(value: unknown): void {
  if (typeof value === 'object' && value !== null && sources.has(value)) throw new TypeError(sourceMessage(value));
  if (BuilderObject.is(value)) {
    if (!Expression.nodeOf(value)) throw new TypeError('A query cannot be used as a value of another query.');
  } else if (hasNode(value)) mixedIn();
}

class Expression extends BuilderObject implements Members<Expr<unknown>> {
  readonly #node: ExpressionNode;

  constructor(node: ExpressionNode) {
    super();
    this.#node = node;
    Object.freeze(this);
  }

  static nodeOf(value: unknown): ExpressionNode | undefined {
    return typeof value === 'object' && value !== null && #node in value ? value.#node : undefined;
  }

  #compare(operator: Comparison, other: unknown): Expression {
    refuseForeign(other);

    return new Expression(compare(operator, this.#node, Expression.nodeOf(other) ?? paramOf(other)));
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
      if (Expression.nodeOf(value)) throw new TypeError('A list for in() or notIn() holds values, not expressions.');

      return paramOf(value);
    });

    return new Expression(inList(not, this.#node, list));
  }

  contains(text: unknown): Expression {
    refuseForeign(text);
    if (typeof text !== 'string') throw new TypeError('contains() takes text.');
    checkText(text);

    return new Expression(contains(this.#node, text));
  }

  isNull(): Expression {
    return new Expression(nullCheck(false, this.#node));
  }

  isNotNull(): Expression {
    return new Expression(nullCheck(true, this.#node));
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

      return new Expression(column(of, key));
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
  const node = Expression.nodeOf(value);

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

function ordered(node: SelectNode, columns: Columns, by: Condition, direction: unknown = 'asc'): SelectNode {
  // The direction becomes text of the statement.
  if (direction !== 'asc' && direction !== 'desc') throw new TypeError("orderBy() takes the direction 'asc' or 'desc'.");
  const expression = expressionOf(by(columns), 'orderBy', 'a column or a condition');

  return select({ ...node, order: [...node.order, order(expression, direction)] });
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
      const of = Expression.nodeOf(value);

      if (of) return output(name, of);
      refuseForeign(value);
      throw new TypeError(`"${name}" is no expression of this query.`);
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

  constructor(connection: Connection, node: SelectNode) {
    super();
    this.#connection = connection;
    this.#node = node;
    Object.freeze(this);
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

  protected get node(): SelectNode {
    return this.#node;
  }

  protected get connection(): Connection {
    return this.#connection;
  }

  /** The same kind of query over another tree. */
  protected next(node: SelectNode): this {
    return new (this.constructor as new (connection: Connection, node: SelectNode) => this)(this.#connection, node);
  }
}

class SelectQuery extends Unawaited implements Members<QueryType<unknown>> {
  limit(count: number): this {
    return this.next(select({ ...this.node, limit: countOf('limit', count) }));
  }

  offset(count: number): this {
    return this.next(select({ ...this.node, offset: countOf('offset', count) }));
  }

  rows(): Promise<Record<string, unknown>[]> {
    return this.#run(this.node);
  }

  async first(): Promise<Record<string, unknown> | undefined> {
    const rows = await this.#run(select({ ...this.node, limit: Math.min(this.node.limit ?? 1, 1) }));

    return rows[0];
  }

  async firstOrThrow(): Promise<Record<string, unknown>> {
    const row = await this.first();

    if (!row) throw new Error('firstOrThrow(): the query found no row.');

    return row;
  }

  // Async, so a refusal is a rejection; the statement is started before the first `await`.
  async #run(node: SelectNode): Promise<Record<string, unknown>[]> {
    const result = await runStatement(this.connection(), 'select', (metadata) => render(node, metadata));

    return result.rows;
  }
}

class TableQuery extends SelectQuery implements Members<TableQueryType<unknown, unknown>> {
  #columns(): Columns {
    return columnsOf(this.node.from);
  }

  where(condition: Condition): this {
    return this.next(filtered(this.node, this.#columns(), condition));
  }

  whereIf(value: unknown, condition: (columns: Columns, value: unknown) => unknown): this {
    return value === undefined || value === null ? this : this.where((columns) => condition(columns, value));
  }

  orderBy(by: Condition, direction?: unknown): this {
    return this.next(ordered(this.node, this.#columns(), by, direction));
  }

  select(columns: Condition): TableQuery {
    return this.next(selected(this.node, this.#columns(), columns));
  }
}

class FromQuery extends Unawaited implements Members<FromType<unknown, {}>> {
  protected override get runsBy(): string {
    return 'select() first, then rows(), first() or firstOrThrow()';
  }

  #views(...more: Source[]): Columns {
    const views: Record<string, Columns> = Object.create(null);

    for (const of of [this.node.from, ...this.node.joins.map((joined) => joined.source), ...more])
      views[of.alias] = columnsOf(of);

    return Object.freeze(views);
  }

  #join(type: JoinType, given: unknown, on: Condition, method: string): this {
    const added = namedSource(given, method);
    const condition = expressionOf(on(this.#views(added)), method, 'a condition', ' for on');

    return this.next(select({ ...this.node, joins: [...this.node.joins, join(type, added, condition)] }));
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
    return this.next(filtered(this.node, this.#views(), condition));
  }

  whereIf(value: unknown, condition: (columns: Columns, value: unknown) => unknown): this {
    return value === undefined || value === null ? this : this.where((columns) => condition(columns, value));
  }

  orderBy(by: Condition, direction?: unknown): this {
    return this.next(ordered(this.node, this.#views(), by, direction));
  }

  select(columns: Condition): SelectQuery {
    return new SelectQuery(this.connection, selected(this.node, this.#views(), columns));
  }
}

/** `connection` is asked for every run, so an open transaction is joined. */
export function readsOn<DB>(connection: Connection): Reads<DB> {
  const from = (given: unknown) => {
    if (typeof given === 'string') return new TableQuery(connection, select({ from: source(given, given, false) }));

    return new FromQuery(connection, select({ from: namedSource(given, 'from') }));
  };

  return Object.freeze({ from }) as unknown as Reads<DB>;
}
