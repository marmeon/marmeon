import {
  AliasNode,
  AndNode,
  BinaryOperationNode,
  ColumnNode,
  ColumnUpdateNode,
  FunctionNode,
  IdentifierNode,
  OperationNodeTransformer,
  OperatorNode,
  ParensNode,
  PrimitiveValueListNode,
  ValueListNode,
  ValuesNode,
  RawNode,
  ReferenceNode,
  TableNode,
  UpdateQueryNode,
  ValueNode,
  WhereNode,
  type CompiledQuery,
  type DeleteQueryNode,
  type Expression,
  type InsertQueryNode,
  type Kysely,
  type KyselyPlugin,
  type MergeQueryNode,
  type OperationNode,
  type PluginTransformQueryArgs,
  type PluginTransformResultArgs,
  type QueryCompiler,
  type QueryId,
  type QueryResult,
  type RootOperationNode,
  type SelectQueryNode,
  type SqlBool,
  type UnknownRow,
} from 'kysely';
import { withCode } from '@marmeon/core/internal';
import type { SchemaMetadata } from './metadata.ts';
import { hasPlaceholder, RELATION, SOFT_DELETE, SOFT_DELETE_FILTER, sourcesOf, TOUCH_COLUMN, WITH_TRASHED, type Source } from './placeholders.ts';
import { labelOf, relationQuery, selfAlias, type RelationSpec, type RelationsPlugin } from './relations.ts';
import { fold, outputName, rootKind } from './secret-guard.ts';

// Placeholders for what only the schema metadata knows — whether a table has soft deletes or timestamps, which relations its
// foreign keys describe and which columns they may load. A query is built synchronously, often before anything was loaded (the
// first query of a process, right after a migration); the placeholders are resolved when it compiles, or — while the metadata
// is not fresh — by the connection that runs it, after loading. One that reaches a connection without Marmeon's plugins is
// refused there (`serialQueries`), and fails at the database if it gets that far, instead of reading wrong rows.

/** Where a placeholder stood and now nothing does: dropped from its AND chain, `1 = 1` anywhere else. */
const NOTHING = RawNode.createWithSql('1 = 1');

class Placeholder implements Expression<SqlBool> {
  readonly #node: FunctionNode;

  constructor(func: string, table: string) {
    this.#node = FunctionNode.create(func, [ValueNode.createImmediate(table)]);
  }

  get expressionType(): SqlBool | undefined {
    return undefined;
  }

  toOperationNode(): OperationNode {
    return this.#node;
  }
}

/** For `.where()`: leaves out the rows of `table` that are soft-deleted — if its migration called `softDeletes()`. */
export function softDeleteFilter(table: string): Expression<SqlBool> {
  return new Placeholder(SOFT_DELETE_FILTER, table);
}

/** For a `deleteFrom(table)`'s `.where()`: deletes softly — sets `deleted_at` — if the table's migration called `softDeletes()`. */
export function softDelete(table: string): Expression<SqlBool> {
  return new Placeholder(SOFT_DELETE, table);
}

/** For `.where()`: the select it is in keeps its soft-deleted rows (`withTrashed()`). */
export function withTrashed(): Expression<SqlBool> {
  return new Placeholder(WITH_TRASHED, '');
}

/**
 * Resolves the placeholders while compiling when the metadata is fresh; otherwise it leaves them for the connection
 * ({@link SchemaResolver.deferred}, {@link SchemaResolver.resolve}), which loads the metadata first. A query that reads rows (a
 * select, a `returning`) or writes them (an update may copy a secret column, a `set()` may read one) waits the same way while the
 * metadata is not fresh: its secret columns must be the ones of the schema it runs against.
 */
export class SchemaResolver implements KyselyPlugin {
  readonly #metadata: SchemaMetadata;
  readonly #compiler: QueryCompiler;
  readonly #relations: RelationsPlugin;
  /**
   * The queries left for the connection. A query id belongs to a builder and every builder derived from it, so two
   * executions of one builder share it: kept, never taken out. A query of another `Kysely` on the same physical connection
   * (an infrastructure connection on SQLite) was never added — its placeholders are refused on the connection.
   */
  readonly #deferred = new WeakSet<QueryId>();
  /** The statement each query was last compiled from, as written — to see a plugin added after our plugins change what it writes. */
  readonly #written = new WeakMap<QueryId, RootOperationNode>();

