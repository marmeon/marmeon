import { withCode } from '@marmeon/core/internal';
import {
  MysqlQueryCompiler,
  type AggregateFunctionNode,
  type ExplainNode,
  type UnaryOperationNode,
  type AliasNode,
  type SetOperationNode,
  type ColumnNode,
  type ReferenceNode,
  type SelectionNode,
  type IdentifierNode,
  type JoinNode,
  type OperationNode,
  type OrderByItemNode,
  type OrderByNode,
  type ParensNode,
  type SelectModifierNode,
  type SelectQueryNode,
  type TableNode,
  type FunctionNode,
  type JSONOperatorChainNode,
  type JSONPathNode,
  type OperatorNode,
  type RawNode,
  type CompiledQuery,
  type QueryId,
  type RootOperationNode,
  type ValuesNode,
} from 'kysely';
import {
  COMMENT_STARTS,
  endsMysqlDashes,
  LINE_COMMENT_STARTS,
  LineCommentTracker,
  minusBeforeMinus,
  refuseExplainFormat,
  refuseFunctionName,
  refuseJsonOperator,
  refuseOperator,
} from './compiler-text.ts';
import { hasExecutableComment, mysqlCode } from './schema/mysql-words.ts';
import { UnsupportedDriverError } from './supported-driver.ts';

/** What starts a comment on MySQL: `#` besides `--` and `/*`. */
const MYSQL_COMMENT_STARTS: readonly string[] = [...COMMENT_STARTS, '#'];

/** What starts a comment to the end of the line on MySQL: `#` besides `--`. */
const MYSQL_LINE_COMMENT_STARTS: readonly string[] = [...LINE_COMMENT_STARTS, '#'];

/**
 * Kysely's MySQL compiler, where Marmeon's own differences from it go: what MySQL spells otherwise than the other drivers. Every
 * statement of a MySQL connection is compiled here, before it is sent, so a refusal sends nothing.
 */
export class MarmeonMysqlCompiler extends MysqlQueryCompiler {
  /** The names the select lists being compiled give to an expression that is not that same column — innermost last. */
  readonly #renamed: Set<string>[] = [];

  /** The order list of each select being compiled, innermost last: an order inside a window or an aggregate does not see the select list's names. */
  readonly #ownOrder: (OrderByNode | undefined)[] = [];

  protected override visitReturning(): never {
    throw new UnsupportedDriverError(
      withCode(
        'D29',
        "MySQL has no RETURNING, so this statement was not sent: the repository's insert() and update() return the row on MySQL; otherwise read the row after the write. See docs/queries.md#writing-on-mysql.",
      ),
    );
  }

  protected override visitOnConflict(): never {
    throw new UnsupportedDriverError(
      withCode(
        'D29',
        'MySQL has no ON CONFLICT, so this statement was not sent: use onDuplicateKeyUpdate(), which acts on a conflict with any unique index, or read the row and then insert or update it. See docs/queries.md#writing-on-mysql.',
      ),
    );
  }

  protected override visitMergeQuery(): never {
    throw new UnsupportedDriverError(
      withCode(
        'D29',
        'MySQL has no MERGE, so this statement was not sent: write the rows with insert() and update(). See docs/queries.md#writing-on-mysql.',
      ),
    );
  }

  readonly #lines = new LineCommentTracker(MYSQL_LINE_COMMENT_STARTS, true);

  /** A fragment ended in `--`: the next text written decides whether that is a comment, which a line break then ends. */
  #dashesWait = false;

  override compileQuery(node: RootOperationNode, queryId: QueryId): CompiledQuery {
    this.#lines.reset();
    this.#dashesWait = false;

    return super.compileQuery(node, queryId);
  }

  protected override append(str: string): void {
    if (this.#dashesWait && str !== '') {
      this.#dashesWait = false;
      if (str[0] !== '\n' && endsMysqlDashes(str.charCodeAt(0))) {
        this.#lines.write('\n');
        super.append('\n');
      }
    }

    this.#lines.write(str);
    super.append(str);
  }

