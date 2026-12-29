/**
 * Which part of a read may stand where, as far as a column marked secret is concerned. `render.ts` asks for every part it
 * writes, with the place it stands in, so nothing reaches the text unasked.
 */
import { withCode } from '@marmeon/core/internal';
import type { SchemaMetadata } from '../metadata.ts';
import { quotedName } from './names.ts';
import type { ExpressionNode } from './nodes.ts';

/** How every refusal of this file ends; `solutions.ts` tells them from those of the connection's own check by it. */
export const NOT_SENT = 'The query was not sent.';

export type ExpressionKind = ExpressionNode['kind'];
/** How a query names a column: as it is, or asked for by name. */
export type Naming = Extract<ExpressionKind, 'column' | 'revealed' | 'equals-hash'>;
export type Position =
  | 'output'
  | 'condition'
  | 'order'
  | 'group'
  | 'distinct'
  /** What a query selects that union(), intersect() or except() compares with another. */
  | 'set'
  /** What a query of recursiveCte() gives on, which the database compares with every row before. */
  | 'recursion'
  | 'aggregate'
  | 'relation'
  /** What is written into a secret column, and into any other one. */
  | 'assign-secret'
  | 'assign-plain'
  /** The column that is written, not read. */
  | 'target'
  /**
   * A column a repository looks a row up by or compares in its own code: its key, and those of `findBy()`, `unique` and `exists`.
   * Only the renderer writes a column there, and what it holds stays in the repository.
   */
  | 'lookup';

const PLAIN: readonly ExpressionKind[] = [
  'column',
  'constant',
  'compare',
  'logic',
  'not',
  'null-check',
  'in',
  'in-query',
  'exists',
  'contains',
  'coalesce',
  'aggregate',
  'sql',
  'select',
  'count-of',
  'has',
  'key',
  'related',
  'rows',
  'alive',
];
const ASKED: readonly ExpressionKind[] = ['revealed', 'equals-hash'];

/** SECURITY: a pair that is not listed is refused, a position without a list refuses everything. */
const PLACES: ReadonlyMap<Position, ReadonlySet<ExpressionKind>> = new Map<Position, ReadonlySet<ExpressionKind>>([
  ['output', new Set([...PLAIN, ...ASKED])],
  ['condition', new Set([...PLAIN, ...ASKED])],
  ['order', new Set(PLAIN)],
  ['group', new Set(PLAIN)],
  ['distinct', new Set(PLAIN)],
  ['set', new Set(PLAIN)],
  ['recursion', new Set(PLAIN)],
  ['aggregate', new Set(PLAIN)],
  // Everything inside a relation, its conditions and its order among it: the rows are data the app hands on.
  ['relation', new Set(PLAIN)],
  ['assign-secret', new Set([...PLAIN, ...ASKED])],
  // The answer of equalsHash() tells nothing to whoever holds the hash.
  ['assign-plain', new Set([...PLAIN, 'equals-hash'])],
  ['target', new Set(['column'])],
  ['lookup', new Set(['column'])],
]);

export const mayStand = (position: Position, kind: ExpressionKind): boolean => PLACES.get(position)?.has(kind) ?? false;

/**
 * The position of a part of what stands at `outer`. One that refuses more than a condition does holds for everything below it:
 * what a nested select finds decides what its value is.
 */
export const below = (
  outer: Position,
  part: 'condition' | 'order' | 'group' | 'distinct' | 'set' | 'recursion' | 'aggregate' | 'relation',
): Position =>
  outer === 'output' ||
  outer === 'condition' ||
  outer === 'assign-secret' ||
  // What compares rows, and a relation, refuse all that this one does, and equalsHash() too.
  (outer === 'assign-plain' && part !== 'condition')
    ? part
    : outer;

/** Throws unless a query may name the column so, there. A connection another tool manages knows no secret column. */
export function checkColumn(metadata: SchemaMetadata, table: string, column: string, naming: Naming, position: Position): void {
  checkNamed(metadata.secrets.get(table)?.has(column) ?? false, `${table}.${column}`, naming, position);
}

/** {@link checkColumn} for a column of a query that is read like a table: `secret` where that query asked for one. */
export function checkNamed(secret: boolean, label: string, naming: Naming, position: Position, read?: 'from a query'): void {
  if (mayStand(position, naming) && (naming !== 'column' || !secret || position === 'target' || position === 'lookup')) return;
  const computed = read !== undefined && naming === 'column' && (position === 'output' || position === 'condition');
  const why = computed ? FROM_A_QUERY[position] : reason(position);

  throw new TypeError(withCode('D9', `${described(label, naming, secret)}, and ${why} ${NOT_SENT}`));
}

