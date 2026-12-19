import { withCode } from '@marmeon/core/internal';
import { sql, type Kysely } from 'kysely';

/** A column of a table as the migration of a package creates it on MySQL. */
export interface MysqlColumnShape {
  readonly name: string;
  /** `information_schema.columns.column_type`: the type with its length, e.g. `varchar(768)`. */
  readonly type: string;
  readonly nullable: boolean;
  /** A text column: its character set is `utf8mb4` and its collation `utf8mb4_0900_bin`, so that keys compare byte by byte. */
  readonly text: boolean;
  /** The default as SQL spells it (`1`), when the migration gives one. */
  readonly default?: string;
  /** The column is AUTO_INCREMENT, as the migration of a table with a generated id makes it: exactly that extra is what the column has. Without it, any extra is refused. */
  readonly autoIncrement?: boolean;
}

/**
 * A non-unique index: its columns, or its columns with the exact name the migration gives it. MySQL matches an index by its columns alone; a store whose statements name an index
 * (`force index`) declares the name, and the table is then refused when an index with those columns has another one, or when that index is invisible (an invisible index is left out of every
 * plan, and a statement that names it fails with errno 1176).
 */
export type MysqlIndexShape = readonly string[] | { readonly columns: readonly string[]; readonly name: string };

/** A table as the migration of a package creates it on MySQL: the columns, one unique index and the non-unique ones. Foreign keys and triggers are never part of a shape. */
export interface MysqlTableShape {
  readonly table: string;
  readonly columns: readonly MysqlColumnShape[];
  /** The columns of the one unique index: the primary key, or the one unique index of a table without one (see `generatedKey`). */
  readonly unique: readonly string[];
  /** Each non-unique index. */
  readonly indexes: readonly MysqlIndexShape[];
  /**
   * What a later migration adds to the table, columns and indexes together. The table is judged against the shape with them when it has one of those columns or an
   * index on one, and against the shape without them otherwise: each passes as a whole, and a table with part of it (the column without its index) is refused
   * for the index it lacks.
   */
  readonly added?: {
    readonly columns: readonly [MysqlColumnShape, ...MysqlColumnShape[]];
    readonly indexes: readonly MysqlIndexShape[];
  };
  /**
   * Opt-in, for a table whose migration declares no primary key, only a unique index: MySQL 8.4 with `sql_generate_invisible_primary_key=ON` then adds the column `my_row_id`
   * (`bigint unsigned not null auto_increment invisible`) with a visible `PRIMARY` index on that column alone; MySQL 9 adds none to a table with a unique key on NOT NULL columns. The table passes with exactly that column and that index,
   * and with neither; any other form of either is refused as any other column or index of the table is.
   */
  readonly generatedKey?: true;
}

/** What the store needs its tables to be named in a message. */
export interface MysqlShapeFeature {
  /** `CACHE_DRIVER=database` */
  readonly what: string;
  /** `marmeon make:cache-table` */
  readonly command: string;
}

/**
 * The characters MySQL 8.4 takes for the lower-case form JavaScript gives them in a column name: ranges `[first, last, step]` of code points. MySQL compares identifiers with an older, smaller
 * case table than JavaScript's `toLowerCase` (it keeps `ẞ` apart from `ß`, and more than four hundred letters added to Unicode later apart from their lower case), so the set was read from the
 * server (the test of this file compares it with the server for the whole basic plane, the only plane identifiers may use).
 */
