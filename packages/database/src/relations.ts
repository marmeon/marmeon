import {
  AggregateFunctionNode,
  AliasNode,
  CastNode,
  DataTypeNode,
  expressionBuilder,
  SelectAllNode,
  UnaryOperationNode,
  type Expression,
  type SqlBool,
  ParensNode,
  WhereNode,
  type CompiledQuery,
  BinaryOperationNode,
  ColumnNode,
  FunctionNode,
  IdentifierNode,
  JoinNode,
  LimitNode,
  OperationNodeTransformer,
  type FromNode,
  type OrderByNode,
  OperatorNode,
  QueryNode,
  RawNode,
  ReferenceNode,
  SelectionNode,
  SelectQueryNode,
  TableNode,
  ValueNode,
  type KyselyPlugin,
  type OperationNode,
  type PluginTransformQueryArgs,
  type PluginTransformResultArgs,
  type QueryId,
  type QueryResult,
  type ReturningNode,
  type RootOperationNode,
  type JoinType,
  type SelectQueryBuilder,
  type SetOperationNode,
  type UnknownRow,
} from 'kysely';
import { jsonArrayFrom as pgArray, jsonObjectFrom as pgObject } from 'kysely/helpers/postgres';
import { jsonArrayFrom as sqliteArray, jsonObjectFrom as sqliteObject } from 'kysely/helpers/sqlite';
import type { Relation } from './introspection.ts';
import type { ColumnKind as Kind, SchemaMetadata } from './metadata.ts';
import { hasPlaceholder, MANY, ONE, RELATION, RELATION_TARGET, SECRET, sourceOf, sourcesOf, WITH_TRASHED, type Source } from './placeholders.ts';
import { asked, fold, guardSecrets, outputName, type Spelled } from './secret-guard.ts';
import type { Driver } from './schema/blueprint.ts';
import { pgNamePrefix, pgSelfAlias, samePgName } from './pg-names.ts';
import { isoTimestamp } from './iso-timestamp.ts';
import { mysqlPending } from './mysql-pending.ts';
import { unknownDriver } from './supported-driver.ts';

/**
 * Whether each join type lets its table refer to the tables before it. `satisfies` makes a join type Kysely adds a compile error
 * here, and {@link isLateral} refuses one that still gets through at runtime.
 */
const LATERAL = {
  InnerJoin: false,
  LeftJoin: false,
  RightJoin: false,
  FullJoin: false,
  CrossJoin: false,
  Using: false,
  LateralInnerJoin: true,
  LateralLeftJoin: true,
  LateralCrossJoin: true,
  OuterApply: true,
  CrossApply: true,
} as const satisfies Record<JoinType, boolean>;

/** Whether a join of this type may refer to the tables before it; throws for a join type this file does not know. */
function isLateral(joinType: string): boolean {
  // `hasOwn`: a type named like an Object method (`constructor`) is no entry.
  if (!Object.hasOwn(LATERAL, joinType)) throw new Error(`A relation callback joins with the type ${JSON.stringify(joinType)}, which Marmeon does not know, so it cannot tell which tables the joined one sees — the query was not sent. Report it as a bug.`);
  return LATERAL[joinType as JoinType];
}

/**
 * What a `with()` or `withRelation()` placeholder holds, besides the callback's query. `use` says what a relation of the chain
 * becomes: its rows (none), their number (`withCount()`), or a condition on whether there are any (`whereHas()`, `whereDoesntHave()`).
 */
export type RelationSpec =
  | { readonly kind: 'with'; readonly name: string; readonly use?: 'count' | 'exists' | 'missing' }
  | { readonly kind: 'relation'; readonly name: string; readonly table: string; readonly foreignKey: string; readonly localKey: string; readonly one: boolean };

const METHODS = { count: 'withCount', exists: 'whereHas', missing: 'whereDoesntHave' } as const;

/** The method a relation placeholder came from, with its name: `withCount('comments')`. */
export function labelOf(spec: RelationSpec): string {
  return spec.kind === 'relation' ? `withRelation('${spec.name}')` : `${spec.use ? METHODS[spec.use] : 'with'}('${spec.name}')`;
}

type Callback = (query: SelectQueryBuilder<any, any, any>) => unknown;

/**
 * The selection `with()`, `withCount()` and `withRelation()` add: a placeholder holding what to load and the callback's query, which starts
 * from a stand-in table — the relation's table is only known once the placeholder is resolved.
 */
export function relationSelection(spec: RelationSpec, alias: string, callback: Callback | undefined): { toOperationNode(): OperationNode } {
  const marker = placeholder(spec, callback);
  return { toOperationNode: () => AliasNode.create(marker, IdentifierNode.create(alias)) };
}

/** The condition `whereHas()` and `whereDoesntHave()` add: a placeholder like {@link relationSelection}'s, which becomes `exists (…)`. */
export function relationCondition(spec: RelationSpec, callback: Callback | undefined): Expression<SqlBool> {
  const marker = placeholder(spec, callback);
  // `expressionType` makes it an expression to Kysely's `where()`.
  return { expressionType: undefined, toOperationNode: () => marker } as unknown as Expression<SqlBool>;
}

function placeholder(spec: RelationSpec, callback: Callback | undefined): FunctionNode {
  let query: OperationNode = SelectQueryNode.createFrom([TableNode.create(RELATION_TARGET)]);
  if (callback) {
    const built = callback(expressionBuilder<any, any>().selectFrom(RELATION_TARGET));
    const node = (built as { toOperationNode?: () => OperationNode } | undefined)?.toOperationNode?.();
    const own = node && SelectQueryNode.is(node) && node.from?.froms.some((from) => isTarget(from));
    if (!own) throw new TypeError(`The callback of ${labelOf(spec)} returns something else than the query it was given — return the query: (q) => q.select(…).`);
    query = node!;
  }
  return FunctionNode.create(RELATION, [ValueNode.createImmediate(JSON.stringify(spec)), query]);
}

