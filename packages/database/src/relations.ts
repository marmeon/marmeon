import {
  AggregateFunctionNode,
  AndNode,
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
  HavingNode,
  IdentifierNode,
  JoinNode,
  LimitNode,
  OperationNodeTransformer,
  OrderByItemNode,
  type FromNode,
  type OrderByNode,
  OperatorNode,
  OverNode,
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
import { jsonArrayFrom as mysqlArray, jsonObjectFrom as mysqlObject } from 'kysely/helpers/mysql';
import { jsonArrayFrom as pgArray, jsonObjectFrom as pgObject } from 'kysely/helpers/postgres';
import { jsonArrayFrom as sqliteArray, jsonObjectFrom as sqliteObject } from 'kysely/helpers/sqlite';
import type { Relation } from './introspection.ts';
import type { ColumnKind as Kind, SchemaMetadata } from './metadata.ts';
import {
  hasPlaceholder,
  MANY,
  ONE,
  RELATION,
  RELATION_TARGET,
  SECRET,
  sourceOf,
  sourcesOf,
  WITH_TRASHED,
  type Source,
} from './placeholders.ts';
import { asked, fold, guardSecrets, outputName, type Spelled } from './secret-guard.ts';
import type { Driver } from './schema/blueprint.ts';
import { pgNamePrefix, pgSelfAlias, samePgName } from './pg-names.ts';
import { isoTimestamp } from './iso-timestamp.ts';
import { rawText } from './migrator-connection.ts';
import { withCode } from '@marmeon/core/internal';
import { EXACT_KEY, joinKeys } from './relation-keys.ts';
import { refusalFold } from './mysql-names.ts';
import { foldIdentifier } from './mysql-table-shape.ts';
import { UnsupportedDriverError, unknownDriver } from './supported-driver.ts';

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
  if (!Object.hasOwn(LATERAL, joinType))
    throw new Error(
      `A relation callback joins with the type ${JSON.stringify(joinType)}, which Marmeon does not know, so it cannot tell which tables the joined one sees — the query was not sent. Report it as a bug.`,
    );

  return LATERAL[joinType as JoinType];
}

/**
 * What a `with()` or `withRelation()` placeholder holds, besides the callback's query. `use` says what a relation of the chain
 * becomes: its rows (none), their number (`withCount()`), or a condition on whether there are any (`whereHas()`, `whereDoesntHave()`).
 */
