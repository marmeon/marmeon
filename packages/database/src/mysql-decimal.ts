import { sql } from 'kysely';

/** A plain decimal literal without leading or trailing zeros (`'012.50'` is `'12.5'`), or `undefined` for any other text. */
export function canonicalDecimal(text: string): string | undefined {
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(text);

  if (!match) return undefined;
  const whole = match[2]!.replace(/^0+(?=\d)/, '');
  const digits = match[3] ?? '';
  let end = digits.length;

  while (end > 0 && digits[end - 1] === '0') end--;
  const fraction = digits.slice(0, end);
  const unsigned = fraction === '' ? whole : `${whole}.${fraction}`;

  return match[1] === '-' && unsigned !== '0' ? `-${unsigned}` : unsigned;
}

/**
 * A decimal key goes to MySQL as a decimal of its column's own precision and scale: the cast makes the comparison independent of how
 * the server types a parameter, so keys that differ past 15 digits stay apart. A value with more digits than the column holds is rounded or
 * clipped by the cast, and the row it then finds is turned down by the comparison in JavaScript. `type` is the column's, `decimal(10,2)`
 * or `numeric(8, 2)`; any other word is a `TypeError` naming `column`.
 */
export function decimalBound(type: string, column: string): (value: unknown) => unknown {
  const found = /^(?:decimal|numeric)\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)/.exec(type);

  if (!found)
    throw new TypeError(
      `${column} is a ${type || 'column of an unknown type'}, and a decimal key of that type cannot be bound exactly on MySQL — read the row with query().`,
    );
  const cast = sql.raw(`decimal(${Number(found[1])}, ${Number(found[2] ?? 0)})`);

  return (value) => sql`cast(${value} as ${cast})`;
}
