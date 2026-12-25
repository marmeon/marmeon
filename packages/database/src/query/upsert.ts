/**
 * Insert or update: what an insert does with a row whose key is there already. The database finds that row, and the statement itself
 * makes sure that it is the one the key names, so nothing rests on what the schema says about indexes.
 */
import { randomBytes } from 'node:crypto';
import type { SchemaMetadata } from '../metadata.ts';
import { checkOnIdentity, positive } from '../mysql-returning.ts';
import type { Driver } from '../schema/blueprint.ts';
import { unknownDriver } from '../supported-driver.ts';
import { stored } from './assign.ts';
import { dialectOf, type Dialect } from './dialects.ts';
import { columnTypeName, foldAlias, quotedName } from './names.ts';
import type { ParamNode, TableSource } from './nodes.ts';
import { columnTypeOf, holds, type ColumnType } from './operands.ts';
import type { AssignNode, InsertNode } from './write-nodes.ts';

/** The name the row that was to be inserted has in the statement, on every database. */
export const EXCLUDED = 'excluded';

type Given = AssignNode['value'] | undefined;

/** What happens to a row whose values in `columns` are there already. */
export interface ConflictNode {
  readonly kind: 'conflict';
  /** All columns of one unique index. */
  readonly columns: readonly string[];
  /** What the row that is there gets, `undefined`: it stays as it is. */
  readonly set: readonly AssignNode[] | undefined;
  /** Columns the app named with `undefined`, as in an update. */
  readonly omitted: readonly string[];
  /** The row that was to be inserted, as the callback got it. */
  readonly excluded: TableSource;
  /** What every row of the insert gives for `columns`. `undefined` in a later one of its statements: the first one judges them all. */
  readonly keys: readonly (readonly Given[])[] | undefined;
}

/** The insert with what it does on a conflict. */
export function onConflict(node: InsertNode, conflict: Omit<ConflictNode, 'kind' | 'keys'>): InsertNode {
  return Object.freeze({
    ...node,
    conflict: Object.freeze({
      kind: 'conflict',
      columns: Object.freeze([...conflict.columns]),
      set: conflict.set && Object.freeze([...conflict.set]),
      omitted: Object.freeze([...conflict.omitted]),
      excluded: conflict.excluded,
      keys: Object.freeze(node.rows.map((row) => keyOf(conflict.columns, row))),
    }),
  });
}

/**
 * The insert with its rows in the order of their keys, as the columns store them: two inserts of the same keys then lock them in one
 * order, and do not wait for each other in a circle. Rows of one key stay in the order of the app. `conflict.keys` stays in that order
 * too, so a message counts the rows as the app does. Where a key is computed, the rows stay as they are.
 */
export function inKeyOrder(node: InsertNode, metadata: SchemaMetadata): InsertNode {
  const { conflict, rows, table } = node;

  if (!conflict || rows.length < 2) return node;
  const keys = rows.map((row) => keyOf(conflict.columns, row));

  if (!keys.every((key) => key.every(isParam))) return node;
  const dialect = dialectOf(metadata.driver);
  const columns = conflict.columns.map((name) => {
    const declared = columnTypeName(metadata, table.table, name);

    // A managed connection names the Postgres type, whatever its driver.
    return { name, declared, type: columnTypeOf(declared, metadata.managed ? 'pgsql' : metadata.driver) };
  });
  const sortable = keys.map((key) =>
    columns.map(({ name, declared, type }, at) => {
      const given = (key[at] as ParamNode).value;

      return sameness(stored(given, type, `${table.table}.${name}`, dialect), type, declared, metadata.driver);
    }),
  );
  const order = rows.map((_, at) => at).sort((a, b) => compareKeys(sortable[a]!, sortable[b]!, columns));

  return Object.freeze({ ...node, rows: Object.freeze(order.map((at) => rows[at]!)) });
}

