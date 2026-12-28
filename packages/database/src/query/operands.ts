/**
 * Which values go to which column. Every value is checked against the class of the column before it is bound, on every
 * driver: a database that converts instead of refusing finds other rows (MySQL reads the number a text starts with, so `0`
 * matches every text that starts with no number).
 */
import { canonicalDecimal } from '../mysql-decimal.ts';
import type { Driver } from '../schema/blueprint.ts';
import { unknownDriver } from '../supported-driver.ts';
import type { Dialect } from './dialects.ts';
import { param, type Bound, type ParamNode } from './nodes.ts';

export type ColumnClass =
  | 'integer'
  | 'float'
  | 'decimal'
  | 'text'
  | 'boolean'
  | 'time'
  | 'date'
  | 'bytes'
  | 'uuid'
  | 'json'
  /** Rows inside a row: a relation. */
  | 'rows'
  /** What the app's own SQL gives: nobody knows, so it is taken for whatever it stands beside. */
  | 'sql'
  /** `constant(null)`: a value of every class, and of none. */
  | 'null'
  | 'other';

export interface ColumnType {
  readonly class: ColumnClass;
  /** Integers only. */
  readonly min?: bigint;
  readonly max?: bigint;
  /** Decimals only: how many digits it keeps, and how many of them after the point. */
  readonly digits?: number;
  readonly scale?: number;
  /** Text only, where the column has one: how many characters it takes. */
  readonly length?: number;
  /** A sum: the driver may give more digits than a JavaScript number, or a column, holds. */
  readonly summed?: true;
  /** Of a sum of decimals: its digits after the point, which a column that holds it beside finer ones has more of. */
  readonly sumScale?: number;
  /** The type as the schema names it, for `other` and `json`. */
  readonly declared?: string;
  /** For `rows`: what one of them holds. */
  readonly rows?: Rows;
}

/** Rows inside a row, as they travel: `[how many, [[cell, …], …]]`. */
export interface Rows {
  /** `false`: the first one, or `null`. */
  readonly list: boolean;
  /** The first cell is the place of the row in the order. */
  readonly placed: boolean;
  readonly outputs: readonly { readonly name: string; readonly type: ColumnType; readonly nullable: boolean }[];
}

const signed = (bits: number): ColumnType => ({
  class: 'integer',
  min: -(1n << BigInt(bits - 1)),
  max: (1n << BigInt(bits - 1)) - 1n,
});
const unsigned = (bits: number): ColumnType => ({ class: 'integer', min: 0n, max: (1n << BigInt(bits)) - 1n });
const of = (type: ColumnClass): ColumnType => ({ class: type });

type Rule = readonly [RegExp, ColumnType | ((match: RegExpExecArray) => ColumnType | undefined)];

const decimal = (match: RegExpExecArray): ColumnType | undefined =>
  // Precision 0 is what a `numeric` without one reports.
  Number(match[1]) > 0 ? { class: 'decimal', digits: Number(match[1]), scale: Number(match[2]) } : undefined;

const json = ([declared]: RegExpExecArray): ColumnType => ({ class: 'json', declared });

const text = ([type]: RegExpExecArray): ColumnType => {
  const length = /\((\d+)\)/.exec(type)?.[1];

  return length === undefined ? { class: 'text' } : { class: 'text', length: Number(length) };
};

/** A managed connection reports the Postgres word on every driver, so this list holds those of the blueprint too. */
const PGSQL: readonly Rule[] = [
  [/^int2$/, signed(16)],
  [/^(integer|int4)$/, signed(32)],
  [/^(bigint|int8)$/, signed(64)],
  [/^(double precision|float8)$/, of('float')],
  [/^numeric\((\d+), ?(\d+)\)$/, decimal],
  [/^(text|bpchar|citext|varchar(\(\d+\))?)$/, text],
  [/^(boolean|bool)$/, of('boolean')],
  [/^(timestamptz\(3\)|timestamp|timestamptz)$/, of('time')],
  [/^date$/, of('date')],
  [/^bytea$/, of('bytes')],
  [/^uuid$/, of('uuid')],
  [/^jsonb?$/, json],
];