const CHOSEN = {
  order:
    'orderBy() takes an aggregate of rows that a reveal() chose or gave, or something of a source that an outer join leaves empty by what a reveal() says. The order of the rows then tells what a secret holds: select it, and sort in your code.',
  distinct:
    'distinct() compares an aggregate of rows that a reveal() chose or gave, or something of a source that an outer join leaves empty by what a reveal() says. The rows that are left then tell what a secret holds: select it without distinct(), and compare in your code.',
  group:
    'groupBy() takes something of a source that an outer join leaves empty by what a reveal() says, in its on or in the query it joins. The groups then tell what a secret holds: select it, and group in your code.',
  set: 'union(), intersect() and except() compare every column of their queries, and one of these holds an aggregate of rows that a reveal() chose or gave, or what the on of an outer join with reveal() decides. The rows that are left then tell what a secret holds: put the rows together with unionAll(), and compare in your code.',
  recursion:
    'recursiveCte() compares every column with the rows before, and one of these holds an aggregate of rows that a reveal() chose or gave, or what the on of an outer join with reveal() decides. The rows that are left then tell what a secret holds: read the secret with a query of its own, by the keys the recursion gives.',
} as const;

/** Refuses what would sort, group or compare by what tells a secret: an aggregate, or what an outer join leaves empty by it. */
export function refuseChosen(position: keyof typeof CHOSEN): never {
  throw new TypeError(withCode('D9', `${CHOSEN[position]} ${NOT_SENT}`));
}

// Such a column may be computed from a revealed one, and the types give that no reveal(): the advice has to hold for both.
const ADVICE =
  'It comes from a query that is read like a table: select the column itself with reveal() there and ask with reveal() again here, then compare or compute here. A reveal() in the on of an outer join there marks every column: keep it out of that on. An aggregate, a count or an answer over rows that a reveal() chose is read from the query that computes it, not through another.';
const FROM_A_QUERY: Readonly<Record<'output' | 'condition', string>> = {
  output: `this query selects it without asking. ${ADVICE}`,
  condition: `this query has a condition on it without asking. ${ADVICE}`,
};

/**
 * A query with a name is written once and read from several places. SECURITY: what it asked for has to be allowed at each of them, as if it
 * were written there.
 */
export function checkRead(
  name: string,
  asked: { readonly reveals: boolean; readonly hashes: boolean },
  position: Position,
): void {
  const naming =
    asked.reveals && !mayStand(position, 'revealed')
      ? 'revealed'
      : asked.hashes && !mayStand(position, 'equals-hash')
        ? 'equals-hash'
        : undefined;

  if (!naming) return;
  const asks = `The query ${quotedName(name)} asks for a secret with ${naming === 'revealed' ? 'reveal()' : 'equalsHash()'}, in what it gives or to choose its rows`;

  throw new TypeError(
    withCode(
      'D9',
      `${asks}, and ${reason(position)} Where it only chose its rows by the secret, read them with a query of their own first, and pass their keys here. ${NOT_SENT}`,
    ),
  );
}

function described(column: string, naming: Naming, secret: boolean): string {
  if (naming === 'column') return secret ? `${column} is a secret column` : column;

  return `${column} is asked for with ${naming === 'revealed' ? 'reveal()' : 'equalsHash()'}`;
}

const IN_CODE = 'reveal() and equalsHash() are refused here too: select the column with reveal() and';

function reason(position: Position): string {
  switch (position) {
    case 'output':
      return 'this query selects it without asking. Read it with reveal() where its value is needed, or compare a hash with equalsHash().';
    case 'condition':
      return 'this query has a condition on it without asking. Compare a hash with equalsHash(), or ask for the column with reveal().';
    case 'order':
      return `this query sorts by it or by what is computed from it. The order of the rows tells what a secret holds, so ${IN_CODE} sort in your code.`;
    case 'group':
      return `this query groups by it or by what is computed from it. The groups tell which rows hold the same secret, so ${IN_CODE} group in your code.`;
    case 'distinct':
      return `distinct() compares what this query selects. The rows that are left tell which ones hold the same secret, so ${IN_CODE} without distinct(), and compare in your code.`;
    case 'set':
      return `union(), intersect() and except() compare every column of their queries. The rows that are left tell which ones hold the same secret, so ${IN_CODE} put the rows together with unionAll(), and compare in your code.`;
    case 'recursion':
      return 'recursiveCte() compares every column with the rows before. The rows that are left tell which ones hold the same secret, so a recursion never gives one, and reveal() and equalsHash() are refused in what it selects: read the secret with a query of its own, by the keys the recursion gives.';
    case 'aggregate':
      return `an aggregate of this query reads it. What it gives can tell what the secrets of many rows hold, so ${IN_CODE} compute in your code.`;
    case 'relation':
      return 'a relation, as related(), many() and one() give it, never holds a secret, nor rows that a secret chose or sorted. reveal() and equalsHash() are refused there too: read the column with a query of its own.';
    case 'assign-secret':
      return 'this query writes it into a secret column without asking. Ask for it with reveal().';
    case 'assign-plain':
      return 'this query writes it, or what it decides, into a column that is not secret, which everyone who reads that one could see. A secret goes only into a secret column.';
    default:
      return 'it cannot stand here.';
  }
}