/** For a statement whose keys were judged with an earlier one. */
export const withoutKeys = (conflict: ConflictNode | undefined): ConflictNode | undefined =>
  conflict && Object.freeze({ ...conflict, keys: undefined });

const keyOf = (columns: readonly string[], row: readonly AssignNode[]): readonly Given[] =>
  Object.freeze(columns.map((name) => row.find(({ column }) => column === name)?.value));
const isParam = (given: Given): given is ParamNode => given?.kind === 'param';

function compareKeys(a: readonly Same[], b: readonly Same[], columns: readonly { readonly type: ColumnType }[]): number {
  for (const [at, left] of a.entries()) {
    const found = compare(left, b[at]!, columns[at]!.type.class === 'decimal');

    if (found) return found;
  }

  return 0;
}

function compare(a: Same, b: Same, decimal: boolean): number {
  if (decimal) return compareDecimals(a as string, b as string);
  const numbers = [typeof a !== 'string', typeof b !== 'string'];

  // Numbers before everything else, or the order would go in a circle: 9 < 10, '10' < '9'.
  if (numbers[0] !== numbers[1]) return numbers[0] ? -1 : 1;

  return a < b ? -1 : a > b ? 1 : 0;
}

/** Two decimals in their plain form, as numbers: no digit is lost to a float. */
function compareDecimals(a: string, b: string): number {
  const negative = a.startsWith('-');

  if (negative !== b.startsWith('-')) return negative ? -1 : 1;
  const [left, right] = [a, b].map((text) => text.replace('-', '').split('.')) as [string[], string[]];
  const width = Math.max(left[1]?.length ?? 0, right[1]?.length ?? 0);
  const [x, y] = [left, right].map(([whole, fraction = '']) => BigInt(whole + fraction.padEnd(width, '0')));

  return x === y ? 0 : x! < y! !== negative ? -1 : 1;
}

/** What differs between the databases. What these take and return is SQL text; a name is quoted already. */
export interface UpsertDialect {
  readonly doNothing: boolean;
  /** Behind the values. Without `sets` a row that is there stays as it is; `check` is what a row has to meet to be changed. */
  clause(columns: string, sets: string | undefined, check: string | undefined): string;
  /**
   * SECURITY: every database takes more for the conflict than the index the app means, and would change that row: MySQL any unique
   * index, Postgres and SQLite every unique index of exactly these columns, whatever it takes for equal (another collation). So each
   * statement of `doUpdate()` compares the key of the row it found (`same`), and whoever may write a row cannot overwrite one of
   * somebody else; `doNothing()` changes no row and only leaves one out. Set where there is no `where` behind the assignments and the
   * check stands in the first of them.
   */
  readonly checksInSet: boolean;
  /** A condition that is true, or makes the statement fail with `mark` in the error. It never only leaves a row out. */
  same(condition: string, mark: string): string;
  /** `run()` cannot take the number of rows from the driver. */
  readonly miscounts: boolean;
  /** As `same`, for two rows of one key. `undefined` where the database refuses them by itself. */
  readonly twice: ((condition: string, mark: string) => string) | undefined;
  /** What makes the query that looks for them group as the columns compare: a word of its `select`, and a hint of the insert. */
  readonly grouped: { readonly select: string; hint(longest: number, columns: number): string };
  /** The keys of all rows as a query whose columns compare as those of the table. */
  keys(columns: readonly string[], names: readonly string[], table: string, keys: Keys, bind: (value: unknown) => string): string;
}

/** The text columns of each row, and one number for its other columns: the same one where they are equal. */
type Keys = readonly { readonly texts: readonly string[]; readonly rest: number }[];

// What an error of the statement holds instead of a value. The end is random per process, so that a value written without knowing it
// cannot make an error that is taken for one of these. It is no secret: it stands in the SQL, so in the query log and in an error's
// cause. Whoever knows it can only mislabel the failure of an insert of their own.
const NONCE = randomBytes(8).toString('hex');
const ANOTHER = `marmeon:another-index:${NONCE}`;
const TWICE = `marmeon:one-key-twice:${NONCE}`;
const COPY = '__marmeon_w';
const KEYS = '__marmeon_k';
const ROWS = '__marmeon_v';

