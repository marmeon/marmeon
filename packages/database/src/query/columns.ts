/**
 * One column out of the columns of several queries. What the databases do with columns of different types differs, and some of it changes
 * values without a word, so each column gets one class here, and a cast where a database needs one to give the same.
 */
import type { Driver } from '../schema/blueprint.ts';
import type { Dialect } from './dialects.ts';
import { NOT_SENT } from './guard.ts';
import { quotedName } from './names.ts';
import type { ConstantNode } from './nodes.ts';
import { canonicalDecimal } from '../mysql-decimal.ts';
import { bound, decimalText, holds, MOST_DIGITS, summedOf, wholeDigits, type ColumnClass, type ColumnType } from './operands.ts';
import { comparesRows } from './sets.ts';
import type { SetOperator } from './nodes.ts';

/** What one of the queries selects under the name. */
export interface Part {
  readonly type: ColumnType;
  readonly label: string;
  /** Set for a `constant()` the query selects itself: it is bound as what the column holds. */
  readonly constant: { readonly value: ConstantNode['value'] } | undefined;
  /** Its rows are compared with those of another query. */
  readonly compared: boolean;
}

/** How one of the queries has to give the value. `undefined`: as it is. */
export type Form =
  /** `once`: it writes what it is given one time only, so that this can hold a value. */
  | { readonly kind: 'cast'; readonly once: boolean; readonly write: (text: string) => string }
  | { readonly kind: 'value'; readonly value: unknown; readonly write: (placeholder: string) => string }
  | { readonly kind: 'text'; readonly text: string };

export interface Met {
  readonly type: ColumnType;
  readonly forms: readonly (Form | undefined)[];
}

export interface Meeting {
  readonly name: string;
  readonly operators: readonly SetOperator[];
  readonly dialect: Dialect;
  /** The migrations own the tables, so every text is compared letter for letter. */
  readonly managed: boolean;
}

/** The type a value or a NULL is given, by class. */
const TYPES: Readonly<Record<Exclude<Driver, 'sqlite'>, (of: ColumnType) => string | undefined>> = {
  pgsql: ({ class: of, scale, declared }) =>
    ({
      integer: 'bigint',
      float: 'double precision',
      decimal: `numeric(1000, ${scale})`,
      text: 'text',
      boolean: 'boolean',
      time: 'timestamptz',
      date: 'date',
      bytes: 'bytea',
      uuid: 'uuid',
      json: declared === 'json' ? 'json' : 'jsonb',
      rows: undefined,
      null: undefined,
      sql: undefined,
      other: undefined,
    })[of],
  mysql: ({ class: of, scale }) =>
    ({
      integer: 'signed',
      float: 'double',
      decimal: `decimal(${MOST_DIGITS}, ${scale})`,
      text: 'char',
      boolean: 'signed',
      time: 'datetime(3)',
      date: 'date',
      bytes: 'binary',
      uuid: 'char',
      json: 'json',
      rows: undefined,
      null: undefined,
      sql: undefined,
      other: undefined,
    })[of],
};

/**
 * The most letters `cast(… as char)` keeps where MySQL puts the rows of queries together: it cuts a longer value of the statement at 64 KB,
 * without a word. One whose length is said is kept.
 */
export const MOST_LETTERS = 16_383;

/**
 * The most characters of a text in a recursion on MySQL, which gives a column the length `start` has. More is an error of the database: the mode
 * the connection sets cuts nothing.
 */
const RECURSION_LETTERS = 1_048_576;

/**
 * A cast to the one type of a column of a recursion. Unlike in {@link TYPES}, every part is said: how long a text is, by which collation it is
 * compared, and microseconds. `wide`: a whole number beyond 64 bits with a sign.
 */
export function castText(type: ColumnType, wide: boolean, driver: Exclude<Driver, 'sqlite'>): (text: string) => string {
  if (driver === 'pgsql') {
    const as = wide ? 'numeric(1000, 0)' : TYPES.pgsql(type)!;

    // Two columns of another tool can have two collations, which Postgres does not put together in a recursion.
    return (text) => `cast(${text} as ${as})${type.class === 'text' ? ' collate "default"' : ''}`;
  }

  const letters = (length: number) => (text: string) =>
    `cast(${text} as char(${length}) character set utf8mb4) collate utf8mb4_0900_bin`;

  switch (type.class) {
    case 'text':
      return letters(RECURSION_LETTERS);
    case 'uuid':
      return (text) => letters(36)(`lower(${text})`);
    case 'time':
      return (text) => `cast(${text} as datetime(6))`;
    default: {
      const as = wide ? `decimal(${MOST_DIGITS}, 0)` : TYPES.mysql(type)!;

      return (text) => `cast(${text} as ${as})`;
    }
  }
}

