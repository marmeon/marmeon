/** Which values and expressions go into which column: checked by the class of the column on every driver, so that each stores the same. */
import type { Dialect } from './dialects.ts';
import { param, type Bound, type ParamNode } from './nodes.ts';
import { bound, holds, unchecked, type ColumnType } from './operands.ts';

const PARTS = ['string', 'number', 'bigint', 'boolean'];

/** A value of the app for the column `name`, copied. The builder's own objects have to be told apart before. */
export function valueOf(value: unknown, name: string): ParamNode | null {
  if (value === null) return null;
  // Never the value itself in a message: it can be a secret.
  const refuse = (what: string): never => {
    throw new TypeError(`The value for ${name} is ${what}. The query was not sent.`);
  };

  if (typeof value === 'number' && !Number.isFinite(value))
    return refuse('NaN or infinite, which no other database than Postgres stores');
  if (value instanceof Date && Number.isNaN(value.getTime())) return refuse('an invalid Date');
  if (typeof value === 'string' && (value.includes('\0') || !value.isWellFormed()))
    return refuse('a text with NUL or half a surrogate pair, which not every database stores');
  if (!PARTS.includes(typeof value) && !(value instanceof Date || value instanceof Uint8Array))
    return refuse(
      typeof value === 'object'
        ? 'an object or a list. A JSON column takes its text: JSON.stringify(value)'
        : `a ${typeof value}: a column takes text, a number, a bigint, true, false, a Date, bytes or null`,
    );

  return param(value as Bound);
}

/** Checks a value against the column that takes it, and returns what is bound for it. */
export function stored(value: Bound, type: ColumnType, label: string, dialect: Dialect): unknown {
  const refuse = (what: string): never => {
    throw new TypeError(`${label} holds ${holds(type)} and cannot take ${what}, so the query was not sent.`);
  };

  if (type.class === 'json') {
    if (typeof value !== 'string' || !parses(value)) return refuse('what is no JSON text: pass JSON.stringify(value)');

    return value;
  }

  // Nobody knows what such a column takes: the database judges.
  if (type.class === 'other') return unchecked(value, dialect);
  const given = bound(value, type, label, dialect, 'take');

  // Characters, not UTF-16 units. SQLite would keep them all, and the others cut spaces at the end without a word.
  if (type.length !== undefined && (given as string).length > type.length && [...(given as string)].length > type.length)
    return refuse(`a text of more than ${type.length} characters`);
  if (type.class !== 'decimal') return given;
  const [whole, fraction = ''] = (given as string).replace('-', '').split('.') as [string, string?];
  const { digits, scale } = type as Required<ColumnType>;

  // Two databases would round it without a word, and SQLite keeps what is too large.
  if (fraction.length > scale) return refuse(`more than ${scale} digits after the point: round the value first`);
  if (whole !== '0' && whole.length > Math.max(0, digits - scale))
    return refuse(`more than ${Math.max(0, digits - scale)} digits before the point`);

  return given;
}

function parses(text: string): boolean {
  try {
    JSON.parse(text);

    return true;
  } catch {
    // Its message quotes the text.
    return false;
  }
}

/** Refuses an expression of another kind than the column that takes it. What SQL of the app gives, nobody knows: it is let through. */
export function checkStored(from: ColumnType, into: ColumnType, labels: readonly [from: string, into: string]): void {
  if (from.class === 'sql') return;
  if (from.class !== into.class || (from.class === 'other' && from.declared !== into.declared))
    throw new TypeError(
      `${labels[1]} holds ${holds(into)} and cannot take ${labels[0]}, which gives ${holds(from)}, so the query was not sent.`,
    );
  if (from.class === 'decimal' && from.scale! > into.scale!)
    throw new TypeError(
      `${labels[1]} has ${into.scale} digits after the point and cannot take ${labels[0]}, which has ${from.scale}: round it in sql\`…\`. The query was not sent.`,
    );
}