const LIST = {
  doNothing: true,
  clause: (columns: string, sets: string | undefined, check: string | undefined) =>
    ` on conflict (${columns}) do ${sets === undefined ? 'nothing' : `update set ${sets} where ${check}`}`,
  grouped: { select: '', hint: () => '' },
  checksInSet: false,
  miscounts: false,
};

const sqliteSame = (condition: string, mark: string) =>
  `json_extract('{}', case when ${condition} then '$' else '${mark}' end) is not null`;
// One that fails for a value of the row, not for a constant, which MySQL computes ahead of the statement. Neither a query of two rows
// nor a faulty pattern would do: both give NULL here.
const mysqlSame = (condition: string, mark: string) =>
  `uuid_to_bin(case when ${condition} then '00000000-0000-0000-0000-000000000000' else '${mark}' end) is not null`;

// MySQL 8.4 converts a parameter to a column's character set only where the column stands right next to it, not through a union.
// So every one is read as `coalesce(?, column)`, which takes type and collation from the column, and `elt` gives each row its own.
// The column comes from a query with no rows: MySQL refuses to read the written table otherwise.
const mysqlKeys: UpsertDialect['keys'] = (columns, names, table, keys, bind) => {
  // The values are bound column by column, the order in which they stand in the text.
  const texts = columns.map(
    (column, at) => `elt(${ROWS}.i, ${keys.map((row) => `coalesce(${bind(row.texts[at])}, ${COPY}.${column})`).join(', ')})`,
  );
  const numbered = keys.map((row, at) => `row(${at + 1}, ${row.rest})`).join(', ');

  return `select ${[...texts, `${ROWS}.r`].map((value, at) => `${value} as ${names[at]}`).join(', ')} from (values ${numbered}) as ${ROWS} (i, r) left join (select ${columns.join(', ')} from ${table} limit 0) as ${COPY} on true`;
};

/**
 * The settings of a sort that groups keys as their columns compare them. It goes by the first `max_sort_length` bytes of a key. The
 * character that weighs most takes 36 of them, so so many for each character of the longest key are enough. Not the most there is: a
 * PAD SPACE collation fills every key up to that length, and short keys would take the memory and the time of long ones.
 */
function sortSettings(longest: number, columns: number): string {
  const bytes = Math.min(65_536, Math.max(1024, 2 ** Math.ceil(Math.log2(36 * longest))));
  // MySQL wants room for 15 keys of every column, and short keys are sorted in fewer passes with 4 MiB.
  const room = Math.max(4_194_304, 16 * columns * bytes);

  return `/*+ set_var(max_sort_length = ${bytes}) set_var(sort_buffer_size = ${room}) */ `;
}

const DIALECTS: Readonly<Record<Driver, UpsertDialect>> = {
  // It changes one row twice without a word.
  sqlite: {
    ...LIST,
    same: sqliteSame,
    twice: sqliteSame,
    // In a union, a column compares by the collation it has in the first part.
    keys: (columns, names, table, keys, bind) =>
      `select ${[...columns, '0'].map((column, at) => `${column} as ${names[at]}`).join(', ')} from ${table} where 0 union all select ${names.map((_, at) => `value ->> ${at}`).join(', ')} from json_each(${bind(JSON.stringify(keys.map(({ texts, rest }) => [...texts, rest])))})`,
  },
  pgsql: {
    ...LIST,
    // The cast is outside of `case`: inside, Postgres would compute it ahead of the statement, and always fail.
    same: (condition, mark) => `cast(case when ${condition} then 'true' else '${mark}' end as boolean)`,
    // It refuses to change one row twice, by its own comparison.
    twice: undefined,
    keys: () => '',
  },
  mysql: {
    // It says neither how many rows were new nor which.
    doNothing: false,
    clause: (_, sets) => ` as ${EXCLUDED} on duplicate key update ${sets}`,
    checksInSet: true,
    miscounts: true,
    same: mysqlSame,
    twice: mysqlSame,
    // Grouped by a hash, keys that a PAD SPACE collation takes for equal can stay apart, such as one that ends in a no-break space.
    grouped: { select: 'sql_big_result ', hint: sortSettings },
    keys: mysqlKeys,
  },
};