/**
 * Turns a relation placeholder into the relation's subquery — still a select with placeholders of its own (the nested relations,
 * `withTrashed()`), which the resolver resolves next, in its own scope, and then wraps: as the relation's JSON, its count or
 * `exists`. `sources` are the tables of the select the placeholder is in; the relation is looked up on the one that has it.
 * Table and column names come from the metadata, never from the query.
 */
export function relationQuery(
  marker: FunctionNode,
  sources: readonly Source[],
  metadata: SchemaMetadata,
  alias: (table: string) => string,
): { readonly query: SelectQueryNode; wrap(query: OperationNode): OperationNode } {
  const spec = JSON.parse(String((marker.arguments[0] as ValueNode).value)) as RelationSpec;
  const label = labelOf(spec);
  const use = spec.kind === 'with' ? spec.use : undefined;
  const { outer, relation } = spec.kind === 'with' ? lookUp(spec.name, sources, metadata, label) : defined(spec, sources, metadata, label);
  const one = relation.kind === 'belongsTo' || relation.kind === 'hasOne' || (spec.kind === 'relation' && spec.one);
  if (use === 'count' && one) {
    throw new Error(`${label} counts the rows of a list — ${spec.name} is a ${relation.kind} of ${outer.table}, one row or none: ask whereHas('${spec.name}') instead.`);
  }
  const target = relation.table;
  // A relation to the outer row's own table (a parent category) needs a name of its own: the outer name would be the inner table. Names that differ only by case are one name on SQLite and MySQL.
  const ref = target.toLowerCase() === outer.ref.toLowerCase() || sameName(target, outer.ref, metadata.driver, metadata.serverEncoding) ? alias(target) : target;
  if (ref !== target && sameName(ref, outer.ref, metadata.driver, metadata.serverEncoding)) {
    throw new TypeError(`${label} cannot name the related side of ${target} apart from the table it is loaded for (${outer.ref}) — the names are too alike for ${metadata.driver}. Give the outer table a shorter alias.`);
  }
  let query = marker.arguments[1] as SelectQueryNode;
  if (use !== undefined) refuseShaping(query, use, label);
  else refuseSetOperations(query, label);
  query = { ...query, from: { ...query.from!, froms: query.from!.froms.map((from) => (isTarget(from) ? (ref === target ? TableNode.create(target) : AliasNode.create(TableNode.create(target), IdentifierNode.create(ref))) : from)) } };
  if (ref !== target) query = new Rename(target, ref).transformNode(query) as SelectQueryNode;
  refuseShadowing(query, outer, relation, label, metadata.driver, metadata.serverEncoding);
  refuseOuterColumns(query, label, metadata, use === undefined);

  if (use === undefined) query = { ...query, selections: selectionsOf(query, target, ref, metadata, label) };
  else {
    // What is counted or asked for is rows, not columns: the callback's selections and order (Postgres refuses an order next to count) go.
    const { orderBy: _, ...rest } = query;
    // Kysely's types want an alias on an expression; SQL does not.
    query = { ...rest, selections: [SelectionNode.create((use === 'count' ? COUNT : ONE_VALUE) as never)] };
  }
  // The callback's own conditions in parentheses: an `or` in raw SQL must not swallow the correlation or the soft-delete filter.
  if (query.where) query = { ...query, where: WhereNode.create(ParensNode.create(query.where.where)) };
  const at = (table: string, column: string) => ReferenceNode.create(ColumnNode.create(column), TableNode.create(table));
  if (relation.kind === 'belongsToMany') {
    const pivot = relation.pivot!;
    // The pivot is joined here, not by the callback: a column the callback names without its table is the related table's.
    query = new Qualify(ref, new Set(metadata.kinds.get(target)?.keys())).transformNode(query) as SelectQueryNode;
    const join = JoinNode.createWithOn('InnerJoin', TableNode.create(pivot), BinaryOperationNode.create(at(pivot, relation.relatedKey!), OperatorNode.create('='), at(ref, relation.targetKey)));
    query = { ...query, joins: [join, ...(query.joins ?? [])] };
    query = QueryNode.cloneWithWhere(query, BinaryOperationNode.create(at(pivot, relation.foreignKey), OperatorNode.create('='), at(outer.ref, relation.localKey)));
  } else {
    query = QueryNode.cloneWithWhere(query, BinaryOperationNode.create(at(ref, relation.targetKey), OperatorNode.create('='), at(outer.ref, relation.localKey)));
  }
  // Soft-deleted rows never come through a relation — unless its callback asked for them.
  if (!hasPlaceholder(query.where, WITH_TRASHED, true)) {
    for (const [table, name] of [[target, ref], ...(relation.pivot ? [[relation.pivot, relation.pivot]] : [])] as [string, string][]) {
      if (metadata.softDeletes.has(table)) query = QueryNode.cloneWithWhere(query, BinaryOperationNode.create(at(name, 'deleted_at'), OperatorNode.create('is'), ValueNode.createImmediate(null)));
    }
  }
  if (use === 'count') return { query, wrap: (counted) => ParensNode.create(counted) };
  if (use !== undefined) return { query, wrap: (asked) => UnaryOperationNode.create(OperatorNode.create(use === 'exists' ? 'exists' : 'not exists'), asked) };
  // One row: the first the callback's order gives (Postgres' JSON object refuses a subquery of several rows).
  if (one && !query.limit) query = SelectQueryNode.cloneWithLimit(query, LimitNode.create(ValueNode.createImmediate(1)));
  return { query, wrap: (loaded) => FunctionNode.create(one ? ONE : MANY, [loaded, ValueNode.createImmediate(label)]) };
}