const FOLDED: readonly (readonly [number, number, number])[] = [
  [65, 90, 1],
  [192, 214, 1],
  [216, 222, 1],
  [256, 310, 2],
  [313, 327, 2],
  [330, 376, 2],
  [377, 381, 2],
  [385, 385, 1],
  [386, 390, 2],
  [391, 391, 1],
  [393, 395, 1],
  [398, 401, 1],
  [403, 403, 1],
  [404, 404, 1],
  [406, 408, 1],
  [412, 412, 1],
  [413, 413, 1],
  [415, 415, 1],
  [416, 422, 2],
  [423, 423, 1],
  [425, 425, 1],
  [428, 428, 1],
  [430, 430, 1],
  [431, 431, 1],
  [433, 435, 1],
  [437, 437, 1],
  [439, 439, 1],
  [440, 440, 1],
  [444, 444, 1],
  [452, 452, 1],
  [453, 453, 1],
  [455, 455, 1],
  [456, 456, 1],
  [458, 458, 1],
  [459, 475, 2],
  [478, 494, 2],
  [497, 497, 1],
  [498, 502, 2],
  [503, 503, 1],
  [504, 542, 2],
  [546, 562, 2],
  [902, 902, 1],
  [904, 906, 1],
  [908, 908, 1],
  [910, 910, 1],
  [911, 911, 1],
  [913, 929, 1],
  [931, 939, 1],
  [986, 1006, 2],
  [1024, 1071, 1],
  [1120, 1152, 2],
  [1164, 1214, 2],
  [1217, 1217, 1],
  [1219, 1227, 4],
  [1232, 1268, 2],
  [1272, 1272, 1],
  [1329, 1366, 1],
  [7680, 7828, 2],
  [7840, 7928, 2],
  [7944, 7951, 1],
  [7960, 7965, 1],
  [7976, 7983, 1],
  [7992, 7999, 1],
  [8008, 8013, 1],
  [8025, 8031, 2],
  [8040, 8047, 1],
  [8072, 8079, 1],
  [8088, 8095, 1],
  [8104, 8111, 1],
  [8120, 8124, 1],
  [8136, 8140, 1],
  [8152, 8155, 1],
  [8168, 8172, 1],
  [8184, 8188, 1],
  [8486, 8486, 1],
  [8490, 8490, 1],
  [8491, 8491, 1],
  [8544, 8559, 1],
  [9398, 9423, 1],
  [65313, 65338, 1],
];
const FOLDED_POINTS = new Set(
  FOLDED.flatMap(([first, last, step]) =>
    Array.from({ length: Math.floor((last - first) / step) + 1 }, (_, i) => first + i * step),
  ),
);

/** A name as MySQL compares column names: the characters of {@link FOLDED} in lower case (the first character of it: `İ` is `i`), all others as they are. */
export function foldIdentifier(name: string): string {
  return [...name].map((char) => (FOLDED_POINTS.has(char.codePointAt(0)!) ? [...char.toLowerCase()][0]! : char)).join('');
}

/** The columns whose values the stores compare with `=`: keys, lock owners, session ids and user ids, queue names, the uuids of failed jobs, the session of an upload and the recipient of a notification. */
const COMPARED = new Set(['key', 'owner', 'id', 'user_id', 'queue', 'uuid', 'session', 'recipient_type', 'recipient_id']);
const COLLATION = 'utf8mb4_0900_bin';
const CHARACTER_SET = 'utf8mb4';

interface ColumnRow {
  table_name: string;
  column_name: string;
  column_type: string;
  character_set_name: string | null;
  collation_name: string | null;
  is_nullable: string;
  extra: string | null;
  column_default: string | null;
}

interface IndexRow {
  table_name: string;
  index_name: string;
  non_unique: number | string;
  seq_in_index: number | string;
  /** `null` for a part of a functional index, which has no column. */
  column_name: string | null;
  sub_part: number | string | null;
  is_visible: string;
}

interface ForeignKeyRow {
  constraint_schema: string;
  constraint_name: string;
  table_name: string;
  referenced_table_name: string;
  local: number | string;
}

interface TriggerRow {
  trigger_name: string;
  event_object_table: string;
}

interface TableRow {
  table_name: string;
  engine: string | null;
}

/**
 * @internal Refuses, with D6, a table of the current MySQL database that is not exactly what the migration of a package creates:
 * its engine, its columns (type, nullability, character set, collation, default, no extra such as AUTO_INCREMENT), its one unique
 * index and its non-unique indexes, and no foreign key from or to it and no trigger on it (a trigger is only visible to a role with
 * the TRIGGER privilege on the table). A store's SQL (upserts, duplicate-key errors, byte-exact keys, counting through the insert id) rests on all of it.
 * The message names the first difference and gives a statement that removes it where there is one.
 */
export async function requireMysqlTables(
  db: Kysely<any>,
  shapes: readonly MysqlTableShape[],
  feature: MysqlShapeFeature,
): Promise<void> {
  await requireMysqlTableKeys(db, shapes, feature);
}