const SQLITE: readonly Rule[] = [
  [/^(integer|int|bigint|smallint)$/, signed(64)],
  [/^(real|double|float|double precision)$/, of('float')],
  [/^(?:numeric|decimal)\((\d+), ?(\d+)\)$/, decimal],
  [/^(text|clob|(varchar|char)(\(\d+\))?)$/, text],
  [/^(boolean|bool)$/, of('boolean')],
  [/^(datetime|timestamp|timestamptz)(\(\d+\))?$/, of('time')],
  [/^date$/, of('date')],
  [/^blob$/, of('bytes')],
  [/^uuid$/, of('uuid')],
  [/^jsonb?$/, json],
];

const MYSQL_BITS: Readonly<Record<string, number>> = { tinyint: 8, smallint: 16, mediumint: 24, int: 32, bigint: 64 };

const MYSQL: readonly Rule[] = [
  [/^tinyint\(1\)$/, of('boolean')],
  [/^(tinyint|smallint|mediumint|int|bigint)( unsigned)?$/, (match) => (match[2] ? unsigned : signed)(MYSQL_BITS[match[1]!]!)],
  [/^double( unsigned)?$/, of('float')],
  [/^decimal\((\d+),(\d+)\)( unsigned)?$/, decimal],
  [/^(varchar\(\d+\)|char\(\d+\)|tinytext|text|mediumtext|longtext)$/, text],
  [/^(datetime|timestamp)(\(\d+\))?$/, of('time')],
  [/^date$/, of('date')],
  [/^(binary\(\d+\)|varbinary\(\d+\)|tinyblob|blob|mediumblob|longblob)$/, of('bytes')],
  [/^json$/, json],
];

const RULES: Readonly<Record<Driver, readonly Rule[]>> = { sqlite: SQLITE, pgsql: PGSQL, mysql: MYSQL };

/** An allow-list: a type it does not name is `other`, which is never compared or ordered. */
export function columnTypeOf(type: string, driver: Driver): ColumnType {
  if (!Object.hasOwn(RULES, driver)) return unknownDriver(driver as never);
  for (const [pattern, found] of RULES[driver]) {
    const match = pattern.exec(type);

    if (match) return (typeof found === 'function' ? found(match) : found) ?? { class: 'other', declared: type };
  }

  return { class: 'other', declared: type };
}

/** What a column of each class is called: one value of it, and what the column holds. */
const WORDS: Readonly<Record<ColumnClass, readonly [string, string]>> = {
  integer: ['whole number', 'whole numbers'],
  float: ['number', 'numbers'],
  decimal: ['decimal', 'decimals'],
  text: ['text', 'text'],
  boolean: ['true/false', 'true/false values'],
  time: ['time', 'times'],
  date: ['date', 'dates'],
  bytes: ['bytes', 'bytes'],
  uuid: ['UUID', 'UUIDs'],
  json: ['JSON', 'JSON'],
  rows: ['rows', 'rows'],
  sql: ['SQL of your own', 'what your SQL gives'],
  null: ['NULL', 'NULL'],
  other: ['another type', 'values of another type'],
};

export const holds = (type: ColumnType): string => WORDS[type.class][1];

const NO_MIX =
  'The two builders do not mix: import `sql`, `Repository` and `Database` from the same entry point, and write the whole query with one builder.';

export const mixedIn = (): never => {
  throw new TypeError(`This expression comes from \`@marmeon/database\`, the query from \`@marmeon/database/query\`. ${NO_MIX}`);
};

/** Kysely binds a value it does not know as JSON, so a mix of the two builders ends here too. */
const IN_KYSELY = `As a value or in a list of a Kysely query, it comes from the other entry point than the query. ${NO_MIX}`;

