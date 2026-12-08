import { withCode } from '@marmeon/core/internal';
import { ColumnNode, RawNode, ReferenceNode, SelectionNode, TableNode, type OperationNode, type RootOperationNode } from 'kysely';
import type { SchemaMetadata } from './metadata.ts';
import { hasNonAscii, isUnknownNonAscii, refusalFold } from './mysql-names.ts';
import { MANY, ONE, SECRET } from './placeholders.ts';

// What the secret marker of a column does to the statements of the query builder. A `selectAll()` or `returningAll()` of a table the
// migrations created is spelled out as the columns they know, without the secret ones — also where the table has none: a column that a
// newer migration added (and may have marked secret) is not one this process has heard of. And a select list or `returning` that names
// a secret column of a table in its own FROM, joins or target is refused unless `secret()` asks for it; in a relation it is refused
// even then. That second part is help against a mistake spelled with the column's name: a condition, an expression, a derived table,
// raw SQL or a copy is the query's own, and is not read (see docs/migrations.md#secret-columns).
// Names are compared without ASCII case, as SQLite does (`TOKEN` is `token` there).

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
  if (kindOf(node) === 'AliasNode') node = (node as unknown as { node: OperationNode }).node;
  const n = node as {
    func?: unknown;
    arguments?: readonly OperationNode[];
    sqlFragments?: readonly string[];
    parameters?: readonly OperationNode[];
  };

  if (kindOf(node) === 'FunctionNode' && n.func === SECRET) return n.arguments?.[0];
  if (kindOf(node) === 'RawNode' && n.sqlFragments?.length === 2 && n.sqlFragments[0] === ASKED && n.sqlFragments[1] === '')
    return n.parameters?.[0];

  return undefined;
}

/** The kind of a node, or `undefined` for anything that is none: every read here holds against a node built by hand. */
function kindOf(node: unknown): unknown {
  return node !== null && typeof node === 'object' ? (node as { kind?: unknown }).kind : undefined;
}

/** The name an identifier holds, or `undefined` when it is none. */
function identifierName(node: unknown): string | undefined {
  const name = (node as { name?: unknown } | null | undefined)?.name;

  return kindOf(node) === 'IdentifierNode' && typeof name === 'string' ? name : undefined;
}

/** The name a column node holds, or `undefined` when it is none. */
function columnName(node: unknown): string | undefined {
  return kindOf(node) === 'ColumnNode' ? identifierName((node as { column?: unknown }).column) : undefined;
}

/** The schema and the name of a table node, or `undefined` when it is none. */
function tableParts(node: unknown): { readonly schema: string | undefined; readonly name: string } | undefined {
  if (kindOf(node) !== 'TableNode') return undefined;
  const table = (node as { table?: { schema?: unknown; identifier?: unknown } }).table;
  const name = identifierName(table?.identifier);

  if (name === undefined) return undefined;

  return { schema: table?.schema === undefined ? undefined : (identifierName(table.schema) ?? ''), name };
}

/**
 * A column reference in `FROM` (`eb.ref('accounts').as('a')` in a join callback): Kysely writes it as a bare name, which the database
 * reads as a table, and a qualified one (`t.col`) as a schema and a table.
 */
function referenceParts(node: unknown): { readonly schema: string | undefined; readonly name: string } | undefined {
  let column = node;
  let schema: string | undefined;

  if (kindOf(node) === 'ReferenceNode') {
    const { table } = node as { table?: unknown; column?: unknown };

    column = (node as { column?: unknown }).column;
    if (table !== undefined) {
      // `db.schema.table` reads as that schema's table, as `schema.table` does.
      const parts = tableParts(table);

      if (parts === undefined) return undefined;
      schema = parts.name;
    }
  }

  if (kindOf(column) !== 'ColumnNode') return undefined;
  const name = identifierName((column as { column?: unknown }).column);

  return name === undefined ? undefined : { schema, name };
}

