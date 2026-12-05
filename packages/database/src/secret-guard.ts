import { withCode } from '@marmeon/core/internal';
import {
  AliasNode,
  ColumnNode,
  CommonTableExpressionNameNode,
  CommonTableExpressionNode,
  FromNode,
  FunctionNode,
  JoinNode,
  ListNode,
  IdentifierNode,
  ParensNode,
  RawNode,
  ReferenceNode,
  ReturningNode,
  SelectAllNode,
  SelectionNode,
  SelectQueryNode,
  TableNode,
  UsingNode,
  ValueNode,
  ValuesNode,
  WithNode,
  type AggregateFunctionNode,
  type ColumnUpdateNode,
  type DeleteQueryNode,
  type InsertQueryNode,
  type JoinType,
  type MergeQueryNode,
  type OperationNode,
  type RootOperationNode,
  type SetOperationNode,
  type UpdateQueryNode,
} from 'kysely';
import type { SchemaMetadata } from './metadata.ts';
import { childrenOf, EXPECTED_KINDS, STATEMENT_SHAPES, type Mode } from './secret-guard-nodes.ts';
import { MANY, ONE, SECRET } from './placeholders.ts';

// A secret column leaves the database only where a query asks for it with `secret()`. Every source of a query — a table, a common
// table expression, a subquery — carries the secret columns it outputs; any reference to one of them, or to a whole row of a source
// that carries one, is refused unless its selection is `secret()`, at every level that passes it on, and never in a relation.
// A `selectAll()` of a table the migrations know is spelled out as the columns they know, without the secret ones — also where the table
// has none: a column that a newer migration added (and may have marked secret) is not one this process has heard of. A table no migration
// created stays `*`: there is nothing to enforce on it.
// Names are compared without ASCII case, as SQLite does (`TOKEN` is `token` there); names in scope that differ only in case are
// refused, since Postgres tells them apart.
// On MySQL, which folds names by Unicode rules the guard does not imitate (`İ` is `i`, the Kelvin sign is `k`), a name with a character
// outside ASCII is trusted only as exactly the name of a column or source in scope, and an ASCII name only where no secret column in
// scope may be read as it; any other is refused (`#unicode`).

/**
 * What a select (a subquery, a common table expression) outputs: its columns by position (`undefined` for one without a name), and
 * which names carry a secret. `known` is false when its width is not: a `selectAll()` of a table the metadata does not know.
 */
interface Output {
  readonly names: readonly (string | undefined)[];
  /** Folded ({@link fold}), like every set of secret columns here. */
  readonly secret: ReadonlySet<string>;
  readonly known: boolean;
  /** A statement's `returning` as a common table expression: not followed. */
  readonly untyped?: boolean;
}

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

/** @internal — whether a join of this type may refer to the tables before it; throws for a join type the guard does not know. */
export function isLateral(joinType: string): boolean {
  // `hasOwn`: a type named like an Object method (`constructor`) is no entry.
  if (!Object.hasOwn(LATERAL, joinType)) {
    throw new Error(withCode('D10', `The secret guard does not know the join type ${JSON.stringify(joinType)}, so it cannot tell which tables the joined one sees — the query was not sent. Report it as a bug. See docs/migrations.md#secret-columns.`));
  }
  return LATERAL[joinType as JoinType];
}

/** Whether a raw node is `column = <bound value>`, the text `secretEquals()` makes. */
function isBoundComparison(node: RawNode): boolean {
  const [column, value] = node.parameters;
  return (
    node.sqlFragments.length === 3 && node.sqlFragments[0] === '' && node.sqlFragments[1] === ' = ' && node.sqlFragments[2] === '' && node.parameters.length === 2 &&
    ReferenceNode.is(column!) && ColumnNode.is(column.column) && ValueNode.is(value!) && value.immediate !== true
  );
}

/** The refusal of something where the guard expected another node: it is never skipped, and never read for a name it happens to carry. */
function wrongNode(what: string, node: unknown): Error {
  const kind = (node as { kind?: unknown } | null | undefined)?.kind;
  return new Error(withCode('D10', `This query holds ${typeof kind === 'string' ? `a ${kind}` : 'something that is no node'} where the secret guard expects ${what}, so it cannot check it for secret columns — the query was not sent. Report it as a bug. See docs/migrations.md#secret-columns.`));
}

/**
 * What `node` is when it is only a name: the node itself for a column, an identifier or a reference (whose column the caller checks), and the one node inside
 * the text `sql.id()` and `sql.ref()` make (a raw node with empty text around a single identifier or reference). `undefined` for anything else.
 */
function namesOnly(node: unknown): OperationNode | undefined {
  if (ColumnNode.is(node as OperationNode) || IdentifierNode.is(node as OperationNode) || ReferenceNode.is(node as OperationNode)) return node as OperationNode;
  if (RawNode.is(node as OperationNode)) {
    const { sqlFragments, parameters } = node as RawNode;
    const [only] = parameters;
    if (parameters.length === 1 && sqlFragments.every((fragment) => fragment === '') && (IdentifierNode.is(only!) || (ReferenceNode.is(only!) && ColumnNode.is(only.column)))) return only;
  }
  return undefined;
}

/**
 * The name an alias gives: an identifier, or the text `sql.id('x')` makes (a raw node with nothing around one identifier but dots).
 * `undefined` for any other node, whose raw text is read like a value. An alias of several names (`sql.id('a', 'b')`, "a"."b") is none:
 * it is refused. Where the alias is a table's or a subquery's, `undefined` is refused as well, since the name it is called by is unknown.
 */
function aliasOf(alias: unknown): string | undefined {
  if (IdentifierNode.is(alias as OperationNode)) return identifier(alias);
  if (!RawNode.is(alias as OperationNode)) return undefined;
  const { sqlFragments, parameters } = alias as RawNode;
  if (parameters.length === 0 || !parameters.every((parameter) => IdentifierNode.is(parameter)) || !sqlFragments.every((fragment) => fragment === '' || fragment === '.')) return undefined;
  if (parameters.length > 1) throw new Error(withCode('D10', 'This query gives something an alias of several names ("a"."b"), which no table or column has, so the check for secret columns cannot tell what it names — the query was not sent. Use one name. See docs/migrations.md#secret-columns.'));
  return identifier(parameters[0]);
}

/** The name an identifier holds. Every name the guard reads comes out of the node a builder makes, kind by kind: a node of another kind that carries the same properties is refused. */
function identifier(node: unknown): string {
  if (!IdentifierNode.is(node as OperationNode) || typeof (node as IdentifierNode).name !== 'string') throw wrongNode('an identifier', node);
  return (node as IdentifierNode).name;
}

/** The name of a column node. */
function columnName(node: unknown): string {
  if (!ColumnNode.is(node as OperationNode)) throw wrongNode('a column', node);
  return identifier((node as ColumnNode).column);
}

/** The schema and the name of a table node. */
function tableParts(node: unknown): { readonly schema: string | undefined; readonly name: string } {
  if (!TableNode.is(node as OperationNode)) throw wrongNode('a table', node);
  const { table } = node as TableNode;
  if ((table as { kind?: unknown } | undefined)?.kind !== 'SchemableIdentifierNode') throw wrongNode('a name of a table', table);
  return { schema: table.schema === undefined ? undefined : identifier(table.schema), name: identifier(table.identifier) };
}

/** The qualifier and the column of a reference: its column is a column or `*`, its table a table node. */
function referenceParts(node: ReferenceNode): { readonly qualifier: string | undefined; readonly column: string | undefined } {
  const { column, table } = node;
  if (!ColumnNode.is(column) && !SelectAllNode.is(column)) throw wrongNode('a column or *', column);
  return { qualifier: table === undefined ? undefined : tableParts(table).name, column: SelectAllNode.is(column) ? undefined : columnName(column) };
}

/** The expressions of the generated columns in DDL, and the names of the columns it declares. */
function collectColumns(node: unknown, expressions: unknown[], declared: string[]): void {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectColumns(item, expressions, declared);
    return;
  }
  const kind = (node as { kind?: unknown }).kind;
  if (kind === 'GeneratedNode' && (node as { expression?: unknown }).expression !== undefined) expressions.push((node as { expression: unknown }).expression);
  if (kind === 'ColumnDefinitionNode') declared.push(columnName((node as { column: unknown }).column));
  for (const value of childrenOf(node)) collectColumns(value, expressions, declared);
}

/** The node inside parentheses, however many pairs there are: Kysely wraps an operand of a set operation or an insert's select in them. */
function unwrapParens(node: OperationNode | undefined): OperationNode | undefined {
  while (node !== undefined && ParensNode.is(node)) node = node.node;
  return node;
}

/** The longest name Postgres keeps: it cuts a longer one, so two names that differ only after it are one. */
const MAX_NAME_BYTES = 63;

/** What a FROM item is, with or without an alias: a table, a subquery, a function call, or anything else (raw SQL, parentheses). */
function itemKind(item: OperationNode): 'table' | 'subquery' | 'function' | 'other' {
  const node = unwrapParens(AliasNode.is(item) ? item.node : item)!;
  if (TableNode.is(node)) return 'table';
  if (SelectQueryNode.is(node)) return 'subquery';
  return FunctionNode.is(node) || node.kind === 'AggregateFunctionNode' ? 'function' : 'other';
}

/**
 * The slots the guard reads by property name hold the node a builder makes there, kind by kind: a raw node that carries the same
 * properties would be written by the compiler as text with whatever it holds, and nothing would have been read of it.
 */