/** Behind `toJSON`: a query or an expression becomes JSON by a mistake. */
export const asJson = (): never => {
  throw new TypeError(
    `A query or an expression of \`@marmeon/database/query\` cannot be turned into JSON: call rows() to get its rows (on named sources, select() first). ${IN_KYSELY}`,
  );
};

/** {@link asJson} for a write, which has not run yet. */
export const writeAsJson = (): never => {
  throw new TypeError(
    `An insert, update or delete of \`@marmeon/database/query\` cannot be turned into JSON: run it, and pass what it gave. ${IN_KYSELY}`,
  );
};

/** {@link asJson} for a `Database`, which has no rows to call for. */
export const rootAsJson = (): never => {
  throw new TypeError(
    `A \`Database\` of \`@marmeon/database/query\` cannot be turned into JSON: a query starts with its from(). ${IN_KYSELY}`,
  );
};

export const mixedOut = (): never => {
  throw new TypeError(`This expression comes from \`@marmeon/database/query\`, the query from \`@marmeon/database\`. ${NO_MIX}`);
};

/** A value of the app as a parameter. The builder's own objects have to be told apart before: they answer `toOperationNode` too. */
export function paramOf(value: unknown): ParamNode {
  if (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { toOperationNode?: unknown }).toOperationNode === 'function'
  )
    return mixedIn();
  if (value === undefined)
    throw new TypeError(
      'The value to compare with is undefined. Only where a condition may be left out, use whereIf(): it drops the condition, and the query then returns every row.',
    );
  if (value === null) throw new TypeError('Comparing with null matches no row: use isNull() or isNotNull().');
  if (typeof value === 'number' && !Number.isFinite(value))
    throw new TypeError('NaN and the infinities cannot be compared with.');
  if (value instanceof Date && Number.isNaN(value.getTime())) throw new TypeError('An invalid Date cannot be compared with.');
  if (typeof value === 'string') checkText(value);
  else if (!['number', 'bigint', 'boolean'].includes(typeof value) && !(value instanceof Date || value instanceof Uint8Array))
    throw new TypeError(
      'Only text, numbers, bigint, true, false, a Date and bytes can be compared with: the value is something else.',
    );

  return param(value as Bound);
}

export function checkText(value: string): void {
  if (value.includes('\0') || !value.isWellFormed())
    throw new TypeError('A text with NUL or half a surrogate pair cannot be compared with.');
}

/** A value between the texts of `sql`. `null` is NULL there: a statement of the app may write it. */
export function partOf(value: unknown): ParamNode | null {
  if (value === null) return null;
  if (value === undefined)
    throw new TypeError('A part of sql`…` is undefined. Pass null for NULL, or leave the part out of the text.');
  if (Array.isArray(value))
    throw new TypeError(
      'A part of sql`…` is one value, and this one is a list: use in() of a column, or write one part for each value.',
    );
  if (typeof value === 'number' ? !Number.isFinite(value) : value instanceof Date && Number.isNaN(value.getTime()))
    throw new TypeError('A part of sql`…` is NaN, infinite or an invalid Date, which no database takes.');
  if (typeof value === 'string' && (value.includes('\0') || !value.isWellFormed()))
    throw new TypeError('A part of sql`…` is a text with NUL or half a surrogate pair, which the databases cannot store.');
  if (
    !['string', 'number', 'bigint', 'boolean'].includes(typeof value) &&
    !(value instanceof Date || value instanceof Uint8Array)
  )
    throw new TypeError(
      'A part of sql`…` is an expression, a query, text, a number, a bigint, true, false, a Date, bytes or null: this one is something else. Pass JSON as its text.',
    );

  return param(value as Bound);
}

/** What is bound for a value that nothing tells the class of: it goes as it is, and a time as the driver takes one. */
export function unchecked(value: Bound, dialect: Dialect): unknown {
  if (value instanceof Date) return dialect.time(new Date(value.getTime()));

  return value instanceof Uint8Array ? new Uint8Array(value) : value;
}

