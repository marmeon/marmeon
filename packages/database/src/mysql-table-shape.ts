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

/** A table as the migration of a package creates it on MySQL: the columns, one unique index and the non-unique ones. Foreign keys and triggers are never part of a shape. */
export interface MysqlTableShape {
  readonly table: string;
  readonly columns: readonly MysqlColumnShape[];
  /** The columns of the one unique index (the primary key). */
  readonly unique: readonly string[];
  /** The columns of each non-unique index. */
  readonly indexes: readonly (readonly string[])[];
  /**
   * What a later migration adds to the table, columns and indexes together. The table is judged against the shape with them when it has one of those columns or an
   * index on one, and against the shape without them otherwise: each passes as a whole, and a table with part of it (the column without its index) is refused
   * for the index it lacks.
   */
  readonly added?: { readonly columns: readonly [MysqlColumnShape, ...MysqlColumnShape[]]; readonly indexes: readonly (readonly string[])[] };
}

/** What the store needs its tables to be named in a message. */
export interface MysqlShapeFeature {
  /** `CACHE_DRIVER=database` */
  readonly what: string;
  /** `marmeon make:cache-table` */
  readonly command: string;
}

/** The columns whose values the stores compare with `=`: keys, lock owners, session ids and user ids, queue names and the uuids of failed jobs. */
const COMPARED = new Set(['key', 'owner', 'id', 'user_id', 'queue', 'uuid']);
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
  column_name: string;
  sub_part: number | string | null;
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
export async function requireMysqlTables(db: Kysely<any>, shapes: readonly MysqlTableShape[], feature: MysqlShapeFeature): Promise<void> {
  const tables = shapes.map(({ table }) => table);
  const names = sql.join(tables);
  const [engines, columns, indexes, triggers, foreignKeys] = await Promise.all([
    sql<TableRow>`select table_name as table_name, engine as engine from information_schema.tables where table_schema = database() and table_name in (${names})`.execute(db),
    sql<ColumnRow>`select table_name as table_name, column_name as column_name, column_type as column_type, character_set_name as character_set_name, collation_name as collation_name,
      is_nullable as is_nullable, extra as extra, column_default as column_default from information_schema.columns where table_schema = database() and table_name in (${names})`.execute(db),
    sql<IndexRow>`select table_name as table_name, index_name as index_name, non_unique as non_unique, seq_in_index as seq_in_index, column_name as column_name, sub_part as sub_part
      from information_schema.statistics where table_schema = database() and table_name in (${names})`.execute(db),
    // MySQL shows a trigger only to a role with the TRIGGER privilege on the table. The check does not ask for that privilege (the role
    // could then create triggers): for a role without it this query finds none.
    sql<TriggerRow>`select trigger_name as trigger_name, event_object_table as event_object_table from information_schema.triggers
      where event_object_schema = database() and event_object_table in (${names})`.execute(db),
    sql<ForeignKeyRow>`select constraint_schema as constraint_schema, constraint_name as constraint_name, table_name as table_name, referenced_table_name as referenced_table_name,
      constraint_schema = database() as local from information_schema.referential_constraints
      where (constraint_schema = database() and table_name in (${names})) or (unique_constraint_schema = database() and referenced_table_name in (${names}))`.execute(db),
  ]);
  for (const declared of shapes) {
    const engine = engines.rows.find((row) => row.table_name === declared.table);
    if (!engine) throw refusal(`The table ${declared.table} is missing, which ${feature.what} needs: run the migration of \`${feature.command}\` (marmeon migrate).`);
    const shape = withAdded(declared, columns.rows.filter((row) => row.table_name === declared.table), indexes.rows.filter((row) => row.table_name === declared.table));
    const found = new Difference(shape, feature);
    found.engine(engine.engine);
    found.triggers(triggers.rows.filter((row) => row.event_object_table === shape.table));
    found.foreignKeys(foreignKeys.rows.filter((row) => row.table_name === shape.table || row.referenced_table_name === shape.table));
    found.columns(columns.rows.filter((row) => row.table_name === shape.table));
    found.indexes(indexes.rows.filter((row) => row.table_name === shape.table));
  }
}