export type RelationSpec =
  | { readonly kind: 'with'; readonly name: string; readonly use?: 'count' | 'exists' | 'missing' }
  | {
      readonly kind: 'relation';
      readonly name: string;
      readonly table: string;
      readonly foreignKey: string;
      readonly localKey: string;
      readonly one: boolean;
    };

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
export function relationSelection(
  spec: RelationSpec,
  alias: string,
  callback: Callback | undefined,
): { toOperationNode(): OperationNode } {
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

    if (!own)
      throw new TypeError(
        `The callback of ${labelOf(spec)} returns something else than the query it was given — return the query: (q) => q.select(…).`,
      );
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
  const { outer, relation } =
    spec.kind === 'with' ? lookUp(spec.name, sources, metadata, label) : defined(spec, sources, metadata, label);
  const one = relation.kind === 'belongsTo' || relation.kind === 'hasOne' || (spec.kind === 'relation' && spec.one);

  if (use === 'count' && one) {
    throw new Error(
      `${label} counts the rows of a list — ${spec.name} is a ${relation.kind} of ${outer.table}, one row or none: ask whereHas('${spec.name}') instead.`,
    );
  }

  // MySQL only: whether each pair of key columns (the pivot's, then the related table's) is text and has to match code point for code point.
  const exact = metadata.driver === 'mysql' ? joinKeys(relation, outer, metadata, label) : [];
  const target = relation.table;
  // A relation to the outer row's own table (a parent category) needs a name of its own: the outer name would be the inner table. Names that differ only by case are one name on SQLite and MySQL.
  const ref =
    target.toLowerCase() === outer.ref.toLowerCase() || sameName(target, outer.ref, metadata.driver, metadata.serverEncoding)
      ? alias(target)
      : target;

  if (ref !== target && sameName(ref, outer.ref, metadata.driver, metadata.serverEncoding)) {
    throw new TypeError(
      `${label} cannot name the related side of ${target} apart from the table it is loaded for (${outer.ref}) — the names are too alike for ${metadata.driver}. Give the outer table a shorter alias.`,
    );
  }

  let query = marker.arguments[1] as SelectQueryNode;

  if (use !== undefined) refuseShaping(query, use, label);
  else refuseSetOperations(query, label, metadata.driver);
  query = {
    ...query,
    from: {
      ...query.from!,
      froms: query.from!.froms.map((from) =>
        isTarget(from)
          ? ref === target
            ? TableNode.create(target)
            : AliasNode.create(TableNode.create(target), IdentifierNode.create(ref))
          : from,
      ),
    },
  };
  if (ref !== target) query = new Rename(target, ref).transformNode(query) as SelectQueryNode;
  refuseShadowing(query, outer, relation, label, metadata.driver, metadata.serverEncoding);
  refuseOuterColumns(query, label, metadata, use === undefined);

  let filled = false;

  if (use === undefined) {
    const chosen = selectionsOf(query, target, ref, metadata, label);

    filled = chosen.filled;
    query = { ...query, selections: chosen.selections };
  } else {
    // What is counted or asked for is rows, not columns: the callback's selections and order (Postgres refuses an order next to count) go.
    const { orderBy: _, ...rest } = query;

    // Kysely's types want an alias on an expression; SQL does not.
    query = {
      ...rest,
      selections: [
        SelectionNode.create((use === 'count' ? (metadata.driver === 'mysql' ? MYSQL_COUNT : COUNT) : ONE_VALUE) as never),
      ],
    };
  }

  // The callback's own conditions in parentheses: an `or` in raw SQL must not swallow the correlation or the soft-delete filter.
  if (query.where) query = { ...query, where: WhereNode.create(ParensNode.create(query.where.where)) };
  const at = (table: string, column: string) => ReferenceNode.create(ColumnNode.create(column), TableNode.create(table));

  if (relation.kind === 'belongsToMany') {
    const pivot = relation.pivot!;

    // The pivot is joined here, not by the callback: a column the callback names without its table is the related table's.
    query = new Qualify(ref, new Set(metadata.kinds.get(target)?.keys())).transformNode(query) as SelectQueryNode;
    const join = JoinNode.createWithOn(
      'InnerJoin',
      TableNode.create(pivot),
      equal(at(pivot, relation.relatedKey!), at(ref, relation.targetKey), exact[1] === true),
    );

    query = { ...query, joins: [join, ...(query.joins ?? [])] };
    query = QueryNode.cloneWithWhere(
      query,
      equal(at(pivot, relation.foreignKey), at(outer.ref, relation.localKey), exact[0] === true),
    );
  } else {
    query = QueryNode.cloneWithWhere(
      query,
      equal(at(ref, relation.targetKey), at(outer.ref, relation.localKey), exact[0] === true),
    );
  }

  // Soft-deleted rows never come through a relation — unless its callback asked for them.
  if (!hasPlaceholder(query.where, WITH_TRASHED, true)) {
    for (const [table, name] of [[target, ref], ...(relation.pivot ? [[relation.pivot, relation.pivot]] : [])] as [
      string,
      string,
    ][]) {
      if (metadata.softDeletes.has(table))
        query = QueryNode.cloneWithWhere(
          query,
          BinaryOperationNode.create(at(name, 'deleted_at'), OperatorNode.create('is'), ValueNode.createImmediate(null)),
        );
    }
  }

  if (use === 'count') return { query, wrap: (counted) => ParensNode.create(counted) };
  if (use !== undefined)
    return {
      query,
      wrap: (asked) => UnaryOperationNode.create(OperatorNode.create(use === 'exists' ? 'exists' : 'not exists'), asked),
    };
  // One row: the first the callback's order gives (Postgres' JSON object refuses a subquery of several rows).
  if (one && !query.limit) query = SelectQueryNode.cloneWithLimit(query, LimitNode.create(ValueNode.createImmediate(1)));

  const mark = filled ? [ValueNode.createImmediate(true)] : [];

  return { query, wrap: (loaded) => FunctionNode.create(one ? ONE : MANY, [loaded, ValueNode.createImmediate(label), ...mark]) };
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
function refuseShadowing(
  query: SelectQueryNode,
  outer: Source,
  relation: Relation,
  label: string,
  driver: Driver,
  encoding: string | undefined,
): void {
  const same = (name: string) => sameName(name, outer.ref, driver, encoding);

  if (relation.pivot && same(relation.pivot)) {
    throw new TypeError(
      `${label} joins its pivot table "${relation.pivot}" to the table it is loaded for (${outer.ref}) — the correlation would bind to the pivot. Load it from a table that is not its own pivot.`,
    );
  }

  // Postgres keeps 63 bytes of a name, raw ones too: a longer word that starts with them is that name. Cut first, then folded: folding
  // can change the length in bytes (the Kelvin sign is three bytes, `k` one).
  const folded = driver === 'pgsql' ? pgNamePrefix(outer.ref, encoding) : outer.ref.toLowerCase();
  const plain = !/[^\p{L}\p{N}_$]/u.test(folded);
  const spells = (word: string) =>
    driver === 'pgsql' ? samePgName(word, outer.ref, encoding, true) : word.toLowerCase() === folded;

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
      ...(aliased && !source ? [textOf(item.alias, driver)] : []),
      ...(TableNode.is(body) || SelectQueryNode.is(body)
        ? []
        : aliased && !RawNode.is(body)
          ? rawIn(body, driver)
          : [textOf(body, driver)]),
    ];
    const text = raw.join(' ');

    if (
      raw.length > 0 &&
      (text.toLowerCase().includes('u&"') ||
        (plain ? text.split(/[^\p{L}\p{N}_$]+/u).some(spells) : text.toLowerCase().includes(folded)))
    ) {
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

  return driver === 'sqlite' ? fold(a) === fold(b) : refusalFold(a) === refusalFold(b);
}

/** The text of each raw SQL node inside a node (not of its other parts), for {@link refuseShadowing}. */
function rawIn(node: unknown, driver: Driver): string[] {
  if (node === null || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap((item) => rawIn(item, driver));
  if ((node as { kind?: string }).kind === 'RawNode') return [textOf(node, driver)];

  return Object.values(node).flatMap((value) => rawIn(value, driver));
}

/**
 * The names a node says, joined: its SQL, its identifiers, the values written into the SQL, function names. A raw node is read twice and
 * a guard refuses when either reading matches: as the driver's compiler writes it (`rawText`, line breaks after a comment included, so
 * it is what the server receives), and glued from its parts (an identifier by its name, a quote in it undoubled, a bound value as a
 * space). Neither alone is enough: the compiled text glues a `$1` to the word after it and doubles a quote in a name.
 * `glued` is set inside the second reading. Exported for its tests.
 */
export function textOf(node: unknown, driver: Driver, glued = false): string {
  if (typeof node === 'string') return node;
  if (node === null || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map((item) => textOf(item, driver, glued)).join(' ');
  const { kind } = node as { kind?: string };

  if (kind === 'PrimitiveValueListNode') return '';
  if (kind === 'ValueNode') return (node as { immediate?: boolean }).immediate ? String((node as { value: unknown }).value) : ' ';
  if (kind === 'IdentifierNode') return String((node as { name: unknown }).name);
  if (kind === 'RawNode') {
    const { sqlFragments, parameters } = node as { sqlFragments: readonly string[]; parameters: readonly unknown[] };
    const together = sqlFragments
      .map((fragment, index) => fragment + (index < parameters.length ? textOf(parameters[index], driver, true) : ''))
      .join('');

    return glued ? together : `${rawText(node as RawNode, driver)} ${together}`;
  }

  const parts: string[] = [];

  for (const [key, value] of Object.entries(node)) {
    if (key === 'kind') continue;
    if (typeof value === 'string') parts.push(value);
    else if (value !== null && typeof value === 'object') parts.push(textOf(value, driver, glued));
  }

  return parts.join(' ');
}

/**
 * `left = right`; on MySQL, for text keys, each column against the other converted to `utf8mb4` in the binary collation without PAD, both ways.
 * The explicit collation decides each comparison, so it is code point for code point, which a case-insensitive or PAD SPACE collation
 * (`'Ada' = 'ada'`, `'a' = 'a '`) is not, whatever character set either column has, and it raises no mix of the two columns' collations
 * (`utf8mb4_general_ci` against `utf8mb4_unicode_ci`). Each column stands bare in one of them, so an index on either serves while that column is
 * in that collation (every text column Marmeon creates): the pivot's key and the related table's primary key alike.
 */
function equal(left: ReferenceNode, right: ReferenceNode, exact: boolean): OperationNode {
  if (!exact) return BinaryOperationNode.create(left, OperatorNode.create('='), right);
  const exactly = (column: ReferenceNode) => RawNode.create(EXACT_KEY, [column]);

  return ParensNode.create(
    AndNode.create(
      BinaryOperationNode.create(left, OperatorNode.create('='), exactly(right)),
      BinaryOperationNode.create(exactly(left), OperatorNode.create('='), right),
    ),
  );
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
      for (const { selection } of node.selections ?? [])
        if (AliasNode.is(selection) && IdentifierNode.is(selection.alias)) aliases.add(this.#aliasKey(selection.alias.name));
    }

    return {
      tables: sources.map((source) => source.table ?? source.ref),
      own,
      derived,
      aliases,
      items,
      joins,
      froms: froms.length,
      ordering: false,
    };
  }

  /** An alias as the order finds it: MySQL in any letter case (folded as it folds names), the others exactly. */
  #aliasKey(name: string): string {
    return this.#metadata.driver === 'mysql' ? foldIdentifier(name) : name;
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
    const table = this.#hiding(isLateral(node.joinType) ? { before: position } : 'all', () =>
      this.transformNode(node.table, queryId),
    );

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
    const may = visible.some(
      (scope) => ownOf(scope) === undefined || (scope.hidden === undefined && scope.derived === undefined),
    );
    const found =
      visible.some((scope) => ownOf(scope)?.has(name) || (scope.hidden === undefined && scope.derived?.has(name))) ||
      (inner.ordering && inner.aliases.has(this.#aliasKey(name)));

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
function refuseSetOperations(query: SelectQueryNode, label: string, driver: Driver): void {
  const parts = unionsOf(query, driver).map((operation) => `${operation}()`);

  if (parts.length > 0) {
    throw new Error(
      `${label} loads the related rows its callback's conditions match — ${parts.join(' and ')} in the callback would add rows of other owners: leave ${parts.length > 1 ? 'them' : 'it'} out and filter with where().`,
    );
  }
}

/** The unions of a select's chain of set operations, also inside the operand of an intersect or an except: they are written flat, `a intersect b union c`; a raw operand is read for the word. */
export function unionsOf(query: SelectQueryNode, driver: Driver): string[] {
  return (query.setOperations ?? []).flatMap((operation) => [
    ...(operation.operator === 'union' ? [`union${operation.all ? 'All' : ''}`] : []),
    // A raw operand is not parsed: the word `union` anywhere in its text is taken for one.
    ...(SelectQueryNode.is(operation.expression)
      ? unionsOf(operation.expression, driver)
      : /(?<![\p{L}_])union(?![\p{L}\p{N}_$])/iu.test(textOf(operation.expression, driver))
        ? ['union']
        : []),
  ]);
}

/**
 * A count counts the rows a callback's conditions match, and an exists asks whether there is one: what would change that — groups,
 * limits — is refused, never dropped (a count of groups differs by database: one group on SQLite, an error on Postgres).
 */
function refuseShaping(query: SelectQueryNode, use: 'count' | 'exists' | 'missing', label: string): void {
  const what =
    use === 'count' ? ['counts the related rows', 'what it counts'] : ['asks whether there is a related row', 'the answer'];
  const parts = [
    ...(use === 'count' ? (['groupBy', 'having', 'limit', 'offset'] as const) : (['limit', 'offset'] as const)).filter(
      (part) => query[part] !== undefined,
    ),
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
/** MySQL's `count(*)` is a `bigint` already, and its `cast` has no such type. */
const MYSQL_COUNT = AggregateFunctionNode.create('count', [SelectAllNode.create()]);
const ONE_VALUE = ValueNode.createImmediate(1);

function lookUp(
  name: string,
  sources: readonly Source[],
  metadata: SchemaMetadata,
  label: string,
): { outer: Source; relation: Relation } {
  const found = sources.flatMap((source) => {
    const relation = source.table === undefined ? undefined : metadata.relations.get(source.table)?.get(name);

    return relation ? [{ outer: source, relation }] : [];
  });

  if (found.length === 1) return found[0]!;
  const tables = sources.flatMap((source) => (source.table ? [source.table] : []));

  if (found.length > 1) {
    throw new Error(
      `${label}: ${found.map(({ outer }) => outer.ref).join(' and ')} both have a relation "${name}" — load it in a query on one of them.`,
    );
  }

  const known = [...new Set(tables.flatMap((table) => [...(metadata.relations.get(table)?.keys() ?? [])]))];

  throw new Error(
    `${label}: ${tables.join(', ') || 'the query'} has no relation "${name}"${known.length ? ` — it has ${known.join(', ')}` : ''}.`,
  );
}

function defined(
  spec: Extract<RelationSpec, { kind: 'relation' }>,
  sources: readonly Source[],
  metadata: SchemaMetadata,
  label: string,
): { outer: Source; relation: Relation } {
  const columns = metadata.kinds.get(spec.table);

  if (!columns) throw new Error(`${label}: there is no table "${spec.table}".`);
  if (!columns.has(spec.foreignKey)) throw new Error(`${label}: "${spec.table}" has no column "${spec.foreignKey}".`);
  // The local key is a column of the query's tables: the first (in FROM and join order) that has it.
  const outer = sources.find((source) => source.table !== undefined && metadata.kinds.get(source.table)?.has(spec.localKey));

  if (!outer) {
    const tables = sources.flatMap((source) => (source.table ? [source.table] : []));

    throw new Error(`${label}: ${tables.join(', ') || 'the query'} has no column "${spec.localKey}".`);
  }

  return {
    outer,
    relation: {
      kind: spec.one ? 'hasOne' : 'hasMany',
      table: spec.table,
      foreignKey: spec.foreignKey,
      localKey: spec.localKey,
      targetKey: spec.foreignKey,
    },
  };
}

function isTarget(node: OperationNode): boolean {
  return TableNode.is(node) && node.table.identifier.name === RELATION_TARGET;
}

/**
 * The relation's selections: the callback's, with `selectAll()` spelled out as the columns a relation may load — and, when the
 * callback selects no column of the table itself, those columns first (the same rule as the result type). `filled`: it put them
 * first, and a selection with a name follows, which may be a column of the table under the name a later plugin gives it.
 */
function selectionsOf(
  query: SelectQueryNode,
  target: string,
  ref: string,
  metadata: SchemaMetadata,
  label: string,
): { selections: SelectionNode[]; filled: boolean } {
  const own = metadata.kinds.get(target);
  const loadable = (source: Source) =>
    (metadata.columns.get(source.table!) ?? []).map((column) =>
      SelectionNode.create(ReferenceNode.create(ColumnNode.create(column), TableNode.create(source.ref))),
    );
  const sources = sourcesOf(query);
  const spelled = (source: Source | undefined, name: string) => {
    if (!source?.table)
      throw new Error(`${label}: name the columns of "${name}" — a relation does not load all columns of a subquery.`);

    return loadable(source);
  };
  const selections = (query.selections ?? []).flatMap((node) => {
    const { selection } = node;

    if (selection.kind === 'SelectAllNode') return sources.flatMap((source) => spelled(source, source.ref));
    if (ReferenceNode.is(selection) && selection.column.kind === 'SelectAllNode') {
      const name = selection.table!.table.identifier.name;

      return spelled(
        sources.find((source) => source.ref === name),
        name,
      );
    }

    return [node];
  });
  const explicit = selections.some(({ selection }) => own?.has(outputName(selection) ?? '') === true);

  if (explicit) return { selections, filled: false };

  return {
    selections: [...loadable({ table: target, ref }), ...selections],
    filled: selections.some(({ selection }) => outputName(selection) !== undefined),
  };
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
    if (node.table || !ColumnNode.is(node.column) || !this.#columns.has(node.column.column.name))
      return super.transformReference(node, queryId);

    return ReferenceNode.create(node.column, TableNode.create(this.#ref));
  }
}

// --- The plugin ----------------------------------------------------------------------------

const RELATIONS = [MANY, ONE];

/** Where each key of a relation's JSON comes from — to give nested values the types `Tables` promises. */
interface Shape {
  readonly columns: Map<string, { table: string; column: string }>;
  readonly relations: Map<string, Shape>;
  /** The keys of selections that are no plain column and no relation: their values are not converted. */
  readonly values: readonly string[];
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
  /**
   * For a node a later plugin handed on: its shapes under the names the statement was sent with, or, where they cannot be told,
   * those as written without the columns a value is named like.
   */
  readonly #translated = new WeakMap<RootOperationNode, Map<string, Shape>>();
  /** What {@link transform} returned: checked and rewritten already (`secret()` unwrapped) — never again. */
  readonly #done = new WeakSet<RootOperationNode>();
  /** By query id, the node this plugin handed on while compiling, checked or not (the metadata was not fresh): the last Marmeon's own plugins produced. */
  readonly #passed = new WeakMap<QueryId, RootOperationNode>();
  /** MySQL: how many ordered relations (positions) a node this plugin produced holds. */
  readonly #positions = new WeakMap<RootOperationNode, number>();

  constructor(driver: Driver, metadata: SchemaMetadata) {
    this.#driver = driver;
    this.#metadata = metadata;
  }

  transformQuery({ node, queryId }: PluginTransformQueryArgs): RootOperationNode {
    // Not fresh: the schema resolver left the query for the connection, which transforms it after loading ({@link transform}).
    // The node of a builder never carries a position of this plugin's making, so a hit here is an ordered relation that was turned into JSON already
    // (a derived table, a common table expression): refused now, since the recheck on the connection trusts the positions this plugin made for the query.
    if (this.#driver === 'mysql' && !this.#metadata.fresh) this.#refusePositions(node, queryId, false);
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

  /**
   * SECURITY: fail closed. A selection named {@link POSITION} that this compile did not make is refused, wherever it is: a subquery of this one was
   * a root of its own for this plugin (a derived table, a common table expression, a join or subquery in a relation's callback), and its ordered relations carry the
   * position MySQL's rows are sorted by — only the rows of a recorded shape are sorted, so these would reach the app unsorted, with the key in them.
   * A node a plugin added after this one handed on is exempt only while it holds no more positions than this plugin's own last result for the
   * query: its ordered relations are the ones the shape of that result converts, and a plugin cannot add a selection of that name.
   */
  #refusePositions(node: RootOperationNode, queryId: QueryId, rechecking: boolean): void {
    const found = scanPositions(node);

    if (found.relations + found.names === 0) return;
    const passed = this.#passed.get(queryId);
    const own =
      rechecking &&
      found.names === 0 &&
      passed !== undefined &&
      this.#done.has(passed) &&
      found.relations <= (this.#positions.get(passed) ?? 0);

    if (!own)
      throw new UnsupportedDriverError(
        withCode('D29', found.names > 0 && found.relations === 0 ? POSITION_RESERVED : POSITION_UNSELECTED),
      );
  }

  /** The query checked for secret columns, with its relations as JSON — while compiling, or on the connection after loading. */
  transform(node: RootOperationNode, queryId: QueryId, rechecking = false): RootOperationNode {
    if (this.#done.has(node)) {
      // Run again (the same builder, after a sibling of its query id): the last compile of the id is this one's, not the sibling's.
      this.#lastShapes.set(queryId, this.#shapes.get(node) ?? new Map());

      return node;
    }

    // A query of a handle with a renaming plugin, inside this one, reaches no `recheck()`: its names are final here.
    const statement =
      !rechecking && holdsFilled(node) ? (new Unfill(this.#metadata).transformNode(node, queryId) as RootOperationNode) : node;

    if (this.#driver === 'mysql') this.#refusePositions(statement, queryId, rechecking);
    const spelled = guardSecrets(statement, this.#metadata);
    const relations = hasPlaceholder(statement, RELATIONS);
    const transformed =
      relations || spelled.size > 0 || hasPlaceholder(statement, SECRET)
        ? new RelationTransformer(
            this.#driver,
            spelled,
            relations && SelectQueryNode.is(statement) ? shapedRelations(statement) : new Set(),
            this.#metadata.kinds,
            cteNames(statement),
          ).transformNode(statement, queryId)
        : statement;

    this.#done.add(transformed);
    if (this.#driver === 'mysql') this.#positions.set(transformed, scanPositions(transformed).relations);
    // Only the keys of the query's own rows (a nested relation's shape is reached through its parent's) — for every compile, an
    // empty map included: a builder derived from the same one shares the query id, never what this compile loads.
    const shapes = new Map<string, Shape>();

    if (relations && SelectQueryNode.is(statement)) {
      for (const { selection } of statement.selections ?? []) {
        if (
          AliasNode.is(selection) &&
          IdentifierNode.is(selection.alias) &&
          FunctionNode.is(selection.node) &&
          RELATIONS.includes(selection.node.func)
        ) {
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
   * of the compile it came from stay the ones its rows are converted by. Their names are the ones before that plugin; the rows and the
   * schema have the ones after it, so {@link renamesOf} translates them where it can.
   */
  recheck(node: RootOperationNode, queryId: QueryId): RootOperationNode {
    const passed = this.#passed.get(queryId);
    const own = passed && this.#shapes.get(passed);
    // Read before `transform()`, which replaces it.
    const last = this.#lastShapes.get(queryId);
    // This plugin's own result (a sibling compiled since replaced it in `passed`), or one translated already: nothing to translate.
    const known = this.#done.has(node);
    // Not from this plugin's own result, which a copy would no longer be known as.
    const unfill = new Unfill(this.#metadata);
    const chosen = !known && holdsFilled(node) ? (unfill.transformNode(node, queryId) as RootOperationNode) : node;
    const transformed = this.transform(chosen, queryId, true);

    if (last?.size && !this.#shapes.get(transformed)?.size) {
      this.#shapes.set(transformed, last);
      this.#lastShapes.set(queryId, last);
    }

    // Beside the shapes as written, which stay the record of the id. From `own`, the shapes of the node compared: `last` may be another
    // compile's.
    const renames = !known && own?.size ? renamesOf(passed, node) : undefined;
    const translated = renames && renamedShapes(own!, renames, this.#metadata.kinds, this.#driver);

    if (translated) this.#translated.set(transformed, translated);
    // Postgres' JSON has the sent names: a value sent as `is_done` would be converted as the column Marmeon had added. With no
    // translation, no column of such a name is converted in any relation, also where it is a real one. The other drivers write
    // the keys as the callback has them.
    else if (this.#driver === 'pgsql' && unfill.values.size > 0)
      this.#translated.set(transformed, withoutColumns(this.#shapes.get(transformed)!, unfill.values));

    return transformed;
  }

  async transformResult({ result }: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return result;
  }

  /** @internal — converts the nested values of `result`, the rows of `query` as it ran (called by the connection). */
  convert(query: CompiledQuery, result: QueryResult<unknown>): void {
    const shapes = this.#translated.get(query.query) ?? this.#shapes.get(query.query) ?? this.#lastShapes.get(query.queryId);

    if (!shapes?.size || result.rows.length === 0) return;
    // Loaded by the driver on the connection this query ran on (a lookup here could deadlock inside a transaction).
    const metadata = { kinds: this.#metadata.kinds, types: this.#metadata.types };

    for (const row of result.rows) convertRow(row as Record<string, unknown>, shapes, metadata, this.#driver);
  }
}

class RelationTransformer extends OperationNodeTransformer {
  readonly #driver: Driver;
  readonly #spelled: Spelled;
  /** The relations the plugin records a shape for: the only ones whose rows the connection converts, and so sorts. */
  readonly #shaped: ReadonlySet<OperationNode>;
  /** The JSON of the relations turned so far, by identity: a query of its own, never a column. */
  readonly #turned = new Set<OperationNode>();
  readonly #kinds: Kinds;
  /** The common table expressions of the statement, which need not be a select. */
  readonly #written: readonly string[];
  /** The selects around what is transformed, the innermost last. */
  readonly #around: SelectQueryNode[] = [];

  constructor(driver: Driver, spelled: Spelled, shaped: ReadonlySet<OperationNode>, kinds: Kinds, written: readonly string[]) {
    super();
    this.#written = written;
    this.#kinds = kinds;
    this.#driver = driver;
    this.#spelled = spelled;
    this.#shaped = shaped;
  }

  protected override transformSelectQuery(node: SelectQueryNode, queryId?: QueryId): SelectQueryNode {
    const selections = this.#spelled.get(node);

    const spelled = selections ? { ...node, selections } : node;

    this.#around.push(spelled);
    try {
      return super.transformSelectQuery(spelled, queryId);
    } finally {
      this.#around.pop();
    }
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
      case 'mysql': {
        // The JSON aggregate of MySQL knows no order: the rows get their place in the order as a column, and the connection sorts by it.
        const rows = keepGroups(
          ownColumns(
            positioned(withoutIdleLimit(subquery, this.#around, this.#kinds, this.#written), many, this.#shaped.has(node)),
            this.#around,
            this.#turned,
            this.#kinds,
          ),
          many,
        );
        const mysqlExpression = { toOperationNode: () => rows } as never;

        json = many ? mysqlArray(mysqlExpression) : mysqlObject(mysqlExpression);
        break;
      }

      default:
        return unknownDriver(this.#driver);
    }

    let turned = json.toOperationNode() as OperationNode;

    this.#turned.add(turned);
    if (node.arguments.length > 2) {
      turned = markFilled(turned);
      this.#turned.add(turned);
    }

    return turned as unknown as FunctionNode;
  }
}

/**
 * The JSON of a relation whose table columns Marmeon put in front of the callback's selections, in a mark that compiles to nothing.
 * The mark is a part of the statement, so it stays through a plugin that copies the nodes, into a derived table too, where
 * {@link Unfill} finds it. Its end holds one empty fragment for each selection of the relation's select as Marmeon wrote it. Taking
 * columns back leaves that number as it is, so that a second run cannot take columns the callback named itself.
 */
function markFilled(json: OperationNode): RawNode {
  const written = ((json as RawNode).parameters.at(-1) as SelectQueryNode).selections!.length;

  return RawNode.create(['', '', ''], [json, RawNode.create(Array<string>(written).fill(''), [])]);
}

/** The JSON inside a mark of {@link markFilled}, of that exact form. */
function filledJson(node: unknown): RawNode | undefined {
  if (node === null || typeof node !== 'object' || (node as { kind?: unknown }).kind !== 'RawNode') return undefined;
  const { sqlFragments, parameters } = node as RawNode;
  const [json, end] = parameters;

  if (sqlFragments.length !== 3 || sqlFragments.some((fragment) => fragment !== '') || parameters.length !== 2) return undefined;

  const empty = RawNode.is(end!) && end.parameters.length === 0 && end.sqlFragments.every((fragment) => fragment === '');

  return RawNode.is(json!) && empty ? json : undefined;
}

/** Whether a statement holds a mark of {@link markFilled}. */
function holdsFilled(node: unknown): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(holdsFilled);
  const kind = (node as { kind?: unknown }).kind;

  // A value is the app's own object, not a part of the statement.
  if (kind === 'ValueNode' || kind === 'PrimitiveValueListNode') return false;

  return filledJson(node) !== undefined || Object.values(node).some(holdsFilled);
}

/**
 * Takes the columns Marmeon added out of a marked relation again where a later plugin's names show that the callback selected a
 * column of the table after all. Anything not as Marmeon built it (other table names, a schema loaded anew, a rebuilt select) stays.
 *
 * SECURITY: runs before the secret guard, in `transform()` and in `recheck()`, so the guard reads the statement that is sent. Only
 * the table's columns a relation may load go, none of them a secret one.
 */
class Unfill extends OperationNodeTransformer {
  readonly #metadata: SchemaMetadata;
  /** The names, as sent, of what is no column under its own name among the selections kept where columns were taken back. */
  readonly values = new Set<string>();

  constructor(metadata: SchemaMetadata) {
    super();
    this.#metadata = metadata;
  }

  protected override transformRaw(node: RawNode, queryId?: QueryId): RawNode {
    // The inner relations first.
    const done = super.transformRaw(node, queryId);
    const json = filledJson(done);
    const rows = json?.parameters.at(-1);

    if (!json || !rows || !SelectQueryNode.is(rows) || !rows.selections) return done;
    const [target] = sourcesOf(rows);

    if (target?.table === undefined) return done;
    const columns = this.#metadata.columns.get(target.table);
    const own = this.#metadata.kinds.get(target.table);

    if (!columns || !own) return done;
    const added = columns.length;
    const isAdded = columns.every((column, index) => {
      const selection = rows.selections![index]?.selection;
      const found = selection && referencedColumn(selection);

      return found?.ref === target.ref && found.column === column;
    });
    const rest = rows.selections.slice(added);

    if (rows.selections.length !== (done.parameters[1] as RawNode).sqlFragments.length) return done;
    if (!isAdded || !rest.some(({ selection }) => own.has(outputName(selection) ?? ''))) return done;
    // SQLite and MySQL write the object's arguments out, before the select: a key, a separator, a column and a separator each.
    const keys = json.parameters.length === 2 ? (json.parameters[0] as RawNode) : undefined;

    // A plugin can change them and leave the select alone.
    if (keys && keys.parameters.length !== 4 * rows.selections.length - 1) return done;
    const kept: SelectQueryNode = { ...rows, selections: rest };

    // A nested relation's name is among them: no column is read under it.
    for (const { selection } of rest) {
      if (!AliasNode.is(selection)) continue;
      const name = outputName(selection);
      const column = ColumnNode.is(selection.node) ? selection.node.column.name : referencedColumn(selection.node)?.column;

      if (name !== undefined && column !== name) this.values.add(name);
    }

    // The written keys stay as they are: they are the names the app reads.
    const parameters = keys
      ? [
          {
            ...keys,
            sqlFragments: [keys.sqlFragments[0]!, ...keys.sqlFragments.slice(4 * added + 1)],
            parameters: keys.parameters.slice(4 * added),
          },
          kept,
        ]
      : [kept];

    return { ...done, parameters: [{ ...json, parameters } as RawNode, done.parameters[1]!] };
  }
}

/** The key MySQL's rows of an ordered relation carry their place in the order under, until the connection has sorted by it and removed it. */
const POSITION = '__marmeon_position';

const POSITION_UNSELECTED =
  'An ordered relation that loads a list does not run on MySQL inside a derived table, a common table expression, a subquery, a join, or a later select of a union: select it with with() or withRelation() in the query itself or in the callback of a relation.';
const POSITION_RESERVED = `The name "${POSITION}" is reserved on MySQL: no selection outside a relation may carry it.`;

// Folded: MySQL compares aliases without case, and a plugin may have written ours in capitals.
const isPositionAlias = (node: unknown): node is AliasNode =>
  AliasNode.is(node as OperationNode) &&
  IdentifierNode.is((node as AliasNode).alias) &&
  typeof ((node as AliasNode).alias as IdentifierNode).name === 'string' &&
  fold(((node as AliasNode).alias as IdentifierNode).name) === POSITION;

/**
 * The selections named {@link POSITION} in `node`: `relations` are the ones {@link positioned} makes (a window function), `names` any other. In a
 * relation still to be turned into JSON (its placeholder too, the verdict is the same cold and warm), its own selections of that name are left out — they are refused, with their own message, where it is turned —
 * but everything else inside it (joins, FROM, WHERE, WITH, the other selections) is read.
 */
function scanPositions(node: unknown, found = { relations: 0, names: 0 }): { relations: number; names: number } {
  if (node === null || typeof node !== 'object') return found;
  const kind = (node as { kind?: unknown }).kind;

  // A value is the app's own object, not a part of the statement.
  if (kind === 'ValueNode' || kind === 'PrimitiveValueListNode') return found;
  if (kind === 'FunctionNode' && (RELATIONS.includes((node as FunctionNode).func) || (node as FunctionNode).func === RELATION)) {
    for (const argument of (node as FunctionNode).arguments) {
      if (!SelectQueryNode.is(argument)) {
        scanPositions(argument, found);
        continue;
      }

      for (const { selection } of argument.selections ?? [])
        scanPositions(isPositionAlias(selection) ? selection.node : selection, found);
      for (const [key, value] of Object.entries(argument)) if (key !== 'selections') scanPositions(value, found);
    }

    return found;
  }

  if (isPositionAlias(node)) {
    const made = AggregateFunctionNode.is(node.node) && (node.node.func === 'row_number' || node.node.func === 'dense_rank');

    if (made) found.relations++;
    else found.names++;
  }

  for (const value of Object.values(node)) scanPositions(value, found);

  return found;
}

/** The relations of a select that {@link shapeOf} records, nested ones included: its own selections named by an alias, and theirs. */
function shapedRelations(query: SelectQueryNode, found = new Set<OperationNode>()): Set<OperationNode> {
  for (const { selection } of query.selections ?? []) {
    if (
      AliasNode.is(selection) &&
      IdentifierNode.is(selection.alias) &&
      FunctionNode.is(selection.node) &&
      RELATIONS.includes(selection.node.func)
    ) {
      found.add(selection.node);
      shapedRelations(selection.node.arguments[0] as SelectQueryNode, found);
    }
  }

  return found;
}

/** A name qualified by a table (and maybe a schema), as the whole of a raw SQL expression, in any parentheses. */
const QUALIFIED =
  /^[\s(]*(?:(?:`[^`]+`|"[^"]+"|[\p{L}\p{N}_$]+)\s*\.\s*)?(`[^`]+`|"[^"]+"|[\p{L}\p{N}_$]+)\s*\.\s*(`[^`]+`|"[^"]+"|[\p{L}\p{N}_$]+)[\s)]*$/u;

const NAME = /(`(?:[^`]|``)+`|"(?:[^"]|"")+"|[\p{L}\p{N}_$]+)/u.source;
/** One name, qualified by a table and a schema or not. */
const ONE_NAME = new RegExp(`^(?:(?:${NAME}\\s*\\.\\s*)?${NAME}\\s*\\.\\s*)?${NAME}$`, 'u');
/** A comment, or (kept, as the first group) a quoted name, in which the signs of one are part of the name. */
const COMMENT = /(`(?:[^`]|``)*`|"(?:[^"]|"")*")|\/\*[\s\S]*?\*\/|(?:--(?=\s|$)|#)[^\n]*/g;

/** Raw SQL with one of these may hold a query of its own, which can read any column of the row around it. */
const QUERY_WORD = /select|table|values|with/i;

type Kinds = SchemaMetadata['kinds'];

interface NamedColumn {
  readonly ref: string | undefined;
  readonly column: string;
}

function unparenthesized(node: OperationNode): OperationNode {
  return ParensNode.is(node) ? unparenthesized(node.node) : node;
}

/** The column that raw SQL is and nothing more: in comments, parentheses and `(select …)` or not. */
function rawColumn(node: RawNode): NamedColumn | undefined {
  let text = rawText(node, 'mysql')
    .replace(COMMENT, (_comment, quoted?: string) => quoted ?? ' ')
    .trim();
  const unwrap = () => {
    let wrapped = false;

    while (text.startsWith('(') && text.endsWith(')')) {
      text = text.slice(1, -1).trim();
      wrapped = true;
    }

    return wrapped;
  };

  if (unwrap() && /^select\s/i.test(text)) {
    text = text.slice('select'.length).trim();
    unwrap();
  }

  const [, , ref, column] = ONE_NAME.exec(text) ?? [];

  return column === undefined ? undefined : { ref: ref === undefined ? undefined : unquoted(ref), column: unquoted(column) };
}

function unquoted(name: string): string {
  return name.replace(/^[`"]|[`"]$/g, '');
}

function referencedColumn(node: OperationNode): NamedColumn | undefined {
  if (!ReferenceNode.is(node) || !ColumnNode.is(node.column)) return undefined;

  return { ref: node.table?.table.identifier.name, column: node.column.column.name };
}

/** The column a selection is and nothing more. `relations` hold no column, and are not compiled to find that out. */
function bareColumn(node: OperationNode, relations: ReadonlySet<OperationNode>): NamedColumn | undefined {
  const inner = unparenthesized(node);

  if (RawNode.is(inner)) {
    if (relations.has(inner)) return undefined;
    const [only, ...rest] = inner.parameters;
    // A query of the builder in nothing but parentheses is that query.
    const wraps = only && !rest.length && SelectQueryNode.is(only) && /^[\s()]*$/.test(inner.sqlFragments.join(''));

    return wraps ? bareColumn(only, relations) : rawColumn(inner);
  }

  if (!SelectQueryNode.is(inner)) return referencedColumn(inner);
  // Without a `from`, whatever else it has: its one selection is a value of the row around it.
  const only = !inner.from && inner.selections?.length === 1 ? inner.selections[0]!.selection : undefined;

  return only && bareColumn(AliasNode.is(only) ? only.node : only, relations);
}

/** An item of the window's order that is exactly a qualified column. */
function orderColumn(node: OperationNode): NamedColumn | undefined {
  const inner = unparenthesized(node);

  if (!RawNode.is(inner)) return referencedColumn(inner);
  const [, ref, column] = QUALIFIED.exec(rawText(inner, 'mysql')) ?? [];

  return ref === undefined || column === undefined ? undefined : { ref: unquoted(ref), column: unquoted(column) };
}

/** A source of a select, its columns folded: `undefined` where they are not known. */
interface KnownSource {
  readonly ref: string;
  readonly columns: readonly string[] | undefined;
}

/** `ctes` are names that hide a table of the schema: a source of one has columns the schema does not say. */
function knownSources(query: SelectQueryNode, kinds: Kinds, ctes?: ReadonlySet<string>): KnownSource[] {
  return sourcesOf(query).map(({ ref, table, query: subquery }) => {
    const shadowed = table !== undefined && ctes?.has(foldIdentifier(table));
    const columns = table === undefined ? outputsOf(subquery) : shadowed ? undefined : kinds.get(table)?.keys();

    return { ref, columns: columns && [...columns].map(foldIdentifier) };
  });
}

/** The names of a statement's common table expressions, folded. */
function cteNames(node: RootOperationNode): string[] {
  const { with: expressions } = node as SelectQueryNode;

  return expressions?.expressions.map(({ name }) => foldIdentifier(name.table.table.identifier.name)) ?? [];
}

/** Whether a source of the select has no name to read: raw SQL, `sql.table()` without an alias, or an alias that is no identifier. */
function hasUnnamedSource(query: SelectQueryNode): boolean {
  return (query.from?.froms.length ?? 0) + (query.joins?.length ?? 0) > sourcesOf(query).length;
}

/**
 * Whether a column is one of an outer row. A qualified one is unless its table is a source of the select, compared as written, since
 * MySQL may know `USERS` and `users` as two tables. Where it may also know them as one (a source differs only in case), and beside a
 * source without a name, it is outer only if a select around has a source of exactly that name. One without a table is outer only if a
 * select around has it and none of the own is known to.
 */
function isOuter(
  { ref, column }: NamedColumn,
  own: readonly KnownSource[],
  unnamed: boolean,
  around: readonly SelectQueryNode[],
  kinds: Kinds,
): boolean {
  if (ref !== undefined) {
    if (own.some((source) => source.ref === ref)) return false;
    const doubtful = unnamed || own.some((source) => foldIdentifier(source.ref) === foldIdentifier(ref));

    return !doubtful || around.some((query) => knownSources(query, kinds).some((source) => source.ref === ref));
  }

  const has = (source: KnownSource) => source.columns?.includes(foldIdentifier(column)) === true;

  return !own.some(has) && around.some((query) => knownSources(query, kinds).some(has));
}

const unscored = (name: string) => name.replaceAll('_', '');

/** Whether the select is cut to its first row: a limit of the number 1, and no offset above 0. */
function limitsToOne({ limit, offset }: SelectQueryNode): boolean {
  const is = (node: OperationNode | undefined, wanted: number) =>
    node !== undefined &&
    ValueNode.is(node) &&
    (typeof node.value === 'number' || typeof node.value === 'bigint') &&
    Number(node.value) === wanted;

  return is(limit?.limit, 1) && (!offset || is(offset.offset, 0));
}

/** A query of the builder inside an expression as a word that is no column and no call: what it reads says nothing about the select around it. */
class WithoutQueries extends OperationNodeTransformer {
  protected override transformSelectQuery(): SelectQueryNode {
    return RawNode.create(['$'], []) as never;
  }
}

/** An aggregate MySQL knows, called without a schema. With a space before the bracket it would be a stored function. */
const AGGREGATE_CALL =
  /(?<![\w$@.\u0080-\uffff])(?:count|sum|avg|min|max|group_concat|json_arrayagg|json_objectagg|bit_and|bit_or|bit_xor|std|stddev|stddev_pop|stddev_samp|var_pop|var_samp|variance|st_collect)\(/gi;
// MySQL's spaces. To it a no-break space, which `\s` takes for one, is part of a name.
const SPACE = /[ \t\n\r\f\v]/.source;
const MYSQL_NAME = /(?:`(?:[^`]|``)*`|"(?:[^"]|"")*"|[\w$\u0080-\uffff]+)/.source;
/** A string or a comment; or, as the first group, a name with what qualifies it, or one in quotes. The session has `ANSI_QUOTES`. */
const TOKEN = new RegExp(
  // oxlint-disable-next-line regexp/no-super-linear-move -- a `sql.lit()` value reaches it with its quotes in pairs, so the time stays linear; only raw SQL of the app can make it slow
  `'[^'\\\\]*(?:(?:\\\\[\\s\\S]|'')[^'\\\\]*)*'|\\/\\*[\\s\\S]*?\\*\\/|(?:--(?=[\\x01-\\x20\\x7f]|$)|#)[^\\n]*|(?<![@.\\w$\\u0080-\\uffff])(${MYSQL_NAME}(?:${SPACE}*\\.${SPACE}*${MYSQL_NAME})+(?![\\w$\\u0080-\\uffff]|${SPACE}*[.(])|(?:\`(?:[^\`]|\`\`)*\`|"(?:[^"]|"")*")(?!${SPACE}*\\.))`,
  'g',
);

/**
 * SECURITY: MySQL can answer a select with a limit of one and an aggregate with the same 0 or null for every outer row, without an error.
 * Without groups the select has one row anyway, so the limit is left out, but only where the aggregate is proven to be this select's: one
 * over outer columns alone belongs to a grouped outer query, and this select then gives every related row. The limit of a set operation
 * is the whole chain's. Held by `relation-aggregates.test.ts`. Not covered: a subquery built with `db.` below a common table expression
 * that hides a table of the schema. It is compiled by itself, so nothing tells that its table is not the schema's.
 */
function withoutIdleLimit(
  query: OperationNode,
  around: readonly SelectQueryNode[],
  kinds: Kinds,
  written: readonly string[],
): OperationNode {
  if (!SelectQueryNode.is(query) || !limitsToOne(query) || query.groupBy || query.setOperations?.length) return query;

  const own = knownSources(query, kinds, new Set([...written, ...[...around, query].flatMap(cteNames)]));
  // SQL looks for `ref.column` in an outer select too when the own source `ref` lacks the column. A name the schema does not know may be one
  // that a later plugin renames, so it counts while no select around can have a source of that name. Such a plugin changes case and
  // underscores: any other name may be a column of a select that is not known here (a subquery of the app's own is compiled by itself).
  const isOwn = (ref: string | undefined, column: string) =>
    own.some((source) => {
      if (source.columns?.includes(foldIdentifier(column))) return ref === undefined || ref === source.ref;

      return (
        ref === source.ref &&
        source.columns?.some((known) => unscored(known) === unscored(foldIdentifier(column))) !== false &&
        !around.some((outer) => hasUnnamedSource(outer) || sourcesOf(outer).some((other) => other.ref === ref))
      );
    });
  const nodes: OperationNode[] = (query.selections ?? []).map(({ selection }) =>
    AliasNode.is(selection) ? selection.node : selection,
  );

  if (query.having) nodes.push(query.having.having);
  if (!nodes.some((node) => aggregatesHere(node, isOwn))) return query;
  const { limit: _limit, offset: _offset, ...rest } = query;

  return rest;
}

/**
 * Whether the SQL as sent calls an aggregate of the select it stands in: no window, and over a column of that select, `*` or a value. Raw
 * SQL with a query of its own is not read, nor what MySQL may run in `/*!` and `/*+`. A name without table and quotes counts only as the
 * whole argument, since it may be a keyword.
 */
function aggregatesHere(node: OperationNode, isOwn: (ref: string | undefined, column: string) => boolean): boolean {
  if (ReferenceNode.is(node)) return false;
  const text = rawText(RawNode.create(['', ''], [new WithoutQueries().transformNode(node)]), 'mysql');

  if (/\/\*[!+]/.test(text)) return false;
  let code: string;

  try {
    // A column of the select becomes `[]`, which is no SQL outside a string; any other name a word.
    code = text.replace(TOKEN, (_token, name?: string) => {
      if (name === undefined) return ' ';
      const parts = name.match(new RegExp(MYSQL_NAME, 'g'))!.map(unquoted);

      return parts.length < 3 && isOwn(parts.length === 2 ? parts[0] : undefined, parts.at(-1)!) ? '[]' : '$';
    });
  } catch (error) {
    // A literal too large for the pattern: nothing is proven.
    if (error instanceof RangeError) return false;
    throw error;
  }

  // A quote or a comment left open: what follows it cannot be told apart.
  if (/['"`]|\/\*|\b(?:select|table|values|with)\b/i.test(code)) return false;

  return [...code.matchAll(AGGREGATE_CALL)].some(({ 0: call, index }) => {
    const start = index + call.length;
    let end = start;

    for (let depth = 1; end < code.length; end++) {
      if (code[end] === '(') depth++;
      else if (code[end] === ')' && --depth === 0) break;
    }

    const argument = code.slice(start, end).trim();

    return (
      end < code.length &&
      // A function of a schema, with spaces around the dot.
      !code.slice(0, index).trimEnd().endsWith('.') &&
      !/^\)\s*over\b/i.test(code.slice(end)) &&
      (argument.includes('[]') || /^(?:\*|\?|\d+)$/.test(argument) || isOwn(undefined, argument))
    );
  });
}

/** Whether `node` may read the column `of`: in doubt it does. A nested relation is read by its parts, not by the SQL that gathers its rows. */
function readsColumn(node: unknown, of: NamedColumn, relations: ReadonlySet<OperationNode>): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((item) => readsColumn(item, of, relations));

  const operation = node as OperationNode;
  const names = (name: string) => foldIdentifier(name) === foldIdentifier(of.column);

  if (ValueNode.is(operation)) return false;
  if (ReferenceNode.is(operation) && ColumnNode.is(operation.column)) {
    const table = operation.table?.table.identifier.name;

    return (
      names(operation.column.column.name) &&
      (table === undefined || of.ref === undefined || foldIdentifier(table) === foldIdentifier(of.ref))
    );
  }

  if (RawNode.is(operation)) {
    const text = operation.sqlFragments.join(' ');

    return (
      (!relations.has(operation) && (QUERY_WORD.test(text) || foldIdentifier(text).includes(foldIdentifier(of.column)))) ||
      operation.parameters.some((part) => (IdentifierNode.is(part) ? names(part.name) : readsColumn(part, of, relations)))
    );
  }

  return Object.values(node).some((value) => readsColumn(value, of, relations));
}

/** Whether `node` names the column `of` for certain: its table and column, or for one without a table the column alone. */
function namesColumn(node: unknown, of: NamedColumn): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((item) => namesColumn(item, of));

  const operation = node as OperationNode;

  if (ValueNode.is(operation)) return false;
  if (ReferenceNode.is(operation) && ColumnNode.is(operation.column)) {
    return operation.table?.table.identifier.name === of.ref && operation.column.column.name === of.column;
  }

  if (RawNode.is(operation) && of.ref !== undefined) {
    const name = (part: string) => `[\`"]?${part.replace(/[$()*+.?[\\\]^{|}]/g, '\\$&')}[\`"]?`;
    const qualified = new RegExp(`(?<![\\p{L}\\p{N}_$])${name(of.ref)}\\s*\\.\\s*${name(of.column)}(?![\\p{L}\\p{N}_$])`, 'u');

    return qualified.test(rawText(operation, 'mysql'));
  }

  return Object.values(node).some((value) => namesColumn(value, of));
}

/** Whether `node` is or holds a query or raw SQL. An item of an order counts by what it sorts by and by a direction other than `asc` or `desc`. */
function holdsSql(node: unknown): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(holdsSql);

  const operation = node as OperationNode;

  if (ValueNode.is(operation)) return false;
  if (OrderByItemNode.is(operation)) {
    // Kysely writes `asc` and `desc` as raw SQL; any other raw text after the column can hold a query.
    const { direction } = operation;
    const plain = direction !== undefined && RawNode.is(direction) && /^(?:asc|desc)$/.test(direction.sqlFragments.join('?'));

    return holdsSql(operation.orderBy) || (!plain && holdsSql(direction));
  }

  return RawNode.is(operation) || SelectQueryNode.is(operation) || Object.values(node).some(holdsSql);
}

/**
 * Security invariant, MySQL only: a bare column of an outer row in the relation's own select list is what MySQL hands a nested query
 * of that list that reads it, with the value of the row before — another owner's rows. `coalesce()` of the one value is the same
 * value, not the column, and for a column of an outer row one value for the whole list, so it changes no order. An unqualified column
 * of an own source with unknown columns, whose name a source around has, is taken for an outer one: qualify it. Only what another
 * selection, or a query or raw SQL of the order, reads is wrapped, since `coalesce()` changes what a `bit` holds in JSON, and the
 * type number of a `binary`. In the order of the position a window takes no outer column, so there each item that is exactly a column
 * of another table is wrapped. Not covered: raw SQL that reads a selection by its alias; a derived table or a lateral join of the app
 * inside a callback, which is sent as written; an own source under the name of an outer table; an outer column without its table when
 * no source around is known to have it; a callback whose `having()` names the column, where the list keeps it bare as written, since
 * wrapping would change which rows pass; and raw text that is more than the column to us but not to MySQL (`(select users.id limit
 * 1)`, `+users.id`, `/*! … *\/`).
 */
function ownColumns(
  query: OperationNode,
  around: readonly SelectQueryNode[],
  relations: ReadonlySet<OperationNode>,
  kinds: Kinds,
): OperationNode {
  if (!SelectQueryNode.is(query) || !query.selections) return query;

  const own = knownSources(query, kinds);
  const unnamed = hasUnnamedSource(query);
  const coalesce = (node: OperationNode) => FunctionNode.create('coalesce', [node]);
  const list = query.selections;
  let changed = false;
  const selections = list.map((item) => {
    // Widened: the guard below would otherwise narrow the alias out of what follows.
    const selection: OperationNode = item.selection;

    if (isPositionAlias(selection)) {
      const number = selection.node as AggregateFunctionNode;
      const order = number.over!.orderBy!;
      const outer = (node: OperationNode) => {
        const column = orderColumn(node);

        // Without case, unlike a selection: with `lower_case_table_names=1` an own column would be sorted as text.
        return (
          column?.ref !== undefined &&
          !own.some((source) => foldIdentifier(source.ref) === foldIdentifier(column.ref!)) &&
          isOuter(column, own, unnamed, around, kinds)
        );
      };

      if (!order.items.some((by) => outer(by.orderBy))) return item;
      changed = true;
      const items = order.items.map((by) => (outer(by.orderBy) ? { ...by, orderBy: coalesce(by.orderBy) } : by));
      const over = { ...number.over!, orderBy: { ...order, items } };

      return SelectionNode.create({ ...selection, node: { ...number, over } as AggregateFunctionNode });
    }

    const node = AliasNode.is(selection) ? selection.node : selection;
    // Without a name raw SQL and a subquery have no key in the row.
    const name = outputName(selection);
    const column = name === undefined ? undefined : bareColumn(node, relations);

    if (!column || !isOuter(column, own, unnamed, around, kinds)) return item;
    const reads = (reader: unknown) => readsColumn(reader, column, relations);

    // Wrapped, the column would change which rows `having()` lets pass.
    if (namesColumn(query.having, column)) return item;
    // A plain column of the order reads nothing.
    const ordered = query.orderBy?.items.some(({ orderBy }) => holdsSql(orderBy) && reads(orderBy));

    if (!ordered && !list.some((other) => other !== item && reads(other.selection))) return item;
    changed = true;

    return SelectionNode.create(
      AliasNode.is(selection)
        ? { ...selection, node: coalesce(node) }
        : AliasNode.create(coalesce(node), IdentifierNode.create(name!)),
    );
  });

  return changed ? ({ ...query, selections } as SelectQueryNode) : query;
}

/**
 * Security invariant, MySQL only, do not remove: in a grouped select without an aggregate, whatever it is grouped by, a query, raw SQL or
 * the `having()` can read the row before — another owner's rows. `having count(*) >= 0` keeps the groups. It holds for every
 * row, the total of `with rollup` over none included. It is added only to a grouped select: beside a `having()`, and beside a query or
 * raw SQL in the selections (the position's window is one of them) or in `orderBy()`, so any other callback keeps its plan.
 *
 * A single row with an order also gets `row_number() over ()` as the last item of it: with the groups kept, MySQL sorts the rows as they
 * come out of the aggregate, and the queries of the select then read another row's. A window makes it store the rows first. Last, it
 * changes no order, and the items before it keep their aliases, positions and outer columns, which a window's own order does not take.
 * The result of an `intersect()` or an `except()` gets none: MySQL refuses a window in its order.
 */
function keepGroups(query: OperationNode, list: boolean): OperationNode {
  if (!SelectQueryNode.is(query) || !query.groupBy) return query;
  if (!query.having && ![query.selections, query.orderBy].some(holdsSql)) return query;

  const every = BinaryOperationNode.create(MYSQL_COUNT, OperatorNode.create('>='), ValueNode.createImmediate(0));
  const having = query.having ? AndNode.create(ParensNode.create(query.having.having), every) : every;
  const kept: SelectQueryNode = { ...query, having: HavingNode.create(having) };

  // An ordered list is stored first already, by the window of its position.
  if (list || !query.orderBy || query.setOperations?.length) return kept;
  const number = AggregateFunctionNode.cloneWithOver(AggregateFunctionNode.create('row_number'), OverNode.create());

  return SelectQueryNode.cloneWithOrderByItems(kept, [OrderByItemNode.create(number)]);
}

/**
 * The relation's select for MySQL. A list with an order gets `row_number() over (order by …) as "__marmeon_position"` (`dense_rank()` under
 * `distinct`, where equal rows must tie and collapse): MySQL's `json_arrayagg` keeps no order, so the connection sorts by it. Only a relation
 * the plugin records a shape for is converted, so an ordered one anywhere else is refused: it would come back unsorted, with the position in it.
 */
function positioned(query: OperationNode, list: boolean, shaped: boolean): OperationNode {
  if (!SelectQueryNode.is(query)) return query;
  if (query.selections?.some(({ selection }) => fold(outputName(selection) ?? '') === POSITION)) {
    throw new TypeError(
      `A relation cannot select a column named "${POSITION}" on MySQL: Marmeon uses the name to keep the order of the related rows.`,
    );
  }

  if (!list || !query.orderBy) return query;
  if (!shaped) {
    throw new UnsupportedDriverError(withCode('D29', POSITION_UNSELECTED));
  }

  if (query.setOperations?.length) {
    throw new UnsupportedDriverError(
      withCode(
        'D29',
        'An ordered relation that loads a list and is made of an intersect or an except does not run on MySQL: leave the order out, or the set operation.',
      ),
    );
  }

  // A window's order sees no alias of the select, the select's own order does: an item naming one is spelled with what it stands for. MySQL
  // finds an alias in any letter case, so the names are folded as it folds them; two aliases one name then would be a guess, and are refused.
  const aliased = new Map<string, OperationNode[]>();

  for (const { selection } of query.selections ?? []) {
    if (!AliasNode.is(selection) || !IdentifierNode.is(selection.alias)) continue;
    const key = foldIdentifier(selection.alias.name);

    aliased.set(key, [...(aliased.get(key) ?? []), selection.node]);
  }

  const items = query.orderBy.items.map((item) => {
    const by = item.orderBy;
    const name =
      ReferenceNode.is(by) && !by.table && ColumnNode.is(by.column)
        ? by.column.column.name
        : ColumnNode.is(by)
          ? by.column.name
          : undefined;
    const stands = name === undefined ? undefined : aliased.get(foldIdentifier(name));

    if (stands && stands.length > 1) {
      throw new TypeError(
        `An ordered relation orders by "${name}", and on MySQL that names more than one of its selections (their aliases differ only in letter case): give them names that differ in more than that.`,
      );
    }

    return stands ? { ...item, orderBy: stands[0]! } : item;
  });
  const distinct = query.frontModifiers?.some((modifier) => modifier.modifier === 'Distinct') === true;
  const number = AggregateFunctionNode.cloneWithOver(
    AggregateFunctionNode.create(distinct ? 'dense_rank' : 'row_number'),
    OverNode.cloneWithOrderByItems(OverNode.create(), items),
  );

  return SelectQueryNode.cloneWithSelections(query, [
    SelectionNode.create(AliasNode.create(number, IdentifierNode.create(POSITION))),
  ]);
}

function shapeOf(query: SelectQueryNode): Shape {
  const sources = sourcesOf(query);
  const tableOf = (ref: string | undefined) =>
    ref === undefined ? sources[0]?.table : (sources.find((source) => source.ref === ref)?.table ?? ref);
  const values: string[] = [];
  const shape: Shape = { columns: new Map(), relations: new Map(), values };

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
    } else if (key) values.push(key);
  }

  return shape;
}

/** What a plugin added after this one made of each name: `undefined` where one name became two different ones. */
interface Renames {
  readonly tables: Map<string, string | undefined>;
  /** Columns and aliases. */
  readonly names: Map<string, string | undefined>;
}

/**
 * The properties of a statement no shape takes a name from. A plugin may change them: a condition it adds nests the others anew, so
 * their names would pair wrongly.
 */
const UNNAMING: ReadonlySet<string> = new Set([
  'where',
  'having',
  'on',
  'orderBy',
  'groupBy',
  'distinctOn',
  'limit',
  'offset',
  'fetch',
  'top',
  'over',
  'with',
  'schema',
  'frontModifiers',
  'endModifiers',
  'explain',
]);

/**
 * The names `after` has where `before` has others, or `undefined` where the two differ in more than names (outside {@link UNNAMING}):
 * all or nothing, since builders derived from one base share their query id, so the node this plugin passed on may be a sibling's. A
 * sibling that differs only in names is not told apart; this includes the app's own `jsonArrayFrom()` with the same columns. Behind
 * a plugin that adds or reorders selections, the values of a renamed relation stay as the database sent them.
 */
function renamesOf(before: unknown, after: unknown): Renames | undefined {
  const found: Renames = { tables: new Map(), names: new Map() };

  return sameButNames(before, after, found, 'names') ? found : undefined;
}

/** A text the compiler writes into the SQL, as the keys of the JSON object that Kysely's SQLite and MySQL helpers build are. */
function isWrittenText(node: ValueNode): boolean {
  return node.immediate === true && typeof node.value === 'string';
}

/** The walk of {@link renamesOf}: whether `after` is `before` with nothing but names changed, which it collects in `found`. */
function sameButNames(before: unknown, after: unknown, found: Renames, role: keyof Renames): boolean {
  if (before === null || typeof before !== 'object' || after === null || typeof after !== 'object') return before === after;

  if (Array.isArray(before)) {
    return (
      Array.isArray(after) &&
      before.length === after.length &&
      before.every((item, index) => sameButNames(item, after[index], found, role))
    );
  }

  const { kind } = before as { kind?: string };

  if (kind !== (after as { kind?: string }).kind) return false;
  if (kind === 'PrimitiveValueListNode') return true;

  // Any other value is the app's own object, not a part of the statement.
  if (kind === 'ValueNode') {
    const [one, other] = [before as ValueNode, after as ValueNode];

    return isWrittenText(one) || isWrittenText(other)
      ? isWrittenText(one) && isWrittenText(other) && one.value === other.value
      : true;
  }

  if (kind === 'IdentifierNode') {
    const from = (before as IdentifierNode).name;
    const to = (after as IdentifierNode).name;
    const map = found[role];

    map.set(from, map.has(from) && map.get(from) !== to ? undefined : to);

    return true;
  }

  // Its schema is no name a shape uses.
  const inner = kind === 'SchemableIdentifierNode' ? 'tables' : 'names';

  return [...new Set([...Object.keys(before), ...Object.keys(after)])].every(
    (key) =>
      UNNAMING.has(key) ||
      sameButNames((before as Record<string, unknown>)[key], (after as Record<string, unknown>)[key], found, inner),
  );
}

/**
 * `shapes` under the names the statement was sent with, or `undefined` where one of their names has two. A relation's key at the top
 * level is a column name of the result on every driver; a nested key, and a column's, only on Postgres, whose JSON takes the column
 * names (SQLite and MySQL have them as literals).
 */
function renamedShapes(
  shapes: ReadonlyMap<string, Shape>,
  renames: Renames,
  kinds: Kinds,
  driver: Driver,
  nested = false,
): Map<string, Shape> | undefined {
  const renamed = (map: Renames['names'], name: string) => (map.has(name) ? map.get(name) : name);
  const result = new Map<string, Shape>();

  for (const [name, shape] of shapes) {
    const key = !nested || driver === 'pgsql' ? renamed(renames.names, name) : name;
    const columns: Shape['columns'] = new Map();

    for (const [column, source] of shape.columns) {
      const as = driver === 'pgsql' ? renamed(renames.names, column) : column;
      const table = renamed(renames.tables, source.table);
      const own = renamed(renames.names, source.column);

      if (as === undefined || table === undefined || own === undefined) return undefined;
      // A pair the schema does not know, table or column, stays as written.
      columns.set(as, kinds.get(table)?.has(own) ? { table, column: own } : source);
    }

    // A value renamed to the name of a column, on Postgres `count(*) as isDone`, is not that column's.
    for (const value of shape.values) {
      const as = driver === 'pgsql' ? renamed(renames.names, value) : value;

      if (as !== undefined) columns.delete(as);
    }

    const relations = renamedShapes(shape.relations, renames, kinds, driver, true);

    if (key === undefined || !relations) return undefined;
    result.set(key, { columns, relations, values: shape.values });
  }

  return result;
}

/** A copy of `shapes` that converts no column of one of `names`, at any depth: the maps are shared between compiles. */
function withoutColumns(shapes: ReadonlyMap<string, Shape>, names: ReadonlySet<string>): Map<string, Shape> {
  return new Map(
    [...shapes].map(([key, { columns, relations, values }]) => [
      key,
      {
        columns: new Map([...columns].filter(([column]) => !names.has(column))),
        relations: withoutColumns(relations, names),
        values,
      },
    ]),
  );
}

function convertRow(row: Record<string, unknown>, shapes: Map<string, Shape>, metadata: Conversion, driver: Driver): void {
  for (const [key, shape] of shapes) {
    let value = row[key];

    // SQLite loses the JSON subtype at a subquery boundary: a relation inside a relation arrives as JSON text. On Postgres it never does.
    if (driver === 'sqlite' && typeof value === 'string') row[key] = value = JSON.parse(value);
    if (Array.isArray(value)) {
      if (driver === 'mysql') sortByPosition(value);
      for (const item of value) convertNested(item, shape, metadata, driver);
    } else if (value && typeof value === 'object') convertNested(value as Record<string, unknown>, shape, metadata, driver);
  }
}

/** What the nested values are converted by: the kind of each column, and the type the database reports for it. */
interface Conversion {
  readonly kinds: ReadonlyMap<string, ReadonlyMap<string, Kind>>;
  readonly types: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

/** Puts the rows of an ordered relation on MySQL in the order of their `__marmeon_position` and removes it; a list without one (unordered) stays as it came. */
function sortByPosition(rows: unknown[]): void {
  const place = (row: unknown) =>
    row !== null && typeof row === 'object' ? (row as Record<string, unknown>)[POSITION] : undefined;

  if (!rows.every((row) => typeof place(row) === 'number')) return;
  rows.sort((a, b) => (place(a) as number) - (place(b) as number));
  for (const row of rows) delete (row as Record<string, unknown>)[POSITION];
}

function convertNested(object: Record<string, unknown>, shape: Shape, metadata: Conversion, driver: Driver): void {
  for (const [key, { table, column }] of shape.columns) {
    const kind = metadata.kinds.get(table)?.get(column);

    if (kind && key in object) object[key] = convert(object[key], kind, driver, metadata.types.get(table)?.get(column));
  }

  convertRow(object, shape.relations, metadata, driver);
}

/** MySQL's binary types as the catalog reports them (`longblob`, `varbinary(16)`), and the one a projected column has (`bytea`). */
const BINARY = /^(?:(?:tiny|medium|long)?blob|(?:var)?binary(?:\(\d+\))?|bytea)$/;
/** How `json_object` writes a binary column: the base64 of its bytes behind the type's number. */
const BASE64 = /^base64:type\d+:([A-Za-z0-9+/]*={0,2})$/;

function convert(value: unknown, kind: Kind, driver: Driver, type?: string): unknown {
  if (value === null || value === undefined) return value;
  if (kind === 'boolean') return typeof value === 'number' ? value !== 0 : value;
  // On Postgres json_agg/to_json embed the value as JSON and `pg` parses it: a string here is a JSON string scalar, not text to parse again.
  if (kind === 'json') return driver === 'sqlite' && typeof value === 'string' ? JSON.parse(value) : value;
  if (kind === 'timestamp') return typeof value === 'string' ? isoTimestamp(value) : value;
  if (typeof kind === 'object') return typeof value === 'number' ? value.toFixed(kind.decimal) : value;
  // Postgres writes bytes into JSON as `\x…` text; MySQL's form is turned into that one, by the column's type: a text column may hold any string.
  if (driver === 'mysql' && type !== undefined && BINARY.test(type) && typeof value === 'string') {
    const encoded = BASE64.exec(value)?.[1];

    if (encoded !== undefined) return `\\x${Buffer.from(encoded, 'base64').toString('hex')}`;
  }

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