/** The two sides of a comparison: SQL of the app is taken for what the other side is. */
export const alike = (left: ColumnType, right: ColumnType): [ColumnType, ColumnType] =>
  left.class === 'sql' ? [right, right] : right.class === 'sql' ? [left, left] : [left, right];

/** MySQL's most digits of a decimal. */
export const MOST_DIGITS = 65;

/** What a sum of the column gives: MySQL gives it 22 digits more. `digits` of a type are always those of its values. */
export const summedType = (type: ColumnType): ColumnType => ({
  ...type,
  ...(type.digits !== undefined && { digits: Math.min(type.digits + 22, Math.max(type.digits, MOST_DIGITS)) }),
  summed: true,
  ...(type.scale !== undefined && { sumScale: type.scale }),
});

/** What a value that is either of two decimals keeps of a sum in one of them: the finer scale of the sums. */
export const summedOf = (a: ColumnType, b: ColumnType): Pick<ColumnType, 'summed' | 'sumScale'> =>
  a.summed || b.summed ? { summed: true, sumScale: Math.max(a.sumScale ?? 0, b.sumScale ?? 0) } : {};

/**
 * The one type of a value that is either of two, `coalesce`. Decimals keep their digits after the point only where both have as
 * many: SQLite would show the one kind in the form of the other.
 */
export function merged(left: ColumnType, right: ColumnType, labels: readonly [string, string]): ColumnType {
  const [a, b] = alike(left, right);

  comparable(a, b, labels);
  if (a.class === 'decimal' && a.scale !== b.scale)
    throw new TypeError(
      `${labels[0]} has ${a.scale} digits after the point and ${labels[1]} has ${b.scale}, so the databases would write them differently and the query was not sent.`,
    );
  const summed = a.summed || b.summed ? { summed: true as const } : {};

  if (a.class === 'integer')
    return { class: 'integer', min: a.min! < b.min! ? a.min! : b.min!, max: a.max! > b.max! ? a.max! : b.max!, ...summed };

  if (a.class === 'decimal') return { ...a, digits: Math.max(a.digits!, b.digits!), ...summedOf(a, b) };

  return { ...a, ...summed };
}

/** 128 bits, the least that cannot be guessed: 32 hexadecimal digits or 16 bytes. */
const HASH_TEXT = /^[\x21-\x7e]{32,}$/;
const LEAST_HASH_BYTES = 16;

/**
 * What `equalsHash` compares with: visible ASCII, which every encoding of a hash uses, or bytes. That keeps out spaces, control
 * and non-ASCII characters; on the collations of the migrations no other stored text equals a hash but itself.
 */
export function checkHash(value: unknown): asserts value is string | Uint8Array {
  if (typeof value === 'string' ? HASH_TEXT.test(value) : value instanceof Uint8Array && value.byteLength >= LEAST_HASH_BYTES)
    return;

  // Never the value itself in a message: it can be the secret.
  throw new TypeError(
    'equalsHash() takes the hash of a random token or a keyed MAC: at least 32 printable ASCII characters without a space, or at least 16 bytes. A shorter secret can be guessed: check it in your code.',
  );
}

export function hashParam(value: unknown): ParamNode {
  checkHash(value);

  return param(value);
}

/** Refuses a class the builder does not compare, search or sort. */
export function assertComparable(type: ColumnType, label: string): void {
  if (type.class === 'json')
    throw new TypeError(
      `${label} holds JSON, which the databases compare differently: it can be selected and tested with isNull().`,
    );
  if (type.class === 'rows')
    throw new TypeError(
      `${label} holds the rows of a relation, which can only be selected: count them with countOf(), ask with has(), or name a column in a query of its own.`,
    );
  if (type.class === 'null')
    throw new TypeError(`${label} is NULL, which is compared with nothing and sorts nothing: it can only be selected.`);
  if (type.class === 'other')
    throw new TypeError(`${label} has the type "${type.declared}", which the builder does not compare or sort.`);
}

