import { withCode } from '@marmeon/core/internal';
import { AliasNode, BinaryOperationNode, OperatorNode, RawNode, UnaryOperationNode, ValueNode, type OperationNode } from 'kysely';

/** What starts a comment on every driver: `--` to the end of the line, `/*` to its close. */
export const COMMENT_STARTS: readonly string[] = ['--', '/*'];

/**
 * Whether what follows `--` makes it a comment on MySQL, which wants a space or a control character there (or the end of the text):
 * `2--1` is `2 - (-1)` to it. `next` is the character code after the `--`, `NaN` when there is none. Postgres and SQLite read every `--` as one.
 */
export function endsMysqlDashes(next: number): boolean {
  return Number.isNaN(next) || next <= 0x20 || next === 0x7f;
}

/** What starts a comment to the end of the line on every driver. */
export const LINE_COMMENT_STARTS: readonly string[] = ['--'];

// The text Kysely writes into a statement as it is, checked where Marmeon's three query compilers write it: every statement that
// Kysely compiles, on every connection, passes one of them (the app's, `infrastructure()`, `withoutPlugins()`), so a refusal here
// sends nothing.

/** A function name Kysely may write as it is: ASCII letters, digits and `_`, with dots between the parts of a qualified name (`pg_catalog.lower`). */
export const FUNCTION_NAME = /^[A-Za-z_][A-Za-z0-9_.]*$/;

/** An explain format Kysely may write as it is (`json`, `text`). */
const EXPLAIN_FORMAT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Follows what a compiler writes, one character once, so it knows where the last line comment of the current line starts without
 * reading the statement back. A compiler composes one: `write()` from its `append()`, `reset()` from its `compileQuery()`, and after
 * every raw fragment `commentSince()` says whether that fragment left a line comment open, which the compiler then ends with a line
 * break so it cannot swallow what follows (a condition, `limit`, `returning`). A marker inside a string literal counts too: nothing is
 * lexed, so a literal that is split across fragments gets the break inside it. With `mysqlDashes`, a `--` counts only when a space or
 * a control character follows it, which is known once the next text is written: `pendingDashSince()` says a `--` still waits for it.
 * See docs/queries.md#writing-queries.
 */
export class LineCommentTracker {
  readonly #markers: readonly string[];
  #length = 0;
  #commentStart = -1;
  #previous = '';
  readonly #mysqlDashes: boolean;
  /** Where a `--` that waits for the character after it starts, or -1. */
  #pendingDashes = -1;

  constructor(markers: readonly string[], mysqlDashes = false) {
    this.#markers = markers;
    this.#mysqlDashes = mysqlDashes;
  }

  /** The length of what has been written since the last `reset()`. */
  get length(): number {
    return this.#length;
  }

  /** Forgets what was written, for the next statement. */
  reset(): void {
    this.#length = 0;
    this.#commentStart = -1;
    this.#previous = '';
    this.#pendingDashes = -1;
  }