export const upsertDialectOf = (driver: Driver): UpsertDialect =>
  Object.hasOwn(DIALECTS, driver) ? DIALECTS[driver] : unknownDriver(driver as never);

/** A condition that is true, or fails the statement: the row the database found holds the key of the row that was given. */
export const sameRow = (dialect: UpsertDialect, equal: readonly (readonly [string, string])[]): string =>
  // `=` and not `<=>` or `is`: another index found a row where both hold NULL, which is no key.
  dialect.same(equal.map(([left, right]) => `${left} = ${right}`).join(' and '), ANOTHER);

/** What the statement is written with. */
interface Around {
  readonly metadata: SchemaMetadata;
  readonly dialect: Dialect;
  /** The written table, and how the statement names it. */
  readonly table: string;
  readonly text: string;
  /** The conflict columns. */
  readonly targets: readonly { readonly text: string; readonly type: ColumnType; readonly label: string }[];
  bind(value: unknown): string;
}

/**
 * Refuses what `onConflict()` cannot take. Whether two rows have one key is said here, and for text by the database too: only it knows
 * how the column compares. `test` goes around the value of `column` in the first row, so it is asked before any row is written.
 */
export function judge(
  conflict: ConflictNode,
  rows: InsertNode['rows'],
  { metadata, dialect, table, text, targets, bind }: Around,
): { readonly column: string; readonly hint: string; readonly test: () => string } | undefined {
  const { columns, set, keys } = conflict;
  const { doNothing, twice: must, keys: listed, grouped } = upsertDialectOf(metadata.driver);

  if (!set && !doNothing)
    throw new TypeError(
      'MySQL does not say which rows of an insert were there already, so doNothing() is refused: use insertMissing() of a repository. The query was not sent.',
    );
  if (foldAlias(table) === EXCLUDED)
    throw new TypeError(
      `onConflict() calls the row that was to be inserted ${EXCLUDED}, which is the name of this table too. The query was not sent.`,
    );
  checkTarget(conflict, rows, table, metadata.uniques.get(table) ?? [], metadata.managed);
  if (metadata.driver === 'mysql' && keys) checkCounted(metadata, table, columns, keys);
  if (!set || !keys || keys.length < 2) return undefined;
  const declared = metadata.types.get(table);
  const seen = new Set<string>();
  const others = new Map<string, number>();
  const isText = targets.map(({ type }) => type.class === 'text');
  const given = keys.map((key) => {
    const parts = targets.map(({ type, label }, at) => {
      const { value } = tellable(key[at], type, columns[at]!);

      return String(sameness(stored(value, type, label, dialect), type, declared?.get(columns[at]!) ?? '', metadata.driver));
    });
    const whole = JSON.stringify(parts);
    const rest = JSON.stringify(parts.filter((_, at) => !isText[at]));

    if (seen.has(whole)) throw twice(columns);
    seen.add(whole);
    if (!others.has(rest)) others.set(rest, others.size);

    return { texts: parts.filter((_, at) => isText[at]), rest: others.get(rest)! };
  });
  const column = columns[isText.indexOf(true)];

  if (!must || column === undefined) return undefined;
  const texts = targets.filter((_, at) => isText[at]).map((target) => target.text);
  const names = [...texts, ''].map((_, at) => `x${at}`);

  const longest = given.reduce((most, row) => row.texts.reduce((length, text) => Math.max(length, text.length), most), 0);

  return {
    column,
    hint: grouped.hint(longest, texts.length),
    test: () =>
      must(
        `not exists (select ${grouped.select}1 from (${listed(texts, names, text, given, bind)}) as ${KEYS} group by ${names.join(', ')} having count(*) > 1)`,
        TWICE,
      ),
  };
}

