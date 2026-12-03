import { withCode } from '@marmeon/core/internal';
import {
  AliasNode,
  ColumnNode,
  FunctionNode,
  IdentifierNode,
  RawNode,
  ReferenceNode,
  SelectionNode,
  SelectQueryNode,
  TableNode,
  ValuesNode,
  type AggregateFunctionNode,
  type ColumnUpdateNode,
  type DeleteQueryNode,
  type InsertQueryNode,
  type JoinNode,
  type JoinType,
  type MergeQueryNode,
  type OperationNode,
  type ReturningNode,
  type RootOperationNode,
  type UpdateQueryNode,
  type ValueNode,
  type WithNode,
} from 'kysely';
import type { SchemaMetadata } from './metadata.ts';
import { MANY, ONE, SECRET } from './placeholders.ts';

// A secret column leaves the database only where a query asks for it with `secret()`. Every source of a query — a table, a common
// table expression, a subquery — carries the secret columns it outputs; any reference to one of them, or to a whole row of a source
// that carries one, is refused unless its selection is `secret()`, at every level that passes it on, and never in a relation.
// A `selectAll()` of a table the migrations know is spelled out as the columns they know, without the secret ones — also where the table
// has none: a column that a newer migration added (and may have marked secret) is not one this process has heard of. A table no migration
// created stays `*`: there is nothing to enforce on it.
// Names are compared without ASCII case, as SQLite does (`TOKEN` is `token` there); names in scope that differ only in case are
// refused, since Postgres tells them apart.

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

/** The expressions of the generated columns in DDL, and the names of the columns it declares. */
function collectColumns(node: unknown, expressions: unknown[], declared: string[]): void {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectColumns(item, expressions, declared);
    return;
  }
  const kind = (node as { kind?: unknown }).kind;
  if (kind === 'GeneratedNode' && (node as { expression?: unknown }).expression !== undefined) expressions.push((node as { expression: unknown }).expression);
  if (kind === 'ColumnDefinitionNode') declared.push((node as { column: ColumnNode }).column.column.name);
  for (const value of Object.values(node)) if (value !== null && typeof value === 'object') collectColumns(value, expressions, declared);
}