function listOf(value: unknown, is: (node: OperationNode) => boolean, what: string): any[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw wrongNode(`a list of ${what}`, value);
  for (const item of value) if (!is(item)) throw wrongNode(what, item);
  return value;
}
const joinsOf = (joins: unknown): JoinNode[] => listOf(joins, (node) => JoinNode.is(node), 'a join');
const selectionsOf = (selections: unknown): SelectionNode[] => listOf(selections, (node) => SelectionNode.is(node), 'a selection');
/** The tables of a FROM clause, which is a FROM clause. */
function fromsOf(from: unknown): OperationNode[] {
  if (from === undefined) return [];
  if (!FromNode.is(from as OperationNode)) throw wrongNode('a FROM clause', from);
  return listOf((from as FromNode).froms, () => true, 'a table');
}
/** The selections of a returning clause, which is a returning clause. */
function returnedBy(returning: unknown): SelectionNode[] {
  if (!ReturningNode.is(returning as OperationNode)) throw wrongNode('a returning clause', returning);
  return selectionsOf((returning as ReturningNode).selections);
}

/** The table of a DELETE's `using`, which is a USING clause. */
function usedBy(using: unknown): OperationNode[] {
  if (using === undefined) return [];
  if (!UsingNode.is(using as OperationNode)) throw wrongNode('a USING clause', using);
  return listOf((using as UsingNode).tables, () => true, 'a table');
}
/** The `using` of a merge, which is a join. */
function mergeUsing(using: unknown): JoinNode | undefined {
  if (using === undefined) return undefined;
  if (!JoinNode.is(using as OperationNode)) throw wrongNode('a join', using);
  return using as JoinNode;
}

/** The tables of a select's FROM clause and joins, each with whether it is a lateral join. */
function fromItems(froms: readonly OperationNode[] | undefined, joins: readonly JoinNode[] | undefined): { table: OperationNode; lateral: boolean }[] {
  return [
    ...(froms ?? []).map((table) => ({ table, lateral: false })),
    ...(joins ?? []).map((join) => ({ table: join.table, lateral: isLateral(join.joinType) })),
  ];
}

/** A table, common table expression or subquery a select reads from, under the name it is referred to by. */
interface Source {
  readonly ref: string;
  /** A table of the migrations, by name. */
  readonly table?: string;
  /** Its output columns — `undefined` when they are not known (a table nobody migrated, a view). */
  readonly names?: readonly (string | undefined)[];
  readonly secret: ReadonlySet<string>;
  /** Raw SQL or a function in FROM: its columns cannot be checked. */
  readonly untyped?: boolean;
  /** A `selectAll()` of it is spelled out as `names`: a table of the migrations the guard can name the columns of. */
  readonly spelled?: boolean;
  /**
   * A table the migrations do not list and no common table expression is. On SQLite it may be a table function (`json_each`) or a
   * virtual table of an extension, whose hidden columns take values from the conditions of the statement; the guard cannot ask SQLite's
   * catalog which, so every such table counts.
   */
  readonly unlisted?: boolean;
  /** A name that names no source in scope and no common table expression, taken as a table of that name. */
  readonly unplaced?: boolean;
}

/** The schemas of the database's own catalog: no table of the migrations is in one, whatever its name. */
const CATALOG_SCHEMAS: ReadonlySet<string> = new Set(['pg_catalog', 'information_schema']);

const FUNCTION_NAME = /^[A-Za-z_][A-Za-z0-9_.]*$/;

/** How the guard treats a statement kind: `reads` is checked as a select, `writes` as a write, the rest only for the selects inside. */
type RootKind = 'reads' | 'writes' | 'schema' | 'raw';

/**
 * Every statement kind Kysely compiles, classified. `satisfies` makes a kind Kysely adds a compile error here, and {@link rootKind}
 * refuses one that still gets through at runtime (a plugin's node, a newer Kysely than the types): an unknown statement is never
 * passed on unchecked.
 */
const ROOTS = {
  SelectQueryNode: 'reads',
  InsertQueryNode: 'writes',
  UpdateQueryNode: 'writes',
  DeleteQueryNode: 'writes',
  MergeQueryNode: 'writes',
  AlterTableNode: 'schema',
  AlterTypeNode: 'schema',
  CreateIndexNode: 'schema',
  CreateSchemaNode: 'schema',
  CreateTableNode: 'schema',
  CreateTypeNode: 'schema',
  CreateViewNode: 'schema',
  DropIndexNode: 'schema',
  DropSchemaNode: 'schema',
  DropTableNode: 'schema',
  DropTypeNode: 'schema',
  DropViewNode: 'schema',
  RefreshMaterializedViewNode: 'schema',
  // `sql` raw SQL: its text cannot be checked, only the expressions it is given.
  RawNode: 'raw',
} as const satisfies Record<RootOperationNode['kind'], RootKind>;

/** @internal — how the secret guard treats `node`; throws for a statement kind it does not know. */
export function rootKind(node: { readonly kind: string }): RootKind {
  // `hasOwn`: a kind named like an Object method (`constructor`) is no entry.
  if (!Object.hasOwn(ROOTS, node.kind)) {
    throw new Error(withCode('D10', `The secret guard does not know the statement ${node.kind}, so it cannot check it for secret columns — it is refused. Classify it in secret-guard.ts.`));
  }
  return ROOTS[node.kind as keyof typeof ROOTS];
}

/** What the guard changes: selections spelled out without secret columns, by the select (or returning) they belong to. */
export type Spelled = ReadonlyMap<OperationNode, readonly SelectionNode[]>;

/**
 * A `secret()` as the connection compiles it: the column with a comment in front that marks the ask. Transformers copy a raw
 * node's text, so a query this one is compiled into as a subquery (a builder's plugins run on it first) still sees the ask.
 */
const ASKED = '/* secret() */ ';

/** @internal — the column a `secret()` asked for, compiled as itself. */
export function asked(reference: OperationNode): RawNode {
  return RawNode.create([ASKED, ''], [reference]);
}

/**
 * Whether a selection reads a column with `secret()` — as written, or as the connection compiled it. For code that builds on a
 * query's own selections, such as a data table: such a value is never one of its columns. See `docs/migrations.md#secret-columns`.
 */
export function isSecretSelection(selection: OperationNode): boolean {
  return askedOf(selection) !== undefined;
}

/** The column inside a `secret()` — before the connection compiled it, or after. */
function askedOf(node: OperationNode): OperationNode | undefined {
  if (AliasNode.is(node)) node = node.node;
  if (FunctionNode.is(node) && node.func === SECRET) return node.arguments[0];
  if (RawNode.is(node) && node.sqlFragments.length === 2 && node.sqlFragments[0] === ASKED && node.sqlFragments[1] === '') return node.parameters[0];
  return undefined;
}

/**
 * Checks `root` against the secret columns of the schema and returns where `selectAll()` of a source that carries a secret column
 * must be spelled out without it, at every depth. Throws when the query reads a secret column it did not ask for with `secret()`,
 * a whole row of a source that carries one, a secret column in a relation, or a source it cannot check.
 */
export function guardSecrets(root: RootOperationNode, metadata: SchemaMetadata): Spelled {
  const guard = new Guard(metadata);
  guard.root(root);
  // SQLite flattens derived tables and common table expressions, and moves a condition into a table function wherever it stands: when a
  // table the migrations do not list occurs at any depth of the statement, the statement is checked again with every condition read.
  if (guard.unlisted === undefined) return guard.spelled;
  const strict = new Guard(metadata, guard.unlisted);
  strict.root(root);
  return strict.spelled;
}

class Guard {
  readonly #metadata: SchemaMetadata;
  readonly spelled = new Map<OperationNode, readonly SelectionNode[]>();
  /** The sources of the selects around the node being checked — innermost last. */
  readonly #scopes: Source[][] = [];
  /** The common table expressions in scope, by name — innermost last. */
  readonly #ctes: Map<string, Output>[] = [];
  /** The relation being checked (its label). */
  #relation: string | undefined;

  /**
   * The sources of the selects whose FROM item or set-operation part is being checked, when that item is no lateral one: a derived
   * table, or a later part of a union, does not see them, so a qualified name inside it resolves in the selects around — never to
   * these. An unqualified name, and names that differ only in case, still count them: those checks stay as strict as they are.
   */
  readonly #hidden: Source[][] = [];
  /** How many tables' DDL the scan is inside: a generated column is read there, and refused anywhere else. */
  #ddl = 0;

  /** The table each statement being checked writes — innermost last. */
  readonly #targets: (Source | undefined)[] = [];

  readonly #tables: ReadonlyMap<string, Table>;
  readonly #mysql: boolean;
  /** The output aliases of the select whose `group by`, `having` and `order by` are being checked: MySQL looks a name up in them. */
  #outputs: ReadonlySet<string> | undefined;

  /** The first table the migrations do not list that a statement on SQLite names, at any depth; `undefined` on another database. */
  unlisted: string | undefined;
  /** Set for the second pass over a statement that names one: every condition is read like a selection. */
  readonly #fedBy: string | undefined;
  /** Above zero while the conditions of a statement are read: a comparison of a column with a bound value hands nothing out. */
  #conditions = 0;

  constructor(metadata: SchemaMetadata, fedBy?: string) {
    this.#metadata = metadata;
    this.#mysql = metadata.driver === 'mysql';
    this.#tables = tablesOf(metadata);
    this.#fedBy = fedBy;
  }

  root(node: RootOperationNode): void {
    const kind = rootKind(node);
    // SECURITY: the compiler writes an explain's format unescaped; the builder types it, a cast or a plugin need not.
    const format = (node as { explain?: { format?: unknown } }).explain?.format;
    if (format !== undefined && (typeof format !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(format))) {
      throw new Error(withCode('D10', `The explain format ${JSON.stringify(format)} is no plain identifier, and the compiler writes it into the statement as it is — the query was not sent.`));
    }
    if (kind === 'reads') this.#select(node as SelectQueryNode);
    else if (kind === 'writes') this.#write(node as InsertQueryNode);
    else this.#scan(node);
  }

