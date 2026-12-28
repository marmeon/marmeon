/**
 * Where a page read by cursor goes on. A cursor holds what the last row is ordered by, exactly: a value that was rounded, cut or
 * folded would leave out rows or give them twice. The same rules judge a value that is about to go into a cursor and one that came
 * out of it, so the database never sees one it would refuse.
 */
import type { CursorValue } from '../pagination.ts';
import type { Driver } from '../schema/blueprint.ts';
import {
  holdsSql,
  type CombinedSource,
  type CteNode,
  type ExpressionNode,
  type OrderDirection,
  type Recursion,
  type SelectNode,
  type SelfNode,
} from './nodes.ts';
import { quotedName } from './names.ts';
import { assertComparable, calendarDay, type ColumnType } from './operands.ts';
import { chainOf } from './sets.ts';

export interface Seek {
  /** Names of selected values, the unique key last. */
  readonly columns: readonly string[];
  readonly direction: OrderDirection;
  /** One for each of the columns, `undefined` for the first page. */
  readonly after: readonly (CursorValue | Uint8Array)[] | undefined;
  /** The values never leave the process, so they can be bytes, which no cursor carries. */
  readonly inProcess?: true;
}

/** One value the rows are ordered by, as the statement gives it. */
export interface SeekColumn {
  readonly name: string;
  readonly type: ColumnType;
  readonly nullable: boolean;
  /** The output that holds it exactly, where the one of the app does not. */
  readonly exact: string | undefined;
}

const EXACT = '__marmeon_k';

export const exactName = (index: number): string => `${EXACT}${index}`;

/** Whether SQL of the app has a part in the value, also inside a query it is read from: its type is then what the app says. */
function madeOfSql(node: ExpressionNode): boolean {
  if (holdsSql(node)) return true;
  if (node.kind === 'select') return node.columns === 'all' ? wholeGivesSql(node) : node.columns.some(({ of }) => madeOfSql(of));
  if (node.kind === 'coalesce') return [node.of, node.fallback].some((part) => part.kind !== 'param' && madeOfSql(part));
  if (node.kind === 'aggregate') return node.of !== undefined && madeOfSql(node.of);
  if (node.kind !== 'column') return false;
  const { source, name } = node;

  if (source.kind === 'cte') {
    const { of } = source;

    if (of.kind === 'self') return stepsOf(of).gives(name);

    return of.recursion ? recursionGivesSql(of, of.recursion, name) : givesSql(of.query, name);
  }

  return source.kind === 'derived' ? givesSql(source.query, name) : source.kind === 'combined' && sidesGiveSql(source, name);
}

const sqlGivers = new WeakMap<SelectNode, Map<string, boolean>>();

/** Remembered: a query with a name is read by many. */
function givesSql(query: SelectNode, name: string): boolean {
  const answers = sqlGivers.get(query) ?? new Map<string, boolean>();
  let found = answers.get(name);

  if (found === undefined) {
    found = selectsSql(query, name);
    answers.set(name, found);
    sqlGivers.set(query, answers);
  }

  return found;
}

function selectsSql({ columns, from }: SelectNode, name: string): boolean {
  // What `all()` stands for has the names of its source.
  const of = columns === 'all' ? undefined : columns.find((out) => out.of.kind !== 'all' && out.name === name)?.of;
  const from_ = columns === 'all' ? [from] : of ? [] : columns.flatMap((out) => (out.of.kind === 'all' ? [out.of.of] : []));

  return of ? madeOfSql(of) : from_.some((source) => madeOfSql({ kind: 'column', source, name }));
}

/** The columns of one recursion that somebody asked for, and those of them that SQL of the app has a part in. */
class Steps {
  readonly asked = new Set<string>();
  readonly made = new Set<string>();

  gives(name: string): boolean {
    this.asked.add(name);

    return this.made.has(name);
  }
}

const steps = new WeakMap<SelfNode, Steps>();

function stepsOf(self: SelfNode): Steps {
  const found = steps.get(self) ?? new Steps();

  steps.set(self, found);

  return found;
}

/**
 * `next` can hand a value on into another column, which hands it on again in the step after. So it is asked until no column is new:
 * what it answers in between is not remembered, because it may still change.
 */
function recursionGivesSql({ query }: CteNode, { self, next }: Recursion, name: string): boolean {
  const { asked, made } = stepsOf(self);
  let before = -1;

  asked.add(name);
  while (before !== asked.size + made.size) {
    before = asked.size + made.size;
    for (const one of asked) if (!made.has(one) && (givesSql(query, one) || selectsSql(next, one))) made.add(one);
  }

  return made.has(name);
}

/** Of a query used as a value, which has one column, whatever its name. */
const wholeGivesSql = ({ from }: SelectNode): boolean =>
  from.kind === 'combined' && chainOf(from).queries.some((query) => madeOfSql(query));