/**
 * The correlation names the outer source (`users.id`), and SQL resolves a name in the innermost scope that has it: a FROM item or join
 * of the relation's own select with the outer source's name would take the correlation over. Sources deeper down (a derived table's
 * own tables, a subquery) are other scopes and do not.
 *
 * A name Kysely can read (a table, or an alias that is an identifier) is compared the way the database does: exactly on Postgres, which
 * quotes it, and without regard to case on SQLite and MySQL (where `lower_case_table_names` decides; a server that tells case apart is
 * refused more than it needs). A name that is raw SQL is not parsed. The text of a raw table or derived table is read, the body of a builder's subquery is not: whole
 * words of the raw text, folded, are compared with the outer name, and the escaped identifiers Postgres knows (`U&"…"`) are refused
 * outright, since the name they spell cannot be told from the text.
 */
function refuseShadowing(query: SelectQueryNode, outer: Source, relation: Relation, label: string, driver: Driver, encoding: string | undefined): void {
  const same = (name: string) => sameName(name, outer.ref, driver, encoding);
  if (relation.pivot && same(relation.pivot)) {
    throw new TypeError(`${label} joins its pivot table "${relation.pivot}" to the table it is loaded for (${outer.ref}) — the correlation would bind to the pivot. Load it from a table that is not its own pivot.`);
  }
  // Postgres keeps 63 bytes of a name, raw ones too: a longer word that starts with them is that name. Cut first, then folded: folding
  // can change the length in bytes (the Kelvin sign is three bytes, `k` one).
  const folded = driver === 'pgsql' ? pgNamePrefix(outer.ref, encoding) : outer.ref.toLowerCase();
  const plain = !/[^\p{L}\p{N}_$]/u.test(folded);
  const spells = (word: string) => (driver === 'pgsql' ? samePgName(word, outer.ref, encoding, true) : word.toLowerCase() === folded);
  for (const item of [...(query.from?.froms ?? []), ...(query.joins ?? []).map((join) => join.table)]) {
    const source = sourceOf(item);
    if (source && same(source.ref)) {
      throw new TypeError(
        `${label} joins "${source.ref}", the name of the table it is loaded for (${outer.ref}) — its correlation would bind to the join, not to the outer row. Give the joined source another alias.`,
      );
    }
    // What is raw SQL: the alias when it is not an identifier, and the aliased text unless it is a table or a builder's subquery (raw
    // SQL may bring a table of its own into this FROM, `users cross join …`). An unaliased subquery has no name outside of itself.
    const aliased = AliasNode.is(item);
    const body = aliased ? item.node : item;
    // An aliased function (`json_each(…) as t`) has a name of its own to the database: only raw SQL in its arguments can say more.
    const raw = [
      ...(aliased && !source ? [textOf(item.alias)] : []),
      ...(TableNode.is(body) || SelectQueryNode.is(body) ? [] : aliased && !RawNode.is(body) ? rawIn(body) : [textOf(body)]),
    ];
    const text = raw.join(' ');
    if (raw.length > 0 && (text.toLowerCase().includes('u&"') || (plain ? text.split(/[^\p{L}\p{N}_$]+/u).some(spells) : text.toLowerCase().includes(folded)))) {
      throw new TypeError(
        `${label} joins raw SQL that may name the table it is loaded for (${outer.ref}) — its correlation could bind to the join, not to the outer row. Give the joined source another alias, and use a query builder subquery instead of raw SQL for a derived table.`,
      );
    }
  }
}

/**
 * The name of the related side of a table's relation to itself: `<table>__<n>`. The database must keep the number: Postgres cuts a name
 * at 63 bytes of its encoding, so the table part is shortened to make room for it (see `pgSelfAlias`).
 */
export function selfAlias(table: string, count: number, driver: Driver, encoding?: string): string {
  const suffix = `__${count}`;
  return driver === 'pgsql' ? pgSelfAlias(table, suffix, encoding) : table + suffix;
}

/** Whether two table names are one name for the driver: Postgres compares the names it keeps, in its encoding; SQLite folds ASCII letters only, MySQL may fold every letter. */
function sameName(a: string, b: string, driver: Driver, encoding: string | undefined): boolean {
  if (driver === 'pgsql') return samePgName(a, b, encoding);
  return driver === 'sqlite' ? fold(a) === fold(b) : a.toLowerCase() === b.toLowerCase();
}