  /**
   * A generated column's expression (`generatedAlwaysAs(sql.ref('password'))`) is read like a selection, with the table as a source:
   * its rows hold what the expression computes from the table's columns, and the columns the statement declares count as the table's.
   */
  #generated(node: OperationNode): void {
    const table = (node as { table?: OperationNode }).table;
    if (!table || !TableNode.is(table)) return;
    const expressions: unknown[] = [];
    const declared: string[] = [];
    collectColumns(node, expressions, declared);
    if (expressions.length === 0) return;
    const name = tableParts(table).name;
    // MySQL may take a new name for a table of the migrations that has secret columns (`İ` is `i`): the expressions would read that one.
    if (this.#mysql && !this.#metadata.kinds.has(name)) {
      const other = this.#secretTableLike(name);
      if (other) this.#unicode(name, other);
    }
    const known = this.#table(name);
    const sources: Source[] = [{ ref: name, table: name, names: [...(known?.names ?? []), ...declared], secret: known?.secret ?? new Set() }];
    this.#scopes.push(sources);
    try {
      for (const expression of expressions) this.#read(expression);
    } finally {
      this.#scopes.pop();
    }
  }

  /**
   * The select a table or a view is made from (`createTable().as(select)`, `createView().as(select)`) is rows copied into a table that
   * is readable: a secret column in its output is refused, as an insert refuses it. What is not a select is read as it stands.
   */
  #copiedInto(node: { selectQuery?: unknown }): void {
    const query = unwrapParens(node.selectQuery as OperationNode | undefined);
    if (query === undefined) return;
    if (!SelectQueryNode.is(query)) return this.#read(query);
    const output = this.#select(query);
    if (output.secret.size) this.#refuse(`${[...output.secret].join(', ')} of a subquery, copied into a table`);
  }

  /** Refuses a property of a statement that the guard has no rule for, and returns what it does with the others. */
  #shape(node: object, kind: keyof typeof STATEMENT_SHAPES): Readonly<Record<string, Mode>> {
    const shape: Readonly<Record<string, Mode>> = STATEMENT_SHAPES[kind];
    for (const [key, value] of Object.entries(node)) {
      if (key === 'kind' || value === undefined || Object.hasOwn(shape, key)) continue;
      throw new Error(withCode('D10', `The secret guard does not know the property ${JSON.stringify(key)} of ${kind}, so it cannot check what it holds for secret columns — the query was not sent. Report it as a bug. See docs/migrations.md#secret-columns.`));
    }
    // What a property holds is the kind of node a builder puts there, not a node that merely carries the same properties.
    for (const [key, expected] of Object.entries(EXPECTED_KINDS[kind])) {
      const value = (node as Record<string, unknown>)[key];
      if (value === undefined || expected === '*' || (Array.isArray(expected) && expected[0] === '*')) {
        if (value !== undefined && Array.isArray(expected) && !Array.isArray(value)) throw wrongNode(`a list of nodes in ${key}`, value);
        continue;
      }
      if (Array.isArray(expected)) {
        if (!Array.isArray(value)) throw wrongNode(`a list of ${expected[0]} in ${key}`, value);
        for (const item of value) if ((item as { kind?: unknown } | null)?.kind !== expected[0]) throw wrongNode(`${expected[0]} in ${key}`, item);
      } else if ((value as { kind?: unknown } | null)?.kind !== expected) {
        throw wrongNode(`${expected} in ${key}`, value);
      }
    }
    return shape;
  }

  /** The properties of `node` that the guard treats the way `mode` says, as a list of values to read or scan. */
  #parts(node: object, shape: Readonly<Record<string, Mode>>, mode: Mode, except: readonly string[] = []): unknown[] {
    return Object.entries(node).flatMap(([key, value]) => (shape[key] === mode && !except.includes(key) && value !== undefined ? [value] : []));
  }

  #select(node: SelectQueryNode): Output {
    const shape = this.#shape(node, 'SelectQueryNode');
    const ctes = this.#with(node.with);
    const sources: Source[] = [];
    this.#scopes.push(sources);
    const outer = this.#outputs;
    this.#outputs = undefined;
    try {
      const joins = joinsOf(node.joins);
      const items = fromItems(fromsOf(node.from), joins);
      const added = items.map(({ table, lateral }) => this.#addItem(sources, table, lateral));
      const conditions = [joins.map((join) => join.on), node.where];
      const fed = this.#sqliteRules(sources, items.map(({ table }) => table), added) || this.#fedBy !== undefined;
      if (fed) this.#readConditions([...conditions, node.having], sources);
      else this.#scan(conditions);
      // The rest of the select hands no value out: a modifier is raw SQL that may (`modifyFront`, `modifyEnd`), so it is read.
      this.#scan(this.#parts(node, shape, 'scan', ['where', 'groupBy', 'having', 'orderBy']));
      // `group by`, `having` and `order by` may name an output alias of the select (MySQL looks one up there).
      this.#outputs = this.#aliasesOf(node.selections ?? []);
      this.#scan([node.groupBy, node.having, node.orderBy]);
      this.#outputs = undefined;
      this.#read(this.#parts(node, shape, 'read'));
      const output = this.#selections(node, selectionsOf(node.selections), sources);
      // The parts of a union see none of the first part's sources: a name in one resolves in the selects around the compound.
      this.#hidden.push(sources);
      try {
        for (const operation of listOf(node.setOperations, (candidate) => candidate.kind === 'SetOperationNode', 'a set operation') as SetOperationNode[]) {
          this.#union(output, this.#operand(operation.expression));
        }
      } finally {
        this.#hidden.pop();
      }
      return output;
    } finally {
      this.#outputs = outer;
      this.#scopes.pop();
      if (ctes) this.#ctes.pop();
    }
  }

  /** The names a select gives its columns with `as`. */
  #aliasesOf(selections: readonly SelectionNode[]): ReadonlySet<string> {
    const names = new Set<string>();
    for (const { selection } of selections) {
      const name = AliasNode.is(selection) ? outputName(selection) : undefined;
      if (name !== undefined) names.add(name);
    }
    return names;
  }

  /**
   * What SQLite does with the items of a FROM that the other databases do not. A table function sees every item, the ones after it
   * too: once they are all known, a function or raw item is read again — among the others, not among itself, whose name its own text
   * may use. And a table function takes values for its hidden columns from the conditions of the statement: they are to be read like
   * selections, which this returns. Used for a select, and for the FROM and joins of any statement that writes.
   */
  #sqliteRules(sources: Source[], tables: readonly OperationNode[], added: readonly Source[]): boolean {
    if (this.#metadata.driver !== 'sqlite') return false;
    tables.forEach((table, at) => {
      if (itemKind(table) === 'table' || itemKind(table) === 'subquery') return;
      // The slot that holds `sources`: a write has the rows of an upsert or a returning clause after it.
      const scope = this.#scopes.lastIndexOf(sources);
      this.#scopes[scope] = sources.filter((source) => source !== added[at]);
      try {
        this.#source(table);
      } finally {
        this.#scopes[scope] = sources;
      }
    });
    return sources.some((source) => source.unlisted);
  }

  /**
   * Reads the conditions of a statement like selections, as SQLite may feed them into a table function. A comparison of a column with
   * a value that is bound (`secretEquals()`) is none that hands the column out: the value is what the caller gave, and the only way
   * the column reaches a function is a condition that names it, which is read.
   */
  #readConditions(conditions: readonly unknown[], sources: readonly Source[]): void {
    const by = this.#fedBy ?? ((found) => found?.table ?? (found?.ref || undefined))(sources.find((source) => source.unlisted)) ?? 'a function or raw item';
    this.#conditions += 1;
    try {
      this.#read(conditions);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('[marmeon:D9]') && !error.message.includes('A condition is read like a selection here')) {
        throw new Error(`${error.message} A condition is read like a selection here: \`${by}\` may be a table function, which SQLite feeds from a condition.`, { cause: error });
      }
      throw error;
    } finally {
      this.#conditions -= 1;
    }
  }

  /**
   * What an operand of a set operation outputs. Kysely wraps one in parentheses (`unionAll((eb) => eb.parens(…))`): the select
   * inside is checked, and its `selectAll()` spelled out, like any other. Any other operand is read, and its width is not known.
   */
  #operand(expression: OperationNode): Output {
    const inner = unwrapParens(expression);
    if (inner !== undefined && SelectQueryNode.is(inner)) return this.#select(inner);
    this.#read(expression);
    return { names: [], secret: new Set(), known: false };
  }

  /**
   * A union's (intersect's, except's) columns are the first select's, by position: a column of either part that carries a secret
   * carries it in the result. A part of unknown width cannot be lined up with one that carries a secret.
   */
  #union(output: MutableOutput, other: Output): void {
    if (output.secret.size === 0 && other.secret.size === 0) {
      if (!other.known) output.known = false;
      return;
    }
    if (!output.known || !other.known || output.names.length !== other.names.length) {
      throw new Error(
        withCode('D10', `${this.#relation ?? 'This query'} combines a select that passes on a secret column with one whose columns are not known (a selectAll() ` +
          'of a table the migrations did not create, such as a view), so they cannot be lined up. Name the columns of both. See docs/migrations.md#secret-columns.'),
      );
    }
    other.names.forEach((name, at) => {
      if (name === undefined || !other.secret.has(fold(name))) return;
      const own = output.names[at];
      if (own === undefined) this.#refuse(`${name} of a union, under no name`);
      output.secret.add(fold(own));
    });
  }

  #write(node: InsertQueryNode | UpdateQueryNode | DeleteQueryNode | MergeQueryNode): MutableOutput | undefined {
    const shape = this.#shape(node, node.kind);
    // The compiler visits it as a node: it is the keyword node it is meant to be, and nothing else.
    if (node.kind === 'InsertQueryNode' && node.orAction !== undefined && ((node.orAction as { kind?: unknown }).kind !== 'OrActionNode' || typeof node.orAction.action !== 'string')) throw wrongNode('an `or` keyword', node.orAction);
    const ctes = this.#with(node.with);
    // A table written is a source of its own; MySQL's multi-table update names several in a list.
    const tableItems = (table: OperationNode | undefined): (OperationNode | undefined)[] => (table !== undefined && ListNode.is(table) ? [...table.items] : [table]);
    const items =
      node.kind === 'InsertQueryNode'
        ? [node.into]
        : node.kind === 'UpdateQueryNode'
          ? [...tableItems(node.table), ...fromsOf(node.from), ...joinsOf(node.joins).map((join) => join.table)]
          : node.kind === 'MergeQueryNode'
            ? [node.into, mergeUsing(node.using)?.table]
            : [...fromsOf(node.from), ...usedBy(node.using), ...joinsOf(node.joins).map((join) => join.table)];
    const sources: Source[] = [];
    this.#scopes.push(sources);
    // `excluded` of an upsert is the row that was to be inserted, `old` and `new` of a `returning` are the row before and after: they
    // carry the secret columns of the table written.
    const rows: Source[] = [];
    this.#scopes.push(rows);
    this.#targets.push(undefined);
    try {
      const added: Source[] = [];
      for (const item of items) if (item) added.push(this.#add(sources, this.#source(item)));
      this.#targets[this.#targets.length - 1] = sources[0];
      // SQLite's table functions: the FROM and joins of any statement that writes are read as a select's are.
      const fed = this.#sqliteRules(sources, items.filter((item): item is OperationNode => item !== undefined), added);
      if (fed || this.#fedBy !== undefined) this.#readConditions([node.kind === 'MergeQueryNode' ? undefined : (node as { where?: unknown }).where, 'joins' in node ? joinsOf(node.joins).map((join) => join.on) : undefined], sources);
      const target = sources[0];
      if (target) {
        const { names: columns, secret } = target;
        const row = (ref: string) => ({ ref, ...(target.table ? { table: target.table } : {}), ...(columns ? { names: columns } : {}), secret });
        if (node.kind === 'InsertQueryNode' && node.onConflict) rows.push(row('excluded'));
        if ('returning' in node && node.returning) for (const ref of ['old', 'new']) if (!sources.some((source) => fold(source.ref) === ref)) rows.push(row(ref));
      }
      const { returning } = node as typeof node & { returning?: ReturningNode };
      // An insert's values are checked as rows (`#copy`); a merge's using clause is a source whose `on` is a part to scan.
      if (node.kind === 'InsertQueryNode') {
        if (this.#mysql && target) for (const column of node.columns ?? []) this.#exactTarget(target, columnName(column));
        this.#copy(node);
      }
      const handled = ['returning', 'with', 'values', 'using'];
      const parts = [...this.#parts(node, shape, 'scan', handled), ...this.#parts(node, shape, 'source', handled)];
      if (node.kind === 'MergeQueryNode' && node.using) parts.push(mergeUsing(node.using)!.on);
      if (node.kind === 'DeleteQueryNode' && node.using) {
        usedBy(node.using);
        parts.push(node.using);
      }
      this.#scan(parts);
      this.#read(this.#parts(node, shape, 'read'));
      return returning ? this.#selections(returning, returnedBy(returning), sources) : undefined;
    } finally {
      this.#targets.pop();
      this.#scopes.pop();
      this.#scopes.pop();
      if (ctes) this.#ctes.pop();
    }
  }

  /**
   * Checks the rows an insert is given: a secret column passed on by a select, or read by an expression, may land only in a secret
   * column of the table written. Returns the insert without them, for the rest to be scanned.
   */
  #copy(node: InsertQueryNode): InsertQueryNode {
    const target = this.#targets.at(-1);
    const into = (column: string | undefined) => column !== undefined && target?.secret.has(fold(column)) === true;
    const column = (at: number) => (node.columns?.[at] === undefined ? undefined : columnName(node.columns[at]));
    // `expression((eb) => eb.parens(…))`: the select inside the parentheses is the rows.
    const values = unwrapParens(node.values);
    if (values && SelectQueryNode.is(values)) {
      const output = this.#select(values);
      output.names.forEach((name, at) => {
        if (name !== undefined && output.secret.has(fold(name)) && !into(column(at))) this.#refuse(`${name} of a subquery, copied into ${column(at) ?? 'a column without a name'}`);
      });
    } else if (values && ValuesNode.is(values)) {
      for (const row of values.values) {
        if (row.kind === 'PrimitiveValueListNode') continue;
        if (row.kind !== 'ValueListNode') throw this.#unexpected('a row of values', row);
        row.values.forEach((value, at) => {
          if (value.kind === 'ValueNode') return;
          if (into(column(at))) this.#scan(value);
          else this.#read(value);
        });
      }
    } else if (values) {
      // Rows the guard cannot line up with columns (raw SQL, a select among them): what they read leaves the table as it is.
      this.#read(values);
    }
    return { ...node, values: undefined };
  }

  /**
   * Registers a statement's common table expressions. Every one is known before any body is checked — a body may refer to a
   * later one — and the bodies are checked again until no column gains a secret. One whose body reaches its own name, directly
   * or through another of the clause, is recursive (keyword or not): since recursion can move a value from column to column,
   * once any of its columns carries a secret, every column does. A name a table or an outer expression has is refused: which of
   * the two a reference means depends on the database (and on the clause's order), so neither is modelled.
   */
  #with(node: WithNode | undefined): boolean {
    if (!node) return false;
    const ctes = new Map<string, Output>();
    this.#ctes.push(ctes);
    const bodies: { name: string; expression: SelectQueryNode; named: readonly string[] | undefined; self: Output; mentions: ReadonlySet<string> }[] = [];
    if (!WithNode.is(node)) throw wrongNode('a WITH clause', node);
    for (const entry of listOf(node.expressions, (n) => CommonTableExpressionNode.is(n), 'a common table expression') as CommonTableExpressionNode[]) {
      if (!CommonTableExpressionNameNode.is(entry.name)) throw wrongNode('the name of a common table expression', entry.name);
      const { name, expression } = entry;
      const table = tableParts(name.table).name;
      this.#length(table);
      const named = name.columns?.map((column) => columnName(column));
      // MySQL may read the expression's name as a table of the migrations named outside ASCII, where it folds table names.
      const like = this.#mysql && !this.#tables.has(fold(table)) ? this.#secretTableLike(table) : undefined;
      if (like) this.#unicode(table, like);
      const shadows = this.#tables.has(fold(table)) ? 'a table of the migrations' : this.#cte(table) ? 'a common table expression around it' : undefined;
      if (shadows) {
        throw new Error(
          withCode('D10', `${this.#relation ?? 'This query'} names a common table expression "${table}", which is also ${shadows} — rename the expression: whether a ` +
            'reference means the one or the other differs between databases, so the check for secret columns cannot follow it. See docs/migrations.md#secret-columns.'),
        );
      }
      if (!SelectQueryNode.is(expression)) {
        // A statement with `returning` as a common table expression: its columns are not followed — it cannot be read from.
        if (rootKind(expression) === 'writes') {
          const returned = this.#write(expression as InsertQueryNode);
          // What it returns under `secret()` leaves the statement into a source nobody can follow: refused, as a subquery's is.
          if (returned?.secret.size) this.#refuse(`${[...returned.secret].join(', ')} of a subquery`);
        } else {
          // Raw text, or anything else that is no select: read as a raw item is, so a select inside it that asks for a secret is refused.
          this.#readText(expression);
        }
        ctes.set(fold(table), { names: [], secret: new Set(), known: false, untyped: true });
        continue;
      }
      // Its own name inside its body (a recursive one): columns that carry nothing yet.
      const self: Output = { names: named ?? [], secret: new Set(), known: named !== undefined };
      ctes.set(fold(table), self);
      bodies.push({ name: fold(table), expression, named, self, mentions: tablesIn(expression) });
    }
    const recursive = new Set(bodies.filter((body) => reaches(body.name, body.name, bodies)).map((body) => body.name));
    for (let pass = 0; ; pass++) {
      let changed = false;
      let failed: unknown;
      for (const { name, expression, named, self } of bodies) {
        const previous = ctes.get(name)!;
        let output: Output;
        ctes.set(name, self);
        try {
          output = this.#select(expression);
        } catch (error) {
          // A later one may still be unknown: once nothing changes any more, the refusal stands.
          failed ??= error;
          continue;
        } finally {
          ctes.set(name, previous);
        }
        const names = named ?? output.names;
        // Grows from pass to pass; the first starts from nothing (`self` is only how its own body sees it).
        const secret = new Set(previous === self ? [] : previous.secret);
        output.names.forEach((own, at) => {
          if (own !== undefined && output.secret.has(fold(own)) && names[at] !== undefined) secret.add(fold(names[at]!));
        });
        if (recursive.has(name) && secret.size) for (const column of names) if (column !== undefined) secret.add(fold(column));
        const known = output.known && names.length === output.names.length;
        if (secret.size === previous.secret.size && known === previous.known && names.length === previous.names.length && names.every((column, at) => column === previous.names[at])) continue;
        ctes.set(name, { names, secret, known });
        changed = true;
      }
      if (!changed) {
        if (failed) throw failed;
        return true;
      }
      if (pass > bodies.length * 2) {
        throw new Error(
          withCode('D10', `${this.#relation ?? 'This query'} has common table expressions that refer to one another in a way the check for secret columns cannot ` +
            'settle. Name the columns of each, and read a secret one with secret(eb, …). See docs/migrations.md#secret-columns.'),
        );
      }
    }
  }

  /**
   * Adds a FROM item or a join's table to `sources`. A lateral join, and a function call (a table function sees the items before it on every
   * database, in a comma list and in any join), may refer to the sources before it; a table or subquery sees none of the sources next to it. Anything else
   * (raw SQL, parentheses) is checked both ways, since the guard cannot tell which one the database takes: either refusal stands —
   * unless it is the table of a lateral join, which is read only as one that sees the items before it.
   */
  #addItem(sources: Source[], table: OperationNode, lateral: boolean): Source {
    const kind = itemKind(table);
    const hidden = !lateral && kind !== 'function';
    const visible = lateral || kind === 'function' || kind === 'other';
    let source: Source | undefined;
    if (hidden) {
      this.#hidden.push(sources);
      try {
        source = this.#source(table);
      } finally {
        this.#hidden.pop();
      }
    }
    if (visible) source = this.#source(table);
    this.#add(sources, source!);
    return source!;
  }

  #source(item: OperationNode): Source {
    const alias = AliasNode.is(item) ? aliasOf(item.alias) : undefined;
    const node = unwrapParens(AliasNode.is(item) ? item.node : item)!;
    if (alias !== undefined) this.#length(alias);
    // An alias that is no plain name (`.as(sql`x, …`)`) is text of the statement: what it holds is read.
    if (AliasNode.is(item) && alias === undefined) this.#readText(item.alias);
    // A table or a subquery is called what its alias says: when that is raw text, the guard cannot know the name it is referred to by.
    if (AliasNode.is(item) && alias === undefined && (TableNode.is(node) || SelectQueryNode.is(node))) {
      throw new Error(withCode('D10', `${this.#relation ?? 'This query'} gives ${TableNode.is(node) ? 'a table' : 'a subquery'} an alias that is raw text, so the check for secret columns cannot tell what it is called — the query was not sent. Give it a plain alias, or sql.id('name'). See docs/migrations.md#secret-columns.`));
    }
    if (TableNode.is(node)) {
      const parts = tableParts(node);
      const name = parts.name;
      this.#length(name);
      const ref = alias ?? name;
      const cte = this.#cte(name);
      if (cte) {
        // A body of raw text (or a write with `returning`) may hold a table function, which SQLite feeds from the conditions around it.
        const feeds = cte.untyped === true && this.#metadata.driver === 'sqlite';
        if (feeds) this.unlisted ??= alias ?? name;
        return { ref, ...(cte.known ? { names: cte.names } : {}), secret: cte.secret, ...(cte.untyped ? { untyped: true } : {}), ...(feeds ? { unlisted: true } : {}) };
      }
      if (this.#mysql) this.#tableName(name);
      const known = this.#table(name);
      if (!known && this.#metadata.driver === 'sqlite') this.unlisted ??= name;
      // The catalogs hold no data of the app, and a name they share with a table of the migrations is not that table. Another schema
      // of the app is the app's: the migrations know its tables by name only.
      const plain = parts.schema === undefined || !CATALOG_SCHEMAS.has(fold(parts.schema));
      return {
        ref,
        table: name,
        ...(known?.names ? { names: known.names } : {}),
        ...(known?.names && plain && this.#metadata.managed ? { spelled: true } : {}),
        ...(known ? {} : { unlisted: true }),
        secret: known?.secret ?? new Set(),
      };
    }
    if (SelectQueryNode.is(node)) {
      const output = this.#select(node);
      return { ref: alias ?? '', ...(output.known ? { names: output.names } : {}), secret: output.secret };
    }
    // The columns a function or raw item is given are read like a selection's: its rows may hold their values. A table passed straight
    // into the text of a raw item is a name (`sql.table('users')`), not the row of the table; anything else in it is read as it stands.
    this.#readText(node);
    // On SQLite a function or raw item may be a table function: its hidden columns take their values from the conditions of the statement.
    if (this.#metadata.driver === 'sqlite') this.unlisted ??= alias ?? 'a function or raw item';
    return { ref: alias ?? '', secret: new Set(), untyped: true, ...(this.#metadata.driver === 'sqlite' ? { unlisted: true } : {}) };
  }

  #cte(name: string): Output | undefined {
    for (const ctes of this.#ctes.toReversed()) {
      const cte = ctes.get(fold(name));
      if (cte) return cte;
    }
    return undefined;
  }

  /** A table of the migrations by a name in any case: its columns as named exactly, if one is, and the secret ones of every match. */
  #table(name: string): { readonly names?: readonly string[]; readonly secret: ReadonlySet<string> } | undefined {
    const table = this.#tables.get(fold(name));
    if (!table) return undefined;
    const exact = this.#metadata.kinds.get(name);
    return { ...(exact ? { names: namesOf(exact) } : table.names ? { names: table.names } : {}), secret: table.secret };
  }

  /**
   * Adds a source to the select's. Two names in scope that differ only in case would mean one source on SQLite and two on
   * Postgres — a reference to one could read the other's secret column on either: refused.
   */
  #add(sources: Source[], source: Source): Source {
    if (source.ref && this.#mysql) {
      // Two sources whose names MySQL may take for one, as it does with a table alias and a table of another spelling.
      const migrated = (candidate: Source) => candidate.table === candidate.ref && this.#metadata.kinds.has(candidate.ref);
      for (const scope of this.#scopes) {
        for (const other of scope) {
          if (!mayFold(source.ref, other.ref)) continue;
          // Two tables of the migrations are what MySQL knows them as: it does not mix two real tables up.
          if (migrated(source) && migrated(other)) continue;
          this.#unicode(source.ref, other.ref);
        }
      }
    }
    if (source.ref) {
      const key = fold(source.ref);
      for (const scope of this.#scopes) {
        const other = scope.find((candidate) => candidate.ref !== source.ref && fold(candidate.ref) === key);
        if (other) {
          throw new Error(
            withCode('D10', `${this.#relation ?? 'This query'} names "${other.ref}" and "${source.ref}", which differ only in case — rename one: some databases tell ` +
              'them apart and some do not, so the check for secret columns cannot follow them. See docs/migrations.md#secret-columns.'),
          );
        }
      }
    }
    sources.push(source);
    return source;
  }

  /** Checks the selections of a select (or a returning), and records them spelled out where they must be. */
  #selections(owner: OperationNode, selections: readonly SelectionNode[], sources: readonly Source[]): MutableOutput {
    const output: MutableOutput = { names: [], secret: new Set(), known: true };
    const kept: SelectionNode[] = [];
    let changed = false;
    for (const node of selections) {
      const { selection } = node;
      const all = selection.kind === 'SelectAllNode' ? sources : ReferenceNode.is(selection) && selection.column.kind === 'SelectAllNode' ? [this.#own(referenceParts(selection).qualifier ?? '', sources)] : undefined;
      if (all) {
        for (const source of all) if (source.untyped) this.#untyped(source);
        if (all.every((source) => source.secret.size === 0 && !source.spelled)) {
          kept.push(node);
          for (const source of all) {
            if (source.names) output.names.push(...source.names);
            else output.known = false;
          }
          continue;
        }
        changed = true;
        let columns = 0;
        for (const source of all) {
          if (source.secret.size === 0 && !source.spelled) {
            kept.push(SelectionNode.createSelectAllFromTable(TableNode.create(source.ref)));
            if (source.names) output.names.push(...source.names);
            else output.known = false;
            columns++;
            continue;
          }
          // Of unknown width (a select that asked for a secret next to a view's selectAll()): nothing to spell out, so its row is refused.
          if (!source.names) this.#wholeRow(source);
          const spelled = this.#columnsOf(source);
          kept.push(...spelled.selections);
          output.names.push(...spelled.names);
          columns += spelled.names.length;
        }
        if (columns === 0) {
          throw new Error(
            withCode('D9', `${this.#relation ?? 'This query'} selects all columns of ${all.map((source) => source.ref).join(', ')}, and every one is a secret column — ` +
              'name the columns it needs, and read a secret one with secret(eb, …). See docs/migrations.md#secret-columns.'),
          );
        }
        continue;
      }
      const name = outputName(selection);
      if (name !== undefined) this.#length(name);
      const column = AliasNode.is(selection) ? askedOf(selection) : undefined;
      if (column) {
        // Asked for: it leaves this select as a secret column — and a relation's JSON never holds one.
        if (this.#relation !== undefined) this.#read(column);
        // An alias that is no plain name is text of the select list: what it holds is read here as well.
        if (AliasNode.is(selection) && aliasOf(selection.alias) === undefined) this.#read(selection.alias);
        if (name !== undefined) output.secret.add(fold(name));
      } else {
        this.#read(selection);
      }
      output.names.push(name);
      kept.push(node);
    }
    // Checked again (a later pass over a with clause): what this pass found replaces what an earlier one did.
    if (changed) this.spelled.set(owner, kept);
    else this.spelled.delete(owner);
    return output;
  }

  /** The selections that spell out a source without its secret columns — the same nodes for a table every time (a query is hot). */
  #columnsOf(source: Source): { readonly names: readonly string[]; readonly selections: readonly SelectionNode[] } {
    const names = source.names!;
    // Not by an alias: a query that builds its aliases would grow the cache without end.
    const cacheable = source.table !== undefined && source.ref === source.table;
    const cached = cacheable ? spelledBy.get(names)?.get(source.ref) : undefined;
    if (cached?.secret === source.secret) return cached;
    const kept: string[] = [];
    for (const column of names) {
      if (column === undefined) this.#refuse(`a column of ${source.ref} without a name, next to a secret one`);
      if (!source.secret.has(fold(column))) kept.push(column);
    }
    const spelled = {
      secret: source.secret,
      names: kept,
      selections: kept.map((column) => SelectionNode.create(ReferenceNode.create(ColumnNode.create(column), TableNode.create(source.ref)))),
    };
    if (cacheable) {
      let byRef = spelledBy.get(names);
      if (!byRef) spelledBy.set(names, (byRef = new Map()));
      byRef.set(source.ref, spelled);
    }
    return spelled;
  }

  /**
   * Kysely sends a function's name as written, unescaped: `fn('(select …) || lower', …)` would put a subquery past this check.
   * A name that is no identifier is refused — the connection's own placeholders are identifiers, so none is exempt. `fn.agg` is the
   * same kind of name, in an aggregate node.
   */
  #named(node: FunctionNode | AggregateFunctionNode): void {
    if (!FUNCTION_NAME.test(node.func)) {
      throw new Error(withCode('D10', `${this.#relation ?? 'This query'} calls a function named ${JSON.stringify(node.func)}, which is no identifier — it could hide a subquery from the check for secret columns. Use a plain function name, or sql\`…\` for anything else.`));
    }
  }

  /** The source `selectAll('name')` names — one of this select's own. */
  #own(name: string, sources: readonly Source[]): Source {
    const source = sources.find((candidate) => fold(candidate.ref) === fold(name));
    if (!source) throw new Error(withCode('D10', `${this.#relation ?? 'This query'} selects all columns of "${name}", which is no table, subquery or alias of its own.`));
    return source;
  }

  /**
   * Whether `node` is a statement with a table of its own, such as an update inside raw SQL: it is checked as a write. The
   * root of a statement takes its own way in `root`. A statement nested in raw SQL or in an expression reaches `#write` here.
   */
  #owns(node: object, kind: unknown): boolean {
    const n = node as { into?: unknown; table?: unknown; from?: { froms?: readonly unknown[] } };
    // The parts of a merge (`whenMatched().thenUpdateSet()`) have no table of their own: the merge's is theirs.
    return (
      (kind === 'InsertQueryNode' && n.into !== undefined) ||
      (kind === 'UpdateQueryNode' && n.table !== undefined) ||
      (kind === 'DeleteQueryNode' && (n.from?.froms?.length ?? 0) > 0) ||
      kind === 'MergeQueryNode'
    );
  }

  /** The text of a raw item: a table that is one of its parameters is a name, every other parameter is read. */
  #readText(node: OperationNode): void {
    if (!RawNode.is(node)) return this.#read(node);
    for (const parameter of node.parameters) {
      if (TableNode.is(parameter)) {
        tableParts(parameter);
        continue;
      }
      if (RawNode.is(parameter)) this.#readText(parameter);
      else this.#read(parameter);
    }
  }

  /** The refusal of something where the guard expected another node: it is never skipped. */
  #unexpected(what: string, node: unknown): Error {
    const kind = (node as { kind?: unknown } | null)?.kind;
    return new Error(withCode('D10', `${this.#relation ?? 'This query'} holds ${typeof kind === 'string' ? `a ${kind}` : 'something that is no node'} where the secret guard expects ${what}, so it cannot check it for secret columns — the query was not sent. Report it as a bug. See docs/migrations.md#secret-columns.`));
  }

  /** What a selection reads: every column and whole row in it, and the subqueries and relations in it. */
  #read(node: unknown): void {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) this.#read(item);
      return;
    }
    const kind = (node as { kind?: unknown }).kind;
    // A value list holds expressions when an operator's right side is an array with one in it: it is read.
    if (kind === 'ValueNode' || kind === 'PrimitiveValueListNode') return;
    // DDL and a generated column are not valid in an expression on the databases Marmeon supports; they are judged as in a scan all the same.
    if (kind === 'CreateTableNode' || kind === 'AlterTableNode' || kind === 'GeneratedNode') return this.#scan(node);
    if (this.#owns(node, kind)) return void this.#write(node as InsertQueryNode);
    if (kind === 'SelectQueryNode') {
      const output = this.#select(node as SelectQueryNode);
      if (output.secret.size) this.#refuse(`${[...output.secret].join(', ')} of a subquery`);
      return;
    }
    if (kind === 'FunctionNode' || kind === 'AggregateFunctionNode') this.#named(node as FunctionNode);
    if (kind === 'FunctionNode' && ((node as FunctionNode).func === MANY || (node as FunctionNode).func === ONE)) return this.#relationOf(node as FunctionNode);
    if (kind === 'AggregateFunctionNode' && (node as AggregateFunctionNode).func === 'count') {
      // A count holds no value of what it counts (`count("items".*)` is no read of the row); its filter and window are read.
      const { aggregated, ...rest } = node as AggregateFunctionNode;
      this.#scan(aggregated);
      for (const value of Object.values(rest)) if (value !== null && typeof value === 'object') this.#read(value);
      return;
    }
    // `column = ?` in a condition: the column is named and compared with what was bound, and nothing comes out but a boolean.
    if (this.#conditions > 0 && kind === 'RawNode' && isBoundComparison(node as RawNode)) return void referenceParts((node as RawNode).parameters[0] as ReferenceNode);
    if (kind === 'ReferenceNode') return this.#reference(node as ReferenceNode);
    if (kind === 'ColumnNode') return this.#name(columnName(node));
    // A table as a value is its whole row (`eb.table('users')`, `sql.table()`); `sql.id()` is a name, a column's or a source's.
    if (kind === 'TableNode') return this.#row(tableParts(node).name);
    if (kind === 'IdentifierNode') return this.#name((node as IdentifierNode).name);
    if (kind === 'AliasNode') {
      this.#read((node as AliasNode).node);
      // An alias that is no plain name is text of the select list: a table in it is a whole row, as any other value.
      if (aliasOf((node as AliasNode).alias) === undefined) this.#read((node as AliasNode).alias);
      return;
    }
    // The name of a collation is a name, whatever the clause that holds it.
    if (kind === 'CollateNode') return void identifier((node as { collation?: unknown }).collation);
    // A lock clause (`for update of users`): the text is read, the tables it names are names, not rows.
    if (kind === 'SelectModifierNode') {
      // The tables a lock names are names, and each must be a table node: anything else there is no name.
      for (const table of (node as { of?: readonly unknown[] }).of ?? []) {
        const { name } = tableParts(table);
        // MySQL folds the name a lock clause gives, too: it is judged as any reference to a table of the statement.
        if (this.#mysql) this.#resolve(name);
      }
      return this.#read((node as { rawModifier?: unknown }).rawModifier);
    }
    for (const value of childrenOf(node, this.#relation ?? 'This query')) this.#read(value);
  }

  /** A part of the query whose values do not leave the database: only its subqueries and relations are checked. */
  #scan(node: unknown): void {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) this.#scan(item);
      return;
    }
    const kind = (node as { kind?: unknown }).kind;
    // A value list holds expressions when an operator's right side is an array with one in it: it is read.
    if (kind === 'ValueNode' || kind === 'PrimitiveValueListNode') return;
    if (kind === 'SelectQueryNode') return void this.#select(node as SelectQueryNode);
    // A table's DDL, at any depth (a schema builder passed into raw SQL included), is scanned for the selects and functions in it with
    // no source: it names its own columns, tables and indexes. Its generated columns are read with the table as a source.
    if (kind === 'CreateTableNode' || kind === 'AlterTableNode') {
      this.#ddl += 1;
      try {
        for (const value of childrenOf(node, this.#relation ?? 'This query')) this.#scan(value);
      } finally {
        this.#ddl -= 1;
      }
      this.#copiedInto(node as { selectQuery?: unknown });
      return this.#generated(node as OperationNode);
    }
    // A view is a table that holds what its select returns.
    if (kind === 'CreateViewNode') {
      for (const value of childrenOf(node, this.#relation ?? 'This query')) this.#scan(value);
      return this.#copiedInto({ selectQuery: (node as { as?: unknown }).as });
    }
    // A generated column outside a table's DDL (a column definition written into raw SQL): the table it computes from is not known.
    if (kind === 'GeneratedNode' && (node as { expression?: unknown }).expression !== undefined && this.#ddl === 0) {
      throw new Error(withCode('D10', `${this.#relation ?? 'This query'} has a generated column outside the DDL of a table, so the check for secret columns cannot tell which table its expression reads — the query was not sent. Build it with db.schema.createTable() or db.schema.alterTable(). See docs/migrations.md#secret-columns.`));
    }
    if (this.#owns(node, kind)) return void this.#write(node as InsertQueryNode);
    if (kind === 'FunctionNode' || kind === 'AggregateFunctionNode') this.#named(node as FunctionNode);
    if (kind === 'FunctionNode' && ((node as FunctionNode).func === MANY || (node as FunctionNode).func === ONE)) return this.#relationOf(node as FunctionNode);
    // What assigns is an assignment: a raw node there is written as `set …` and would hold whatever it likes.
    if (kind === 'OnConflictNode' || kind === 'OnDuplicateKeyNode' || kind === 'UpdateQueryNode') listOf((node as { updates?: unknown }).updates, (candidate) => candidate.kind === 'ColumnUpdateNode', 'an assignment');
    if (kind === 'ColumnUpdateNode') return this.#assigned(node as ColumnUpdateNode);
    // A condition does not hand a value out, but it answers questions about one: its names are checked as exactly as a selection's.
    if (this.#mysql && kind === 'ReferenceNode') return this.#exactReference(node as ReferenceNode);
    if (this.#mysql && kind === 'ColumnNode') return this.#exactName(columnName(node));
    if (this.#mysql && kind === 'IdentifierNode') return this.#exactName(identifier(node));
    // A table is judged where it becomes a source; its name must still be the name of a table. The name of a collation is no column.
    if (kind === 'TableNode') return void tableParts(node);
    if (kind === 'CollateNode') return void identifier((node as { collation?: unknown }).collation);
    // An alias names an output, which is checked where it is read; an alias that is raw text is walked.
    if (kind === 'AliasNode') {
      this.#scan((node as AliasNode).node);
      if (aliasOf((node as AliasNode).alias) === undefined) this.#scan((node as AliasNode).alias);
      return;
    }
    // An insert of a merge: the table written is the merge's.
    if (kind === 'InsertQueryNode') return this.#scan(Object.values(this.#copy(node as InsertQueryNode)));
    if (kind === 'ValuesNode') {
      for (const row of (node as ValuesNode).values) {
        if (row.kind === 'PrimitiveValueListNode') continue;
        if (row.kind !== 'ValueListNode') throw this.#unexpected('a row of values', row);
        for (const value of row.values) if (value.kind !== 'ValueNode') this.#read(value);
      }
      return;
    }
    for (const value of childrenOf(node, this.#relation ?? 'This query')) this.#scan(value);
  }

  /**
   * The value of a `set` (an update's, an upsert's, a merge's) is stored, and a later select hands it out: it is read like a
   * selection — unless a secret column of the table written receives it.
   */
  #assigned(node: ColumnUpdateNode): void {
    // The column written is a name: a plain column, `sql.ref()` or `sql.id()` of one, or a qualified reference whose table is a source of
    // the statement. Any other key (raw text) holds assignments of its own: it is read.
    const key = namesOnly(node.column);
    let source = this.#targets.at(-1);
    let name: string | undefined;
    if (key !== undefined && ColumnNode.is(key)) name = columnName(key);
    else if (key !== undefined && IdentifierNode.is(key)) name = identifier(key);
    else if (key !== undefined && ReferenceNode.is(key)) {
      const { qualifier, column } = referenceParts(key);
      if (column === undefined) throw wrongNode('a column', key);
      if (qualifier !== undefined) {
        if (!this.#scopes.some((sources) => sources.some((candidate) => fold(candidate.ref) === fold(qualifier)))) {
          throw new Error(withCode('D10', `${this.#relation ?? 'This query'} sets a column of \`${qualifier}\`, which is no table or alias of this statement — name one of its tables. See docs/migrations.md#secret-columns.`));
        }
        source = this.#resolve(qualifier);
      }
      name = column;
    } else this.#read(node.column);
    // MySQL folds the name of a column written as it does the name of one read: the column it writes is not the one the guard sees.
    if (this.#mysql && name !== undefined && source) this.#exactTarget(source, name);
    if (name !== undefined && source?.secret.has(fold(name))) this.#scan(node.value);
    else this.#read(node.value);
  }

  /**
   * MySQL: a column that is written — a `set()` target or an insert column. A name outside ASCII must be exactly a column of the table
   * written; an ASCII name that is not one must not be one a column of it named outside ASCII may be read as.
   */
  #exactTarget(source: Source, column: string): void {
    if (source.names?.includes(column)) return;
    if (outsideAscii(column)) this.#unicode(column);
    const other = source.names?.find((candidate) => candidate !== undefined && mayFold(candidate, column));
    if (other !== undefined) this.#unicode(column, other);
    this.#lookalike(column, [source]);
  }

  #relationOf(node: FunctionNode): void {
    const relation = this.#relation;
    this.#relation = String((node.arguments[1] as ValueNode | undefined)?.value ?? 'A relation');
    try {
      this.#operand(node.arguments[0] as OperationNode);
    } finally {
      this.#relation = relation;
    }
  }

  #reference(node: ReferenceNode): void {
    const { qualifier, column: named } = referenceParts(node);
    if (named === undefined) return this.#row(qualifier ?? '');
    if (qualifier === undefined) return this.#name(named);
    const source = this.#resolve(qualifier);
    if (this.#mysql) this.#exactColumn(source, named);
    if (source.untyped) this.#unreadable(source);
    const column = named;
    this.#length(qualifier);
    this.#length(column);
    if (source.secret.has(fold(column))) this.#refuse(`${source.table ?? source.ref}.${column}`);
    // A qualifier that names nothing here may be a row Postgres 18 adds (`old`, `new`) or an alias the text of a template defines: a column
    // that is secret in any source in scope is not read through it.
    if (source.unplaced) {
      const holder = this.#scopes.flat().find((other) => other.secret.has(fold(column)));
      if (holder) this.#refuse(`${holder.table ?? holder.ref}.${column}`);
      // MySQL may read the column as a secret one of another spelling (`İ` is `i`).
      if (this.#mysql) this.#lookalike(column, this.#scopes.flat());
    }
  }

  /** A name without a table: any source in scope may have it as a column (over-strict on purpose) — or be it, as a whole row. */
  #name(name: string): void {
    this.#length(name);
    if (this.#mysql) this.#exactName(name);
    for (const sources of this.#scopes.toReversed()) {
      for (const source of sources) {
        if (source.untyped) this.#unreadable(source);
        if (source.secret.has(fold(name))) this.#refuse(`${source.table ?? source.ref}.${name}`);
        // A column of that name is a column, not the row (a table `status` with a column `status`).
        if (fold(source.ref) === fold(name) && !source.names?.some((column) => column !== undefined && fold(column) === fold(name))) this.#row(name);
      }
    }
  }

  #row(name: string): void {
    const source = this.#resolve(name);
    if (source.untyped) this.#unreadable(source);
    if (source.secret.size || source.spelled) this.#wholeRow(source);
  }

  #wholeRow(source: Source): never {
    if (source.secret.size === 0) {
      throw new Error(
        withCode('D9', `${this.#relation ?? 'This query'} reads the whole row of ${source.table ?? source.ref}, which may hold columns this release does not know (a ` +
          'newer migration may have added a secret one) — name the columns it needs. See docs/migrations.md#secret-columns.'),
      );
    }
    throw new Error(
      withCode('D9', `${this.#relation ?? 'This query'} reads the whole row of ${source.table ?? source.ref}, secret columns included — name the columns it ` +
        'needs, and read a secret one with secret(eb, …) in a query of its own. See docs/queries.md#relations-and-secret-columns.'),
    );
  }

  /** The source a name refers to: innermost scope first (a hidden scope is skipped), then a common table expression; an unknown name is taken as a table's. */
  #resolve(name: string): Source {
    this.#length(name);
    for (const sources of this.#scopes.toReversed()) {
      if (this.#hidden.includes(sources)) continue;
      const source = sources.find((candidate) => fold(candidate.ref) === fold(name));
      if (source) return source;
    }
    // Not a source of the select by this spelling: MySQL may still take it for one, whatever a common table expression of that name is.
    if (this.#mysql) this.#qualifier(name);
    const cte = this.#cte(name);
    if (cte) return { ref: name, names: cte.names, secret: cte.secret, ...(cte.untyped ? { untyped: true } : {}) };
    if (this.#mysql) this.#tableName(name);
    const known = this.#table(name);
    return { ref: name, table: name, ...(known?.names && this.#metadata.managed ? { spelled: true } : {}), ...(known ? {} : { unplaced: true }), secret: known?.secret ?? new Set() };
  }

  /** Postgres cuts a name at 63 bytes: two names that differ only after it are one to the database and two to the guard. */
  #length(name: string): void {
    if (this.#metadata.driver === 'pgsql' && Buffer.byteLength(name) > MAX_NAME_BYTES) {
      throw new Error(
        withCode('D10', `${this.#relation ?? 'This query'} names "${name.slice(0, 40)}…", which is longer than ${MAX_NAME_BYTES} bytes: Postgres cuts a name there, so the check for secret ` +
          'columns cannot tell it from another that starts the same. Use a shorter name. See docs/migrations.md#secret-columns.'),
      );
    }
  }

  /** MySQL: refuses a qualifier that no source in scope has by this spelling when one in scope may be what MySQL takes it for. */
  #qualifier(name: string): void {
    for (const sources of this.#scopes) {
      const other = sources.find((source) => mayFold(source.ref, name));
      if (other) this.#unicode(name, other.ref);
    }
  }

  /**
   * MySQL: refuses a table name outside ASCII that no migration created, and an ASCII one that a common table expression, or a table of
   * the migrations with secret columns named outside ASCII, may be taken for (where MySQL folds table names, `İade` is `iade`).
   */
  #tableName(name: string): void {
    if (outsideAscii(name)) {
      if (!this.#metadata.kinds.has(name)) this.#unknownTable(name);
      return;
    }
    for (const ctes of this.#ctes) {
      const other = [...ctes.keys()].find((cte) => mayFold(cte, name));
      if (other) this.#unicode(name, other);
    }
    if (!this.#metadata.kinds.has(name)) {
      const other = this.#secretTableLike(name);
      if (other) this.#unicode(name, other);
    }
  }

  /** MySQL: a table of the migrations with secret columns that MySQL may take `name` for, if it is not exactly that table. */
  #secretTableLike(name: string): string | undefined {
    return [...this.#metadata.secrets].find(([other, columns]) => columns.size > 0 && other !== name && mayFold(other, name))?.[0];
  }

  /** A reference as a condition or other part that hands out no value: only its spelling is checked (MySQL). */
  #exactReference(node: ReferenceNode): void {
    const { qualifier, column } = referenceParts(node);
    if (column === undefined || this.#scopes.length === 0) return;
    if (qualifier === undefined) return this.#exactName(column);
    this.#exactColumn(this.#resolve(qualifier), column);
  }

  /**
   * MySQL: a column of `source`. A name outside ASCII must be exactly one of the source's columns; an ASCII name that is not
   * one must not be one a secret column of the source may be read as.
   */
  #exactColumn(source: Source, column: string): void {
    if (source.names?.includes(column)) return;
    if (outsideAscii(column)) this.#unicode(column);
    this.#lookalike(column, [source]);
  }

  /**
   * MySQL: a name without a table is looked up in the select's own sources first, then in the ones around it. In the first scope
   * that has a column of exactly this name it is that column; a scope with a secret column MySQL may read it as is refused. A name
   * outside ASCII that no scope has as a column is refused.
   */
  #exactName(name: string): void {
    // No source: a statement of the schema (a create, an alter) names its own columns, and nothing in it reads one.
    if (this.#scopes.length === 0) return;
    for (const [at, sources] of this.#scopes.toReversed().entries()) {
      if (!this.#hidden.includes(sources) && sources.some((source) => source.names?.includes(name))) return;
      // An output alias of the select: where MySQL looks one up (`order by`), it is the select's own.
      const alias = at === 0 && this.#outputs?.has(name) === true;
      this.#lookalike(name, sources);
      if (alias) return;
    }
    if (outsideAscii(name)) this.#unicode(name);
  }

  /** Refuses `name` when a secret column of one of `sources` is one MySQL may read it as. */
  #lookalike(name: string, sources: readonly Source[]): void {
    for (const source of sources) {
      for (const secret of source.secret) if (mayFold(secret, name)) this.#unicode(name, secret);
    }
  }

  /** Refuses a table named outside ASCII that the migrations do not list: MySQL may read it as another spelling, and its columns are unknown. */
  #unknownTable(name: string): never {
    throw new Error(
      withCode('D10', `${this.#relation ?? 'This query'} reads the table ${JSON.stringify(name)}, which is named outside ASCII and which no migration created ` +
        '(on a connection with `managed: false`: that the database does not list), so the check for secret columns cannot tell which table MySQL reads. ' +
        'See docs/migrations.md#secret-columns.'),
    );
  }

  /** Refuses a name the guard cannot match exactly on MySQL, before anything is sent. `other` is the name it may be taken for. */
  #unicode(name: string, other?: string): never {
    const subject = this.#relation ?? 'This query';
    const advice = 'See docs/migrations.md#secret-columns.';
    if (other === undefined) {
      throw new Error(
        withCode('D10', `${subject} names the column ${JSON.stringify(name)}, which has a character outside ASCII and is not exactly the name of a column of a source of the query. ` +
          `MySQL may read it as another spelling (it folds İ to i), so the check for secret columns cannot tell. Write it exactly as the column has it. ${advice}`),
      );
    }
    const reason = outsideAscii(name)
      ? `${JSON.stringify(name)} is named outside ASCII and MySQL may read it as ${JSON.stringify(other)}`
      : `${JSON.stringify(other)} is named outside ASCII and MySQL may read ${JSON.stringify(name)} as it`;
    throw new Error(
      withCode('D10', `${subject} is refused because ${reason}, and the check for secret columns cannot tell the two apart. ` +
        `Rename the one outside ASCII, or write the other name exactly as the table or alias has it. ${advice}`),
    );
  }

  #refuse(what: string): never {
    if (this.#relation !== undefined) {
      throw new Error(
        withCode('D9', `${this.#relation} selects ${what}, a secret column — a relation never loads one. Read it where it is needed, in a query of ` +
          'its own with secret(eb, …). See docs/queries.md#relations-and-secret-columns.'),
      );
    }
    throw new Error(
      withCode('D9', `This query selects ${what}, a secret column, without secret() — read it with secret(eb, …) where it is needed, at every level ` +
        'of the query that passes it on. See docs/migrations.md#secret-columns.'),
    );
  }

  /**
   * A column of a source whose columns are not known (raw text, a function) is refused when it is read. In a condition, whose value stays
   * in the database, it is a name: the guard knows no secret column inside raw text, and a secret column of a typed source in the same
   * condition is refused all the same.
   */
  #unreadable(source: Source): void {
    if (this.#conditions > 0) return;
    this.#untyped(source);
  }

  #untyped(source: Source): never {
    throw new Error(
      withCode('D10', `${this.#relation ?? 'This query'} reads ${source.ref ? `"${source.ref}", ` : ''}raw SQL or a function in FROM, whose columns cannot be ` +
        'checked for secret ones. Select from a table or a subquery instead. On Postgres, a set-returning function goes into a subquery\'s select list: ' +
        "db.selectFrom(db.selectNoFrom(sql`generate_series(1, 7)`.as('day')).as('days')). A common table expression works on the app's Database, not on a module's. " +
        'See docs/queries.md#relations-and-secret-columns.'),
    );
  }
}

/** A table of the migrations, under its folded name: the columns of one spelling, and the folded secret columns of every spelling. */
interface Table {
  /** Unknown for a table with secret columns the catalog does not list (none, unless the books and the schema disagree). */
  readonly names?: readonly string[];
  readonly secret: ReadonlySet<string>;
}

/**
 * Whether MySQL may take the names `a` and `b` for one. It compares names one character to one character, so they have as many
 * characters; a character outside ASCII is an ASCII letter only where it lowercases to one (`İ` is `i`, the Kelvin sign `k`; `é` is no
 * `e`, `ß` no `ss`), and two characters outside ASCII may always be one. Two names without a character outside ASCII are no folding:
 * the case a database ignores is the concern of the check of names that differ only in case.
 */
function mayFold(a: string, b: string): boolean {
  if (a === b || (!outsideAscii(a) && !outsideAscii(b))) return false;
  const left = [...a];
  const right = [...b];
  return left.length === right.length && left.every((character, at) => sameLetter(character, right[at]!));
}

function sameLetter(a: string, b: string): boolean {
  if (outsideAscii(a) && outsideAscii(b)) return true;
  if (!outsideAscii(a) && !outsideAscii(b)) return a.toLowerCase() === b.toLowerCase();
  const [other, ascii] = outsideAscii(a) ? [a, b.toLowerCase()] : [b, a.toLowerCase()];
  return other.toLowerCase()[0] === ascii;
}

/** Whether `name` has a character outside ASCII. */
export function outsideAscii(name: string): boolean {
  return [...name].some((character) => character.charCodeAt(0) > 0x7f);
}

/** A name as SQLite compares it: ASCII letters in lower case (only those — SQLite folds no other letter by default). */
export function fold(name: string): string {
  return /[A-Z]/.test(name) ? name.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : name;
}

/** The spelled-out selections of a table's columns by the name it is referred to by — as long as its column list lives (once per load). */
const spelledBy = new WeakMap<readonly (string | undefined)[], Map<string, { secret: ReadonlySet<string>; names: readonly string[]; selections: readonly SelectionNode[] }>>();

/** The column names of a table's kinds, one array per load: callers key caches by it. */
const listed = new WeakMap<object, readonly string[]>();
function namesOf(kinds: ReadonlyMap<string, unknown>): readonly string[] {
  let names = listed.get(kinds);
  if (!names) listed.set(kinds, (names = [...kinds.keys()]));
  return names;
}

/** The tables of the metadata by folded name — once per load (the metadata replaces its maps when it loads). */
const folded = new WeakMap<object, { readonly kinds: object; readonly tables: ReadonlyMap<string, Table> }>();
function tablesOf(metadata: SchemaMetadata): ReadonlyMap<string, Table> {
  const cached = folded.get(metadata.secrets);
  if (cached?.kinds === metadata.kinds) return cached.tables;
  const tables = new Map<string, { names?: readonly string[]; secret: Set<string> }>();
  const entry = (name: string) => {
    let table = tables.get(fold(name));
    if (!table) {
      const kinds = metadata.kinds.get(name);
      tables.set(fold(name), (table = { ...(kinds ? { names: namesOf(kinds) } : {}), secret: new Set() }));
    }
    return table;
  };
  for (const name of metadata.kinds.keys()) entry(name);
  for (const [name, columns] of metadata.secrets) for (const column of columns) entry(name).secret.add(fold(column));
  folded.set(metadata.secrets, { kinds: metadata.kinds, tables });
  return tables;
}

interface MutableOutput {
  readonly names: (string | undefined)[];
  readonly secret: Set<string>;
  known: boolean;
}

/** Every table name a node mentions — a source, a qualifier, a whole row — at any depth (more rather than fewer, on purpose). */
function tablesIn(node: unknown, into = new Set<string>()): Set<string> {
  if (node === null || typeof node !== 'object') return into;
  if (TableNode.is(node as OperationNode)) into.add(fold(tableParts(node).name));
  else for (const value of childrenOf(node)) tablesIn(value, into);
  return into;
}

/** Whether the common table expression `from` reaches `to` through the mentions of the clause's expressions. */
function reaches(from: string, to: string, bodies: readonly { name: string; mentions: ReadonlySet<string> }[]): boolean {
  const seen = new Set<string>();
  const pending = [from];
  while (pending.length) {
    const body = bodies.find((candidate) => candidate.name === pending.pop());
    if (!body) continue;
    for (const name of body.mentions) {
      if (name === to) return true;
      if (!seen.has(name)) {
        seen.add(name);
        pending.push(name);
      }
    }
  }
  return false;
}

/** The name a selection gets in the result. */
export function outputName(node: OperationNode): string | undefined {
  if (AliasNode.is(node)) return aliasOf(node.alias);
  if (ReferenceNode.is(node) && ColumnNode.is(node.column)) return columnName(node.column);
  if (ColumnNode.is(node)) return columnName(node);
  return undefined;
}