/** Of any of the queries: a column holds what every one of them gives. */
const sidesGiveSql = (source: CombinedSource, name: string): boolean =>
  chainOf(source).queries.some((query) => givesSql(query, name));

/** Refuses what no cursor can hold. */
export function checkSeekable(name: string, node: ExpressionNode, type: ColumnType, label: string, inProcess?: boolean): void {
  assertComparable(type, label);
  if (inProcess) return;
  const sql = type.class === 'sql' || madeOfSql(node);

  if (sql || type.class === 'bytes')
    throw new TypeError(
      `cursorPaginate() cannot order by ${quotedName(name)}: ${sql ? 'SQL of your own has a part in it, and nobody knows the type of what that gives' : 'it holds bytes, which a cursor does not carry'}. Name a column, or what is computed from columns alone. The query was not sent.`,
    );
}

/** The SQL that gives the value of a class exactly, where the row the app gets has it in another form. */
export function exactOf(write: () => string, { class: of }: ColumnType, driver: Driver): string | undefined {
  // Microseconds, and what no `Date` can be: the row is cut to milliseconds.
  if (driver === 'pgsql') return of === 'time' ? `to_json(${write()}) #>> '{}'` : undefined;
  // A `tinyint(1)` holds more than 0 and 1.
  if (driver === 'mysql')
    return of === 'time' ? `cast(${write()} as char)` : of === 'boolean' ? `cast(${write()} as signed)` : undefined;

  // SQLite sorts by the stored cell, whatever is in it. An output of this name is given as it is stored, not converted.
  return of === 'time' || of === 'decimal' || of === 'boolean' ? write() : undefined;
}

const NOT_FINITE = new Set(['NaN', 'Infinity', '-Infinity']);
const STAMP = /^(\d{4,6}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(Z|[+-]\d\d(?::\d\d){0,2})?$/;

/** What a cursor holds for a value the statement gave; `undefined` for one it cannot hold. */
export function cursorValueOf(value: unknown, { class: of }: ColumnType, driver: Driver): CursorValue | undefined {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'number') {
    if (of === 'boolean' && (value === 0 || value === 1)) return value === 1;

    return Number.isFinite(value) ? value : String(value);
  }

  if (typeof value !== 'string') return undefined;
  const match = of === 'time' && driver !== 'sqlite' ? STAMP.exec(value) : null;

  if (!match) return value;
  const [, date, time, fraction = '', zone = 'Z'] = match;

  const finer = fraction.slice(3);

  // As a `Date` writes itself, with the digits behind the milliseconds where they say something.
  return `${date}T${time}.${fraction.slice(0, 3).padEnd(3, '0')}${Number(finer) ? finer : ''}${zone === '+00:00' ? 'Z' : zone}`;
}

/** A value of a cursor as it is compared: what is bound, and the text around its placeholder. */
export interface Placed {
  readonly value: unknown;
  readonly around?: (placeholder: string) => string;
}

/** Text a database takes as it is. Postgres alone has no NUL in text. */
const clean = (value: unknown, driver: Driver): value is string =>
  typeof value === 'string' && value.isWellFormed() && (driver !== 'pgsql' || !value.includes('\0'));
const DIGITS = /^-?\d{1,20}$/;
const DECIMAL = /^-?(\d{1,1000})(?:\.(\d{1,1000}))?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `undefined` for what a value of this class cannot be. */
export function placed(value: string | number | boolean | Uint8Array, type: ColumnType, driver: Driver): Placed | undefined {
  // A cell of SQLite can hold bytes whatever its column says.
  if (value instanceof Uint8Array) return type.class === 'bytes' || driver === 'sqlite' ? { value } : undefined;
  if (type.class === 'integer') return wholeOf(value, type, driver);
  if (type.class === 'text') return clean(value, driver) ? { value } : undefined;
  if (type.class === 'float' && typeof value === 'number') return { value };
  if (driver === 'sqlite') return onSqlite(value, type);
  if (type.class === 'boolean') return truth(value, driver);
  if (typeof value !== 'string') return undefined;

  switch (type.class) {
    case 'float':
      return driver === 'pgsql' && NOT_FINITE.has(value) ? { value } : undefined;
    case 'decimal': {
      if (driver === 'pgsql') return DECIMAL.test(value) || NOT_FINITE.has(value) ? { value } : undefined;
      const [, whole = '', fraction = ''] = DECIMAL.exec(value) ?? [];
      const scale = type.scale!;

      return whole && whole.length <= 65 - scale && fraction.length <= scale ? { value } : undefined;
    }

    case 'uuid':
      return (driver === 'pgsql' ? UUID.test(value) : clean(value, driver)) ? { value } : undefined;
    case 'date':
      return (driver === 'pgsql' ? pgsqlDay(value) : calendarDay(value) !== undefined) ? { value } : undefined;
    case 'time':
      return driver === 'pgsql' ? (pgsqlTime(value) ? { value } : undefined) : mysqlTime(value);
    default:
      return undefined;
  }
}