/** Two expressions are compared with each other. */
export function comparable(left: ColumnType, right: ColumnType, labels: readonly [string, string]): void {
  assertComparable(left, labels[0]);
  assertComparable(right, labels[1]);
  if (left.class !== right.class)
    throw new TypeError(
      `${labels[0]} (${WORDS[left.class][0]}) and ${labels[1]} (${WORDS[right.class][0]}) are of different kinds and cannot be compared, so the query was not sent.`,
    );
}

/** A decimal with as many digits after the point as its column shows. */
export function decimalText(text: string, scale: number, label: string): string {
  const [whole, fraction = ''] = text.split('.') as [string, string?];

  if (fraction.length > scale)
    throw new TypeError(
      `${label} has ${scale} digits after the point, and the value beside it has more, so the query was not sent.`,
    );

  return scale ? `${whole}.${fraction.padEnd(scale, '0')}` : whole;
}

/** Checks a value against the class of what it is compared with, or of the column that takes it, and returns what is bound for it. */
export function bound(
  value: Bound,
  type: ColumnType,
  label: string,
  dialect: Dialect,
  cannot: 'be compared with' | 'take' = 'be compared with',
): unknown {
  assertComparable(type, label);
  // Never the value itself in a message: it can be a secret.
  const refuse = (what: string): never => {
    throw new TypeError(`${label} holds ${holds(type)} and cannot ${cannot} ${what}, so the query was not sent.`);
  };

  switch (type.class) {
    case 'integer': {
      if (typeof value !== 'number' && typeof value !== 'bigint') return refuse(kindOf(value));
      if (typeof value === 'number' && !Number.isInteger(value)) return refuse('a number with a fraction');
      if (typeof value === 'number' && !Number.isSafeInteger(value)) return refuse('a number beyond 2^53: pass a bigint');
      if (BigInt(value) < type.min! || BigInt(value) > type.max!) return refuse('a number outside its range');

      return value;
    }

    case 'float':
      return typeof value === 'number' ? value : refuse(kindOf(value));
    case 'decimal':
      return decimalOf(value, type.scale!, dialect.decimalDigits, refuse);
    case 'text':
      return typeof value === 'string' ? value : refuse(kindOf(value));
    case 'boolean':
      return typeof value === 'boolean' ? value : refuse(kindOf(value));
    case 'time':
      return dialect.time(instantOf(value, refuse));
    case 'date':
      if (typeof value !== 'string') return refuse(kindOf(value));

      return calendarDay(value) ? value : refuse('text that is no date YYYY-MM-DD');
    case 'bytes':
      // A copy: whoever sees the parameters of the statement must not reach the query.
      return value instanceof Uint8Array ? new Uint8Array(value) : refuse(kindOf(value));
    case 'uuid':
      if (typeof value !== 'string') return refuse(kindOf(value));

      return UUID.test(value) ? value.toLowerCase() : refuse('text that is no UUID');
    case 'sql':
      return unchecked(value, dialect);
    case 'json':
    case 'rows':
    case 'null':
    case 'other':
      // Refused above.
      return refuse(kindOf(value));
    default:
      type.class satisfies never;
      throw new TypeError(`${label} is of a kind the builder does not know, so the query was not sent.`);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function kindOf(value: Bound): string {
  if (typeof value === 'string') return 'text';
  if (typeof value === 'number') return 'a number';
  if (typeof value === 'bigint') return 'a bigint';
  if (typeof value === 'boolean') return 'true or false';

  return value instanceof Date ? 'a Date' : 'bytes';
}

function decimalOf(value: Bound, scale: number, digits: number | undefined, refuse: (what: string) => never): string {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') return refuse(kindOf(value));
  const text = canonicalDecimal(String(value));

  if (text === undefined) return refuse('what is no plain decimal');
  const significant = text.replace(/[-.]/g, '').replace(/^0+/, '').length;

  if (significant > 65) return refuse('a decimal of more than 65 digits');
  if (digits === undefined) return text;
  // SQLite keeps a decimal as a 64-bit integer or as a double.
  if (scale === 0 && !text.includes('.')) {
    if (BigInt.asIntN(64, BigInt(text)) !== BigInt(text)) return refuse('a whole number outside 64 bits on SQLite');
  } else if (significant > digits) return refuse(`a decimal of more than ${digits} significant digits on SQLite`);

  return text;
}

/**
 * The digits a plain decimal has before the point. A type of a decimal counts those of the values the app gives too: MySQL clamps
 * what its cast has no room for, without a word.
 */
export const wholeDigits = (text: string): number => text.split('.')[0]!.replace(/^-?0*/, '').length;

/** `YYYY-MM-DD` as UTC midnight, or `undefined` for a text or day that does not exist. */
export function calendarDay(text: string): Date | undefined {
  const match = /^(\d{4})-(\d\d)-(\d\d)$/.exec(text);

  if (!match || match[1] === '0000') return undefined;
  const day = new Date(0);

  day.setUTCFullYear(Number(match[1]), Number(match[2]) - 1, Number(match[3]));

  // `Date` rolls February 30 over into March.
  return day.toISOString().startsWith(text) ? day : undefined;
}

const INSTANT = /^(\d{4}-\d\d-\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d+))?)?(Z|[+-]\d\d:\d\d)$/;

