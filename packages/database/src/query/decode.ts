/** What a row of a read becomes. It holds only what the writer saw: the schema may be another when the rows arrive. */
import { unsafeBigint } from '../bigint.ts';
import { isoTimestamp } from '../iso-timestamp.ts';
import { trimFraction } from '../mysql.ts';
import { parseJson, toBoolean, toDecimal } from '../sqlite.ts';
import type { Driver } from '../schema/blueprint.ts';
import { DIALECTS, type Dialect } from './dialects.ts';
import { quotedName } from './names.ts';
import type { ColumnType, Rows } from './operands.ts';
import type { Written } from './statement.ts';

type Convert = (value: unknown) => unknown;
type Output = Rows['outputs'][number];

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

/**
 * A decimal SQLite keeps as a double: its shortest digits, filled up to the scale. `toFixed()` alone would show the error of the
 * double where queries put together give a column more digits than a value has.
 */
function toScaled(scale: number): Convert {
  const rest = toDecimal(scale);

  return (value) => {
    // The digits of a whole number are exact, and beyond 2^53 the shortest ones say less.
    if (typeof value !== 'number' || !Number.isFinite(value) || Number.isInteger(value)) return rest(value);
    // With an exponent only below 1e-6.
    const [shortest, exponent] = String(value).split('e-') as [string, string?];
    const point = shortest.indexOf('.');
    const places = (point < 0 ? 0 : shortest.length - point - 1) + Number(exponent ?? 0);

    if (places > scale) return rest(value);
    const plain =
      exponent === undefined
        ? shortest
        : `${value < 0 ? '-' : ''}0.${'0'.repeat(Number(exponent) - 1)}${shortest.replace(/[-.]/g, '')}`;

    return plain + '0'.repeat(scale - places);
  };
}

/**
 * A sum of decimals where the database adds doubles: past the digits one keeps, the sum is another number. Those are counted at
 * the scale of the sum, which the column can have more than.
 */