/**
 * MySQL replaces `0` and the like in a column it counts up by a new id, so the row would be written again on every run. The migrations
 * or, with `managed: false`, the catalog say which columns those are. A computed value is not judged.
 */
function checkCounted(
  metadata: SchemaMetadata,
  table: string,
  columns: readonly string[],
  keys: readonly (readonly Given[])[],
): void {
  const rows = keys.map((key) => Object.fromEntries(columns.map((name, at) => [name, isParam(key[at]) ? key[at].value : 1])));

  if (metadata.managed) return checkOnIdentity(metadata, table, columns, rows, 'onConflict');
  for (const column of columns.filter((name) => metadata.autoIncrement.get(table)?.has(name))) {
    const index = rows.findIndex((row) => positive(row[column]) === undefined);

    if (index >= 0)
      throw new TypeError(
        `onConflict() matches on ${column}, an auto-increment column on MySQL, but row ${index} has a value for it that is not a positive whole number: MySQL would replace it with a new id, so the row would be written again on every run.`,
      );
  }
}

/** What onConflict() refuses for its columns. */
function checkTarget(
  { columns, set, keys }: ConflictNode,
  rows: readonly (readonly AssignNode[])[],
  table: string,
  uniques: readonly (readonly string[])[],
  managed: boolean,
): void {
  const named = columns.map(quotedName).join(', ');

  // The database would judge it, but MySQL does not: it takes any index.
  if (!uniques.some((unique) => unique.length === columns.length && columns.every((column) => unique.includes(column))))
    throw new TypeError(
      `onConflict() names (${named}), and the schema of ${quotedName(table)} has no primary key and no unique index of exactly these columns: name all columns of one, or ${
        managed
          ? 'add table.unique([…]) in a migration. An index with a condition, on a part of a text or from schema.raw() does not count'
          : 'create a unique index on them. An index with a condition or on a part of a text does not count'
      }. The query was not sent.`,
    );
  // Those of every row, also of one that SQLite gets in a later statement.
  for (const key of keys ?? rows.map((row) => keyOf(columns, row)))
    for (const [at, name] of columns.entries()) {
      const given = key[at];

      if (given === undefined)
        throw new TypeError(
          `onConflict() compares ${quotedName(name)}, and a row of this insert leaves that column out: give it a value in every row. The query was not sent.`,
        );
      if (given === null)
        throw new TypeError(
          `onConflict() compares ${quotedName(name)}, and a row of this insert gives null for it, which names no row. The query was not sent.`,
        );
    }

  const changed = set?.find(({ column }) => columns.includes(column));

  if (changed)
    throw new TypeError(
      `doUpdate() changes ${quotedName(changed.column)}, a column that onConflict() finds the row by: leave it out, or change it with update(). The query was not sent.`,
    );
}

/** The one message for two rows of one key, whoever finds them. */
const twice = (columns: readonly string[], cause?: unknown): TypeError =>
  new TypeError(
    `Two rows of this insert have the same value for (${columns.map(quotedName).join(', ')}), and doUpdate() would change one row twice: keep one of them. Nothing was written.`,
    cause === undefined ? undefined : { cause },
  );

/** Without what fills the end of it. */
function trimmed(text: string, filler: string): string {
  let end = text.length;

  while (end && text.endsWith(filler, end)) end -= filler.length;

  return text.slice(0, end);
}

type Same = string | number | bigint;

/**
 * What is bound for a value, as two of the column that the database takes for equal have it alike, by the rules of `driver`. Text is
 * what the database judges as well.
 */