/** What a FROM item is, with or without an alias: a table, a subquery, a function call, or anything else (raw SQL, parentheses). */
function itemKind(item: OperationNode): 'table' | 'subquery' | 'function' | 'other' {
  const node = AliasNode.is(item) ? item.node : item;
  if (TableNode.is(node)) return 'table';
  if (SelectQueryNode.is(node)) return 'subquery';
  return FunctionNode.is(node) || node.kind === 'AggregateFunctionNode' ? 'function' : 'other';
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
  return guard.spelled;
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

  constructor(metadata: SchemaMetadata) {
    this.#metadata = metadata;
    this.#tables = tablesOf(metadata);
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
    const name = table.table.identifier.name;
    const known = this.#table(name);
    const sources: Source[] = [{ ref: name, table: name, names: [...(known?.names ?? []), ...declared], secret: known?.secret ?? new Set() }];
    this.#scopes.push(sources);
    try {
      for (const expression of expressions) this.#read(expression);
    } finally {
      this.#scopes.pop();
    }
  }

  #select(node: SelectQueryNode): Output {
    const ctes = this.#with(node.with);
    const sources: Source[] = [];
    this.#scopes.push(sources);
    try {
      for (const { table, lateral } of fromItems(node.from?.froms, node.joins)) this.#addItem(sources, table, lateral);
      // Conditions and orders read columns, but nothing of them leaves the database: only their subqueries are checked.
      this.#scan([node.joins?.map((join) => join.on), node.where, node.groupBy, node.having, node.orderBy, node.distinctOn]);
      const output = this.#selections(node, node.selections ?? [], sources);
      // The parts of a union see none of the first part's sources: a name in one resolves in the selects around the compound.
      this.#hidden.push(sources);
      try {
        for (const operation of node.setOperations ?? []) this.#union(output, this.#select(operation.expression as SelectQueryNode));
      } finally {
        this.#hidden.pop();
      }
      return output;
    } finally {
      this.#scopes.pop();
      if (ctes) this.#ctes.pop();
    }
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

  #write(node: InsertQueryNode | UpdateQueryNode | DeleteQueryNode | MergeQueryNode): void {
    const ctes = this.#with(node.with);
    const items =
      node.kind === 'InsertQueryNode'
        ? [node.into]
        : node.kind === 'UpdateQueryNode'
          ? [node.table, ...(node.from?.froms ?? []), ...(node.joins ?? []).map((join) => join.table)]
          : node.kind === 'MergeQueryNode'
            ? [node.into, node.using?.table]
            : [...node.from.froms, ...(node.using?.tables ?? []), ...(node.joins ?? []).map((join) => join.table)];
    const sources: Source[] = [];
    this.#scopes.push(sources);
    // `excluded` of an upsert is the row that was to be inserted: it carries the secret columns of the table written.
    const excluded: Source[] = [];
    this.#scopes.push(excluded);
    this.#targets.push(undefined);
    try {
      for (const item of items) if (item) this.#add(sources, this.#source(item));
      this.#targets[this.#targets.length - 1] = sources[0];
      if (node.kind === 'InsertQueryNode' && node.onConflict && sources[0]) {
        const { names, secret } = sources[0];
        excluded.push({ ref: 'excluded', ...(names ? { names } : {}), secret });
      }
      const { returning, with: _, ...rest } = node as typeof node & { returning?: ReturningNode };
      // A merge's using clause is a source; only its `on` is a part to scan.
      if (node.kind === 'MergeQueryNode') (rest as { using?: unknown }).using = node.using?.on;
      let scanned: unknown[] = Object.values(rest);
      if (node.kind === 'InsertQueryNode') scanned = Object.values(this.#copy(rest as InsertQueryNode));
      this.#scan(scanned);
      if (returning) this.#selections(returning, returning.selections, sources);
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
    const column = (at: number) => node.columns?.[at]?.column.name;
    const { values } = node;
    if (values && SelectQueryNode.is(values)) {
      const output = this.#select(values);
      output.names.forEach((name, at) => {
        if (name !== undefined && output.secret.has(fold(name)) && !into(column(at))) this.#refuse(`${name} of a subquery, copied into ${column(at) ?? 'a column without a name'}`);
      });
    } else if (values && ValuesNode.is(values)) {
      for (const row of values.values) {
        if (row.kind !== 'ValueListNode') continue;
        row.values.forEach((value, at) => {
          if (value.kind === 'ValueNode') return;
          if (into(column(at))) this.#scan(value);
          else this.#read(value);
        });
      }
    } else if (values) {
      this.#scan(values);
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
    for (const { name, expression } of node.expressions) {
      const table = name.table.table.identifier.name;
      const named = name.columns?.map((column) => column.column.name);
      const shadows = this.#tables.has(fold(table)) ? 'a table of the migrations' : this.#cte(table) ? 'a common table expression around it' : undefined;
      if (shadows) {
        throw new Error(
          withCode('D10', `${this.#relation ?? 'This query'} names a common table expression "${table}", which is also ${shadows} — rename the expression: whether a ` +
            'reference means the one or the other differs between databases, so the check for secret columns cannot follow it. See docs/migrations.md#secret-columns.'),
        );
      }
      if (!SelectQueryNode.is(expression)) {
        // A statement with `returning` as a common table expression: its columns are not followed — it cannot be read from.
        if (rootKind(expression) === 'writes') this.#write(expression as InsertQueryNode);
        else this.#scan(expression);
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
  #addItem(sources: Source[], table: OperationNode, lateral: boolean): void {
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
  }

  #source(item: OperationNode): Source {
    const alias = AliasNode.is(item) && IdentifierNode.is(item.alias) ? item.alias.name : undefined;
    const node = AliasNode.is(item) ? item.node : item;
    if (TableNode.is(node)) {
      const name = node.table.identifier.name;
      const ref = alias ?? name;
      const cte = this.#cte(name);
      if (cte) return { ref, ...(cte.known ? { names: cte.names } : {}), secret: cte.secret, ...(cte.untyped ? { untyped: true } : {}) };
      const known = this.#table(name);
      // The catalogs hold no data of the app, and a name they share with a table of the migrations is not that table. Another schema
      // of the app is the app's: the migrations know its tables by name only.
      const plain = node.table.schema === undefined || !CATALOG_SCHEMAS.has(fold(node.table.schema.name));
      return { ref, table: name, ...(known?.names ? { names: known.names } : {}), ...(known?.names && plain && this.#metadata.managed ? { spelled: true } : {}), secret: known?.secret ?? new Set() };
    }
    if (SelectQueryNode.is(node)) {
      const output = this.#select(node);
      return { ref: alias ?? '', ...(output.known ? { names: output.names } : {}), secret: output.secret };
    }
    // The columns a function or raw item is given are read like a selection's: its rows may hold their values.
    this.#read(node);
    return { ref: alias ?? '', secret: new Set(), untyped: true };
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
  #add(sources: Source[], source: Source): void {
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
  }

  /** Checks the selections of a select (or a returning), and records them spelled out where they must be. */
  #selections(owner: OperationNode, selections: readonly SelectionNode[], sources: readonly Source[]): MutableOutput {
    const output: MutableOutput = { names: [], secret: new Set(), known: true };
    const kept: SelectionNode[] = [];
    let changed = false;
    for (const node of selections) {
      const { selection } = node;
      const all = selection.kind === 'SelectAllNode' ? sources : ReferenceNode.is(selection) && selection.column.kind === 'SelectAllNode' ? [this.#own(selection.table!.table.identifier.name, sources)] : undefined;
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
      const column = AliasNode.is(selection) ? askedOf(selection) : undefined;
      if (column) {
        // Asked for: it leaves this select as a secret column — and a relation's JSON never holds one.
        if (this.#relation !== undefined) this.#read(column);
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
    if (this.#owns(node, kind)) return this.#write(node as InsertQueryNode);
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
    if (kind === 'ReferenceNode') return this.#reference(node as ReferenceNode);
    if (kind === 'ColumnNode') return this.#name((node as ColumnNode).column.name);
    // A table as a value is its whole row (`eb.table('users')`, `sql.table()`); `sql.id()` is a name, a column's or a source's.
    if (kind === 'TableNode') return this.#row((node as TableNode).table.identifier.name);
    if (kind === 'IdentifierNode') return this.#name((node as IdentifierNode).name);
    if (kind === 'AliasNode') return this.#read((node as AliasNode).node);
    for (const value of Object.values(node)) if (value !== null && typeof value === 'object') this.#read(value);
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
        for (const value of Object.values(node)) if (value !== null && typeof value === 'object') this.#scan(value);
      } finally {
        this.#ddl -= 1;
      }
      return this.#generated(node as OperationNode);
    }
    // A generated column outside a table's DDL (a column definition written into raw SQL): the table it computes from is not known.
    if (kind === 'GeneratedNode' && (node as { expression?: unknown }).expression !== undefined && this.#ddl === 0) {
      throw new Error(withCode('D10', `${this.#relation ?? 'This query'} has a generated column outside the DDL of a table, so the check for secret columns cannot tell which table its expression reads — the query was not sent. Build it with db.schema.createTable() or db.schema.alterTable(). See docs/migrations.md#secret-columns.`));
    }
    if (this.#owns(node, kind)) return this.#write(node as InsertQueryNode);
    if (kind === 'FunctionNode' || kind === 'AggregateFunctionNode') this.#named(node as FunctionNode);
    if (kind === 'FunctionNode' && ((node as FunctionNode).func === MANY || (node as FunctionNode).func === ONE)) return this.#relationOf(node as FunctionNode);
    if (kind === 'ColumnUpdateNode') return this.#assigned(node as ColumnUpdateNode);
    // An insert of a merge: the table written is the merge's.
    if (kind === 'InsertQueryNode') return this.#scan(Object.values(this.#copy(node as InsertQueryNode)));
    if (kind === 'ValuesNode') {
      for (const row of (node as ValuesNode).values) if (row.kind === 'ValueListNode') for (const value of row.values) if (value.kind !== 'ValueNode') this.#read(value);
      return;
    }
    for (const value of Object.values(node)) if (value !== null && typeof value === 'object') this.#scan(value);
  }

  /**
   * The value of a `set` (an update's, an upsert's, a merge's) is stored, and a later select hands it out: it is read like a
   * selection — unless a secret column of the table written receives it.
   */
  #assigned(node: ColumnUpdateNode): void {
    const name = ColumnNode.is(node.column) ? node.column.column.name : undefined;
    if (name !== undefined && this.#targets.at(-1)?.secret.has(fold(name))) this.#scan(node.value);
    else this.#read(node.value);
  }

  #relationOf(node: FunctionNode): void {
    const relation = this.#relation;
    this.#relation = String((node.arguments[1] as ValueNode | undefined)?.value ?? 'A relation');
    try {
      this.#select(node.arguments[0] as SelectQueryNode);
    } finally {
      this.#relation = relation;
    }
  }

  #reference(node: ReferenceNode): void {
    const qualifier = node.table?.table.identifier.name;
    if (node.column.kind === 'SelectAllNode') return this.#row(qualifier ?? '');
    if (qualifier === undefined) return this.#name(node.column.column.name);
    const source = this.#resolve(qualifier);
    if (source.untyped) this.#untyped(source);
    if (source.secret.has(fold(node.column.column.name))) this.#refuse(`${source.table ?? source.ref}.${node.column.column.name}`);
  }

  /** A name without a table: any source in scope may have it as a column (over-strict on purpose) — or be it, as a whole row. */
  #name(name: string): void {
    for (const sources of this.#scopes.toReversed()) {
      for (const source of sources) {
        if (source.untyped) this.#untyped(source);
        if (source.secret.has(fold(name))) this.#refuse(`${source.table ?? source.ref}.${name}`);
        // A column of that name is a column, not the row (a table `status` with a column `status`).
        if (fold(source.ref) === fold(name) && !source.names?.some((column) => column !== undefined && fold(column) === fold(name))) this.#row(name);
      }
    }
  }

  #row(name: string): void {
    const source = this.#resolve(name);
    if (source.untyped) this.#untyped(source);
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
    for (const sources of this.#scopes.toReversed()) {
      if (this.#hidden.includes(sources)) continue;
      const source = sources.find((candidate) => fold(candidate.ref) === fold(name));
      if (source) return source;
    }
    const cte = this.#cte(name);
    if (cte) return { ref: name, names: cte.names, secret: cte.secret, ...(cte.untyped ? { untyped: true } : {}) };
    const known = this.#table(name);
    return { ref: name, table: name, ...(known?.names && this.#metadata.managed ? { spelled: true } : {}), secret: known?.secret ?? new Set() };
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
  if (TableNode.is(node as OperationNode)) into.add(fold((node as TableNode).table.identifier.name));
  else for (const value of Object.values(node)) if (value !== null && typeof value === 'object') tablesIn(value, into);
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
  if (AliasNode.is(node) && IdentifierNode.is(node.alias)) return node.alias.name;
  if (ReferenceNode.is(node) && ColumnNode.is(node.column)) return node.column.column.name;
  if (ColumnNode.is(node)) return node.column.name;
  return undefined;
}
