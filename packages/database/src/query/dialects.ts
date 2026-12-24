/** What differs between the databases in a read: its text, how a time is bound and how a row is read. */
import { pgMayCut } from '../pg-names.ts';
import type { Driver } from '../schema/blueprint.ts';
import { unknownDriver } from '../supported-driver.ts';
import type { OrderDirection } from './nodes.ts';

/**
 * Apart from {@link Dialect.time} and the number `placeholder` takes, what these take and return is SQL text. A `write` writes its expression anew, with its
 * own parameters, so it is called where its text stands: most placeholders are matched by position.
 */
export interface Dialect {
  quote(name: string): string;
  placeholder(position: number): string;
  /** How a time is bound. */
  time(at: Date): unknown;
  /** How many significant digits a decimal keeps; `undefined`: all of them. */
  readonly decimalDigits: number | undefined;
  /** A decimal given as text, as the number the columns of a decimal hold. */
  decimal(placeholder: string, scale: number): string;
  /**
   * A decimal as what it is compared with. SQLite compares a value bound as text with a computed number by their kinds,
   * where a column of a decimal would turn it into a number.
   */
  decimalOperand(placeholder: string): string;
  /** `in (select …)` may have a limit of its own. */
  readonly limitInList: boolean;
  /** The driver hands over the stored text of a JSON column, not its value. */
  readonly parsesJson: boolean;
  /**
   * The instant of a time as one text, for a database that keeps times as they were written; `undefined` where the column
   * itself compares by the instant.
   */
  readonly instant: ((write: () => string) => string) | undefined;
  /** A UUID column is text that keeps the letter case it was written in. */
  readonly uuidAsText: boolean;
  /** Whether the text of `write` holds the one of `needle`, letter for letter. */
  holds(write: () => string, needle: () => string): string;
  /** `pairs` replace capitals in the column before `lower()`, which not every database does beyond ASCII. */
  contains(column: string, pairs: readonly (readonly [string, string])[], pattern: string): string;
  /** Whether a column of a result is named `name` as written, on a database of this encoding. */
  keepsName(name: string, encoding: string | undefined): boolean;
  /** `nulls` is `undefined` where the value cannot be NULL. */
  order(write: () => string, direction: OrderDirection, nulls: 'first' | 'last' | undefined, grouped: boolean): string;
  page(limit: string | undefined, offset: string | undefined): string;
  readonly fullJoin: boolean;
}

const quoted =
  (mark: string) =>
  (name: string): string => {
    if (name.includes('\0')) throw new TypeError('A name cannot hold NUL, so the query was not sent.');

    return `${mark}${name.replaceAll(mark, mark + mark)}${mark}`;
  };

const replaced = (column: string, pairs: readonly (readonly [string, string])[]) =>
  pairs.reduce((text, [capital, small]) => `replace(${text}, ${capital}, ${small})`, column);

/**
 * Only a text that starts with a date (`YYYY-MM-DD`) is a time: `strftime` alone would read `now`, `12:00` or a number too.
 * It reads `+02:00`, but not `+0200` or `+02`, which other writers use: they are completed. What is finer than milliseconds
 * is cut before `strftime` sees it, which would round it: a row read, which is cut too, must compare equal to itself.
 */
function sqliteInstant(write: () => string): string {
  const format = "'%Y-%m-%dT%H:%M:%fZ'";
  // Each writing binds its own parameters, so every piece is written where its text stands.
  const dated = `${write()} glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'`;
  const plain = `strftime(${format}, ${milliseconds(write)})`;
  const hours = `strftime(${format}, ${milliseconds(write)} || ':00')`;
  const colon = `substr(${milliseconds(write)}, 1, length(${milliseconds(write)}) - 2) || ':' || substr(${milliseconds(write)}, -2)`;

  return `case when ${dated} then coalesce(${plain}, ${hours}, strftime(${format}, ${colon})) end`;
}

/** The text of a time without its digits after the third of the second; the zone behind them stays. */
function milliseconds(write: () => string): string {
  const finer = `${write()} glob '????-??-??[ T]??:??:??.[0-9][0-9][0-9][0-9]*'`;

  return `(case when ${finer} then substr(${write()}, 1, 23) || ltrim(substr(${write()}, 24), '0123456789') else ${write()} end)`;
}