/** A value of the app as a value of the class, which a parameter alone is not. */
export function valueForm(value: string | number | boolean | Date, type: ColumnType, dialect: Dialect): Form {
  const label = 'constant()';
  const { driver } = dialect;

  // No parameter: a driver may send one as a number or as a text.
  if (typeof value === 'boolean' && type.class === 'boolean')
    return { kind: 'text', text: driver === 'pgsql' ? `cast(${value} as boolean)` : String(value) };
  let given = bound(value, type, label, dialect);

  if (type.class === 'decimal') given = decimalText(given as string, type.scale!, label);
  const cast = (as: string): Form => ({ kind: 'value', value: given, write: (placeholder) => `cast(${placeholder} as ${as})` });

  if (driver === 'sqlite') {
    const as = { integer: 'integer', float: 'real', decimal: 'numeric' }[type.class as string];

    return as ? cast(as) : { kind: 'value', value: given, write: (placeholder) => placeholder };
  }

  if (driver === 'mysql' && typeof given === 'string' && given.length > MOST_LETTERS) return cast(`char(${[...given].length})`);

  return cast(TYPES[driver](type)!);
}

/** The type of a `constant()` that stands alone. */
export function typeOfConstant(value: ConstantNode['value']): ColumnType {
  if (value === null) return { class: 'null' };
  if (typeof value === 'string') return { class: 'text' };
  if (typeof value === 'boolean') return { class: 'boolean' };
  if (typeof value === 'object') return { class: 'time' };

  return Number.isSafeInteger(value) ? { class: 'integer', min: -(1n << 63n), max: (1n << 63n) - 1n } : { class: 'float' };
}

/** Of these the databases compare the values of two queries as `eq()` does. */
const COMPARED: ReadonlySet<ColumnClass> = new Set<ColumnClass>([
  ...(['integer', 'float', 'decimal', 'text', 'boolean', 'time', 'date', 'bytes', 'uuid', 'null', 'sql'] as const),
]);

/** What the column holds, and what each query has to do for it. Throws where no cast makes it one column. */
export function meet(parts: readonly Part[], meeting: Meeting): Met {
  const { name, operators, dialect } = meeting;
  const call = `${operators[0]}()`;
  const refuse = (why: string): never => {
    throw new TypeError(`${why} ${NOT_SENT}`);
  };

  for (const { type, label, compared } of parts) {
    if (type.class === 'rows')
      refuse(
        `${quotedName(name)} holds the rows of a relation (${label}), which cannot be a column of ${call}: leave them out, and load them for the rows it gives.`,
      );
    if (compared && !COMPARED.has(type.class))
      refuse(
        `${operators.find(comparesRows)}() compares every column of its queries, and ${label} holds ${type.class === 'json' ? 'JSON, which the databases compare differently' : `the type "${type.declared}", which the builder does not compare`}: leave the column out, or put the rows together with unionAll().`,
      );
  }

  // A value takes the class of the columns beside it, and NULL is of every class.
  const known = parts.filter(({ type, constant }) => type.class !== 'null' && constant === undefined);
  const deciding = known.some(({ type }) => type.class !== 'sql') ? known : parts.filter(({ type }) => type.class !== 'null');
  const [first] = deciding;

  if (!first) return { type: { class: 'null' }, forms: parts.map(() => undefined) };
  let { type } = first;

  for (const part of deciding.slice(1)) {
    const both = together(type, part.type);

    if (both) type = both;
    else if (type.class === 'sql' || part.type.class === 'sql') {
      const other = type.class === 'sql' ? part : deciding.find((one) => one.type.class !== 'sql')!;

      refuse(
        `${quotedName(name)} comes from SQL of your own in one query of ${call} and holds ${holds(other.type)} in another (${other.label}). Nobody knows the type of what your SQL gives, and a database that takes it for another one changes the values of both without a word: write the column in sql\`…\` with the same cast in every query, or compute it from the rows that from() reads.`,
      );
    } else
      refuse(
        `${quotedName(name)} holds ${kind(first.type)} in one query of ${call} (${first.label}) and ${kind(part.type)} in another (${part.label}): give what is of one kind the same name.`,
      );
  }

  if (type.class === 'decimal')
    for (const { constant } of parts) {
      const text = constant && canonicalDecimal(String(constant.value));

      if (text) type = { ...type, digits: Math.max(type.digits!, wholeDigits(text) + type.scale!) };
    }

  if (dialect.driver === 'mysql' && type.class === 'decimal' && type.digits! > MOST_DIGITS)
    refuse(
      `${quotedName(name)} would need ${type.digits} digits to hold the decimals of every query of ${call}, and MySQL keeps ${MOST_DIGITS}: round them to the same number of digits after the point in a query that from() reads.`,
    );
  // Nothing says of which type such a NULL is. Of two of them Postgres and MySQL make text, before they see the third query.
  if ((type.class === 'sql' || type.class === 'other') && parts.slice(0, 2).every((part) => part.type.class === 'null'))
    refuse(
      `${quotedName(name)} is constant(null) in the first two queries of ${call}, which a database takes for text before it sees the third: begin with a query that has the column.`,
    );
  const forms = parts.map((part) => formOf(part, type, meeting, refuse));
  const matches = operators.some((operator) => operator === 'intersect' || operator === 'except');

  return { type, forms: dialect.driver === 'mysql' && matches ? forms.map(orNull) : forms };
}