/** The text of each raw SQL node inside a node (not of its other parts), for {@link refuseShadowing}. */
function rawIn(node: unknown): string[] {
  if (node === null || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(rawIn);
  if ((node as { kind?: string }).kind === 'RawNode') return [textOf(node)];
  return Object.values(node).flatMap(rawIn);
}

/** The names a raw node says, joined: its SQL, its identifiers, the values written into the SQL, function names. Bound parameters are data and cannot be names. */
function textOf(node: unknown): string {
  if (typeof node === 'string') return node;
  if (node === null || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  const { kind } = node as { kind?: string };
  if (kind === 'PrimitiveValueListNode') return '';
  if (kind === 'ValueNode') return (node as { immediate?: boolean }).immediate ? String((node as { value: unknown }).value) : '';
  if (kind === 'IdentifierNode') return String((node as { name: unknown }).name);
  // Raw SQL as the compiler writes it: the fragments and the parameters in turn, nothing between them (`u${raw('ser')}s` is `users`).
  if (kind === 'RawNode') {
    const { sqlFragments, parameters } = node as { sqlFragments: readonly string[]; parameters: readonly unknown[] };
    return sqlFragments.map((fragment, index) => fragment + (index < parameters.length ? textOf(parameters[index]) : '')).join('');
  }
  const parts: string[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === 'kind') continue;
    if (typeof value === 'string') parts.push(value);
    else if (value !== null && typeof value === 'object') parts.push(textOf(value));
  }
  return parts.join(' ');
}

/**
 * An unqualified column in a relation's callback is the related table's. SQL would resolve one the related tables lack against the
 * outer query (correlation), silently — so a column name from outside the callback (a dynamic name, an untyped call) could filter
 * by the outer table. Naming the table (`members.email`) stays allowed. The check reaches subqueries inside the callback too (their
 * own tables, then the callback's). A select with a table the metadata does not know (a common table expression) or a subquery
 * without named columns (`selectAll()`) has unknown columns: its unqualified columns are left to the database, and raw SQL is not read.
 * An order may name a selection's alias (`orderBy` of a `with()`, where the order stays); no other clause may.
 */
function refuseOuterColumns(query: SelectQueryNode, label: string, metadata: SchemaMetadata, ordered: boolean): void {
  new Unknown(metadata, label, ordered).transformNode(query);
}

/**
 * What a select's unqualified column may be: the columns and whole rows of its tables and of its subqueries in FROM or a join
 * (`undefined` if not all are known), and the aliases an order may use. `hidden` is set while a FROM or join item or a later part of
 * a union is walked: a derived table sees neither its siblings (`all`) — nor, lateral, the derived columns of the items before it,
 * and only the tables before its position (`before`: the number of items in front of it).
 */
interface Scope {
  readonly tables: string[];
  readonly own: ReadonlySet<string> | undefined;
  readonly derived: ReadonlySet<string> | undefined;
  readonly aliases: ReadonlySet<string>;
  /** The columns and names of each FROM item and joined table, in order: `null` for an item that is no table (a subquery or any other expression), `undefined` for a table with unknown columns. */
  readonly items: readonly (ReadonlySet<string> | null | undefined)[];
  /** The joins of the select, to find the position of one. */
  readonly joins: readonly JoinNode[];
  readonly froms: number;
  ordering: boolean;
  hidden?: 'all' | { readonly before: number };
}

/** The columns a scope's tables offer: all of them, or only those of the first `before` items. `undefined` when one is not known. */
function ownOf(scope: Scope): ReadonlySet<string> | undefined {
  if (scope.hidden === undefined || scope.hidden === 'all') return scope.own;
  const own = new Set<string>();
  for (const item of scope.items.slice(0, scope.hidden.before)) {
    if (item === null) continue;
    if (item === undefined) return undefined;
    for (const name of item) own.add(name);
  }
  return own;
}

/** Refuses each column a select of the node names without a table that its tables, and the selects around it, lack — not in nested relations. */
class Unknown extends OperationNodeTransformer {
  readonly #metadata: SchemaMetadata;
  readonly #label: string;
  readonly #ordered: boolean;
  readonly #scopes: Scope[] = [];

  constructor(metadata: SchemaMetadata, label: string, ordered: boolean) {
    super();
    this.#metadata = metadata;
    this.#label = label;
    this.#ordered = ordered;
  }

  #scopeOf(node: SelectQueryNode): Scope {
    const sources = sourcesOf(node);
    const froms = node.from?.froms ?? [];
    const joins = node.joins ?? [];
    const items = [...froms, ...joins.map((join) => join.table)].map((item) => {
      const source = sourceOf(item);
      if (source?.table === undefined) return null;
      const columns = this.#metadata.kinds.get(source.table)?.keys();
      return columns ? new Set([...columns, source.ref]) : undefined;
    });
    let own: Set<string> | undefined = new Set();
    let derived: Set<string> | undefined = new Set();
    for (const item of items) {
      if (item === null) continue;
      if (item === undefined || !own) own = undefined;
      else for (const name of item) own.add(name);
    }
    for (const source of sources) {
      if (source.table !== undefined) continue;
      const columns = outputsOf(source.query);
      if (!columns || !derived) derived = undefined;
      else for (const column of columns) derived.add(column);
      derived?.add(source.ref);
    }
    const aliases = new Set<string>();
    if (this.#scopes.length > 0 || this.#ordered) {
      for (const { selection } of node.selections ?? []) if (AliasNode.is(selection) && IdentifierNode.is(selection.alias)) aliases.add(selection.alias.name);
    }
    return { tables: sources.map((source) => source.table ?? source.ref), own, derived, aliases, items, joins, froms: froms.length, ordering: false };
  }

  #hiding<T>(hidden: NonNullable<Scope['hidden']>, walk: () => T): T {
    const scope = this.#scopes.at(-1)!;
    scope.hidden = hidden;
    try {
      return walk();
    } finally {
      delete scope.hidden;
    }
  }

  protected override transformSelectQuery(node: SelectQueryNode, queryId?: QueryId): SelectQueryNode {
    this.#scopes.push(this.#scopeOf(node));
    try {
      return super.transformSelectQuery(node, queryId);
    } finally {
      this.#scopes.pop();
    }
  }

  protected override transformSetOperation(node: SetOperationNode, queryId?: QueryId): SetOperationNode {
    // A later part of a union sees none of the first part's tables.
    return this.#hiding('all', () => super.transformSetOperation(node, queryId));
  }

  protected override transformFrom(node: FromNode, queryId?: QueryId): FromNode {
    return this.#hiding('all', () => super.transformFrom(node, queryId));
  }

  protected override transformJoin(node: JoinNode, queryId?: QueryId): JoinNode {
    // Only the joined item is cut off from its siblings; the ON condition sees them all.
    const scope = this.#scopes.at(-1)!;
    // A lateral item sees only the items in front of it: a join written after it is not visible to it, so its columns resolve in the outer query.
    const at = scope.joins.indexOf(node);
    const position = at < 0 ? 0 : scope.froms + at;
    const table = this.#hiding(isLateral(node.joinType) ? { before: position } : 'all', () => this.transformNode(node.table, queryId));
    return { ...node, table, ...(node.on ? { on: this.transformNode(node.on, queryId) } : {}) };
  }

  protected override transformOrderBy(node: OrderByNode, queryId?: QueryId): OrderByNode {
    const scope = this.#scopes.at(-1)!;
    scope.ordering = true;
    try {
      return super.transformOrderBy(node, queryId);
    } finally {
      scope.ordering = false;
    }
  }

  protected override transformFunction(node: FunctionNode, queryId?: QueryId): FunctionNode {
    return node.func === RELATION ? node : super.transformFunction(node, queryId);
  }

  protected override transformReference(node: ReferenceNode, queryId?: QueryId): ReferenceNode {
    if (node.table || !ColumnNode.is(node.column)) return super.transformReference(node, queryId);
    const name = node.column.column.name;
    const inner = this.#scopes.at(-1)!;
    // A column the select may not see is no column; one of a source with unknown columns may be the name.
    const visible = this.#scopes.filter((scope) => scope.hidden !== 'all');
    const may = visible.some((scope) => ownOf(scope) === undefined || (scope.hidden === undefined && scope.derived === undefined));
    const found =
      visible.some((scope) => ownOf(scope)?.has(name) || (scope.hidden === undefined && scope.derived?.has(name))) || (inner.ordering && inner.aliases.has(name));
    if (!found && !may) {
      const tables = [...visible].reverse().flatMap((scope) => scope.tables);
      throw new Error(
        `${this.#label}: "${name}" is not a column of ${tables.join(' or ')} — an unqualified column in the callback is the related table's. ` +
          `To compare a column of the outer query, name its table: "<table>.${name}".`,
      );
    }
    return super.transformReference(node, queryId);
  }
}