/** @internal {@link requireMysqlTables}, resolving to the name of the unique index each checked table has on its key (`PRIMARY`, or the one unique index of a table without a primary key), for statements that hint it. */
export async function requireMysqlTableKeys(
  db: Kysely<any>,
  shapes: readonly MysqlTableShape[],
  feature: MysqlShapeFeature,
): Promise<ReadonlyMap<string, string>> {
  const tables = shapes.map(({ table }) => table);
  const names = sql.join(tables);
  const [engines, columns, indexes, triggers, foreignKeys] = await Promise.all([
    sql<TableRow>`select table_name as table_name, engine as engine from information_schema.tables where table_schema = database() and table_name in (${names})`.execute(
      db,
    ),
    sql<ColumnRow>`select table_name as table_name, column_name as column_name, column_type as column_type, character_set_name as character_set_name, collation_name as collation_name,
      is_nullable as is_nullable, extra as extra, column_default as column_default from information_schema.columns where table_schema = database() and table_name in (${names})`.execute(
      db,
    ),
    sql<IndexRow>`select table_name as table_name, index_name as index_name, non_unique as non_unique, seq_in_index as seq_in_index, column_name as column_name, sub_part as sub_part, is_visible as is_visible
      from information_schema.statistics where table_schema = database() and table_name in (${names})`.execute(db),
    // MySQL shows a trigger only to a role with the TRIGGER privilege on the table. The check does not ask for that privilege (the role
    // could then create triggers): for a role without it this query finds none.
    sql<TriggerRow>`select trigger_name as trigger_name, event_object_table as event_object_table from information_schema.triggers
      where event_object_schema = database() and event_object_table in (${names})`.execute(db),
    sql<ForeignKeyRow>`select constraint_schema as constraint_schema, constraint_name as constraint_name, table_name as table_name, referenced_table_name as referenced_table_name,
      constraint_schema = database() as local from information_schema.referential_constraints
      where (constraint_schema = database() and table_name in (${names})) or (unique_constraint_schema = database() and referenced_table_name in (${names}))`.execute(
      db,
    ),
  ]);

  const keys = new Map<string, string>();

  for (const declared of shapes) {
    const engine = engines.rows.find((row) => row.table_name === declared.table);

    if (!engine)
      throw refusal(
        `The table ${declared.table} is missing, which ${feature.what} needs: run the migration of \`${feature.command}\` (marmeon migrate).`,
      );
    const own = withoutGeneratedKey(
      declared,
      columns.rows.filter((row) => row.table_name === declared.table),
      indexes.rows.filter((row) => row.table_name === declared.table),
    );
    const shape = withAdded(declared, own.columns, own.indexes);
    const found = new Difference(shape, feature);

    found.engine(engine.engine);
    found.triggers(triggers.rows.filter((row) => row.event_object_table === shape.table));
    found.foreignKeys(
      foreignKeys.rows.filter((row) => row.table_name === shape.table || row.referenced_table_name === shape.table),
    );
    found.columns(own.columns);
    keys.set(shape.table, found.indexes(own.indexes));
  }

  return keys;
}

/**
 * The rows of a table that may carry the key a server generates (see `MysqlTableShape.generatedKey`), without that column and its `PRIMARY` index when both are exactly the generated form;
 * any other combination is left in, so that it is refused.
 */
function withoutGeneratedKey(
  shape: MysqlTableShape,
  columns: readonly ColumnRow[],
  indexes: readonly IndexRow[],
): { columns: readonly ColumnRow[]; indexes: readonly IndexRow[] } {
  if (!shape.generatedKey) return { columns, indexes };
  const column = columns.find((row) => row.column_name === 'my_row_id');
  const primary = indexes.filter((row) => row.index_name === 'PRIMARY');
  const generatedColumn =
    column !== undefined &&
    column.column_type === 'bigint unsigned' &&
    column.is_nullable === 'NO' &&
    column.column_default === null &&
    column.extra === 'auto_increment INVISIBLE';
  const generatedPrimary =
    primary.length === 1 &&
    primary[0]!.column_name === 'my_row_id' &&
    primary[0]!.sub_part === null &&
    primary[0]!.is_visible === 'YES' &&
    Number(primary[0]!.non_unique) === 0;

  if (!generatedColumn || !generatedPrimary) return { columns, indexes };

  return { columns: columns.filter((row) => row !== column), indexes: indexes.filter((row) => row.index_name !== 'PRIMARY') };
}