function toSummedDecimal(scale: number, summedScale: number, digits: number): Convert {
  const convert = toScaled(scale);

  return (value) => {
    if (typeof value === 'number' && Math.abs(value) * 10 ** summedScale >= 10 ** digits)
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
    return type.summed && dialect.decimalDigits
      ? toSummedDecimal(type.scale!, type.sumScale!, dialect.decimalDigits)
      : toScaled(type.scale!);
  // Only where a comparison goes by the instant: elsewhere the server compares the day it stores, one that does not exist included.
  if (type.class === 'time')
    return dialect.instant ? toTime : (value) => (typeof value === 'string' ? isoTimestamp(value) : value);

  // Parsed once: the other drivers hand over the value, and a JSON string `"[1]"` must stay text.
  return type.class === 'json' && dialect.parsesJson ? toJson(name) : undefined;
}

const NUMBER = /^(?:-?(?:\d+(?:\.\d+)?(?:e[-+]?\d+)?|Infinity)|NaN)$/i;

/** What went into JSON as text because JSON would change it. What a column of SQLite holds beside its type stays as it is. */
function toNumber(value: unknown): unknown {
  if (typeof value !== 'string' || !NUMBER.test(value)) return value;
  const number = Number(value);

  if (/^-?\d+$/.test(value) && !Number.isSafeInteger(number)) throw unsafeBigint();

  return number;
}

/** From hexadecimal digits. `Buffer` where the driver gives one. */
const toBytes =
  ({ parsesJson }: Dialect): Convert =>
  (value) => {
    if (typeof value !== 'string') return value;
    const bytes = Buffer.from(value, 'hex');

    return parsesJson ? Uint8Array.from(bytes) : bytes;
  };

const toUtc: Convert = (value) => (typeof value === 'string' ? isoTimestamp(value) : value);
const asIs: Convert = (value) => value;

/** `{1,NULL}`, or `[0:1]={{1},{2}}`: the driver gives the numbers of such a list as text. */
const toTexts: Convert = (value) =>
  JSON.parse(
    (value as string)
      .replace(/^.*=/, '')
      .replaceAll('{', '[')
      .replaceAll('}', ']')
      .replaceAll('NULL', 'null')
      .replace(/-?\d+/g, '"$&"'),
  );

/** Of a type not named here: it stays as it came, and a number that is not safe, which JSON may have rounded, is refused. */
const unnamed: Convert = (value) => {
  if (typeof value === 'number' && Math.abs(value) > Number.MAX_SAFE_INTEGER) throw unsafeBigint();

  return value;
};

const toBuffer =
  (from: (text: string) => Buffer): Convert =>
  (value) =>
    from(value as string);

/** `base64:type15:AQI=`. */
const fromBase64 = toBuffer((text) => Buffer.from(text.slice(text.lastIndexOf(':') + 1), 'base64'));

/**
 * By what each database calls the types that travel otherwise: which one a value of the app's SQL is, only it knows, and one
 * database's name is free to the app in another. A name not listed stays as it came.
 */
const NAMED: Readonly<Record<Driver, ReadonlyMap<string, Convert>>> = {
  sqlite: new Map<string, Convert>([
    ['integer', toNumber],
    ['real', toNumber],
    ['blob', toBytes(DIALECTS.sqlite)],
  ]),
  pgsql: new Map<string, Convert>([
    ...['integer', 'bigint', 'real', 'double precision'].map((name): [string, Convert] => [name, toNumber]),
    ...['timestamp with time zone', 'timestamp without time zone'].map((name): [string, Convert] => [name, toUtc]),
    ['bigint[]', toTexts],
    ...['json', 'jsonb'].map((name): [string, Convert] => [name, asIs]),
    // `\x0102`.
    ['bytea', toBuffer((text) => Buffer.from(text.slice(2), 'hex'))],
  ]),
  mysql: new Map<string, Convert>([
    ...['INTEGER', 'UNSIGNED INTEGER', 'DOUBLE'].map((name): [string, Convert] => [name, toNumber]),
    ...['DATETIME', 'TIMESTAMP'].map((name): [string, Convert] => [name, toUtc]),
    ['TIME', (value) => trimFraction(value as string)],
    ...['BIT', 'BLOB'].map((name): [string, Convert] => [name, fromBase64]),
  ]),
};

/** A value that travels with what the database calls its type: `[type, value]`. */
const fromTagged = ([named, given]: [string, unknown], { driver }: Dialect): unknown =>
  given === null ? null : (NAMED[driver].get(named) ?? unnamed)(given);

/** A value inside a relation came as JSON, in the form `JsonDialect.value` gave it. */
function carriedOf(output: Output, dialect: Dialect): Convert {
  const { name, type } = output;
  const compact = compactOf(output, dialect);

  if (dialect.driver !== 'sqlite' || type.class === 'rows' || type.class === 'sql' || type.class === 'other') return compact;
  // SQLite alone tags a value of another storage class than the column's: it is read as the driver gives it at the top level.
  // No compact form of it is a list, a JSON document included, which travels as the text it is stored as.
  const outside = converterOf(name, type, dialect) ?? asIs;

  return (value) => (Array.isArray(value) ? outside(fromTagged(value as [string, unknown], dialect)) : compact(value));
}

/** Of a value in the form its class travels in. */
function compactOf({ name, type, nullable }: Output, dialect: Dialect): Convert {
  switch (type.class) {
    case 'rows':
      return toRows(name, type.rows!, nullable, dialect);
    case 'sql':
    case 'other':
      return (value) => fromTagged((value as [string, unknown] | null) ?? lost(name), dialect);
    case 'bytes':
      return toBytes(dialect);

    default: {
      const convert = converterOf(name, type, dialect) ?? asIs;
      // SQLite gives a decimal that is a whole number as one; the others give the text it is.
      const number = type.class === 'integer' || type.class === 'float' || (type.class === 'decimal' && dialect.parsesJson);

      return number ? (value) => convert(toNumber(value)) : convert;
    }
  }
}

// Not the error of `JSON.parse`, as in `toJson`: its message quotes rows.
function parsed(name: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return lost(name);
  }
}

// MySQL gives NULL or cut JSON beyond its `max_allowed_packet`, with a warning nobody reads: it must not become an empty list.
function lost(name: string): never {
  throw new RangeError(
    `${quotedName(name)} holds more rows than MySQL puts into one value (max_allowed_packet), so the row cannot be read: load fewer with limit(), select fewer columns, or read them with a query of their own.`,
  );
}

/** The rows of a relation: each a list of cells in the order of the outputs, so no name can stand for another. */
function toRows(name: string, { list, placed, outputs }: Rows, nullable: boolean, dialect: Dialect): Convert {
  const cells = outputs.map((out, index) => [out.name, carriedOf(out, dialect), placed ? index + 1 : index] as const);
  const rowOf = (values: readonly unknown[]) => {
    const row: Record<string, unknown> = {};

    for (const [key, convert, index] of cells) row[key] = convert(values[index]);

    return row;
  };

  return (value) => {
    if (value === null) return nullable ? null : lost(name);
    const [count, given] = (typeof value === 'string' ? parsed(name, value) : value) as [
      number,
      ((unknown[] | null)[] | null)[] | null,
    ];
    const rows = (given ?? []).map((pieces) => (pieces && !pieces.includes(null) ? pieces.flat() : lost(name)));

    if (rows.length !== count) lost(name);
    if (placed) rows.sort((a, b) => (a[0] as number) - (b[0] as number));
    if (list) return rows.map(rowOf);

    return rows.length ? rowOf(rows[0]!) : null;
  };
}

export function decoding(outputs: readonly Output[], dialect: Dialect): Pick<Written, 'decode' | 'decoded'> {
  const conversions = outputs.flatMap(({ name, type, nullable }) => {
    const convert = type.class === 'rows' ? toRows(name, type.rows!, nullable, dialect) : converterOf(name, type, dialect);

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