function wholeOf(value: unknown, { min, max }: ColumnType, driver: Driver): Placed | undefined {
  // A cell of SQLite may hold a fraction where its column names whole numbers.
  if (typeof value === 'number' && driver === 'sqlite') return { value };
  if (typeof value === 'number' ? !Number.isSafeInteger(value) : typeof value !== 'string' || !DIGITS.test(value))
    return undefined;
  const whole = BigInt(value as string | number);

  return whole >= min! && whole <= max! ? { value: typeof value === 'number' ? value : whole } : undefined;
}

function truth(value: unknown, driver: Driver): Placed | undefined {
  if (typeof value === 'boolean') return { value };

  return driver === 'mysql' && typeof value === 'number' && Number.isInteger(value) && Math.abs(value) < 256
    ? { value }
    : undefined;
}

/** A cell holds a number or a text, whatever its column names, and is compared as it is sorted. */
function onSqlite(value: string | number | boolean, { class: of }: ColumnType): Placed | undefined {
  if (typeof value === 'boolean') return of === 'boolean' ? { value } : undefined;
  if (typeof value === 'number') return of === 'uuid' ? undefined : { value };
  if (of === 'float' || of === 'decimal' || of === 'boolean') {
    if (NOT_FINITE.has(value)) return { value: Number(value) };

    return of !== 'float' && DECIMAL.test(value)
      ? { value, around: (placeholder) => `cast(${placeholder} as numeric)` }
      : undefined;
  }

  return clean(value, 'sqlite') ? { value } : undefined;
}

const LENGTHS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** A day as Postgres writes it: in years beyond 9999, before our era, or an infinity. */
function pgsqlDay(text: string, lastYear = 5_874_897): boolean {
  if (text === 'infinity' || text === '-infinity') return true;
  const [, y, m, d, bc] = /^(\d{4,7})-(\d\d)-(\d\d)( BC)?$/.exec(text) ?? [];

  if (y === undefined) return false;
  const [year, month, day] = [Number(y), Number(m), Number(d)];
  // 1 BC is the year 0 of the calendar.
  const counted = bc ? 1 - year : year;
  const leap = counted % 4 === 0 && (counted % 100 !== 0 || counted % 400 === 0);

  if (year < 1 || year > (bc ? 4712 : lastYear) || month < 1 || month > 12) return false;

  return day >= 1 && day <= (month === 2 && !leap ? 28 : LENGTHS[month - 1]!);
}

const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?$/;

function pgsqlTime(text: string): boolean {
  const [, date, clock, bc = ''] =
    /^(\d{4,6}-\d\d-\d\d)T([\d:.]+)(?:Z|[+-](?:0\d|1[0-5])(?::[0-5]\d){1,2})?( BC)?$/.exec(text) ?? [];

  if (date === undefined) return text === 'infinity' || text === '-infinity';

  return CLOCK.test(clock!) && pgsqlDay(`${date}${bc}`, 294_275);
}

function mysqlTime(text: string): Placed | undefined {
  const [, date, clock] = /^(\d{4}-\d\d-\d\d)T([\d:.]+)Z$/.exec(text) ?? [];

  if (date === undefined || !calendarDay(date) || !CLOCK.test(clock!)) return undefined;

  // Without the zone, which the connection's own is.
  return { value: `${date} ${clock}` };
}

/** One column of the order while the condition is written. */
export interface SeekPart {
  /** Writes the expression anew, with its own parameters. */
  write(): string;
  readonly nullable: boolean;
  /** `null`: the last row holds NULL. */
  readonly placed: Placed | null;
}

/**
 * The rows after the ones whose values are given, NULL last in both directions:
 * `(c1 > v1 or c1 is null) or (c1 = v1 and …)`. Written out, since a comparison of whole rows never finds a NULL. Everything is
 * written in the order it stands in the text.
 */
export function rowsAfter(
  parts: readonly SeekPart[],
  direction: OrderDirection,
  bind: (value: unknown) => string,
  isNull: (text: string) => string,
): string {
  const operator = direction === 'asc' ? '>' : '<';
  const compared = ({ write, placed: to }: SeekPart, sign: string) => {
    const text = write();
    const placeholder = bind(to!.value);

    return `${text} ${sign} ${to!.around ? to!.around(placeholder) : placeholder}`;
  };
  const terms: string[] = [];

  for (const [index, part] of parts.entries()) {
    // Nothing comes after a NULL in its own column: only the next ones go on.
    if (part.placed === null) continue;
    const same = parts.slice(0, index).map((before) => (before.placed === null ? isNull(before.write()) : compared(before, '=')));
    const later = compared(part, operator);

    terms.push(`(${[...same, part.nullable ? `(${later} or ${isNull(part.write())})` : later].join(' and ')})`);
  }

  return terms.length ? `(${terms.join(' or ')})` : '1 = 0';
}