  protected override visitRaw(node: RawNode): void {
    const start = this.#lines.length;

    super.visitRaw(node);
    if (this.#lines.commentSince(start)) this.append('\n');
    else if (this.#lines.pendingDashSince(start)) this.#dashesWait = true;
  }

  protected override visitFunction(node: FunctionNode): void {
    refuseFunctionName(node.func);
    super.visitFunction(node);
  }

  protected override visitAggregateFunction(node: AggregateFunctionNode): void {
    refuseFunctionName(node.func);
    super.visitAggregateFunction(node);
  }

  protected override visitExplain(node: ExplainNode): void {
    if (node.format !== undefined) refuseExplainFormat(node.format);
    super.visitExplain(node);
  }

  /** On MySQL `#` starts a comment to the end of the line, as `--` does on every driver; Kysely accepts it as Postgres's XOR. */
  protected override visitOperator(node: OperatorNode): void {
    if (node.operator === '#') {
      throw new UnsupportedDriverError(
        withCode(
          'D29',
          'MySQL has no # operator, so this statement was not sent: on MySQL # starts a comment. XOR is ^. See docs/queries.md#writing-on-mysql.',
        ),
      );
    }

    refuseOperator(node.operator, MYSQL_COMMENT_STARTS);
    super.visitOperator(node);
  }

  protected override visitJSONOperatorChain(node: JSONOperatorChainNode): void {
    refuseJsonOperator(node.operator);
    super.visitJSONOperatorChain(node);
  }

  protected override visitJSONPath(node: JSONPathNode): void {
    refuseJsonOperator(node.inOperator);
    super.visitJSONPath(node);
  }

  protected override visitUnaryOperation(node: UnaryOperationNode): void {
    if (!minusBeforeMinus(node)) return super.visitUnaryOperation(node);
    this.visitNode(node.operator);
    this.append(' ');
    this.visitNode(node.operand);
  }

  /** The SQL a node compiles to, as it would be sent (a bound value is its `?`): compiled apart, so nothing of it is written twice. */
  #sentText(node: OperationNode): string {
    const scratch = new MarmeonMysqlCompiler();

    scratch.visitNode(node);

    return scratch.getSql();
  }

  /**
   * The lock of a statement does not reach the rows MySQL reads inside a derived table, which Postgres locks too. A source that a lock
   * clause covers is accepted only when it is a table, a subquery that locks every source of its own as strongly, `values(...)` or a
   * function call (Postgres locks none of the last two); anything else, such as raw SQL, is refused, because what it reads cannot be
   * told. A clause that names base tables with `of` leaves the other sources alone. A lock with `union`, `intersect` or `except` is
   * refused as Postgres refuses it.
   */
  protected override visitSelectQuery(node: SelectQueryNode): void {
    this.#refuseLockedSetOperation(node);
    const clauses = lockClauses(node, (raw) => this.#sentText(raw));

    // A raw part after `from` that may end in a lock (`limit(sql`1 for update`)`) is read as the raw end modifier is: fail closed.
    if (rawParts(node).some((raw) => rawMayLock(this.#sentText(raw)))) clauses.push({ mode: 'exclusive', of: undefined });
    if (clauses.length > 0) {
      for (const item of sourcesOf(node)) {
        const name = sourceName(item);
        const covering = clauses.filter((clause) => covers(clause, name));

        if (covering.length === 0) continue;
        const required = covering.some((clause) => clause.mode === 'exclusive') ? 'exclusive' : 'shared';

        this.#checkSource(item, name, required);
      }
    }

    this.#renamed.push(renamedBy(node.selections ?? []));
    this.#ownOrder.push(node.orderBy);
    try {
      super.visitSelectQuery(node);
    } finally {
      this.#renamed.pop();
      this.#ownOrder.pop();
    }
  }

  #refuseLockedSetOperation(node: SelectQueryNode): void {
    const operations = node.setOperations ?? [];

    if (operations.length === 0) return;
    // Read as the outer statement's raw text is: Postgres refuses any lock here, so a text that may be one is refused too.
    const locked = (query: OperationNode): boolean => {
      if (query.kind === 'SelectQueryNode') {
        const select = query as SelectQueryNode;

        return (
          lockClauses(select, (raw) => this.#sentText(raw)).length > 0 ||
          rawParts(select).some((raw) => rawMayLock(this.#sentText(raw)))
        );
      }

      return rawMayLock(this.#sentText(query));
    };
    // An entry that is no set operation is read as its text.
    const branch = (operation: OperationNode) =>
      operation.kind === 'SetOperationNode' ? unwrapParens((operation as SetOperationNode).expression) : operation;

    if (locked(node) || operations.some((operation) => locked(branch(operation)))) {
      throw new UnsupportedDriverError(
        withCode(
          'D29',
          'A lock cannot be combined with union, intersect or except, on any of their selects (Postgres refuses it too), so this statement was not sent: lock the rows in a separate query. See docs/queries.md#pages-and-row-locks-on-mysql.',
        ),
      );
    }
  }

  /** A source the outer lock covers must be a table, or hold a lock of its own on every source it reads, as strong as `required`. */
  #checkSource(item: OperationNode, name: string | undefined, required: 'exclusive' | 'shared'): void {
    const inner = sourceBody(item);

    if (inner === undefined || inner.kind === 'TableNode' || inner.kind === 'ValuesNode' || inner.kind === 'FunctionNode') {
      if (inner !== undefined) return;
      throw new UnsupportedDriverError(
        withCode(
          'D29',
          `MySQL's lock of the outer statement reaches only the rows of tables, and ${name === undefined ? 'a source' : `the source "${name}"`} is raw SQL or an expression the connection cannot read, so this statement was not sent: use a builder subquery with ${required === 'exclusive' ? 'forUpdate()' : 'forShare()'} of its own, or name the base tables with forUpdate('table'). See docs/queries.md#pages-and-row-locks-on-mysql.`,
        ),
      );
    }

    if (inner.kind === 'SelectQueryNode')
      this.#checkSelect(inner as SelectQueryNode, required, name === undefined ? 'a source' : `the source "${name}"`);
  }

  /** What a locked outer statement needs of a subquery: every source it reads is locked by a clause of its own, as strongly as `required`. */
  #checkSelect(query: SelectQueryNode, required: 'exclusive' | 'shared', label: string): void {
    const fix = required === 'exclusive' ? 'forUpdate()' : 'forShare()';

    if ((query.setOperations ?? []).length > 0) {
      throw new UnsupportedDriverError(
        withCode(
          'D29',
          `${label} combines selects with union, intersect or except, which no lock can cover (Postgres refuses a lock there too), so this statement was not sent: lock the rows in a separate query. See docs/queries.md#pages-and-row-locks-on-mysql.`,
        ),
      );
    }

    const own = lockClauses(query, (raw) => this.#sentText(raw), 'inner');

    for (const item of sourcesOf(query)) {
      const body = sourceBody(item);
      const name = sourceName(item);

      if (
        body === undefined ||
        (body.kind !== 'TableNode' &&
          body.kind !== 'ValuesNode' &&
          body.kind !== 'FunctionNode' &&
          body.kind !== 'SelectQueryNode')
      ) {
        throw new UnsupportedDriverError(
          withCode(
            'D29',
            `MySQL's lock of the outer statement reaches only the rows of tables, and a source of ${label} is raw SQL or an expression the connection cannot read, so this statement was not sent: use a builder subquery with ${fix} of its own. See docs/queries.md#pages-and-row-locks-on-mysql.`,
          ),
        );
      }

      if (body.kind === 'ValuesNode' || body.kind === 'FunctionNode') continue;
      if (body.kind === 'SelectQueryNode') {
        this.#checkSelect(body as SelectQueryNode, required, label);
        continue;
      }

      const covering = own.filter((clause) => covers(clause, name, 'own'));

      if (covering.some((clause) => clause.mode === 'exclusive') || (required === 'shared' && covering.length > 0)) continue;
      throw new UnsupportedDriverError(
        withCode(
          'D29',
          `MySQL's lock of the outer statement does not reach the rows ${label} reads, which Postgres locks, so this statement was not sent: put ${fix} on the subquery, covering ${name === undefined ? 'every table it reads' : `"${name}"`}. See docs/queries.md#pages-and-row-locks-on-mysql.`,
        ),
      );
    }
  }

  /**
   * MySQL sorts NULL first in an ascending order and has no `NULLS FIRST|LAST`: the order is a test for NULL, which sorts false before
   * true, and then the column itself, so the rows come in the order Postgres gives them. The expression is parenthesized unless it is
   * a plain column, so `is null` binds to all of it (`not a`, `a between x and y`, a raw `a or b`).
   */
  protected override visitOrderByItem(node: OrderByItemNode): void {
    if (node.nulls === undefined) return super.visitOrderByItem(node);
    if (node.nulls !== 'first' && node.nulls !== 'last')
      throw new UnsupportedDriverError(
        withCode(
          'D29',
          `MySQL has no NULLS ${String(node.nulls).toUpperCase()}, so this statement was not sent. See docs/queries.md#pages-and-row-locks-on-mysql.`,
        ),
      );
    const term = this.#sentText(node.orderBy);

    // SECURITY: a `/*!` or `/*+` comment is code or a hint to the server, by its version, and a quote inside one can end a string elsewhere: a term with the text, a string too, is not read, it is refused.
    if (hasExecutableComment(term)) {
      throw new UnsupportedDriverError(
        withCode(
          'D29',
          'An order with nullsFirst() or nullsLast() contains the text `/*!` or `/*+` (in a string too), which MySQL may run as code, so this statement was not sent: take it out. See docs/queries.md#pages-and-row-locks-on-mysql.',
        ),
      );
    }

    // `order by label` reads the select list's `label` on the other drivers, but MySQL may read a table's column of that name inside the NULL test; it cannot be told apart here, so every such name is refused. The sent text decides, so a raw term is read like a column.
    const bare = bareName(mysqlCode(term, 'kept'));

    if (bare !== undefined && this.#ownOrder.at(-1)?.items.includes(node) && this.#renamed.at(-1)?.has(fold(bare))) {
      throw new UnsupportedDriverError(
        withCode(
          'D29',
          `The select list names an expression "${bare}", and MySQL may read a column of that name instead of the expression in the NULL test of nullsFirst() and nullsLast(), so this statement was not sent: order by the expression itself, or leave out the NULL position. See docs/queries.md#pages-and-row-locks-on-mysql.`,
        ),
      );
    }

    // A whole number as the sent text is a column's position, which the test for NULL would turn into the constant it tests: the NULLs would land first. A bound `?` is a constant either way.
    if (BARE_NUMBER.test(mysqlCode(term, 'masked'))) {
      throw new UnsupportedDriverError(
        withCode(
          'D29',
          'MySQL reads a whole number in an order as the position of a column, and the NULL test of nullsFirst() and nullsLast() would make it a constant, so this statement was not sent: order by the column itself. See docs/queries.md#pages-and-row-locks-on-mysql.',
        ),
      );
    }

    const plain = node.orderBy.kind === 'ColumnNode' || node.orderBy.kind === 'ReferenceNode';

    this.append(plain ? '(' : '((');
    this.visitNode(node.orderBy);
    this.append(plain ? ' is null)' : ') is null)');
    this.append(node.nulls === 'last' ? ' asc, ' : ' desc, ');
    super.visitOrderByItem({ ...node, nulls: undefined } as OrderByItemNode);
  }

  /**
   * MySQL has `for update` and `for share` only. Each is at least as strong in its mode as the Postgres lock it stands for
   * (`for no key update` and `for key share` leave a foreign key's parent row open to others, these do not). The clause locks the rows
   * of the statement's own tables only: a subquery in `from` needs a lock of its own. A modifier this list does not know is refused,
   * never written as it is.
   */
  protected override visitSelectModifier(node: SelectModifierNode): void {
    if (node.rawModifier === undefined) {
      switch (node.modifier) {
        case 'ForUpdate':
        case 'ForNoKeyUpdate':
          this.append('for update');
          break;
        case 'ForShare':
        case 'ForKeyShare':
          this.append('for share');
          break;
        case 'NoWait':
          this.append('nowait');
          break;
        case 'SkipLocked':
          this.append('skip locked');
          break;
        case 'Distinct':
          this.append('distinct');
          break;
        default:
          throw new UnsupportedDriverError(
            withCode(
              'D29',
              `MySQL has no lock modifier ${JSON.stringify(node.modifier)}, so this statement was not sent. See docs/queries.md#pages-and-row-locks-on-mysql.`,
            ),
          );
      }

      if (node.of) {
        this.append(' of ');
        this.compileList(node.of, ', ');
      }

      return;
    }

    super.visitSelectModifier(node);
  }
}

/** What is left of a term of the order once strings and comments are gone: digits, wrapped in parentheses or after a unary plus. */
const BARE_NUMBER = /^(?:[\s(]|\+)*\d+[\s)]*$/;

const EXCLUSIVE = new Set(['ForUpdate', 'ForNoKeyUpdate']);
const LOCKS = new Set(['ForUpdate', 'ForNoKeyUpdate', 'ForShare', 'ForKeyShare']);
const RAW_EXCLUSIVE = /^\s*for\s+update(?:\s+nowait|\s+skip\s+locked)?\s*$/i;
const RAW_SHARED = /^\s*(?:for\s+share|lock\s+in\s+share\s+mode)(?:\s+nowait|\s+skip\s+locked)?\s*$/i;
const LOCK_PHRASE = /\b(?:for\s+update|for\s+share|lock\s+in\s+share\s+mode)\b/i;

/**
 * Whether raw SQL may hold a locking clause: one of the lock phrases outside its strings, comments and quoted names (a comment between
 * the words is a space, so `for/**\/update` counts), or a `/*!` or `/*+` text anywhere in it, strings included.
 */
function rawMayLock(text: string): boolean {
  return hasExecutableComment(text) || LOCK_PHRASE.test(mysqlCode(text, 'masked'));
}

interface LockClause {
  readonly mode: 'exclusive' | 'shared';
  /** The folded names it is limited to; `undefined` when it covers every source, `'unknown'` when an entry is no table name. */
  readonly of: ReadonlySet<string> | 'unknown' | undefined;
}

/**
 * Every lock clause of a select. A raw end modifier counts when it is exactly one of MySQL's lock forms; one that is not, on the outer
 * statement, counts as an exclusive lock on everything (it may be a lock, and a check must not pass on a guess), and on a subquery as none.
 */
function lockClauses(
  node: SelectQueryNode,
  textOf: (raw: OperationNode) => string,
  side: 'outer' | 'inner' = 'outer',
): LockClause[] {
  const clauses: LockClause[] = [];

  for (const modifier of node.endModifiers ?? []) {
    if (modifier.rawModifier !== undefined) {
      const text = textOf(modifier.rawModifier);

      if (RAW_EXCLUSIVE.test(text)) clauses.push({ mode: 'exclusive', of: undefined });
      else if (RAW_SHARED.test(text)) clauses.push({ mode: 'shared', of: undefined });
      else if (side === 'outer' && rawMayLock(text)) clauses.push({ mode: 'exclusive', of: undefined });
      continue;
    }

    if (modifier.modifier === undefined || !LOCKS.has(modifier.modifier)) continue;
    const entries = modifier.of?.map((entry) =>
      entry.kind === 'TableNode' ? fold((entry as TableNode).table.identifier.name) : undefined,
    );
    const of = entries === undefined ? undefined : entries.includes(undefined) ? 'unknown' : new Set(entries as string[]);

    clauses.push({ mode: EXCLUSIVE.has(modifier.modifier) ? 'exclusive' : 'shared', of });
  }

  return clauses;
}

/** The name as MySQL compares it, and wider: without case and accents (a wider fold only refuses more). */
function fold(name: string): string {
  // MySQL strips leading white space of an alias, and takes 0x09-0x0D for white space; `trim()` is wider (both ends, every white space), which only refuses more.
  return name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
}

/** The items a select reads from or joins. */
function sourcesOf(node: SelectQueryNode): OperationNode[] {
  return [...(node.from?.froms ?? []), ...(node.joins ?? []).map((join: JoinNode) => join.table)];
}

/** What a source is named by in a lock clause: its alias, or its table name without one. `undefined` when no plain name can be read. */
function sourceName(item: OperationNode): string | undefined {
  if (item.kind === 'TableNode') return (item as TableNode).table.identifier.name;
  if (item.kind === 'AliasNode')
    return (item as AliasNode).alias.kind === 'IdentifierNode' ? ((item as AliasNode).alias as IdentifierNode).name : undefined;

  return undefined;
}

/**
 * What a source reads: the table, or the subquery under its alias and any parentheses; `undefined` for anything else. `values(...)` and a
 * function call count only when nothing in them can read a table: a named function over plain arguments (`eb.fn('', [subquery])` is a
 * derived table in disguise).
 */
function sourceBody(item: OperationNode): OperationNode | undefined {
  const body = item.kind === 'AliasNode' ? unwrapParens((item as AliasNode).node) : item;

  if (body.kind === 'TableNode' || body.kind === 'SelectQueryNode') return body;

  return (body.kind === 'ValuesNode' || body.kind === 'FunctionNode') && plainExpression(body) ? body : undefined;
}

const FUNCTION_NAME = /^[A-Za-z_][\w$]*$/;

/** Whether an expression is built from values, columns and named functions of those only, so it reads no table (an allow-list). */
function plainExpression(node: OperationNode): boolean {
  switch (node.kind) {
    case 'ValueNode':
    case 'ColumnNode':
    case 'ReferenceNode':
    case 'IdentifierNode':
    case 'PrimitiveValueListNode':
      return true;
    case 'ParensNode':
      return plainExpression((node as ParensNode).node);
    case 'AliasNode':
      return plainExpression((node as AliasNode).node);
    case 'FunctionNode':
      return FUNCTION_NAME.test((node as FunctionNode).func) && (node as FunctionNode).arguments.every(plainExpression);
    case 'ValuesNode':
    case 'ValueListNode':
      return (node as ValuesNode).values.every(plainExpression);
    default:
      return false;
  }
}

/** The raw SQL of the parts of a select after `from`, where a locking clause could hide; a subquery is a statement of its own. */
function rawParts(node: SelectQueryNode): RawNode[] {
  const found: RawNode[] = [];
  const walk = (value: unknown): void => {
    if (typeof value !== 'object' || value === null) return;
    if (Array.isArray(value)) return void value.forEach(walk);
    const { kind } = value as { kind?: string };

    if (kind === 'SelectQueryNode') return;
    if (kind === 'RawNode') found.push(value as RawNode);
    for (const child of Object.values(value)) walk(child);
  };

  for (const part of [node.from, node.joins, node.where, node.groupBy, node.having, node.orderBy, node.limit, node.offset])
    walk(part);

  return found;
}

/** Whether a clause covers the source of this name. */
function covers(clause: LockClause, name: string | undefined, side: 'outer' | 'own' = 'outer'): boolean {
  if (clause.of === undefined) return true;
  // The outer statement fails closed: a name or an `of` it cannot read is covered, so the source is checked. A subquery's own lock must
  // prove it covers the source: a name it cannot read is covered by a clause without `of` only.
  if (clause.of === 'unknown' || name === undefined) return side === 'outer';

  return clause.of.has(fold(name));
}

function unwrapParens(node: OperationNode): OperationNode {
  let current = node;

  while (current.kind === 'ParensNode') current = (current as ParensNode).node;

  return current;
}

/** The one unqualified name a lexed term consists of (bare, backticked or double-quoted, in parentheses or not), or undefined. */
function bareName(code: string): string | undefined {
  // Only the ASCII white space 0x09-0x0D and the space separate: the other white space is a name character to MySQL. MySQL's unquoted identifier: digits, ASCII letters, `$`, `_` and every character from U+0080 on; all digits is a number.
  const match = /^[ \t\n\v\f\r(]*(?:`((?:[^`]|``)+)`|"((?:[^"]|"")+)"|([0-9A-Za-z$_\u{80}-\u{10FFFF}]+))[ \t\n\v\f\r)]*$/u.exec(
    code,
  );

  if (match === null) return undefined;
  if (match[3] !== undefined) return /^\d+$/.test(match[3]) ? undefined : match[3];

  return match[1]?.replaceAll('``', '`') ?? match[2]?.replaceAll('""', '"');
}

/** The name of an unqualified column, or undefined for any other order term. */
function bareColumnName(node: OperationNode): string | undefined {
  if (node.kind === 'ColumnNode') return (node as ColumnNode).column.name;
  if (
    node.kind === 'ReferenceNode' &&
    (node as ReferenceNode).table === undefined &&
    (node as ReferenceNode).column.kind === 'ColumnNode'
  )
    return ((node as ReferenceNode).column as ColumnNode).column.name;

  return undefined;
}

/** The folded aliases of a select list whose expression is not the plain column of that very name. */
function renamedBy(selections: ReadonlyArray<SelectionNode>): Set<string> {
  const names = new Set<string>();

  for (const { selection } of selections) {
    if (selection.kind !== 'AliasNode') continue;
    const { node, alias } = selection as AliasNode;

    if (alias.kind !== 'IdentifierNode') continue;
    const name = (alias as IdentifierNode).name;

    if (
      bareColumnName(node) !== name &&
      !(node.kind === 'ReferenceNode' && ((node as ReferenceNode).column as ColumnNode).column.name === name)
    )
      names.add(fold(name));
  }

  return names;
}
