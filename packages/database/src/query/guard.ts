/**
 * Which part of a read may stand where, as far as a column marked secret is concerned. `render.ts` asks for every part it
 * writes, with the place it stands in, so nothing reaches the text unasked.
 */
import { withCode } from '@marmeon/core/internal';
import type { SchemaMetadata } from '../metadata.ts';
import type { ExpressionNode } from './nodes.ts';

/** How every refusal of this file ends; `solutions.ts` tells them from those of the connection's own check by it. */
export const NOT_SENT = 'The query was not sent.';

export type ExpressionKind = ExpressionNode['kind'];
/** How a query names a column: as it is, or asked for by name. */
export type Naming = Extract<ExpressionKind, 'column' | 'revealed' | 'equals-hash'>;
export type Position = 'output' | 'condition' | 'order' | 'group' | 'distinct' | 'relation' | 'assign-secret' | 'assign-plain';

const PLAIN: readonly ExpressionKind[] = ['column', 'compare', 'logic', 'null-check', 'in', 'contains', 'select'];
const ASKED: readonly ExpressionKind[] = ['revealed', 'equals-hash'];

/** SECURITY: a pair that is not listed is refused, a position without a list refuses everything. */
const PLACES: ReadonlyMap<Position, ReadonlySet<ExpressionKind>> = new Map<Position, ReadonlySet<ExpressionKind>>([
  ['output', new Set([...PLAIN, ...ASKED])],
  ['condition', new Set([...PLAIN, ...ASKED])],
  ['order', new Set(PLAIN)],
  ['group', new Set(PLAIN)],
  ['distinct', new Set(PLAIN)],
]);

export const mayStand = (position: Position, kind: ExpressionKind): boolean => PLACES.get(position)?.has(kind) ?? false;

/**
 * The position of a condition or an order of a select that stands at `outer`. One that refuses more than a condition does
 * holds for everything below it: what a nested select finds decides what its value is.
 */
export const below = (outer: Position, part: 'condition' | 'order'): Position =>
  outer === 'output' || outer === 'condition' ? part : outer;

/** Throws unless a query may name the column so, there. A connection another tool manages knows no secret column. */
export function checkColumn(metadata: SchemaMetadata, table: string, column: string, naming: Naming, position: Position): void {
  const secret = metadata.secrets.get(table)?.has(column) ?? false;

  if (mayStand(position, naming) && (naming !== 'column' || !secret)) return;
  throw new TypeError(withCode('D9', `${described(`${table}.${column}`, naming, secret)}, and ${reason(position)} ${NOT_SENT}`));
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
    default:
      return 'it cannot stand here.';
  }
}
