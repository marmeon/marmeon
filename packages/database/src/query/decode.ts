/** What a row of a read becomes. It holds only what the writer saw: the schema may be another when the rows arrive. */
import { unsafeBigint } from '../bigint.ts';
import { isoTimestamp } from '../iso-timestamp.ts';
import { parseJson, toBoolean, toDecimal } from '../sqlite.ts';
import type { Dialect } from './dialects.ts';
import { quotedName } from './names.ts';
import type { ColumnType } from './operands.ts';
import type { Written } from './statement.ts';

type Convert = (value: unknown) => unknown;

/** A stored time; one that names no zone is UTC. Also the forms `isoTimestamp` leaves as they are, and a day that does not exist. */
const STORED = /^(\d{4}-\d\d-\d\d)(?:[ T] *(\d\d:\d\d)(?::(\d\d)(?:\.(\d+))?)? *(?:Z|([+-])(0\d|1[0-4])(?::?([0-5]\d))?)?)?$/;

// What is read must be a value to compare with: UTC, and cut to milliseconds as a comparison cuts the stored text.
function toTime(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const match = STORED.exec(value.trimEnd());

  if (!match) return isoTimestamp(value);
  const [, date, time = '00:00', seconds = '00', fraction = '', sign, hours, minutes = '00'] = match;
  const zone = sign ? `${sign}${hours}:${minutes}` : 'Z';
  const at = new Date(`${date}T${time}:${seconds}.${fraction.padEnd(3, '0').slice(0, 3)}${zone}`);

  return Number.isNaN(at.getTime()) ? value : at.toISOString();
}

// Not the error of `JSON.parse`, not even as the cause: its message quotes the stored text, which may be a secret.
function toJson(name: string): Convert {
  return (value) => {
    try {
      return parseJson(value);
    } catch {
      throw new TypeError(`${quotedName(name)} holds JSON text that does not parse, so the row cannot be read.`);
    }
  };
}

/** A sum of whole numbers, which two of the drivers give as text. */
function toWhole(value: unknown): unknown {
  if (typeof value !== 'string' && typeof value !== 'bigint') return value;
  const number = Number(value);

  if (!Number.isSafeInteger(number)) throw unsafeBigint();

  return number;
}

/** A sum of decimals where the database adds doubles: past the digits one keeps, the sum is another number. */
function toSummedDecimal(scale: number, digits: number): Convert {
  const convert = toDecimal(scale);

  return (value) => {
    if (typeof value === 'number' && Math.abs(value) * 10 ** scale >= 10 ** digits)
      throw new RangeError(
        `A sum of decimals has more than the ${digits} digits that SQLite adds exactly, so the row cannot be read.`,
      );

    return convert(value);
  };
}

function converterOf(name: string, type: ColumnType, dialect: Dialect): Convert | undefined {
  if (type.class === 'boolean') return toBoolean;
  if (type.class === 'integer') return type.summed ? toWhole : undefined;
  if (type.class === 'decimal')
    return type.summed && dialect.decimalDigits ? toSummedDecimal(type.scale!, dialect.decimalDigits) : toDecimal(type.scale!);
  // Only where a comparison goes by the instant: elsewhere the server compares the day it stores, one that does not exist included.
  if (type.class === 'time')
    return dialect.instant ? toTime : (value) => (typeof value === 'string' ? isoTimestamp(value) : value);

  // Parsed once: the other drivers hand over the value, and a JSON string `"[1]"` must stay text.
  return type.class === 'json' && dialect.parsesJson ? toJson(name) : undefined;
}

export function decoding(
  outputs: readonly { readonly name: string; readonly type: ColumnType }[],
  dialect: Dialect,
): Pick<Written, 'decode' | 'decoded'> {
  const conversions = outputs.flatMap(({ name, type }) => {
    const convert = converterOf(name, type, dialect);

    return convert ? [[name, convert] as const] : [];
  });

  return {
    // `other` is left to the adapter, which converts it as for every query.
    decoded: new Set(outputs.filter((out) => out.type.class !== 'other').map((out) => out.name)),
    decode: (row) => {
      for (const [name, convert] of conversions) row[name] = convert(row[name]);

      return row;
    },
  };
}