/** The one node a raw node holds with no text around it (`sql.table('accounts')`, `sql\`${…}\``), else `undefined`. */
function rawChild(node: unknown): unknown {
  if (kindOf(node) !== 'RawNode') return undefined;
  const { sqlFragments, parameters } = node as { sqlFragments?: readonly unknown[]; parameters?: readonly unknown[] };

  if (
    !Array.isArray(parameters) ||
    parameters.length !== 1 ||
    !Array.isArray(sqlFragments) ||
    sqlFragments.length !== 2 ||
    sqlFragments.some((fragment) => fragment !== '')
  )
    return undefined;

  return kindOf(parameters[0]) === 'IdentifierNode' ? undefined : parameters[0];
}

/** The table `sql.id('accounts')` or `sql.id('public', 'accounts')` names in `FROM`: identifiers joined by dots and nothing else. */
function idParts(node: unknown): { readonly schema: string | undefined; readonly name: string } | undefined {
  if (kindOf(node) !== 'RawNode') return undefined;
  const { sqlFragments, parameters } = node as { sqlFragments?: readonly unknown[]; parameters?: readonly unknown[] };

  if (
    !Array.isArray(parameters) ||
    !Array.isArray(sqlFragments) ||
    parameters.length < 1 ||
    parameters.length > 3 ||
    sqlFragments.length !== parameters.length + 1
  )
    return undefined;
  if (!sqlFragments.every((fragment, at) => fragment === (at === 0 || at === parameters.length ? '' : '.'))) return undefined;
  const names = parameters.map((parameter) => (kindOf(parameter) === 'IdentifierNode' ? identifierName(parameter) : undefined));

  if (names.some((name) => name === undefined)) return undefined;

  return { schema: names.length > 1 ? names.at(-2) : undefined, name: names.at(-1)! };
}

/**
 * The name an alias gives: an identifier, or the text `sql.id('x')` makes (a raw node with nothing around one identifier).
 * `undefined` for any other node, an alias of several names (`sql.id('a', 'b')`) included.
 */
function aliasName(alias: unknown): string | undefined {
  if (kindOf(alias) === 'IdentifierNode') return identifierName(alias);
  if (kindOf(alias) !== 'RawNode') return undefined;
  const { sqlFragments, parameters } = alias as { sqlFragments?: readonly unknown[]; parameters?: readonly unknown[] };

  if (
    !Array.isArray(parameters) ||
    parameters.length !== 1 ||
    !Array.isArray(sqlFragments) ||
    !sqlFragments.every((fragment) => fragment === '')
  )
    return undefined;

  return identifierName(parameters[0]);
}

/** The name a selection gets in the result, when the guard can tell it: an alias that is one name, or a column's name. Never throws. */
export function outputName(node: OperationNode): string | undefined {
  const kind = kindOf(node);

  if (kind === 'AliasNode') return aliasName((node as { alias?: unknown }).alias);
  if (kind === 'ReferenceNode') return columnName((node as { column?: unknown }).column);

  return columnName(node);
}

/** A table, alias or anything else a statement reads from or writes, under the name it is referred to by. */
interface Source {
  /** Its alias, or a table's own name; `undefined` for an item without either (raw SQL without an alias). */
  readonly ref: string | undefined;
  /** A table of the migrations, by the name the statement gives it. */
  readonly table?: string;
  /** The table's columns, as the migrations name them — `undefined` for a table with secret columns the catalog does not list. */
  readonly names?: readonly string[];
  /** Folded ({@link fold}), like every set of secret columns here. */
  readonly secret: ReadonlySet<string>;
}

const NONE: ReadonlySet<string> = new Set();

/** The schemas of the database's own catalog: no table of the migrations is in one, whatever its name. */
const CATALOG_SCHEMAS: ReadonlySet<string> = new Set(['pg_catalog', 'information_schema']);

/**
 * Spells `selectAll()` and `returningAll()` of the tables the migrations created out without their secret columns, at every depth of
 * `root`, and returns where. Throws when a select list or `returning` names a secret column of a table in its own FROM, joins or target
 * without `secret()`, when a relation names or asks for one, or when a select-all cannot leave the secret columns out.
 */
export function guardSecrets(root: RootOperationNode, metadata: SchemaMetadata): Spelled {
  const guard = new Guard(metadata);

  guard.walk(root);

  return guard.spelled;
}

class Guard {
  readonly #metadata: SchemaMetadata;
  readonly #tables: ReadonlyMap<string, Table>;
  readonly spelled = new Map<OperationNode, readonly SelectionNode[]>();
  /** The relation being walked (its label). */
  #relation: string | undefined;
  /** The names of the sources of the selects and writes around the node being walked, which a correlated subquery sees. */
  #outer: readonly string[] = [];