/** The shape the table is judged against: with what a later migration adds when the table has any of it, without it otherwise. */
function withAdded(shape: MysqlTableShape, columns: readonly ColumnRow[], indexes: readonly IndexRow[]): MysqlTableShape {
  const { added } = shape;
  if (!added) return shape;
  const names = new Set(added.columns.map(({ name }) => name));
  if (!columns.some((row) => names.has(row.column_name)) && !indexes.some((row) => names.has(row.column_name))) return shape;
  return { ...shape, columns: [...shape.columns, ...added.columns], indexes: [...shape.indexes, ...added.indexes] };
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
    if (engine !== 'InnoDB') this.#refuse(`uses the engine ${JSON.stringify(engine)}, not InnoDB, whose locking its statements rely on`, `alter table ${this.#shape.table} engine = InnoDB`);
  }

  /** A trigger runs code of its own on every write: what a statement of the store does is then no longer what it says. */
  triggers(rows: readonly TriggerRow[]): void {
    if (rows[0]) this.#refuse(`has the trigger ${rows[0].trigger_name}, which the migration does not create and which changes what the store writes`, `drop trigger ${quote(rows[0].trigger_name)}`);
  }

  /** A foreign key ties writes of the store to rows of another table, or rows of another table to the store's: the migrations create none. */
  foreignKeys(rows: readonly ForeignKeyRow[]): void {
    const row = rows[0];
    if (!row) return;
    const owner = Number(row.local) === 1 ? quote(row.table_name) : `${quote(row.constraint_schema)}.${quote(row.table_name)}`;
    const tie = row.table_name === this.#shape.table ? `has the foreign key ${row.constraint_name}, which points at ${row.referenced_table_name}` : `is the target of the foreign key ${row.constraint_name} of ${row.table_name}`;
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
      const same = missing.find(({ name }) => name === row.column_name.toLowerCase());
      if (same) this.#refuse(`has the column ${row.column_name}, which is the column ${same.name} of the migration under another case`, `alter table ${table} rename column ${quote(row.column_name)} to ${quote(same.name)}`);
    }
    // A column of the shape that is missing comes before an unknown one: the unknown column may be its data under another name, and dropping it first would lose it.
    if (missing[0]) {
      const column = missing[0];
      // MySQL accepts an AUTO_INCREMENT column only as a key: when it is the whole unique key, it is added as the primary key (`add column … auto_increment` alone is error 1075). A table that
      // already has an AUTO_INCREMENT column of another name is better put right by renaming it, which keeps its data.
      const key = column.autoIncrement && this.#shape.unique.length === 1 && this.#shape.unique[0] === column.name;
      this.#refuse(`has no column ${column.name}${column.autoIncrement ? ' (or rename the column that holds it)' : ''}`, `alter table ${table} add column ${quote(column.name)} ${definition(column)}${key ? ' primary key' : ''}`);
    }
    // An AUTO_INCREMENT column would own the insert id a statement reports, and a generated or invisible one is not what the migration creates.
    // A column of the table is put right where it is, so that its data stays; a column that is not of the table is reported below, with a warning.
    for (const row of rows.filter(({ extra }) => (extra ?? '') !== '')) {
      const column = known.get(row.column_name);
      if (!column) continue;
      const auto = row.extra!.toLowerCase().includes('auto_increment') && !column.autoIncrement;
      // An AUTO_INCREMENT column is an extra unless the migration makes the column AUTO_INCREMENT (`autoIncrement`); anything else on that column still is.
      if (column.autoIncrement && row.extra!.toLowerCase() === 'auto_increment') continue;
      const problem = auto ? `has the column ${row.column_name}, which is AUTO_INCREMENT` : `has the column ${row.column_name} with the extra ${JSON.stringify(row.extra)}`;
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
      this.#refuse(`${auto ? `has the column ${row.column_name}, which is AUTO_INCREMENT` : `has a column, ${row.column_name}, that the migration does not create`}. Dropping it loses its data: move the data first if it matters`, `alter table ${table} drop column ${quote(row.column_name)}`);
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
        this.#refuse(`has the column ${column.name} with the default ${row.column_default === null ? 'none' : JSON.stringify(row.column_default)}, where the migration has ${column.default === undefined ? 'none' : column.default}`, modify);
      }
      if ((row.is_nullable === 'YES') !== column.nullable) {
        this.#refuse(`has the column ${column.name} ${row.is_nullable === 'YES' ? 'nullable' : 'not null'}, where the migration makes it ${column.nullable ? 'nullable' : 'not null'}`, modify);
      }
    }
  }

  indexes(rows: readonly IndexRow[]): void {
    const { table, unique, indexes } = this.#shape;
    const byName = new Map<string, IndexRow[]>();
    for (const row of [...rows].sort((a, b) => Number(a.seq_in_index) - Number(b.seq_in_index))) byName.set(row.index_name, [...(byName.get(row.index_name) ?? []), row]);
    const all = [...byName].map(([name, parts]) => ({ name, parts, unique: Number(parts[0]!.non_unique) === 0 }));
    all.sort((a, b) => (a.name === 'PRIMARY' ? -1 : b.name === 'PRIMARY' ? 1 : a.name < b.name ? -1 : 1));
    const whole = (parts: readonly IndexRow[], columns: readonly string[]) => parts.length === columns.length && parts.every((part, i) => part.column_name === columns[i] && part.sub_part === null);
    const on = (parts: readonly IndexRow[]) => parts.map((part) => quote(part.column_name)).join(', ');
    const key = unique.map(quote).join(', ');

    const uniques = all.filter((index) => index.unique);
    const [first, ...further] = uniques;
    if (!first) this.#refuse(`has no unique index on ${unique.join(', ')}`, `alter table ${table} add primary key (${key})`);
    else if (!whole(first.parts, unique)) {
      const instead = first.name === 'PRIMARY' ? `alter table ${table} drop primary key, add primary key (${key})` : `alter table ${table} drop index ${quote(first.name)}, add primary key (${key})`;
      if (first.parts.length > 1) this.#refuse(`has the unique index ${first.name} on more than one column (${on(first.parts)})`, instead);
      if (first.parts[0]!.sub_part !== null && unique.includes(first.parts[0]!.column_name)) this.#refuse(`has the unique index ${first.name} on a prefix of ${quote(first.parts[0]!.column_name)}`, instead);
      this.#refuse(`has the unique index ${first.name} on ${on(first.parts)}, not on ${key}`, instead);
    }
    if (further[0]) this.#refuse(`has a further unique index, ${further[0].name}, besides ${first!.name}`, `alter table ${table} drop index ${quote(further[0].name)}`);

    const wanted = [...indexes];
    for (const index of all.filter((candidate) => !candidate.unique)) {
      const at = wanted.findIndex((columns) => whole(index.parts, columns));
      if (at < 0) this.#refuse(`has an index, ${index.name}, on ${on(index.parts)}${index.parts.some((part) => part.sub_part !== null) ? ' (a prefix)' : ''}, that the migration does not create`, `alter table ${table} drop index ${quote(index.name)}`);
      else wanted.splice(at, 1);
    }
    if (wanted[0]) this.#refuse(`has no index on ${wanted[0].join(', ')}, which the migration creates`, `alter table ${table} add index (${wanted[0].map(quote).join(', ')})`);
  }

  #refuse(problem: string, statement: string): never {
    throw refusal(
      `The table ${this.#shape.table} ${problem}, and ${this.#feature.what} on MySQL needs it exactly as the migration of \`${this.#feature.command}\` creates it. To make it so, run ${statement}.`,
    );
  }
}