/** The shape the table is judged against: with what a later migration adds when the table has any of it, without it otherwise. */
function withAdded(shape: MysqlTableShape, columns: readonly ColumnRow[], indexes: readonly IndexRow[]): MysqlTableShape {
  const { added } = shape;

  if (!added) return shape;
  // A column named like an added one in another case is that column: MySQL does not tell them apart, and it is then judged with the added part (and renamed).
  const names = new Set(added.columns.map(({ name }) => foldIdentifier(name)));

  if (
    !columns.some((row) => names.has(foldIdentifier(row.column_name))) &&
    !indexes.some((row) => row.column_name !== null && names.has(foldIdentifier(row.column_name)))
  )
    return shape;

  return { ...shape, columns: [...shape.columns, ...added.columns], indexes: [...shape.indexes, ...added.indexes] };
}

/** @internal A unique key a store relies on, and why (a clause for the message). */
export interface MysqlStoreKey {
  readonly columns: readonly [string, ...string[]];
  readonly why: string;
}

/** @internal A table a store reads and writes; `migration` is the phrase the message uses to tell the developer what creates it. */
export interface MysqlStoreTable {
  readonly table: string;
  /** What creates the table, as a phrase without parentheses: "the migration of `marmeon make:auth`". */
  readonly migration: string;
  readonly unique: readonly MysqlStoreKey[];
  /** The table may be missing: the feature needs it only for part of its work. A table that exists is judged as any other. */
  readonly optional?: true;
}

/** @internal How a message names the store. */
export interface MysqlStoreFeature {
  /** "the password-reset store" */
  readonly what: string;
}

/**
 * @internal Refuses, with D6, a table of the current MySQL database that a store reads and writes when it is missing (unless `optional`), is not InnoDB, or lacks a unique
 * index that the store relies on. A unique index covers a key when it is unique (the primary key counts), every part is a whole column (no prefix, no expression) and all its
 * columns are among the key's columns: an index on a subset still proves the whole key unique for the non-NULL values the stores write. Everything else stays open: column types,
 * nullability (the stores never write NULL into a key column), collation, foreign keys, triggers and other indexes. It is for tables the app owns, which come in documented variants; a package's own tables are judged exactly by {@link requireMysqlTables}.
 */
export async function requireMysqlStoreTables(
  db: Kysely<any>,
  tables: readonly MysqlStoreTable[],
  feature: MysqlStoreFeature,
): Promise<void> {
  const names = sql.join(tables.map(({ table }) => table));
  const [engines, columns, indexes] = await Promise.all([
    sql<TableRow>`select table_name as table_name, engine as engine from information_schema.tables where table_schema = database() and table_name in (${names})`.execute(
      db,
    ),
    sql<
      Pick<ColumnRow, 'table_name' | 'column_name'>
    >`select table_name as table_name, column_name as column_name from information_schema.columns
      where table_schema = database() and table_name in (${names})`.execute(db),
    sql<
      Omit<IndexRow, 'is_visible'>
    >`select table_name as table_name, index_name as index_name, non_unique as non_unique, seq_in_index as seq_in_index, column_name as column_name, sub_part as sub_part
      from information_schema.statistics where table_schema = database() and table_name in (${names})`.execute(db),
  ]);

  for (const { table, migration, unique, optional } of tables) {
    const engine = engines.rows.find((row) => row.table_name === table);

    if (!engine) {
      if (optional) continue;
      throw refusal(`The table ${table} is missing, which ${feature.what} needs: run ${migration} (marmeon migrate).`);
    }

    if (engine.engine !== 'InnoDB')
      throw refusal(
        `The table ${table} uses the engine ${JSON.stringify(engine.engine)}, not InnoDB, and ${feature.what} on MySQL needs InnoDB's transactions and row locks. To make it so, run alter table ${table} engine = InnoDB.`,
      );

    const own = new Set(columns.rows.filter((row) => row.table_name === table).map((row) => foldIdentifier(row.column_name)));
    const byName = new Map<string, Omit<IndexRow, 'is_visible'>[]>();

    for (const row of indexes.rows.filter((row) => row.table_name === table))
      byName.set(row.index_name, [...(byName.get(row.index_name) ?? []), row]);
    const uniques = [...byName.values()].filter((parts) => Number(parts[0]!.non_unique) === 0);

    for (const { columns: key, why } of unique) {
      const missing = key.find((column) => !own.has(foldIdentifier(column)));

      if (missing !== undefined)
        throw refusal(
          `The table ${table} has no column ${missing}, which ${feature.what} needs on MySQL for a unique key: run ${migration} (marmeon migrate).`,
        );
      const folded = new Set(key.map(foldIdentifier));
      const covered = uniques.some((parts) =>
        parts.every(
          (part) => part.sub_part === null && part.column_name !== null && folded.has(foldIdentifier(part.column_name)),
        ),
      );

      if (!covered)
        throw refusal(
          `The table ${table} has no unique index on ${key.join(', ')}, and ${feature.what} on MySQL needs one: ${why}. To make it so, run alter table ${table} add unique (${key.map(quote).join(', ')}); it fails while two rows share those values.`,
        );
    }
  }
}