  constructor(metadata: SchemaMetadata) {
    this.#metadata = metadata;
    this.#tables = tablesOf(metadata);
  }

  /** Walks every property of every node; a kind it has no rule for is walked like any other, never skipped. */
  walk(node: unknown): void {
    if (node === null || typeof node !== 'object' || ArrayBuffer.isView(node)) return;
    if (Array.isArray(node)) {
      for (const item of node) this.walk(item);

      return;
    }

    const kind = kindOf(node);

    // A value is sent as a parameter, never compiled: the app's own object, not a part of the statement.
    if (kind === 'ValueNode' || kind === 'PrimitiveValueListNode') return;
    if (kind === 'FunctionNode') {
      const { func, arguments: args } = node as { func?: unknown; arguments?: readonly unknown[] };

      if ((func === MANY || func === ONE) && Array.isArray(args)) return this.#inRelation(args);
    }

    let own: readonly Source[] = [];

    if (kind === 'SelectQueryNode') own = this.#select(node);
    else if (kind === 'InsertQueryNode' || kind === 'UpdateQueryNode' || kind === 'DeleteQueryNode' || kind === 'MergeQueryNode')
      own = this.#write(node, kind);
    const outer = this.#outer;

    this.#outer = [...outer, ...own.flatMap((source) => (source.ref === undefined ? [] : [source.ref]))];
    try {
      for (const value of Object.values(node)) this.walk(value);
    } finally {
      this.#outer = outer;
    }
  }

  #inRelation(args: readonly unknown[]): void {
    const relation = this.#relation;

    this.#relation = String((args[1] as { value?: unknown } | undefined)?.value ?? 'A relation');
    try {
      this.walk(args[0]);
    } finally {
      this.#relation = relation;
    }

