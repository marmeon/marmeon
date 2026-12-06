import { withCode } from '@marmeon/core/internal';
import { AliasNode, BinaryOperationNode, OperatorNode, RawNode, UnaryOperationNode, ValueNode, type OperationNode } from 'kysely';

// The text Kysely writes into a statement as it is, checked where Marmeon's three query compilers write it: every statement of
// every connection passes one of them (the app's, `infrastructure()`, `withoutPlugins()`), so a refusal here sends nothing.

/** A function name Kysely may write as it is: ASCII letters, digits and `_`, with dots between the parts of a qualified name (`pg_catalog.lower`). */
export const FUNCTION_NAME = /^[A-Za-z_][A-Za-z0-9_.]*$/;

/** An explain format Kysely may write as it is (`json`, `text`). */
const EXPLAIN_FORMAT = /^[A-Za-z_][A-Za-z0-9_]*$/;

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
 * Whether a unary operation is a minus whose operand may be written with a leading `-`. Kysely writes a minus right before its operand,
 * so `eb.neg(eb.lit(-1))` would be `--1`: a comment to the end of the line, which swallows the columns after it. Such a minus is written
 * with a space after it (`- -1`); a single `eb.neg(eb.ref('x'))` stays `-"x"`.
 */
export function minusBeforeMinus(node: UnaryOperationNode): boolean {
  return OperatorNode.is(node.operator) && node.operator.operator === '-' && mayStartWithMinus(node.operand);
}

/** The node kinds whose SQL never starts with `-`: a name, a function call, `(`, `*` or a keyword. */
const NO_LEADING_MINUS: ReadonlySet<string> = new Set(['ReferenceNode', 'ColumnNode', 'IdentifierNode', 'TableNode', 'ParensNode', 'FunctionNode', 'AggregateFunctionNode', 'SelectQueryNode', 'CastNode', 'CaseNode', 'SelectAllNode']);

/**
 * Whether a node's SQL may start with `-`, read from its leftmost part only (one step per level, so the check stays linear): a minus,
 * a negative number, the left side of an operation, the text a raw node starts with. An empty raw node, one led by another raw node,
 * and a node of any other kind count as ones that may.
 */
function mayStartWithMinus(node: OperationNode): boolean {
  if (NO_LEADING_MINUS.has(node.kind)) return false;
  if (ValueNode.is(node)) return node.immediate === true && (typeof node.value === 'number' || typeof node.value === 'bigint') && String(node.value).startsWith('-');
  if (UnaryOperationNode.is(node)) return !(OperatorNode.is(node.operator) && (node.operator.operator === 'not' || node.operator.operator === 'exists'));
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
