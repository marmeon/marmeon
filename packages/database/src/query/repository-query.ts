/** The query a repository's `query()` gives, looked at before anything is added to it: the only place that decides what one may be. */
import type { Kysely } from 'kysely';
import {
  conditionsOf,
  connectionOf,
  isCombined,
  isQuery,
  refuseForeign,
  RepositoryQuery,
  returned,
  selecting,
} from './builder.ts';
import { quotedName } from './names.ts';
import { holdsAggregate, logic, rebased, select, type ExpressionNode, type SelectNode, type Source } from './nodes.ts';

/** Whose query it has to be. */
export interface Owner {
  /** How a message names it: `PostRepository.query()`. */
  readonly name: string;
  readonly table: string;
  readonly handle: Kysely<any>;
}

/** Only conditions and an order say which rows the repository has, and only they are kept by everything the repository does. */
export function ownNode(given: unknown, { name, table, handle }: Owner): SelectNode {
  const node = nodeOfRepository(given, `${name} has to return`, `a query of its own table: start from super.query()`);

  if (node.from.kind !== 'source' || node.from.table !== table || connectionOf(given as never)() !== handle)
    throw new TypeError(
      `${name} returns a query of another table, connection or transaction than its repository is for (${quotedName(table)}): start from super.query(). The query was not sent.`,
    );

  return conditionsOnly(node, `${name} says which rows the repository has`);
}

/** What a callback made of the query it was given: conditions that were written on another one would be lost. */
export function descendant(given: unknown, from: Source, name: string): SelectNode {
  const node = nodeOfRepository(given, `The callback of ${name} has to return`, 'the query it was given');

  if (node.from !== from)
    throw new TypeError(
      `The callback of ${name} returns another query than the one it was given: return that one, (query) => query.where(…). The query was not sent.`,
    );

  return node;
}

function nodeOfRepository(given: unknown, name: string, what: string): SelectNode {
  if (given instanceof RepositoryQuery && RepositoryQuery.is(given)) return selecting(given, name);
  // Its rejection is nobody's: the refusal below is what the caller gets.
  if (given instanceof Promise) given.catch(() => undefined);
  else if (!isQuery(given)) refuseForeign(given);
  const got =
    given instanceof Promise
      ? 'a promise, and it cannot be async'
      : isQuery(given)
        ? isCombined(given)
          ? 'queries put together by union() or a sibling'
          : 'a query of another kind'
        : given === undefined
          ? 'nothing'
          : typeof given === 'object' && given !== null && !Array.isArray(given)
            ? 'something else'
            : returned(given);

  throw new TypeError(`${name} ${what}. It returned ${got}. The query was not sent.`);
}

/**
 * Refuses what a condition added later would not reach, or what a write by id could not keep. Every field of the tree is named: one
 * that is added to it is an error here until somebody decides. What the query reads from is checked by the caller.
 */
export function conditionsOnly(node: SelectNode, name: string): SelectNode {
  const { kind, origin, ctes, from, joins, where, columns, group, having, order, distinct, limit, offset, lock, ...rest } = node;

  rest satisfies Record<string, never>;
  void [kind, origin, from, where];
  const more = [
    ctes.length > 0 && 'a query with a name (cte() or recursiveCte())',
    joins.length > 0 && 'a join',
    group.length > 0 && 'groupBy()',
    having !== undefined && 'having()',
    distinct && 'distinct()',
    limit !== undefined && 'limit()',
    offset !== undefined && 'offset()',
    lock !== undefined && 'a lock',
    ((columns !== 'all' && columns.some(({ of }) => holdsAggregate(of))) || order.some(({ by }) => holdsAggregate(by))) &&
      'an aggregate',
    Object.keys(rest).length > 0 && 'something this check does not know',
  ].find((found) => found !== false);

  if (more) throw new TypeError(`${name}, so it takes conditions and an order, and it has ${more}. The query was not sent.`);

  return node;
}

/** `node` with the conditions of `other`, a query of the same table, beside its own: a row has to pass both. */
export function withConditionsOf(node: SelectNode, other: SelectNode): SelectNode {
  const parts = [...conditionsOf(rebased(other.where, other.from, node.from)), ...conditionsOf(node.where)];

  return select({ ...node, where: parts.length > 1 ? logic('and', parts) : parts[0] });
}

/** Whether it is written to leave out no row: `constant(true)`, or `notIn()` of an empty list. */
const holdsAlways = (part: ExpressionNode): boolean =>
  (part.kind === 'constant' && part.value === true) || (part.kind === 'in' && part.not && part.values.length === 0);

/** How many conditions leave out other rows than the soft-deleted ones: each part of an `and()`, however deep it stands. */
export function conditionCount(node: SelectNode): number {
  const counted = (part: ExpressionNode): number =>
    part.kind === 'logic' && part.operator === 'and'
      ? part.parts.reduce((sum, one) => sum + counted(one), 0)
      : Number(part.kind !== 'alive' && !holdsAlways(part));

  return node.where ? counted(node.where) : 0;
}