    this.walk(args.slice(1));
  }

  #select(node: object): readonly Source[] {
    const { from, joins, selections } = node as { from?: { froms?: unknown }; joins?: unknown; selections?: unknown };
    const sources = [...listOf(from?.froms), ...joinedBy(joins)].map((item) => this.#source(item));

    this.#selections(node as OperationNode, selections, sources);

    return sources;
  }

  #write(node: object, kind: string): readonly Source[] {
    const { returning } = node as { returning?: { selections?: unknown } };
    const n = node as {
      into?: unknown;
      table?: unknown;
      from?: { froms?: unknown };
      joins?: unknown;
      using?: { tables?: unknown; table?: unknown };
    };
    // MySQL's multi-table update names several tables in a list.
    const tables = kindOf(n.table) === 'ListNode' ? listOf((n.table as { items?: unknown }).items) : [n.table];
    const items =
      kind === 'InsertQueryNode'
        ? [n.into]
        : kind === 'UpdateQueryNode'
          ? [...tables, ...listOf(n.from?.froms), ...joinedBy(n.joins)]
          : kind === 'DeleteQueryNode'
            ? [...listOf(n.from?.froms), ...listOf(n.using?.tables), ...joinedBy(n.joins)]
            : [n.into, n.using?.table];
    const sources = items.filter((item) => item !== undefined).map((item) => this.#source(item));

    // Its tables are in scope for a subquery inside it, with or without a returning.
    if (kindOf(returning) === 'ReturningNode') this.#selections(returning as OperationNode, returning!.selections, sources);

    return sources;
  }

  /**
   * A FROM item, a joined table or a table written. A table the migrations created, outside the database's catalog, is known by its
   * alias or its name; anything else (a view, a subquery, raw SQL, a common table expression) has no columns the guard knows. A common
   * table expression named like a table counts as the table: a column it lacks fails at the database, and nothing leaks.
   */
  #source(item: unknown): Source {
    let node = item;
    let alias: string | undefined;

    // Brackets and aliases in either order: `("users" as "u")` is the table as much as `("users") as "u"`.
    for (;;) {
      if (kindOf(node) === 'ParensNode') node = (node as { node?: unknown }).node;
      else if (rawChild(node) !== undefined) node = rawChild(node);
      else if (kindOf(node) === 'AliasNode') {
        alias ??= aliasName((node as { alias?: unknown }).alias);
        node = (node as { node?: unknown }).node;
      } else break;
    }

    const parts = tableParts(node) ?? referenceParts(node) ?? idParts(node);

    if (parts === undefined) return { ref: alias, secret: NONE };
    this.#refuseOtherSpelling(parts.name);
    const table =
      parts.schema !== undefined && CATALOG_SCHEMAS.has(fold(parts.schema)) ? undefined : this.#tables.get(fold(parts.name));

    if (table === undefined) return { ref: alias ?? parts.name, secret: NONE };
    const exact = this.#metadata.kinds.get(parts.name);
    const names = exact ? namesOf(exact) : table.names;

    return { ref: alias ?? parts.name, table: parts.name, ...(names ? { names } : {}), secret: table.secret };
  }

  /**
   * On MySQL a table name with a character outside ASCII that is no table of the schema exactly, but one it would be if folded
   * further than MySQL does, is refused: a server with `lower_case_table_names` 1 or 2 reads `Keys` as `keys`, and the guard does not
   * imitate MySQL's folding (see mysql-names.ts), so the name would pass as a table with no secret columns.
   */
  #refuseOtherSpelling(name: string): void {
    if (this.#metadata.driver !== 'mysql' || !hasNonAscii(name) || this.#metadata.kinds.has(name)) return;
    const folded = refusalFold(name);

    for (const known of [...this.#metadata.kinds.keys(), ...this.#metadata.secrets.keys()]) {
      if (refusalFold(known) !== folded) continue;
      throw new Error(
        withCode(
          'D9',
          `${this.#relation ?? 'This query'} reads the table ${JSON.stringify(name)}, which MySQL may read as the table ${JSON.stringify(known)} — a name with a character outside ASCII must be exactly a table of the schema. ` +
            'See docs/migrations.md#secret-columns.',
        ),
      );
    }
  }

  /** Checks the selections of a select (or a returning), and records them spelled out where they must be. */
  #selections(owner: OperationNode, selections: unknown, sources: readonly Source[]): void {
    const list = listOf(selections);
    const kept: SelectionNode[] = [];
    let changed = false;

    for (const node of list) {
      const selection = (node as { selection?: unknown } | null)?.selection;

      if (kindOf(selection) === 'SelectAllNode') {
        const spelled = this.#all(sources);

        if (spelled === undefined) kept.push(node as SelectionNode);
        else {
          kept.push(...spelled);
          changed = true;
        }

        continue;
      }

      if (kindOf(selection) === 'ReferenceNode' && kindOf((selection as { column?: unknown }).column) === 'SelectAllNode') {
        const qualifier = tableParts((selection as { table?: unknown }).table)?.name;
        const source = this.#qualified(qualifier, sources);

        if (source.table === undefined && source.ref === qualifier) kept.push(node as SelectionNode);
        else if (source.table === undefined) {
          // Named in another letter case: spelled with the source's own name, which no outer source can answer to.
          kept.push(SelectionNode.createSelectAllFromTable(TableNode.create(source.ref!)));
          changed = true;
        } else {
          kept.push(...this.#spell([source], [source]));
          changed = true;
        }

        continue;
      }

      this.#named(selection, sources);
      kept.push(node as SelectionNode);
    }

    if (changed) this.spelled.set(owner, kept);
  }

  /**
   * The one source of this select that `selectAll('name')` names; the caller spells it out under the source's own name. A name that is
   * none of its own (a table of an outer query, which a correlated or lateral subquery sees) cannot be spelled here, and one that
   * several sources have in other letter cases cannot be told apart. A name one source has in another case is that source, unless an
   * outer source has it exactly: Postgres would read `"U".*` as that outer `"U"`. These are refused, since `name.*` could hand out
   * secret columns.
   */
  #qualified(qualifier: string | undefined, sources: readonly Source[]): Source {
    const found =
      qualifier === undefined ? [] : sources.filter((source) => source.ref !== undefined && fold(source.ref) === fold(qualifier));

    if (found.length === 1 && (found[0]!.ref === qualifier || !this.#outer.includes(qualifier!))) return found[0]!;
    const names = [...new Set([qualifier, ...found.map((source) => source.ref)])].map((name) => `"${name}"`).join(' and ');
    const what =
      found.length === 0
        ? 'which is no table or alias of its own select'
        : `which names ${names}, names that differ only in case`;

    throw new Error(
      withCode(
        'D9',
        `${this.#relation ?? 'This query'} selects all columns of "${qualifier ?? ''}", ${what} — name the columns it needs. See docs/migrations.md#secret-columns.`,
      ),
    );
  }

  /** What `*` over `sources` becomes: `undefined` when it stays `*`, else the selections that spell it out. */
  #all(sources: readonly Source[]): readonly SelectionNode[] | undefined {
    const known = sources.filter((source) => source.table !== undefined);

    if (known.length === 0 || (!this.#metadata.managed && known.every((source) => source.secret.size === 0))) return undefined;
    // An item without a name cannot be spelled as `name.*`: its `*` would hand out the secret columns next to it, or a column of a
    // known table that a newer migration added.
    if (sources.some((source) => source.ref === undefined))
      throw this.#cannotLeaveOut(sources, known.find((source) => source.secret.size > 0) ?? known[0]!);

    return this.#spell(sources, known);
  }

  /** The selections that spell out `sources`: a known table as its columns without the secret ones, any other as `ref.*`. */
  #spell(sources: readonly Source[], known: readonly Source[]): readonly SelectionNode[] {
    const spelled: SelectionNode[] = [];
    let columns = 0;

    for (const source of sources) {
      if (source.table === undefined) {
        spelled.push(SelectionNode.createSelectAllFromTable(TableNode.create(source.ref!)));
        columns += 1;
        continue;
      }

      if (source.names === undefined) {
        if (source.secret.size > 0) throw this.#cannotLeaveOut(sources, source);
        spelled.push(SelectionNode.createSelectAllFromTable(TableNode.create(source.ref!)));
        columns += 1;
        continue;
      }

      const own = this.#columnsOf(source);

      spelled.push(...own.selections);
      columns += own.names.length;
    }

    if (columns === 0) {
      throw new Error(
        withCode(
          'D9',
          `${this.#relation ?? 'This query'} selects all columns of ${known.map((source) => source.ref).join(', ')}, and every one is a secret column — ` +
            'name the columns it needs, and read a secret one with secret(eb, …). See docs/migrations.md#secret-columns.',
        ),
      );
    }

    return spelled;
  }

  #cannotLeaveOut(sources: readonly Source[], holder: Source): Error {
    const refs = sources.map((source) => source.ref ?? 'an item without a name').join(', ');
    const what =
      holder.secret.size > 0
        ? `the secret columns of ${holder.table}`
        : `the columns of ${holder.table} that the migrations do not describe`;

    return new Error(
      withCode(
        'D9',
        `${this.#relation ?? 'This query'} selects all columns of ${refs}, and cannot leave out ${what} — name the columns it needs. ` +
          'See docs/migrations.md#secret-columns.',
      ),
    );
  }

  /**
   * A selection that is a reference to a secret column of one of `sources` — by name, qualified, through an alias, under any alias —
   * is refused unless `secret()` asks for it. In a relation every `secret()` is refused, whatever table its column belongs to: a
   * relation never loads one. Anything else is not read here.
   */
  #named(selection: unknown, sources: readonly Source[]): void {
    const column = askedOf(selection as OperationNode);

    if (column !== undefined) {
      if (this.#relation === undefined) return;
      throw this.#refusal(this.#secretColumn(column, sources) ?? asWritten(column));
    }

    const node = kindOf(selection) === 'AliasNode' ? (selection as { node?: unknown }).node : selection;
    const found = this.#secretColumn(node, sources);

    if (found) throw this.#refusal(found);
  }

  /** The table and column a reference names, when it is a secret column of one of `sources`. */
  #secretColumn(node: unknown, sources: readonly Source[]): { readonly table: string; readonly column: string } | undefined {
    let column: string | undefined;
    let qualifier: string | undefined;

    if (kindOf(node) === 'ReferenceNode') {
      column = columnName((node as { column?: unknown }).column);
      const table = (node as { table?: unknown }).table;

      if (table !== undefined) {
        qualifier = tableParts(table)?.name;
        if (qualifier === undefined) return undefined;
      }
    } else column = columnName(node);
    if (column === undefined) return undefined;
    const folded = fold(column);
    const mysql = this.#metadata.driver === 'mysql';
    // A source the name may refer to. On MySQL an alias or qualifier with a character outside ASCII may be this source in another spelling.
    const named = sources.filter(
      (source) =>
        source.table !== undefined &&
        (qualifier === undefined ||
          (source.ref !== undefined &&
            (fold(source.ref) === fold(qualifier) || (mysql && (hasNonAscii(source.ref) || hasNonAscii(qualifier)))))),
    );

    // MySQL folds names with Unicode rules the guard does not imitate (see mysql-names.ts): a name with a character outside ASCII is
    // read as a secret column unless it is exactly a column of one of these sources.
    if (
      mysql &&
      named.some((source) => source.secret.size > 0) &&
      isUnknownNonAscii(column, { has: (name) => named.some((source) => source.names?.includes(name)) })
    ) {
      throw this.#unreadable(named.find((source) => source.secret.size > 0)!.table!, column);
    }

    for (const source of named) {
      if (source.secret.has(folded)) return { table: source.table!, column };
    }

    return undefined;
  }

  /** The refusal of a name MySQL may read as a secret column of `table`, though it is none of the table's columns exactly. */
  #unreadable(table: string, column: string): Error {
    return new Error(
      withCode(
        'D9',
        `${this.#relation ?? 'This query'} selects ${JSON.stringify(column)} of ${table}, a name MySQL may read as another spelling of a secret column — ` +
          'a name with a character outside ASCII must be exactly a column of the table. See docs/migrations.md#secret-columns.',
      ),
    );
  }

  #refusal({ table, column }: { readonly table: string; readonly column: string }): Error {
    if (this.#relation !== undefined) {
      return new Error(
        withCode(
          'D9',
          `${this.#relation} selects ${table}.${column}, a secret column — a relation never loads one. Read it where it is needed, in a query of ` +
            'its own with secret(eb, …). See docs/queries.md#relations-and-secret-columns.',
        ),
      );
    }

    return new Error(
      withCode(
        'D9',
        `This query selects ${table}.${column}, a secret column, without secret() — read it with secret(eb, …) where it is needed. ` +
          'See docs/migrations.md#secret-columns.',
      ),
    );
  }

  /** The selections that spell out a table without its secret columns — the same nodes for a table every time (a query is hot). */
  #columnsOf(source: Source): { readonly names: readonly string[]; readonly selections: readonly SelectionNode[] } {
    const names = source.names!;
    // Not by an alias: a query that builds its aliases would grow the cache without end.
    const cacheable = source.table !== undefined && source.ref === source.table;
    const cached = cacheable ? spelledBy.get(names)?.get(source.ref!) : undefined;

    if (cached?.secret === source.secret) return cached;
    const kept = names.filter((column) => !source.secret.has(fold(column)));
    const spelled = {
      secret: source.secret,
      names: kept,
      selections: kept.map((column) =>
        SelectionNode.create(ReferenceNode.create(ColumnNode.create(column), TableNode.create(source.ref!))),
      ),
    };

    if (cacheable) {
      let byRef = spelledBy.get(names);

      if (!byRef) spelledBy.set(names, (byRef = new Map()));
      byRef.set(source.ref!, spelled);
    }

    return spelled;
  }
}

/** The table and column of a reference as the query writes them, for a refusal that names it. */
function asWritten(node: unknown): { readonly table: string; readonly column: string } {
  const reference = kindOf(node) === 'ReferenceNode' ? (node as { table?: unknown; column?: unknown }) : undefined;
  const column = columnName(reference ? reference.column : node) ?? 'a column';

  return { table: tableParts(reference?.table)?.name ?? 'its table', column };
}

/** The items of a list, or none when it is no list. */
function listOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

/** The tables of a list of joins. */
function joinedBy(joins: unknown): unknown[] {
  return listOf(joins)
    .map((join) => (join as { table?: unknown } | null)?.table)
    .filter((table) => table !== undefined);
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
const spelledBy = new WeakMap<
  readonly string[],
  Map<string, { secret: ReadonlySet<string>; names: readonly string[]; selections: readonly SelectionNode[] }>
>();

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