  write(text: string): void {
    for (let at = 0; at < text.length; at++) {
      const char = text[at]!;
      const position = this.#length + at;

      if (this.#pendingDashes >= 0) {
        if (endsMysqlDashes(char.charCodeAt(0))) this.#commentStart = this.#pendingDashes;
        this.#pendingDashes = -1;
      }

      if (char === '\n') this.#commentStart = -1;
      else {
        for (const marker of this.#markers) {
          if (marker.length === 1 ? char !== marker : this.#previous !== marker[0] || char !== marker[1]) continue;
          if (this.#mysqlDashes && marker === '--') this.#pendingDashes = position - 1;
          else this.#commentStart = position - (marker.length - 1);
        }
      }

      this.#previous = char;
    }

    this.#length += text.length;
  }

  /** Whether a `--` written since `start` waits for the character after it (MySQL only): the next text decides whether it is a comment. */
  pendingDashSince(start: number): boolean {
    return this.#pendingDashes >= start;
  }

  /** Whether the current line has a marker that starts at or after `start`, the `length` read before the fragment was written. */
  commentSince(start: number): boolean {
    return this.#commentStart >= start;
  }
}

/**
 * Refuses a function name that is no identifier: Kysely writes the name of `eb.fn()` and `fn.agg()` into the statement as it is, so
 * `fn('lower) || (select …', …)` would be SQL of its own. Marmeon's own placeholders are identifiers, so none is exempt.
 */
export function refuseFunctionName(name: unknown): void {
  if (typeof name === 'string' && FUNCTION_NAME.test(name)) return;
  throw new Error(
    withCode(
      'D10',
      `This query calls a function named ${JSON.stringify(name)}, which is no identifier — Kysely writes it into the statement as it is. Use a plain function name, or sql\`…\` for anything else. See docs/queries.md#writing-queries.`,
    ),
  );
}

/** Refuses an explain format that is no plain identifier: Kysely writes it into the statement as it is. */
export function refuseExplainFormat(format: unknown): void {
  if (typeof format === 'string' && EXPLAIN_FORMAT.test(format)) return;
  throw new Error(
    withCode(
      'D10',
      `The explain format ${JSON.stringify(format)} is no plain identifier, and the compiler writes it into the statement as it is — the query was not sent. Use a plain name such as json. See docs/queries.md#writing-queries.`,
    ),
  );
}

/**
 * Refuses an operator whose text contains the start of a comment: Kysely writes an operator into the statement as it is, and writes the
 * statement on one line, so a comment would swallow the rest of it (the conditions after it, a soft-delete filter). None of the operators
 * Kysely's builders accept contains one; only a hand-built `OperatorNode` can. An operator that is no string is refused too.
 */
export function refuseOperator(operator: unknown, commentStarts: readonly string[]): void {
  if (typeof operator === 'string' && !commentStarts.some((start) => operator.includes(start))) return;
  if (typeof operator !== 'string')
    throw new Error(
      withCode(
        'D10',
        'This query has an operator that is no string, so the statement was not compiled and nothing was sent. See docs/queries.md#writing-queries.',
      ),
    );
  throw new Error(
    withCode(
      'D10',
      `The operator ${JSON.stringify(operator)} contains the start of an SQL comment, and the compiler writes it into the statement as it is — the query was not sent. Use one of the operators the query builder accepts, or sql\`…\`. See docs/queries.md#writing-queries.`,
    ),
  );
}

/**
 * Refuses a JSON operator other than `->` and `->>`, the only ones the builder writes there: Kysely writes it right against what follows
 * it, with no space (`"a"->'b'`), so another operator could join that into a comment (`/` before `*`, `-` before `-1`).
 */
export function refuseJsonOperator(operator: OperationNode | undefined): void {
  if (operator === undefined || (OperatorNode.is(operator) && (operator.operator === '->' || operator.operator === '->>')))
    return;
  throw new Error(
    withCode(
      'D10',
      'A JSON reference in this query has an operator other than -> and ->>, which the compiler writes against what follows it — the query was not sent. See docs/queries.md#writing-queries.',
    ),
  );
}

/**
 * Whether a unary operation is a minus whose operand may be written with a leading `-`. Kysely writes a minus right before its operand,
 * so `eb.neg(eb.lit(-1))` would be `--1`: a comment to the end of the line, which swallows the columns after it. Such a minus is written
 * with a space after it (`- -1`); a single `eb.neg(eb.ref('x'))` stays `-"x"`.
 */
export function minusBeforeMinus(node: UnaryOperationNode): boolean {
  return OperatorNode.is(node.operator) && node.operator.operator === '-' && mayStartWithMinus(node.operand);
}

/** The node kinds whose SQL never starts with `-`: a name, a function call, `(`, `*` or a keyword. */
const NO_LEADING_MINUS: ReadonlySet<string> = new Set([
  'ReferenceNode',
  'ColumnNode',
  'IdentifierNode',
  'TableNode',
  'ParensNode',
  'FunctionNode',
  'AggregateFunctionNode',
  'SelectQueryNode',
  'CastNode',
  'CaseNode',
  'SelectAllNode',
]);

/**
 * Whether a node's SQL may start with `-`, read from its leftmost part only (one step per level, so the check stays linear): a minus,
 * a negative number, the left side of an operation, the text a raw node starts with. An empty raw node, one led by another raw node,
 * and a node of any other kind count as ones that may.
 */
function mayStartWithMinus(node: OperationNode): boolean {
  if (NO_LEADING_MINUS.has(node.kind)) return false;
  if (ValueNode.is(node))
    return (
      node.immediate === true &&
      (typeof node.value === 'number' || typeof node.value === 'bigint') &&
      String(node.value).startsWith('-')
    );
  if (UnaryOperationNode.is(node))
    return !(OperatorNode.is(node.operator) && (node.operator.operator === 'not' || node.operator.operator === 'exists'));
  if (BinaryOperationNode.is(node)) return mayStartWithMinus(node.leftOperand);
  if (AliasNode.is(node)) return mayStartWithMinus(node.node);
  if (RawNode.is(node)) {
    const first = node.sqlFragments[0] ?? '';

    if (first !== '') return first.startsWith('-');
    // Empty, or led by raw text that may compile to nothing (`sql.join([])`): what follows it is not read, so it may.
    const lead = node.parameters[0];

    return lead === undefined || RawNode.is(lead) || mayStartWithMinus(lead);
  }

  return true;
}