function refusal(message: string): Error {
  return new Error(withCode('D6', message));
}

const quote = (name: string) => `\`${name}\``;
const definition = ({ type, nullable, text, default: fallback, autoIncrement }: MysqlColumnShape) =>
  `${type} ${nullable ? 'null' : 'not null'}${text ? ` collate ${COLLATION}` : ''}${fallback === undefined ? '' : ` default ${fallback}`}${autoIncrement ? ' auto_increment' : ''}`;

/** Compares one table with its shape, and throws at the first difference. */
class Difference {
  readonly #shape: MysqlTableShape;
  readonly #feature: MysqlShapeFeature;

  constructor(shape: MysqlTableShape, feature: MysqlShapeFeature) {
    this.#shape = shape;
    this.#feature = feature;
  }

  engine(engine: string | null): void {
    if (engine !== 'InnoDB')
      this.#refuse(
        `uses the engine ${JSON.stringify(engine)}, not InnoDB, whose locking its statements rely on`,
        `alter table ${this.#shape.table} engine = InnoDB`,
      );
  }

  /** A trigger runs code of its own on every write: what a statement of the store does is then no longer what it says. */
  triggers(rows: readonly TriggerRow[]): void {
    if (rows[0])
      this.#refuse(
        `has the trigger ${rows[0].trigger_name}, which the migration does not create and which changes what the store writes`,
        `drop trigger ${quote(rows[0].trigger_name)}`,
      );
  }

  /** A foreign key ties writes of the store to rows of another table, or rows of another table to the store's: the migrations create none. */
  foreignKeys(rows: readonly ForeignKeyRow[]): void {
    const row = rows[0];

    if (!row) return;
    const owner = Number(row.local) === 1 ? quote(row.table_name) : `${quote(row.constraint_schema)}.${quote(row.table_name)}`;
    const tie =
      row.table_name === this.#shape.table
        ? `has the foreign key ${row.constraint_name}, which points at ${row.referenced_table_name}`
        : `is the target of the foreign key ${row.constraint_name} of ${row.table_name}`;

    this.#refuse(`${tie}, and the migration creates none`, `alter table ${owner} drop foreign key ${quote(row.constraint_name)}`);
  }

  columns(rows: readonly ColumnRow[]): void {
    const { table } = this.#shape;
    const known = new Map(this.#shape.columns.map((column) => [column.name, column]));
    const unknown = rows.filter(({ column_name }) => !known.has(column_name));
    const missing = this.#shape.columns.filter(({ name }) => !rows.some(({ column_name }) => column_name === name));

    // A column that is a column of the shape under another case (MySQL does not tell them apart) is renamed, never dropped: dropping it would lose its data. This comes first,
    // also for a column that carries an extra (an AUTO_INCREMENT `Id`), which the loop below would otherwise take for an unknown one.
    for (const row of unknown) {
      const same = missing.find(({ name }) => foldIdentifier(name) === foldIdentifier(row.column_name));

      if (same)
        this.#refuse(
          `has the column ${row.column_name}, which is the column ${same.name} of the migration under another case`,
          `alter table ${table} rename column ${quote(row.column_name)} to ${quote(same.name)}`,
        );
    }

    // A column of the shape that is missing comes before an unknown one: the unknown column may be its data under another name, and dropping it first would lose it.
    if (missing[0]) {
      const column = missing[0];
      // MySQL accepts an AUTO_INCREMENT column only as a key: when it is the whole unique key, it is added as the primary key (`add column … auto_increment` alone is error 1075). A table that
      // already has an AUTO_INCREMENT column of another name is better put right by renaming it, which keeps its data.
      const key = column.autoIncrement && this.#shape.unique.length === 1 && this.#shape.unique[0] === column.name;

      this.#refuse(
        `has no column ${column.name}${column.autoIncrement ? ' (or rename the column that holds it)' : ''}`,
        `alter table ${table} add column ${quote(column.name)} ${definition(column)}${key ? ' primary key' : ''}`,
      );
    }

    // An AUTO_INCREMENT column would own the insert id a statement reports, and a generated or invisible one is not what the migration creates.
    // A column of the table is put right where it is, so that its data stays; a column that is not of the table is reported below, with a warning.
    for (const row of rows.filter(({ extra }) => (extra ?? '') !== '')) {
      const column = known.get(row.column_name);

      if (!column) continue;
      const auto = row.extra!.toLowerCase().includes('auto_increment') && !column.autoIncrement;

      // An AUTO_INCREMENT column is an extra unless the migration makes the column AUTO_INCREMENT (`autoIncrement`); anything else on that column still is.
      if (column.autoIncrement && row.extra!.toLowerCase() === 'auto_increment') continue;
      const problem = auto
        ? `has the column ${row.column_name}, which is AUTO_INCREMENT`
        : `has the column ${row.column_name} with the extra ${JSON.stringify(row.extra)}`;
      // MySQL does not change a generated column to a plain one with `modify`: it is dropped and added again.
      const generated = /(virtual|stored) generated/i.test(row.extra!);

      this.#refuse(
        problem,
        generated
          ? `alter table ${table} drop column ${quote(column.name)}, add column ${quote(column.name)} ${definition(column)}`
          : `alter table ${table} modify ${quote(column.name)} ${definition(column)}`,
      );
    }

    for (const row of unknown) {
      // An AUTO_INCREMENT column that is not of the table would own the insert id a statement reports: that is what is named, and the warning follows.
      const auto = (row.extra ?? '').toLowerCase().includes('auto_increment');

      this.#refuse(
        `${auto ? `has the column ${row.column_name}, which is AUTO_INCREMENT` : `has a column, ${row.column_name}, that the migration does not create`}. Dropping it loses its data: move the data first if it matters`,
        `alter table ${table} drop column ${quote(row.column_name)}`,
      );
    }

    for (const column of this.#shape.columns) {
      const row = rows.find(({ column_name }) => column_name === column.name)!;
      const modify = `alter table ${table} modify ${quote(column.name)} ${definition(column)}`;
      const compared = COMPARED.has(column.name);

      if (column.text && (row.character_set_name !== CHARACTER_SET || row.collation_name !== COLLATION)) {
        this.#refuse(
          `has the column ${column.name} with the collation ${row.collation_name === null ? 'none' : JSON.stringify(row.collation_name)}, not ${COLLATION}: ${compared ? 'another collation makes values that differ in case or trailing spaces one' : 'that changes what the store reads and writes'}`,
          modify,
        );
      }

      if (row.column_type !== column.type) {
        this.#refuse(
          `has the column ${column.name} with the type ${JSON.stringify(row.column_type)}, not ${JSON.stringify(column.type)}: ${compared ? 'a padded or shorter type changes what one key is' : 'that changes what the store reads and writes'}`,
          modify,
        );
      }

      if (column.autoIncrement && (row.extra ?? '').toLowerCase() !== 'auto_increment') {
        this.#refuse(`has the column ${column.name} without AUTO_INCREMENT, which the migration makes it`, modify);
      }

      if ((row.column_default ?? null) !== (column.default ?? null)) {
        this.#refuse(
          `has the column ${column.name} with the default ${row.column_default === null ? 'none' : JSON.stringify(row.column_default)}, where the migration has ${column.default === undefined ? 'none' : column.default}`,
          modify,
        );
      }

      if ((row.is_nullable === 'YES') !== column.nullable) {
        this.#refuse(
          `has the column ${column.name} ${row.is_nullable === 'YES' ? 'nullable' : 'not null'}, where the migration makes it ${column.nullable ? 'nullable' : 'not null'}`,
          modify,
        );
      }
    }
  }

  /** Throws at the first difference; otherwise the name of the unique index on the key. */
  indexes(rows: readonly IndexRow[]): string {
    const { table, unique, indexes } = this.#shape;
    const byName = new Map<string, IndexRow[]>();

    for (const row of [...rows].sort((a, b) => Number(a.seq_in_index) - Number(b.seq_in_index)))
      byName.set(row.index_name, [...(byName.get(row.index_name) ?? []), row]);
    const all = [...byName].map(([name, parts]) => ({ name, parts, unique: Number(parts[0]!.non_unique) === 0 }));

    all.sort((a, b) => (a.name === 'PRIMARY' ? -1 : b.name === 'PRIMARY' ? 1 : a.name < b.name ? -1 : 1));
    const whole = (parts: readonly IndexRow[], columns: readonly string[]) =>
      parts.length === columns.length && parts.every((part, i) => part.column_name === columns[i] && part.sub_part === null);
    const on = (parts: readonly IndexRow[]) =>
      parts.map((part) => (part.column_name === null ? '<expression>' : quote(part.column_name))).join(', ');
    const key = unique.map(quote).join(', ');

    const uniques = all.filter((index) => index.unique);
    const [first, ...further] = uniques;

    if (!first) this.#refuse(`has no unique index on ${unique.join(', ')}`, `alter table ${table} add primary key (${key})`);
    else if (!whole(first.parts, unique)) {
      const instead =
        first.name === 'PRIMARY'
          ? `alter table ${table} drop primary key, add primary key (${key})`
          : `alter table ${table} drop index ${quote(first.name)}, add primary key (${key})`;

      if (first.parts.length > 1)
        this.#refuse(`has the unique index ${first.name} on more than one column (${on(first.parts)})`, instead);
      if (
        first.parts[0]!.sub_part !== null &&
        first.parts[0]!.column_name !== null &&
        unique.includes(first.parts[0]!.column_name)
      )
        this.#refuse(`has the unique index ${first.name} on a prefix of ${quote(first.parts[0]!.column_name)}`, instead);
      this.#refuse(`has the unique index ${first.name} on ${on(first.parts)}, not on ${key}`, instead);
    }

    if (further[0])
      this.#refuse(
        `has a further unique index, ${further[0].name}, besides ${first!.name}`,
        `alter table ${table} drop index ${quote(further[0].name)}`,
      );

    const wanted = indexes.map((index) =>
      Array.isArray(index) ? { columns: index as readonly string[] } : (index as { columns: readonly string[]; name?: string }),
    );
    const spelled = (columns: readonly string[]) => columns.map(quote).join(', ');
    const rest = all.filter((candidate) => !candidate.unique);

    // An index of the right columns and the right name (or one the shape names no name for) is matched first, so that another with the same columns is not taken for it.
    for (const index of [...rest]) {
      const at = wanted.findIndex(
        (entry) => whole(index.parts, entry.columns) && (entry.name === undefined || entry.name === index.name),
      );

      if (at >= 0) {
        // An invisible index is left out of every plan, and a statement that names it fails (errno 1176): the shape names the indexes statements use, and those must be visible.
        if (wanted[at]!.name !== undefined && index.parts[0]!.is_visible === 'NO')
          this.#refuse(
            `has the index ${index.name}, which is invisible, and the statements of the store name it`,
            `alter table ${table} alter index ${quote(index.name)} visible`,
          );
        wanted.splice(at, 1);
        rest.splice(rest.indexOf(index), 1);
      }
    }

    for (const index of rest) {
      const at = wanted.findIndex((entry) => whole(index.parts, entry.columns));

      if (at < 0)
        this.#refuse(
          `has an index, ${index.name}, on ${on(index.parts)}${index.parts.some((part) => part.sub_part !== null) ? ' (a prefix)' : ''}, that the migration does not create`,
          `alter table ${table} drop index ${quote(index.name)}`,
        );
      const { name } = wanted[at]!;

      this.#refuse(
        `has the index ${index.name} on ${on(index.parts)}, which the migration names ${name}, and the statements of the store use that name`,
        `alter table ${table} rename index ${quote(index.name)} to ${quote(name!)}`,
      );
    }

    if (wanted[0])
      this.#refuse(
        `has no index on ${wanted[0].columns.join(', ')}, which the migration creates`,
        `alter table ${table} add index ${wanted[0].name === undefined ? '' : `${quote(wanted[0].name)} `}(${spelled(wanted[0].columns)})`,
      );

    return first!.name;
  }

  #refuse(problem: string, statement: string): never {
    throw refusal(
      `The table ${this.#shape.table} ${problem}, and ${this.#feature.what} on MySQL needs it exactly as the migration of \`${this.#feature.command}\` creates it. To make it so, run ${statement}.`,
    );
  }
}