  /** The app's time in milliseconds, for what a repository stamps — the wall clock when the connection was made without one. */
  readonly now: () => number;

  constructor(metadata: SchemaMetadata, compiler: QueryCompiler, relations: RelationsPlugin, now: () => number = Date.now) {
    this.#metadata = metadata;
    this.#compiler = compiler;
    this.#relations = relations;
    this.now = now;
  }

  /** What the connection knows about its schema — what this plugin resolves with. */
  get metadata(): SchemaMetadata {
    return this.#metadata;
  }

  transformQuery({ node, queryId }: PluginTransformQueryArgs): RootOperationNode {
    // Before anything else, whatever the schema's state: a statement kind nobody classified is refused, not passed on.
    rootKind(node);
    this.#written.set(queryId, node);
    if (!hasPlaceholder(node)) {
      // What it reads is checked against the secret columns (`guardSecrets`) and stripped of them: with the schema it runs against.
      if (!this.#metadata.fresh && checkedOnConnection(node)) this.#deferred.add(queryId);
      // A `…Z` text is rewritten for the column it goes into, which only a loaded schema says.
      if (this.#metadata.driver === 'mysql' && mentionsZoned(node)) {
        if (!this.#metadata.fresh) this.#deferred.add(queryId);
        else return zoned(node, this.#metadata);
      }
      return node;
    }
    // A soft delete turns the DELETE into an UPDATE, which a plugin may not do (Kysely checks the kind): the connection does it.
    if (!this.#metadata.fresh || (node.kind === 'DeleteQueryNode' && hasPlaceholder(node.where, SOFT_DELETE))) {
      this.#deferred.add(queryId);
      return node;
    }
    // The relations' JSON is built by the next plugin, `RelationsPlugin`.
    return resolve(node, this.#metadata, this.now);
  }

  async transformResult({ result }: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return result;
  }

  /** Whether `query` was left for the connection to resolve (it may hold placeholders, or wait for the metadata only). */
  deferred(query: CompiledQuery): boolean {
    // A plugin added to a builder or the connection runs after this connection's plugins: what it hands on was not checked.
    return this.#deferred.has(query.queryId) || (this.#written.has(query.queryId) && !this.#relations.passed(query.query, query.queryId));
  }

  /** The query with its placeholders resolved — called on the connection, once the metadata is loaded there. */
  resolve(query: CompiledQuery): CompiledQuery {
    const passed = this.#relations.passed(query.query, query.queryId);
    // SECURITY: a node the plugins added after ours produced is checked below like any other, but may not write another table.
    if (!passed) {
      const before = writtenBy(this.#written.get(query.queryId)!);
      const after = writtenBy(query.query);
      if (before !== after) {
        throw new Error(
          withCode('D12', `A plugin added to this query changed the tables it writes from ${before || 'none'} to ${after || 'none'} — it was not sent. ` +
            'A statement writes the tables it was built for. See docs/queries.md#module-boundaries.'),
        );
      }
    }
    // A builder deferred once keeps its id: a later compile of it, made while the metadata was fresh, is resolved and checked
    // already (`RelationsPlugin` returns such a node as it is) — only a soft delete is still to be done.
    const resolved = hasPlaceholder(query.query) ? resolve(query.query, this.#metadata, this.now) : this.#metadata.driver === 'mysql' ? zoned(query.query, this.#metadata) : query.query;
    const node = passed ? this.#relations.transform(resolved, query.queryId) : this.#relations.recheck(resolved, query.queryId);
    return node === query.query ? query : this.#compiler.compileQuery(node, query.queryId);
  }
}

/**
 * The schema metadata of the connection `db` runs on (a transaction's too) — as far as it is loaded: after a query on it has run.
 * `undefined` on a connection without Marmeon's plugins.
 */
export function metadataOf(db: Pick<Kysely<any>, 'getExecutor'>): SchemaMetadata | undefined {
  return db.getExecutor().plugins.find((plugin): plugin is SchemaResolver => plugin instanceof SchemaResolver)?.metadata;
}

/**
 * The time the connection `db` runs on stamps rows with (a transaction's too): the app's `Clock`, so a test that moves it sees the
 * stamps move. The wall clock on a connection without Marmeon's plugins.
 */
export function nowOf(db: Pick<Kysely<any>, 'getExecutor'>): number {
  return (db.getExecutor().plugins.find((plugin): plugin is SchemaResolver => plugin instanceof SchemaResolver)?.now ?? Date.now)();
}

function resolve(node: RootOperationNode, metadata: SchemaMetadata, now: () => number): RootOperationNode {
  const root = node.kind === 'DeleteQueryNode' ? softly(node, metadata, now) : node;
  const resolved = new Resolver(metadata).transformNode(root);
  return metadata.driver === 'mysql' ? zoned(resolved, metadata) : resolved;
}

/** An ISO text in UTC as `Date#toISOString()` and `JSON` write it, up to microseconds. */
const ZONED = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/;

/**
 * Whether a string of that form is a bound value anywhere in the statement — the cheap look before the schema is asked. It walks nodes
 * only, never a value's payload (a 16 MB `Uint8Array` is no node): the strings it looks at are `ValueNode.value` and the entries of a
 * `PrimitiveValueListNode`.
 */
function mentionsZoned(node: unknown): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(mentionsZoned);
  const { kind } = node as { kind?: unknown };
  if (typeof kind !== 'string') return false;
  if (kind === 'ValueNode') {
    const { value } = node as ValueNode;
    return typeof value === 'string' && ZONED.test(value);
  }
  if (kind === 'PrimitiveValueListNode') return (node as PrimitiveValueListNode).values.some((value) => typeof value === 'string' && ZONED.test(value));
  return Object.values(node).some(mentionsZoned);
}

/** MySQL takes `2026-10-01 12:00:00.000`, not the `T` and the `Z`. */
const mysqlTime = (text: string): string => `${text.slice(0, 10)} ${text.slice(11, -1)}`;

const COMPARISONS = new Set(['=', '!=', '<>', '<', '>', '<=', '>=', 'in', 'not in', 'between', 'between symmetric', 'not between', 'not between symmetric']);

/**
 * MySQL only: a text of the form `2026-10-01T12:00:00.000Z` that goes into a timestamp column of the migrations becomes the form MySQL
 * takes — as an inserted or updated value, and on the right of a comparison, `in` or `between` with such a column on the left. Any other
 * text, and any other place, is left as written (MySQL refuses it); see `docs/database.md#mysql`. A statement in which nothing was
 * rewritten comes back as the very node it was, so what remembers a node (`RelationsPlugin`) still knows it.
 */
function zoned(node: RootOperationNode, metadata: SchemaMetadata): RootOperationNode {
  if (!metadata.managed || !mentionsZoned(node)) return node;
  const transformer = new ZonedTimestamps(metadata);
  const transformed = transformer.transformNode(node);
  return transformer.rewrote ? transformed : node;
}

class ZonedTimestamps extends OperationNodeTransformer {
  readonly #metadata: SchemaMetadata;
  /** The tables the comparison being transformed can refer to — the innermost statement last. */
  readonly #frames: (readonly Source[])[] = [];
  /** Whether a text was turned into the form MySQL takes. */
  rewrote = false;

  constructor(metadata: SchemaMetadata) {
    super();
    this.#metadata = metadata;
  }

  #text(value: unknown): unknown {
    if (typeof value !== 'string' || !ZONED.test(value)) return value;
    this.rewrote = true;
    return mysqlTime(value);
  }

  #isTimestamp(table: string | undefined, column: string): boolean {
    return table !== undefined && this.#metadata.kinds.get(table)?.get(column) === 'timestamp';
  }

  /** Whether the column a comparison's left side names is a timestamp column of every table it may come from. */
  #leftIsTimestamp(left: OperationNode): boolean {
    const sources = this.#frames.at(-1) ?? [];
    let column: string;
    let ref: string | undefined;
    if (ColumnNode.is(left)) column = left.column.name;
    else if (ReferenceNode.is(left) && ColumnNode.is(left.column)) {
      column = left.column.column.name;
      ref = left.table?.table.identifier.name;
    } else return false;
    const candidates = sources.filter((source) => ref === undefined || source.ref === ref);
    const holding = candidates.filter((source) => source.table !== undefined && this.#metadata.kinds.get(source.table)?.has(column));
    return holding.length > 0 && holding.every((source) => this.#isTimestamp(source.table, column));
  }

  #value(node: OperationNode): OperationNode {
    if (ValueNode.is(node)) {
      const value = this.#text(node.value);
      return value === node.value ? node : node.immediate ? ValueNode.createImmediate(value) : ValueNode.create(value);
    }
    if (PrimitiveValueListNode.is(node)) return PrimitiveValueListNode.create(node.values.map((value) => this.#text(value)));
    if (ValueListNode.is(node)) return ValueListNode.create(node.values.map((value) => this.#value(value)));
    if (AndNode.is(node)) return AndNode.create(this.#value(node.left), this.#value(node.right));
    return node;
  }

  #updates(table: string | undefined, updates: ReadonlyArray<ColumnUpdateNode>): ColumnUpdateNode[] {
    return updates.map((update) => (ColumnNode.is(update.column) && this.#isTimestamp(table, update.column.column.name) ? ColumnUpdateNode.create(update.column, this.#value(update.value)) : update));
  }

  protected override transformBinaryOperation(node: BinaryOperationNode, queryId?: QueryId): BinaryOperationNode {
    const transformed = super.transformBinaryOperation(node, queryId);
    if (!OperatorNode.is(transformed.operator) || !COMPARISONS.has(transformed.operator.operator) || !this.#leftIsTimestamp(transformed.leftOperand)) return transformed;
    const right = this.#value(transformed.rightOperand);
    return right === transformed.rightOperand ? transformed : BinaryOperationNode.create(transformed.leftOperand, transformed.operator, right);
  }

  protected override transformSelectQuery(node: SelectQueryNode, queryId?: QueryId): SelectQueryNode {
    this.#frames.push(sourcesOf(node));
    try {
      return super.transformSelectQuery(node, queryId);
    } finally {
      this.#frames.pop();
    }
  }

  protected override transformDeleteQuery(node: DeleteQueryNode, queryId?: QueryId): DeleteQueryNode {
    this.#frames.push(sourceOf(node.from.froms[0]));
    try {
      return super.transformDeleteQuery(node, queryId);
    } finally {
      this.#frames.pop();
    }
  }

  protected override transformUpdateQuery(node: UpdateQueryNode, queryId?: QueryId): UpdateQueryNode {
    const table = tableOf(node.table);
    this.#frames.push(sourceOf(node.table));
    try {
      const transformed = super.transformUpdateQuery(node, queryId);
      return transformed.updates ? { ...transformed, updates: this.#updates(table, transformed.updates) } : transformed;
    } finally {
      this.#frames.pop();
    }
  }

  protected override transformInsertQuery(node: InsertQueryNode, queryId?: QueryId): InsertQueryNode {
    const transformed = super.transformInsertQuery(node, queryId);
    const table = tableOf(transformed.into);
    let result = transformed;
    if (transformed.onDuplicateKey) result = { ...result, onDuplicateKey: { ...transformed.onDuplicateKey, updates: this.#updates(table, transformed.onDuplicateKey.updates) } };
    const columns = transformed.columns?.map((column) => this.#isTimestamp(table, column.column.name));
    if (!columns?.some(Boolean) || !transformed.values || !ValuesNode.is(transformed.values)) return result;
    const rows = transformed.values.values.map((row) =>
      PrimitiveValueListNode.is(row)
        ? PrimitiveValueListNode.create(row.values.map((value, i) => (columns[i] ? this.#text(value) : value)))
        : ValueListNode.create(row.values.map((value, i) => (columns[i] ? this.#value(value) : value))),
    );
    return { ...result, values: ValuesNode.create(rows) };
  }
}

/**
 * A delete with the soft-delete placeholder, on a table with soft deletes: `update … set deleted_at = now where … and deleted_at
 * is null`. It keeps the table, `with`, `where` and `returning` only — a delete with anything else is refused, never cut down.
 */
function softly(node: DeleteQueryNode, metadata: SchemaMetadata, now: () => number): RootOperationNode {
  const table = tableOf(node.from.froms[0]);
  if (!node.where || !table || !metadata.softDeletes.has(table) || !hasPlaceholder(node.where, SOFT_DELETE)) return node;
  const extra = (['using', 'joins', 'orderBy', 'limit', 'top', 'output', 'explain', 'endModifiers'] as const).filter((part) => node[part] !== undefined);
  if (node.from.froms.length !== 1 || !TableNode.is(node.from.froms[0]!) || extra.length) {
    throw new Error(withCode('D12', `A soft delete of "${table}" runs as an update of the table by its WHERE; it cannot keep ${extra.length ? extra.join(', ') : 'an alias or a second table'}.`));
  }
  const update = UpdateQueryNode.create([TableNode.create(table)], node.with);
  return {
    ...update,
    updates: [ColumnUpdateNode.create(ColumnNode.create('deleted_at'), ValueNode.create(new Date(now())))],
    where: WhereNode.create(AndNode.create(node.where.where, notDeleted(table))),
    ...(node.returning ? { returning: node.returning } : {}),
  };
}

/** A select's tables, and whether it called `withTrashed()`. */
interface Frame {
  readonly sources: readonly Source[];
  readonly trashed: boolean;
}

class Resolver extends OperationNodeTransformer {
  readonly #metadata: SchemaMetadata;
  /** The selects around the node being transformed — the innermost last. */
  readonly #frames: Frame[] = [];
  #aliases = 0;

  constructor(metadata: SchemaMetadata) {
    super();
    this.#metadata = metadata;
  }

  protected override transformFunction(node: FunctionNode, queryId?: QueryId): FunctionNode {
    if (node.func === SOFT_DELETE_FILTER) {
      const table = String((node.arguments[0] as ValueNode).value);
      const filtered = this.#metadata.softDeletes.has(table) && !this.#frames.at(-1)?.trashed;
      return (filtered ? notDeleted(table) : NOTHING) as unknown as FunctionNode;
    }
    // A soft delete is done by `softly()` (or it is a hard one); `withTrashed()` was read by its select.
    if (node.func === SOFT_DELETE || node.func === WITH_TRASHED) return NOTHING as unknown as FunctionNode;
    if (node.func === RELATION) {
      // Top-down: the relation's subquery is built in the scope of the select it is in, then resolved as a select of its own.
      const { query, wrap } = relationQuery(node, this.#frames.at(-1)?.sources ?? [], this.#metadata, (table) => selfAlias(table, ++this.#aliases, this.#metadata.driver, this.#metadata.serverEncoding));
      return wrap(this.transformNode(query, queryId)) as unknown as FunctionNode;
    }
    return super.transformFunction(node, queryId);
  }

  protected override transformSelectQuery(node: SelectQueryNode, queryId?: QueryId): SelectQueryNode {
    refuseTaken(node, this.#metadata);
    this.#frames.push({ sources: sourcesOf(node), trashed: hasPlaceholder(node.where, WITH_TRASHED, true) });
    try {
      return withoutNothing(super.transformSelectQuery(isolated(node), queryId));
    } finally {
      this.#frames.pop();
    }
  }

  protected override transformDeleteQuery(node: DeleteQueryNode, queryId?: QueryId): DeleteQueryNode {
    return withoutNothing(super.transformDeleteQuery(isolated(node), queryId));
  }

  protected override transformUpdateQuery(node: UpdateQueryNode, queryId?: QueryId): UpdateQueryNode {
    const transformed = withoutNothing(super.transformUpdateQuery(isolated(node), queryId));
    const updates = transformed.updates ?? [];
    const touch = updates.find((update) => ColumnNode.is(update.column) && update.column.column.name === TOUCH_COLUMN);
    if (!touch) return transformed;
    const table = tableOf(transformed.table);
    const explicit = updates.some((update) => ColumnNode.is(update.column) && update.column.column.name === 'updated_at');
    const kept =
      table && this.#metadata.timestamps.has(table) && !explicit
        ? updates.map((update) => (update === touch ? ColumnUpdateNode.create(ColumnNode.create('updated_at'), update.value) : update))
        : updates.filter((update) => update !== touch);
    return { ...transformed, updates: kept };
  }
}

/**
 * A relation (`with()`, `withCount()`) may not take a name the select has already — its own selections, the columns of its
 * `selectAll()`: the row would hold two values under one name, and one of them would be lost.
 */
function refuseTaken(node: SelectQueryNode, metadata: SchemaMetadata): void {
  const selections = node.selections ?? [];
  const relations = selections.flatMap(({ selection }) =>
    AliasNode.is(selection) && IdentifierNode.is(selection.alias) && FunctionNode.is(selection.node) && selection.node.func === RELATION ? [{ name: selection.alias.name, marker: selection.node }] : [],
  );
  if (relations.length === 0) return;
  const sources = sourcesOf(node);
  const columnsOf = (source: Source | undefined) => [...((source?.table && metadata.kinds.get(source.table)?.keys()) || [])];
  const names: string[] = [];
  for (const { selection } of selections) {
    if (selection.kind === 'SelectAllNode') names.push(...sources.flatMap(columnsOf));
    else if (ReferenceNode.is(selection) && selection.column.kind === 'SelectAllNode') names.push(...columnsOf(sources.find((source) => source.ref === selection.table?.table.identifier.name)));
    else {
      const name = outputName(selection);
      if (name !== undefined) names.push(name);
    }
  }
  for (const { name, marker } of relations) {
    if (names.filter((other) => other === name).length > 1) {
      const label = labelOf(JSON.parse(String((marker.arguments[0] as ValueNode).value)) as RelationSpec);
      throw new Error(withCode('D12', `${label} adds "${name}", which the query selects already — give it another name with { as }.`));
    }
  }
}

/**
 * Whether the connection has to check a statement against the secret columns when the metadata is not fresh, because nothing was
 * compiled with the schema: a select, a write (it may copy a secret column, or read one in a `returning`, a `set()` or a select
 * inside it), a raw statement that holds any node besides its text and its values (a function name, a write, a reference are all
 * checked), and DDL with a select or a generated column's expression inside it (`create view … as select`).
 */
function checkedOnConnection(node: RootOperationNode): boolean {
  const kind = rootKind(node);
  if (kind === 'reads' || kind === 'writes') return true;
  return kind === 'raw' ? holdsNodes(node) : hasSelect(node) || hasGenerated(node);
}

/** The nodes a raw statement may hold that the check for secret columns has nothing to say about: its text, values and plain names. */
const PLAIN = new Set(['RawNode', 'ValueNode', 'PrimitiveValueListNode', 'IdentifierNode', 'SchemableIdentifierNode', 'TableNode', 'ColumnNode', 'ReferenceNode']);

/**
 * Whether a raw statement holds a node besides text, values and plain names (`sql.id()`, `sql.table()`, `sql.ref()`): a function
 * (its name is checked), a select, a write or any other node the guard reads. A kind not listed is one it may read.
 */
function holdsNodes(node: unknown): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(holdsNodes);
  const kind = (node as { kind?: string }).kind;
  // A value is sent as a parameter, never compiled: a large binary one is not walked.
  if (kind === 'ValueNode' || kind === 'PrimitiveValueListNode') return false;
  if (kind !== undefined && !PLAIN.has(kind)) return true;
  return Object.values(node).some((value) => value !== null && typeof value === 'object' && holdsNodes(value));
}

/** Whether DDL has a generated column's expression, which the guard reads (a column added with `generatedAlwaysAs()`). */
function hasGenerated(node: unknown): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(hasGenerated);
  const kind = (node as { kind?: unknown }).kind;
  if (kind === 'GeneratedNode' && (node as { expression?: unknown }).expression !== undefined) return true;
  if (kind === 'ValueNode' || kind === 'PrimitiveValueListNode') return false;
  return Object.values(node).some((value) => value !== null && typeof value === 'object' && hasGenerated(value));
}

function hasSelect(node: unknown): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(hasSelect);
  const kind = (node as { kind?: unknown }).kind;
  if (kind === 'SelectQueryNode') return true;
  // A value list holds expressions when an operator's right side is an array with one in it: it is walked.
  if (kind === 'ValueNode' || kind === 'PrimitiveValueListNode') return false;
  return Object.values(node).some((value) => value !== null && typeof value === 'object' && hasSelect(value));
}

function notDeleted(table: string): OperationNode {
  return BinaryOperationNode.create(ReferenceNode.create(ColumnNode.create('deleted_at'), TableNode.create(table)), OperatorNode.create('is'), ValueNode.createImmediate(null));
}

/** The query without the conditions a resolved placeholder left as {@link NOTHING} in its AND chain. */
function withoutNothing<N extends { readonly where?: WhereNode }>(node: N): N {
  if (!node.where) return node;
  const where = drop(node.where.where);
  if (where === node.where.where) return node;
  if (where === NOTHING) {
    const { where: _, ...rest } = node;
    return rest as N;
  }
  return { ...node, where: WhereNode.create(where) };
}

/**
 * The statement with the conditions next to its soft-delete filter in parentheses: `where(sql\`a or b\`)` after `query()` must stay
 * `deleted_at is null and (a or b)`, never `deleted_at is null and a or b`.
 */
function isolated<N extends { readonly where?: WhereNode }>(node: N): N {
  if (!node.where) return node;
  const operands: OperationNode[] = [];
  const flatten = (operand: OperationNode): void => {
    if (AndNode.is(operand)) {
      flatten(operand.left);
      flatten(operand.right);
    } else operands.push(operand);
  };
  flatten(node.where.where);
  const marks = operands.filter((operand) => FunctionNode.is(operand) && (operand.func === SOFT_DELETE_FILTER || operand.func === WITH_TRASHED || operand.func === SOFT_DELETE));
  const rest = operands.filter((operand) => !marks.includes(operand));
  if (marks.length === 0 || rest.length === 0) return node;
  const conditions = rest.reduce((left, right) => AndNode.create(left, right));
  return { ...node, where: WhereNode.create([...marks, ParensNode.create(conditions)].reduce((left, right) => AndNode.create(left, right))) };
}

function drop(node: OperationNode): OperationNode {
  if (ParensNode.is(node)) {
    const inner = drop(node.node);
    return inner === NOTHING ? NOTHING : inner === node.node ? node : ParensNode.create(inner);
  }
  if (!AndNode.is(node)) return node;
  const left = drop(node.left);
  const right = drop(node.right);
  if (left === NOTHING) return right;
  if (right === NOTHING) return left;
  return left === node.left && right === node.right ? node : AndNode.create(left, right);
}

/** Every table a statement writes, in the statement and in every statement inside it (a CTE's delete): `schema.table`, sorted. */
function writtenBy(root: RootOperationNode): string {
  const tables = new Set<string>();
  const targets = (node: unknown): void => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) return void node.forEach(targets);
    const { kind } = node as { kind?: string };
    if (kind === 'TableNode') {
      const { table } = node as TableNode;
      tables.add(`${table.schema ? fold(table.schema.name) : ''}.${fold(table.identifier.name)}`);
      return;
    }
    for (const value of Object.values(node)) targets(value);
  };
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) return void node.forEach(walk);
    const { kind } = node as { kind?: string };
    if (kind === 'ValueNode') return;
    if (kind === 'InsertQueryNode') targets((node as InsertQueryNode).into);
    else if (kind === 'UpdateQueryNode') targets((node as UpdateQueryNode).table);
    else if (kind === 'DeleteQueryNode') targets((node as DeleteQueryNode).from);
    else if (kind === 'MergeQueryNode') targets((node as MergeQueryNode).into);
    for (const value of Object.values(node)) walk(value);
  };
  walk(root);
  return [...tables].sort().join(', ');
}

/** The table of an update or delete as a comparison in it names it: by its alias when it has one. */
function sourceOf(node: OperationNode | undefined): Source[] {
  const table = tableOf(node);
  if (table === undefined) return [];
  return [{ table, ref: node && AliasNode.is(node) && IdentifierNode.is(node.alias) ? node.alias.name : table }];
}

function tableOf(node: OperationNode | undefined): string | undefined {
  if (node && TableNode.is(node)) return node.table.identifier.name;
  if (node && AliasNode.is(node) && TableNode.is(node.node)) return node.node.table.identifier.name;
  return undefined;
}