/**
 * The form as something that may be NULL to MySQL. Read like a table, `intersect` and `except` of MySQL 8.4 take a NULL for a value of
 * the other query where the column of one of them is NOT NULL, also in a sealed one: under `exists()`, in a count and in `in()`.
 * Whether a column is, only the server knows for sure. MySQL 9.7 is given the same form, which changes no row there.
 */
function orNull(form: Form | undefined): Form {
  const write = (text: string) => `if(true, ${text}, null)`;

  if (!form) return { kind: 'cast', once: true, write };
  if (form.kind === 'text') return { ...form, text: write(form.text) };

  return { ...form, write: (text: string) => write(form.write(text)) };
}

const kind = (type: ColumnType): string => (type.class === 'other' ? `the type "${type.declared}"` : holds(type));

/** The type that holds the values of both as they are, or `undefined`. */
export function together(a: ColumnType, b: ColumnType): ColumnType | undefined {
  // The least lossy of the two that JavaScript has one type for. A whole number beyond 2^53 is rounded, as on the way to JavaScript.
  if ((a.class === 'integer' && b.class === 'float') || (a.class === 'float' && b.class === 'integer')) return { class: 'float' };
  // SQL of the app beside text can be made one, whatever it gives.
  if (a.class === 'sql' && b.class === 'text') return b;
  if (a.class === 'text' && b.class === 'sql') return a;
  if (a.class !== b.class) return undefined;

  switch (a.class) {
    case 'integer': {
      const [min, max] = [a.min! < b.min! ? a.min! : b.min!, a.max! > b.max! ? a.max! : b.max!];
      // The driver gives a type that holds both as text where that is a decimal.
      const summed = a.summed || b.summed || a.min !== b.min || a.max !== b.max;

      return { class: 'integer', min, max, ...(summed && { summed }) };
    }

    case 'decimal': {
      const scale = Math.max(a.scale!, b.scale!);
      const digits = Math.max(a.digits! - a.scale!, b.digits! - b.scale!) + scale;

      return { class: 'decimal', digits, scale, ...summedOf(a, b) };
    }

    case 'json':
      // Postgres makes no `jsonb` of itself beside a `json`.
      return a.declared === b.declared ? a : { class: 'json', declared: 'json' };
    case 'text':
      return { class: 'text' };
    case 'other':
      return a.declared === b.declared ? a : undefined;
    default:
      return a;
  }
}

export function formOf(
  { type, constant, compared }: Part,
  into: ColumnType,
  meeting: Meeting,
  refuse: (why: string) => never,
): Form | undefined {
  const { dialect, managed } = meeting;
  const { driver, instant } = dialect;
  const cast = (as: string): Form => ({ kind: 'cast', once: true, write: (text) => `cast(${text} as ${as})` });

  if (type.class === 'null') {
    const as = driver === 'sqlite' ? undefined : TYPES[driver](into);

    return { kind: 'text', text: as === undefined ? 'null' : `cast(null as ${as})` };
  }

  if (constant && constant.value !== null) {
    try {
      return valueForm(constant.value, into, dialect);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;

      const limit = driver === 'sqlite' && into.class === 'decimal' ? ' SQLite takes at most 15 digits.' : '';

      return refuse(
        `${quotedName(meeting.name)} is a constant() in one query of ${meeting.operators[0]}() that is no value of what the others hold (${kind(into)}${into.class === 'decimal' ? ` with ${into.scale} digits after the point` : ''}): write it as one.${limit}`,
      );
    }
  }

  switch (into.class) {
    case 'float':
      if (type.class === 'float') return undefined;
      // A cell of SQLite that is no number stays what it is.
      if (driver === 'sqlite')
        return {
          kind: 'cast',
          once: false,
          write: (text) => `case when typeof(${text}) = 'integer' then cast(${text} as real) else ${text} end`,
        };

      return cast(TYPES[driver](into)!);
    case 'decimal':
      // Postgres keeps the digits of each value, so 1.50 and 1.5000 would be told apart by which came first.
      return driver === 'pgsql' && type.scale !== into.scale ? cast(TYPES.pgsql(into)!) : undefined;
    case 'text':
      if (type.class === 'sql') return cast(driver === 'mysql' ? 'char' : 'text');

      // The columns of two tables of another tool can have two collations, which MySQL puts together in no way of its own.
      return driver === 'mysql' && !managed
        ? { kind: 'cast', once: true, write: (text) => `convert(${text} using utf8mb4) collate utf8mb4_0900_bin` }
        : undefined;
    case 'json':
      return driver === 'pgsql' && type.declared !== into.declared ? cast('json') : undefined;
    // What SQLite keeps as text is compared as `eq()` compares it: by the instant, and whatever its letter case.
    case 'time':
      return compared && instant
        ? { kind: 'cast', once: false, write: (text) => `coalesce(${instant(() => text)}, ${text})` }
        : undefined;
    case 'uuid':
      if (!compared || !dialect.uuidAsText) return undefined;

      return driver === 'sqlite'
        ? {
            kind: 'cast',
            once: false,
            write: (text) => `case when typeof(${text}) = 'text' then lower(${text}) else ${text} end`,
          }
        : { kind: 'cast', once: true, write: (text) => `lower(${text})` };
    default:
      return undefined;
  }
}