/** The names a subquery's rows have — `undefined` if it is not a select, or selects a column without a name (`selectAll()`, a bare expression). */
function outputsOf(node: OperationNode | undefined): string[] | undefined {
  if (!node || !SelectQueryNode.is(node)) return undefined;
  const names = (node.selections ?? []).map(({ selection }) => outputName(selection));
  return names.every((name) => name !== undefined) ? (names as string[]) : undefined;
}

/**
 * The rows of a union's other select are not the relation's: the link and the soft-delete filter go on the first select only, so they
 * would reach every row, also from inside the operand of an `intersect` or an `except`. An `intersect` or `except` alone only takes rows away from
 * the linked select, and is allowed.
 */
function refuseSetOperations(query: SelectQueryNode, label: string): void {
  const parts = unionsOf(query).map((operation) => `${operation}()`);
  if (parts.length > 0) {
    throw new Error(`${label} loads the related rows its callback's conditions match — ${parts.join(' and ')} in the callback would add rows of other owners: leave ${parts.length > 1 ? 'them' : 'it'} out and filter with where().`);
  }
}

/** The unions of a select's chain of set operations, also inside the operand of an intersect or an except: they are written flat, `a intersect b union c`; a raw operand is read for the word. */
function unionsOf(query: SelectQueryNode): string[] {
  return (query.setOperations ?? []).flatMap((operation) => [
    ...(operation.operator === 'union' ? [`union${operation.all ? 'All' : ''}`] : []),
    // A raw operand is not parsed: the word `union` anywhere in its text is taken for one.
    ...(SelectQueryNode.is(operation.expression) ? unionsOf(operation.expression) : /\bunion\b/i.test(textOf(operation.expression)) ? ['union'] : []),
  ]);
}

/**
 * A count counts the rows a callback's conditions match, and an exists asks whether there is one: what would change that — groups,
 * limits — is refused, never dropped (a count of groups differs by database: one group on SQLite, an error on Postgres).
 */
function refuseShaping(query: SelectQueryNode, use: 'count' | 'exists' | 'missing', label: string): void {
  const what = use === 'count' ? ['counts the related rows', 'what it counts'] : ['asks whether there is a related row', 'the answer'];
  const parts = [
    ...(use === 'count' ? (['groupBy', 'having', 'limit', 'offset'] as const) : (['limit', 'offset'] as const)).filter((part) => query[part] !== undefined),
    // A union's other rows are not the relation's: they would be counted, or answer the exists, too.
    ...(query.setOperations ?? []).map((operation) => `${operation.operator}${operation.all ? 'All' : ''}`),
  ].map((part) => `${part}()`);
  if (parts.length > 0) {
    throw new Error(
      `${label} ${what[0]} its callback's conditions match — ${parts.join(' and ')} in the callback would change ${what[1]}: ` +
        `leave ${parts.length > 1 ? 'them' : 'it'} out and filter with where().`,
    );
  }
  // Without a group, having() makes all rows one: SQLite refuses it in an exists, Postgres answers it.
  if (use !== 'count' && query.having !== undefined && query.groupBy === undefined) {
    throw new Error(
      `${label} ${what[0]} its callback's conditions match — having() without groupBy() makes every related row one group, which databases answer ` +
        'differently: add groupBy(), or filter with where().',
    );
  }
}

/**
 * `count(*)` as a `bigint`, so a count past 2^31 does not overflow on Postgres. The Postgres driver returns `bigint` as a number
 * (exact, and throwing past 2^53); SQLite counts in 64 bits anyway.
 */