function sameness(value: unknown, { class: kind }: ColumnType, declared: string, driver: Driver): Same {
  switch (kind) {
    case 'bytes': {
      const hex = Buffer.from(value as Uint8Array).toString('hex');

      // MySQL fills `binary(8)` up with zeros.
      return driver === 'mysql' && declared.startsWith('binary(') ? trimmed(hex, '00') : hex;
    }

    case 'time': {
      const at = value instanceof Date ? value.getTime() : Date.parse(utc(String(value)));

      // A `datetime` of MySQL that another tool made can be coarser than a millisecond, and rounds. Postgres refuses two rows of one
      // key by itself, and SQLite keeps what it gets.
      if (driver !== 'mysql') return at;
      const match = /^(?:datetime|timestamp)(?:\((\d)\))?$/.exec(declared);
      const unit = 10 ** Math.max(0, 3 - Number(match?.[1] ?? (match ? 0 : 3)));

      return Math.round(at / unit);
    }

    case 'text':
      // MySQL and Postgres keep no spaces at the end of a `char(8)` apart. Postgres names it `bpchar`.
      return driver !== 'sqlite' && /^(?:bpchar|char\()/.test(declared) ? trimmed(String(value), ' ') : String(value);
    case 'integer':
    case 'float':
      return value as number | bigint;
    default:
      // What the database judges: numbers as numbers, everything else as its text.
      return typeof value === 'number' || typeof value === 'bigint' ? value : String(value);
  }
}

const utc = (text: string): string => (/(?:Z|[+-]\d\d:\d\d)$/.test(text) ? text : `${text.replace(' ', 'T')}Z`);

const TELLABLE: ReadonlySet<ColumnType['class']> = new Set([
  'integer',
  'decimal',
  'text',
  'boolean',
  'time',
  'date',
  'bytes',
  'uuid',
]);

/** The value of a conflict column in an insert of several rows: only of one that is known here can be told whether it comes twice. */
function tellable(given: Given, type: ColumnType, name: string): ParamNode {
  const refuse = (what: string): never => {
    throw new TypeError(
      `${quotedName(name)} is a column of onConflict(), and with several rows in one insert ${what}, so whether two rows have the same one cannot be told: insert one row at a time. The query was not sent.`,
    );
  };

  if (!TELLABLE.has(type.class)) return refuse(`it holds ${holds(type)}`);

  return isParam(given) ? given : refuse('one of them computes it');
}

/** The error of the database where the statement stopped itself, as the one it stands for; any other one as it is. */
export function conflictError(error: unknown, { table, conflict }: InsertNode): unknown {
  if (!conflict || typeof error !== 'object' || error === null) return error;
  const { message, code, errno, routine } = error as Record<'message' | 'code' | 'errno' | 'routine', unknown>;
  // By the whole form of the message where it is always the same. MySQL and Postgres can write theirs in another language, so there the
  // error's own number, or its code and the function that raised it, go with the mark.
  const holdsMark = (mark: string) => typeof message === 'string' && message.includes(mark);
  const says = (mark: string): Readonly<Record<string, unknown>> | undefined => {
    if (errno === 1411 && holdsMark(`'${mark}'`) && holdsMark('uuid_to_bin'))
      return { code: 'ER_DUP_ENTRY', errno: 1062, sqlState: '23000' };
    if (code === '22P02' && routine === 'boolin' && holdsMark(mark)) return { code: '23505' };

    return message === `bad JSON path: '${mark}'` ? { code: 'ERR_SQLITE_ERROR', errcode: 2067 } : undefined;
  };

  // The code alone also stands for a query that gives two rows where one is meant.
  if (says(TWICE) || (code === '21000' && routine === 'ExecOnConflictUpdate')) return twice(conflict.columns, error);
  const duplicate = says(ANOTHER);

  if (!duplicate) return error;
  const found = new Error(
    `Another unique index of ${quotedName(table.table)} than the one of onConflict() (${conflict.columns.map(quotedName).join(', ')}) holds a value of this insert already, in a row of another key. That row was not changed, and nothing was written.`,
    { cause: error },
  );

  // As the driver of this database says a duplicate: `isUniqueViolation()` goes by it.
  return Object.assign(found, duplicate);
}
