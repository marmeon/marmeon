/** A value of the app as a column of a query. */
import { Expression, OWN, refuseForeign, returned } from './builder.ts';
import { constantOf } from './nodes.ts';
import type { Expr, NullValue } from './types.ts';

/**
 * A value that a query selects, the same in every row: `constant('post')`, or `constant(null)` where a query put together with others
 * has no such column. Text, a number, true, false, a `Date` or `null`. It throws a `TypeError` for anything else, for NaN and the
 * infinities, a time outside the years 1 to 9999, and text with NUL or half a surrogate pair. See
 * `docs/query-builder.md#combining-queries`.
 */
export function constant<const T extends string | number | boolean | Date>(
  value: T,
): Expr<T extends Date ? string : T, [Extract<T, Date>] extends [never] ? unknown : Date>;
/** `null`, or a value that may be it, is selected and tested with `isNull()`, and nothing else. */
export function constant<const T extends string | number | boolean | Date | null>(
  value: T,
): NullValue<T extends Date ? string : T>;
export function constant(value: unknown): unknown {
  refuseForeign(value);
  const refuse = (what: string): never => {
    throw new TypeError(`constant() takes text, a number, true, false, a Date or null, not ${what}.`);
  };

  switch (typeof value) {
    case 'string':
      if (value.includes('\0') || !value.isWellFormed())
        return refuse('a text with NUL or half a surrogate pair, which not every database takes');
      break;
    case 'number':
      if (!Number.isFinite(value)) return refuse('NaN or an infinity, which not every database has');
      break;
    case 'boolean':
      break;
    case 'bigint':
      return refuse('a bigint, which no row gives back: write it in sql`…`');

    default:
      if (value === null) break;
      if (!(value instanceof Date)) return refuse(returned(value));
      if (Number.isNaN(value.getTime())) return refuse('an invalid Date');
      if (value.getUTCFullYear() < 1 || value.getUTCFullYear() > 9999) return refuse('a time outside the years 1 to 9999');
  }

  return new Expression(OWN, constantOf(value as string | number | boolean | Date | null));
}