const COUNT = CastNode.create(AggregateFunctionNode.create('count', [SelectAllNode.create()]), DataTypeNode.create('bigint'));
const ONE_VALUE = ValueNode.createImmediate(1);

function lookUp(name: string, sources: readonly Source[], metadata: SchemaMetadata, label: string): { outer: Source; relation: Relation } {
  const found = sources.flatMap((source) => {
    const relation = source.table === undefined ? undefined : metadata.relations.get(source.table)?.get(name);
    return relation ? [{ outer: source, relation }] : [];
  });
  if (found.length === 1) return found[0]!;
  const tables = sources.flatMap((source) => (source.table ? [source.table] : []));
  if (found.length > 1) {
    throw new Error(`${label}: ${found.map(({ outer }) => outer.ref).join(' and ')} both have a relation "${name}" — load it in a query on one of them.`);
  }
  const known = [...new Set(tables.flatMap((table) => [...(metadata.relations.get(table)?.keys() ?? [])]))];
  throw new Error(`${label}: ${tables.join(', ') || 'the query'} has no relation "${name}"${known.length ? ` — it has ${known.join(', ')}` : ''}.`);
}

function defined(spec: Extract<RelationSpec, { kind: 'relation' }>, sources: readonly Source[], metadata: SchemaMetadata, label: string): { outer: Source; relation: Relation } {
  const columns = metadata.kinds.get(spec.table);
  if (!columns) throw new Error(`${label}: there is no table "${spec.table}".`);
  if (!columns.has(spec.foreignKey)) throw new Error(`${label}: "${spec.table}" has no column "${spec.foreignKey}".`);
  // The local key is a column of the query's tables: the first (in FROM and join order) that has it.
  const outer = sources.find((source) => source.table !== undefined && metadata.kinds.get(source.table)?.has(spec.localKey));
  if (!outer) {
    const tables = sources.flatMap((source) => (source.table ? [source.table] : []));
    throw new Error(`${label}: ${tables.join(', ') || 'the query'} has no column "${spec.localKey}".`);
  }
  return { outer, relation: { kind: spec.one ? 'hasOne' : 'hasMany', table: spec.table, foreignKey: spec.foreignKey, localKey: spec.localKey, targetKey: spec.foreignKey } };
}

function isTarget(node: OperationNode): boolean {
  return TableNode.is(node) && node.table.identifier.name === RELATION_TARGET;
}

/**
 * The relation's selections: the callback's, with `selectAll()` spelled out as the columns a relation may load — and, when the
 * callback selects no column of the table itself, those columns first (the same rule as the result type).
 */
function selectionsOf(query: SelectQueryNode, target: string, ref: string, metadata: SchemaMetadata, label: string): SelectionNode[] {
  const own = metadata.kinds.get(target);
  const loadable = (source: Source) => (metadata.columns.get(source.table!) ?? []).map((column) => SelectionNode.create(ReferenceNode.create(ColumnNode.create(column), TableNode.create(source.ref))));
  const sources = sourcesOf(query);
  const spelled = (source: Source | undefined, name: string) => {
    if (!source?.table) throw new Error(`${label}: name the columns of "${name}" — a relation does not load all columns of a subquery.`);
    return loadable(source);
  };
  const selections = (query.selections ?? []).flatMap((node) => {
    const { selection } = node;
    if (selection.kind === 'SelectAllNode') return sources.flatMap((source) => spelled(source, source.ref));
    if (ReferenceNode.is(selection) && selection.column.kind === 'SelectAllNode') {
      const name = selection.table!.table.identifier.name;
      return spelled(sources.find((source) => source.ref === name), name);
    }
    return [node];
  });
  const explicit = selections.some(({ selection }) => own?.has(outputName(selection) ?? '') === true);
  return explicit ? selections : [...loadable({ table: target, ref }), ...selections];
}

/** Refers to `from` as `to` — the relation's table under its alias — but not in a nested relation, nor where `from` is a table again. */
class Rename extends OperationNodeTransformer {
  readonly #from: string;
  readonly #to: string;
  #depth = 0;

  constructor(from: string, to: string) {
    super();
    this.#from = from;
    this.#to = to;
  }