function instantOf(value: Bound, refuse: (what: string) => never): Date {
  let at: Date | undefined;

  if (value instanceof Date) at = value;
  else if (typeof value !== 'string') return refuse(kindOf(value));
  else if ((at = calendarDay(value)) === undefined) {
    const match = INSTANT.exec(value);

    if (!match) return refuse('text that is no time with a zone (Z or +hh:mm)');
    const [, date, hour, minute, second = '0', fraction = '', zone] = match;
    const day = calendarDay(date!);
    const [zoneHour, zoneMinute] = zone === 'Z' ? [0, 0] : [Number(zone!.slice(1, 3)), Number(zone!.slice(4))];

    if (!day || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59 || zoneHour > 23 || zoneMinute > 59)
      return refuse('a time that does not exist');
    if (/[^0]/.test(fraction.slice(3))) return refuse('a time finer than milliseconds');
    const offset = (zone!.startsWith('-') ? -1 : 1) * (zoneHour * 60 + zoneMinute);

    day.setUTCHours(Number(hour), Number(minute) - offset, Number(second), Number(fraction.slice(0, 3).padEnd(3, '0')));
    at = day;
  }

  const year = at.getUTCFullYear();

  return year >= 1 && year <= 9999 ? at : refuse('a time outside the years 1 to 9999');
}

/** The capitals outside ASCII of each lower-case letter, made on first need. */
let capitals: Map<string, string[]> | undefined;

function capitalsOf(small: string): readonly string[] {
  if (!capitals) {
    capitals = new Map();
    for (let point = 0x80; point <= 0x1ffff; point++) {
      if (point >= 0xd800 && point <= 0xdfff) continue;
      const letter = String.fromCodePoint(point);
      const lower = letter.toLowerCase();

      if (lower === letter || [...lower].length !== 1) continue;
      const found = capitals.get(lower);

      if (found) found.push(letter);
      else capitals.set(lower, [letter]);
    }
  }

  return capitals.get(small) ?? [];
}

/**
 * The searched text of `contains` in lower case, and the replacements its column needs before `lower()`: the databases fold
 * only ASCII, or each by rules of its own. Letter by letter, since a whole text folds `Σ` differently at the end of a word.
 */
export function foldSearch(text: string): { needle: string; pairs: [capital: string, small: string][] } {
  const pairs = new Map<string, string>();
  let needle = '';

  for (const letter of text) {
    const small = [...letter.toLowerCase()][0]!;

    needle += small;
    if (small.codePointAt(0)! > 0x7f) for (const capital of capitalsOf(small)) pairs.set(capital, small);
    else if (letter.codePointAt(0)! > 0x7f) pairs.set(letter, small);
  }

  return { needle, pairs: [...pairs] };
}