const clauses = (...parts: (string | false)[]) => parts.filter(Boolean).join(' ');

export const DIALECTS: Record<Driver, Dialect> = {
  sqlite: {
    quote: quoted('"'),
    keepsName: () => true,
    placeholder: () => '?',
    time: (at) => at.toISOString(),
    decimalDigits: 15,
    decimal: (placeholder) => `cast(${placeholder} as numeric)`,
    decimalOperand: (placeholder) => `cast(${placeholder} as numeric)`,
    limitInList: true,
    parsesJson: true,
    instant: sqliteInstant,
    uuidAsText: true,
    holds: (write, needle) => `instr(${write()}, ${needle()}) > 0`,
    contains: (column, pairs, pattern) => `lower(${replaced(column, pairs)}) like ${pattern} escape '!'`,
    order: (write, direction, nulls) => `${write()} ${direction}${nulls ? ` nulls ${nulls}` : ''}`,
    // SQLite takes no offset without a limit; -1 is no limit.
    page: (limit, offset) =>
      clauses(
        limit !== undefined ? `limit ${limit}` : offset !== undefined && 'limit -1',
        offset !== undefined && `offset ${offset}`,
      ),
    fullJoin: true,
  },
  pgsql: {
    quote: quoted('"'),
    keepsName: (name, encoding) => !pgMayCut(name, encoding),
    placeholder: (position) => `$${position}`,
    // Text, not a `Date`: `pg` writes one in the local zone of the process.
    time: (at) => at.toISOString(),
    decimalDigits: undefined,
    decimal: (placeholder) => placeholder,
    decimalOperand: (placeholder) => placeholder,
    limitInList: true,
    parsesJson: false,
    instant: undefined,
    uuidAsText: false,
    holds: (write, needle) => `strpos(cast(${write()} as text) collate "C", ${needle()}) > 0`,
    contains: (column, pairs, pattern) =>
      `lower(${replaced(`cast(${column} as text) collate "C"`, pairs)}) like ${pattern} escape '!'`,
    // NULL is the largest value in Postgres: only the other placement needs saying.
    order: (write, direction, nulls) =>
      `${write()} ${direction}${nulls && nulls !== (direction === 'asc' ? 'last' : 'first') ? ` nulls ${nulls}` : ''}`,
    page: (limit, offset) => clauses(limit !== undefined && `limit ${limit}`, offset !== undefined && `offset ${offset}`),
    fullJoin: true,
  },
  mysql: {
    // Backticks quote in every `sql_mode`.
    quote: quoted('`'),
    keepsName: () => true,
    placeholder: () => '?',
    time: (at) => new Date(at.getTime()),
    decimalDigits: undefined,
    decimal: (placeholder, scale) => `cast(${placeholder} as decimal(65, ${scale}))`,
    decimalOperand: (placeholder) => placeholder,
    limitInList: false,
    parsesJson: false,
    instant: undefined,
    uuidAsText: true,
    // Binary, so that only these very letters are found.
    holds: (write, needle) => `locate(${needle()}, convert(${write()} using utf8mb4) collate utf8mb4_0900_bin) > 0`,
    contains: (column, pairs, pattern) =>
      `lower(${replaced(`convert(${column} using utf8mb4)`, pairs)}) collate utf8mb4_0900_bin like ${pattern} escape '!'`,
    order: (write, direction, nulls, grouped) => {
      if (!nulls) return `${write()} ${direction}`;
      // Where rows are grouped, `only_full_group_by` takes a test of a grouped expression for one of its columns.
      const test = `${grouped ? 'any_value' : ''}(${write()} is null)${nulls === 'first' ? ' desc' : ''}`;

      return `${test}, ${write()} ${direction}`;
    },
    // MySQL takes no offset without a limit; this is its largest.
    page: (limit, offset) =>
      clauses(
        limit !== undefined ? `limit ${limit}` : offset !== undefined && 'limit 18446744073709551615',
        offset !== undefined && `offset ${offset}`,
      ),
    fullJoin: false,
  },
};

export function dialectOf(driver: Driver): Dialect {
  return Object.hasOwn(DIALECTS, driver) ? DIALECTS[driver] : unknownDriver(driver as never);
}