  protected override transformSelectQuery(node: SelectQueryNode, queryId?: QueryId): SelectQueryNode {
    if (this.#depth > 0 && sourcesOf(node).some((source) => source.ref === this.#from)) return node;
    this.#depth++;
    try {
      return super.transformSelectQuery(node, queryId);
    } finally {
      this.#depth--;
    }
  }

  protected override transformFunction(node: FunctionNode, queryId?: QueryId): FunctionNode {
    return node.func === RELATION ? node : super.transformFunction(node, queryId);
  }

  protected override transformReference(node: ReferenceNode, queryId?: QueryId): ReferenceNode {
    if (node.table?.table.identifier.name !== this.#from) return super.transformReference(node, queryId);
    return ReferenceNode.create(node.column as ColumnNode, TableNode.create(this.#to));
  }
}

/** Refers to the relation's own columns that its select names without a table by `ref` — in that select, not in its subqueries. */
class Qualify extends OperationNodeTransformer {
  readonly #ref: string;
  readonly #columns: ReadonlySet<string>;
  #depth = 0;

  constructor(ref: string, columns: ReadonlySet<string>) {
    super();
    this.#ref = ref;
    this.#columns = columns;
  }

  protected override transformSelectQuery(node: SelectQueryNode, queryId?: QueryId): SelectQueryNode {
    if (this.#depth > 0) return node;
    this.#depth++;
    try {
      return super.transformSelectQuery(node, queryId);
    } finally {
      this.#depth--;
    }
  }

  protected override transformFunction(node: FunctionNode, queryId?: QueryId): FunctionNode {
    return node.func === RELATION ? node : super.transformFunction(node, queryId);
  }

  protected override transformReference(node: ReferenceNode, queryId?: QueryId): ReferenceNode {
    if (node.table || !ColumnNode.is(node.column) || !this.#columns.has(node.column.column.name)) return super.transformReference(node, queryId);
    return ReferenceNode.create(node.column, TableNode.create(this.#ref));
  }
}

// --- The plugin ----------------------------------------------------------------------------

const RELATIONS = [MANY, ONE];

/** Where each key of a relation's JSON comes from — to give nested values the types `Tables` promises. */
interface Shape {
  readonly columns: Map<string, { table: string; column: string }>;
  readonly relations: Map<string, Shape>;
}

/**
 * Spells out select-all without secret columns and refuses a select list that names one ({@link guardSecrets}), and turns the relations' subqueries into the dialect's
 * JSON aggregation. Since nested JSON escapes the connection's own normalization, the connection converts nested values to what
 * the table types promise ({@link convert}): booleans (SQLite: 0/1), JSON (SQLite: text), decimals (both: numbers → `'12.50'`),
 * timestamps (Postgres: `+00:00` → `Z`).
 */
export class RelationsPlugin implements KyselyPlugin {
  readonly #driver: Driver;
  readonly #metadata: SchemaMetadata;
  /** By the query as compiled — one entry per compile, never shared by the builders derived from one another. */
  readonly #shapes = new WeakMap<RootOperationNode, Map<string, Shape>>();
  /** By query id, the last compile's: a plugin added after this one (`db.withPlugin()`) hands the connection another node. */
  readonly #lastShapes = new WeakMap<QueryId, Map<string, Shape>>();
  /** What {@link transform} returned: checked and rewritten already (`secret()` unwrapped) — never again. */
  readonly #done = new WeakSet<RootOperationNode>();
  /** By query id, the node this plugin handed on while compiling, checked or not (the metadata was not fresh): the last Marmeon's own plugins produced. */
  readonly #passed = new WeakMap<QueryId, RootOperationNode>();

  constructor(driver: Driver, metadata: SchemaMetadata) {
    this.#driver = driver;
    this.#metadata = metadata;
  }

  transformQuery({ node, queryId }: PluginTransformQueryArgs): RootOperationNode {
    // Not fresh: the schema resolver left the query for the connection, which transforms it after loading ({@link transform}).
    const result = this.#metadata.fresh ? this.transform(node, queryId) : node;
    // Frozen all the way down: Kysely leaves some arrays open, and a plugin changing the node in place would keep its identity.
    freezeDeep(result);
    this.#passed.set(queryId, result);
    return result;
  }

  /**
   * Whether `node` is what Marmeon's plugins produced for a query. A plugin added to a single builder (`.withPlugin()`) or to the
   * connection (`db.withPlugin()`) runs after them and may hand on anything of the same kind: such a node was not checked.
   * @internal
   */
  passed(node: RootOperationNode, queryId: QueryId): boolean {
    // SECURITY: by query — a node another query passed (unchecked, on cold metadata) replayed by a plugin is not this one's.
    return this.#passed.get(queryId) === node;
  }

  /** The query checked for secret columns, with its relations as JSON — while compiling, or on the connection after loading. */
  transform(node: RootOperationNode, queryId: QueryId): RootOperationNode {
    if (this.#done.has(node)) {
      // Run again (the same builder, after a sibling of its query id): the last compile of the id is this one's, not the sibling's.
      this.#lastShapes.set(queryId, this.#shapes.get(node) ?? new Map());
      return node;
    }
    const spelled = guardSecrets(node, this.#metadata);
    const relations = hasPlaceholder(node, RELATIONS);
    const transformed = relations || spelled.size > 0 || hasPlaceholder(node, SECRET) ? new RelationTransformer(this.#driver, spelled).transformNode(node, queryId) : node;
    this.#done.add(transformed);
    // Only the keys of the query's own rows (a nested relation's shape is reached through its parent's) — for every compile, an
    // empty map included: a builder derived from the same one shares the query id, never what this compile loads.
    const shapes = new Map<string, Shape>();
    if (relations && SelectQueryNode.is(node)) {
      for (const { selection } of node.selections ?? []) {
        if (AliasNode.is(selection) && IdentifierNode.is(selection.alias) && FunctionNode.is(selection.node) && RELATIONS.includes(selection.node.func)) {
          shapes.set(selection.alias.name, shapeOf(selection.node.arguments[0] as SelectQueryNode));
        }
      }
    }
    this.#shapes.set(transformed, shapes);
    this.#lastShapes.set(queryId, shapes);
    return transformed;
  }

  /**
   * {@link transform} for a node a plugin added after this one handed on: its relations were turned into JSON already, so the shapes
   * of the compile it came from stay the ones its rows are converted by.
   */
  recheck(node: RootOperationNode, queryId: QueryId): RootOperationNode {
    const shapes = this.#lastShapes.get(queryId);
    const transformed = this.transform(node, queryId);
    if (shapes?.size && !this.#shapes.get(transformed)?.size) {
      this.#shapes.set(transformed, shapes);
      this.#lastShapes.set(queryId, shapes);
    }
    return transformed;
  }

  async transformResult({ result }: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return result;
  }

  /** @internal — converts the nested values of `result`, the rows of `query` as it ran (called by the connection). */
  convert(query: CompiledQuery, result: QueryResult<unknown>): void {
    const shapes = this.#shapes.get(query.query) ?? this.#lastShapes.get(query.queryId);
    if (!shapes?.size || result.rows.length === 0) return;
    // Loaded by the driver on the connection this query ran on (a lookup here could deadlock inside a transaction).
    const kinds = this.#metadata.kinds;
    for (const row of result.rows) convertRow(row as Record<string, unknown>, shapes, kinds, this.#driver);
  }
}

class RelationTransformer extends OperationNodeTransformer {
  readonly #driver: Driver;
  readonly #spelled: Spelled;

  constructor(driver: Driver, spelled: Spelled) {
    super();
    this.#driver = driver;
    this.#spelled = spelled;
  }

  protected override transformSelectQuery(node: SelectQueryNode, queryId?: QueryId): SelectQueryNode {
    const selections = this.#spelled.get(node);
    return super.transformSelectQuery(selections ? { ...node, selections } : node, queryId);
  }

  protected override transformReturning(node: ReturningNode, queryId?: QueryId): ReturningNode {
    const selections = this.#spelled.get(node);
    return super.transformReturning(selections ? { ...node, selections } : node, queryId);
  }

  protected override transformFunction(node: FunctionNode, queryId?: QueryId): FunctionNode {
    // `secret()` was asked for: the column itself, still marked as asked for.
    if (node.func === SECRET) return asked(this.transformNode(node.arguments[0]!, queryId)) as unknown as FunctionNode;
    if (node.func !== MANY && node.func !== ONE) return super.transformFunction(node, queryId);
    const subquery = this.transformNode(node.arguments[0]!, queryId);
    const expression = { toOperationNode: () => subquery } as never;
    const many = node.func === MANY;
    let json: { toOperationNode(): unknown };
    switch (this.#driver) {
      case 'sqlite':
        json = many ? sqliteArray(expression) : sqliteObject(expression);
        break;
      case 'pgsql':
        json = many ? pgArray(expression) : pgObject(expression);
        break;
      case 'mysql':
        return mysqlPending('A relation inside a query (with())');
      default:
        return unknownDriver(this.#driver);
    }
    return json.toOperationNode() as unknown as FunctionNode;
  }
}

function shapeOf(query: SelectQueryNode): Shape {
  const sources = sourcesOf(query);
  const tableOf = (ref: string | undefined) => (ref === undefined ? sources[0]?.table : (sources.find((source) => source.ref === ref)?.table ?? ref));
  const shape: Shape = { columns: new Map(), relations: new Map() };
  for (const { selection } of query.selections ?? []) {
    let node: OperationNode = selection;
    let key: string | undefined;
    if (AliasNode.is(node) && IdentifierNode.is(node.alias)) {
      key = node.alias.name;
      node = node.node;
    }
    if (FunctionNode.is(node) && (node.func === MANY || node.func === ONE) && key) {
      shape.relations.set(key, shapeOf(node.arguments[0] as SelectQueryNode));
    } else if (ReferenceNode.is(node) && ColumnNode.is(node.column)) {
      const table = tableOf(node.table?.table.identifier.name);
      if (table) shape.columns.set(key ?? node.column.column.name, { table, column: node.column.column.name });
    } else if (ColumnNode.is(node)) {
      const table = tableOf(undefined);
      if (table) shape.columns.set(key ?? node.column.name, { table, column: node.column.name });
    }
  }
  return shape;
}

function convertRow(row: Record<string, unknown>, shapes: Map<string, Shape>, kinds: ReadonlyMap<string, ReadonlyMap<string, Kind>>, driver: Driver): void {
  for (const [key, shape] of shapes) {
    let value = row[key];
    // SQLite loses the JSON subtype at a subquery boundary: a relation inside a relation arrives as JSON text. On Postgres it never does.
    if (driver === 'sqlite' && typeof value === 'string') row[key] = value = JSON.parse(value);
    if (Array.isArray(value)) for (const item of value) convertNested(item, shape, kinds, driver);
    else if (value && typeof value === 'object') convertNested(value as Record<string, unknown>, shape, kinds, driver);
  }
}

function convertNested(object: Record<string, unknown>, shape: Shape, kinds: ReadonlyMap<string, ReadonlyMap<string, Kind>>, driver: Driver): void {
  for (const [key, { table, column }] of shape.columns) {
    const kind = kinds.get(table)?.get(column);
    if (kind && key in object) object[key] = convert(object[key], kind, driver);
  }
  convertRow(object, shape.relations, kinds, driver);
}

function convert(value: unknown, kind: Kind, driver: Driver): unknown {
  if (value === null || value === undefined) return value;
  if (kind === 'boolean') return typeof value === 'number' ? value !== 0 : value;
  // On Postgres json_agg/to_json embed the value as JSON and `pg` parses it: a string here is a JSON string scalar, not text to parse again.
  if (kind === 'json') return driver === 'sqlite' && typeof value === 'string' ? JSON.parse(value) : value;
  if (kind === 'timestamp') return typeof value === 'string' ? isoTimestamp(value) : value;
  if (typeof kind === 'object') return typeof value === 'number' ? value.toFixed(kind.decimal) : value;
  return value;
}

/** Freezes the plain objects and arrays of `node` that are not frozen yet; the values a query carries (rows, buffers) are left alone. */
function freezeDeep(node: unknown): void {
  if (node === null || typeof node !== 'object') return;
  const prototype = Object.getPrototypeOf(node);
  if (!Array.isArray(node) && prototype !== Object.prototype && prototype !== null) return;
  const kind = (node as { kind?: unknown }).kind;
  // A value is the app's own object, not a part of the statement.
  if (kind === 'ValueNode' || kind === 'PrimitiveValueListNode') return void Object.freeze(node);
  if (!Object.isFrozen(node)) Object.freeze(node);
  for (const value of Object.values(node)) freezeDeep(value);
}
