import { sql, type ColumnDefinitionBuilder, type CreateTableBuilder, type Expression, type RawBuilder } from 'kysely';
import { unknownDriver } from '../supported-driver.ts';

/** MySQL cannot index a `longtext` column without a prefix length: `text()` in a key is a `varchar` of this length (utf8mb4, 3072 bytes). */
const MYSQL_TEXT = 'longtext' as DataTypeExpression;
const MYSQL_KEYED_TEXT = 'varchar(768)' as DataTypeExpression;

/** What Kysely accepts as a column type (the type itself is not exported). */
type DataTypeExpression = Parameters<CreateTableBuilder<string, never>['addColumn']>[1];

export type Driver = 'sqlite' | 'pgsql' | 'mysql';

type OnDelete = 'cascade' | 'set null' | 'restrict' | 'no action';

/** What a column is, independent of the dialect — compiled by {@link Blueprint} for the connection's driver. */
interface ColumnSpec {
  readonly name: string;
  /** The table the column is added to (the name of its check constraint). */
  readonly table: string;
  readonly type: Record<Driver, DataTypeExpression>;
  nullable: boolean;
  primary: boolean;
  identity: boolean;
  unique: boolean;
  secret: boolean;
  default?: { value: unknown } | { now: true } | { uuidv7: true };
  /** The list `oneOf()` holds the column to. */
  oneOf?: readonly string[];
  references?: ReferenceSpec;
}

/** What a foreign key points at, and what it does and is called. */
interface ReferenceSpec {
  table: string;
  column: string;
  onDelete?: OnDelete;
  inverse?: string;
}

/** The foreign key `foreign()` gives an existing column; `references` is set by `constrained()`. */
interface ForeignKeySpec {
  readonly column: string;
  references?: ReferenceSpec;
}

/** A new list for an existing column. */
interface OneOfChange {
  readonly column: string;
  readonly values: readonly string[];
}

/** The column descriptions and foreign keys of blueprints that are closed. */
const closedSpecs = new WeakSet<ColumnSpec | ForeignKeySpec>();

/** The error of a change to a plan after `up()` or `down()` returned. */
export function closedPlan(): Error {
  return new Error(
    'The plan of this migration is closed: up() and down() build it synchronously, and a call that comes later (from a schema.data() callback, or after an await) would not be part of it. ' +
      'Add the step in up() itself. See docs/migrations.md#changing-the-data.',
  );
}

/** What a migration declares about a table beyond its columns — kept by the migrator, read by the connection. */
export type TableMarker = 'soft_deletes' | 'timestamps';

/** `varchar` and `text` columns are the ones a list of strings can hold. */
export const isStringType = (type: unknown): boolean => /^(varchar|text)\b/.test(String(type));

/** The rules for the values of a list, shared by `Column.oneOf()` and `Blueprint.oneOf()`. */
function checkOneOfValues(column: string, values: readonly unknown[]): void {
  if (!values.length) throw new Error(`oneOf() on "${column}" needs at least one value.`);
  for (const value of values) {
    if (typeof value !== 'string' || value === '' || value.length > 255 || value.includes('\0') || value.includes('\\')) {
      throw new Error(
        `oneOf() on "${column}" takes strings of 1 to 255 characters without a NUL character or a backslash; got ${JSON.stringify(value)}.`,
      );
    }
  }

  if (new Set(values).size !== values.length) throw new Error(`oneOf() on "${column}" lists a value twice.`);
}

/**
 * One column, fluently: `table.string('email').unique()`. Columns are NOT NULL unless marked
 * `nullable()` (unlike SQL's default). `T` is the column's value type, so a default is
 * checked against it.
 */
export class Column<T> {
  readonly #spec: ColumnSpec;

  /** @internal — columns come from the {@link Blueprint}'s methods. */
  constructor(spec: ColumnSpec) {
    this.#spec = spec;
  }

  /** @internal — the column's description, for the modifiers; once the plan is closed it is not to be changed. */
  protected get spec(): ColumnSpec {
    if (closedSpecs.has(this.#spec)) throw closedPlan();

    return this.#spec;
  }

  nullable(): Column<T | null> {
    this.spec.nullable = true;

    return this as Column<T | null>;
  }

  /**
   * Holds the column to a list: a check constraint named `{table}_{column}_check` in the database, and the union of the values as the
   * column's type in `Row<…>`. Only for a `string()` or `text()` column. Every value is a string of 1 to 255 characters without a backslash, none twice. A NULL passes (the column is
   * `nullable()` or it is not). Changing the list later: `table.oneOf(column, values)` in `alter()` (Postgres only), or on SQLite a new `oneOf()` column that replaces the old one.
   * See `docs/migrations.md#check-constraints`.
   */
  oneOf<const V extends T & string>(...values: V[]): Column<V | Extract<T, null>> {
    const name = this.#spec.name;

    if (!isStringType(this.#spec.type.sqlite)) throw new Error(`oneOf() on "${name}" works on a string() or text() column only.`);
    if (this.#spec.oneOf) throw new Error(`oneOf() on "${name}" is called twice.`);
    checkOneOfValues(name, values);
    this.spec.oneOf = Object.freeze([...values]);

    return this as unknown as Column<V | Extract<T, null>>;
  }

  /** A unique index on this column, named `{table}_{column}_unique` (droppable with `dropUnique`). */
  unique(): this {
    this.spec.unique = true;

    return this;
  }

  primary(): this {
    this.spec.primary = true;

    return this;
  }

  default(value: T): this {
    this.spec.default = { value };

    return this;
  }

  /**
   * Never read by accident (a password hash, a 2FA secret): left out of `Row<…>` and removed from
   * every `selectAll()` / `returningAll()` result. Read it with `secret(eb, 'password')`.
   */
  secret(): this {
    this.spec.secret = true;

    return this;
  }
}

/** A timestamp column; `useCurrent()` defaults it to the time of the insert. */
export class TimestampColumn<T> extends Column<T> {
  useCurrent(): this {
    this.spec.default = { now: true };

    return this;
  }
}

/**
 * The SQLite default of a UUIDv7 column, a plain SQL expression (no function the app has to register): the first 48 bits are
 * the time in milliseconds, then version `7`, variant `8`..`b` and random bits, in the lower-case form `8-4-4-4-12`.
 * See `docs/migrations.md#uuid-keys`.
 */
export const UUIDV7_SQLITE =
  "(substr(printf('%012x', cast(unixepoch('subsec') * 1000 as integer)), 1, 8) || '-' || substr(printf('%012x', cast(unixepoch('subsec') * 1000 as integer)), 9, 4)" +
  " || '-7' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (random() & 3), 1) || substr(lower(hex(randomblob(2))), 2)" +
  " || '-' || lower(hex(randomblob(6))))";

/**
 * The Postgres default of a UUIDv7 column: a random UUID whose first 6 bytes are replaced by the time in milliseconds and whose
 * version bits are set to `7`. It needs Postgres 13 (`gen_random_uuid()`), not 18. See `docs/migrations.md#uuid-keys`.
 */
export const UUIDV7_PGSQL =
  "(encode(set_bit(set_bit(overlay(uuid_send(gen_random_uuid()) placing substring(int8send(floor(extract(epoch from clock_timestamp()) * 1000)::bigint) from 3) from 1 for 6), 52, 1), 53, 1), 'hex')::uuid)";

/**
 * The MySQL default of a UUIDv7 column, an expression default with the same layout: the time in milliseconds (`unix_timestamp` of the
 * statement's `now(3)`, in the session's UTC), version `7`, variant `8`..`b` and random bits, in the lower-case form `8-4-4-4-12`.
 * See `docs/migrations.md#uuid-keys`.
 */
export const UUIDV7_MYSQL =
  "(lower(concat(substr(lpad(hex(cast(unix_timestamp(now(3)) * 1000 as unsigned)), 12, '0'), 1, 8), '-', substr(lpad(hex(cast(unix_timestamp(now(3)) * 1000 as unsigned)), 12, '0'), 9, 4)," +
  " '-7', substr(hex(random_bytes(2)), 2), '-', substr('89ab', 1 + (ord(random_bytes(1)) & 3), 1), substr(hex(random_bytes(2)), 2), '-', hex(random_bytes(6)))))";

/** A `uuid` column; `useUuidv7()` has the database generate a time-ordered UUID when an insert gives none. */
export class UuidColumn<T> extends Column<T> {
  /** Default: a version 7 UUID made by the database itself, so it holds for every way of inserting. See `docs/migrations.md#uuid-keys`. */
  useUuidv7(): this {
    this.spec.default = { uuidv7: true };

    return this;
  }
}

/** The regular English plural: `category` → `categories`, `status` → `statuses`, `box` → `boxes`, `key` → `keys`. */
function pluralTable(singular: string): string {
  if (/[^aeiou]y$/i.test(singular)) return `${singular.slice(0, -1)}ies`;
  if (/(?:s|x|z|ch|sh)$/i.test(singular)) return `${singular}es`;

  return `${singular}s`;
}

/** A foreign key column (`foreignId`); `constrained()` adds the reference. */
export class ForeignIdColumn<T> extends Column<T> {
  /**
   * References `table.column` — by default the table named after the column, in the English plural (`user_id` → `users`,
   * `category_id` → `categories`), and its `id`. Irregular words need the table named: `constrained('people')`.
   */
  constrained(table = pluralTable(this.spec.name.replace(/_id$/, '')), column = 'id'): ConstrainedColumn<T> {
    this.spec.references = { table, column };

    return new ConstrainedColumn<T>(this.spec);
  }
}

function checkInverse(column: string, name: string): void {
  if (!/^[a-z_][a-z0-9_]*$/.test(name))
    throw new Error(`inverse('${name}') on "${column}": a relation name is snake_case, like a table's.`);
}

/** A foreign key with its reference — now it can say what happens when the referenced row is deleted. */
export class ConstrainedColumn<T> extends Column<T> {
  cascadeOnDelete(): this {
    return this.#onDelete('cascade');
  }

  nullOnDelete(): this {
    return this.#onDelete('set null');
  }

  restrictOnDelete(): this {
    return this.#onDelete('restrict');
  }

  /**
   * Names the relation the referenced table gets back (default: this table's name) — needed when a table has two foreign keys
   * to the same table: `.inverse('edited_posts')`. See `docs/migrations.md#relations-from-foreign-keys`.
   */
  inverse(name: string): this {
    checkInverse(this.spec.name, name);
    this.spec.references!.inverse = name;

    return this;
  }

  #onDelete(action: OnDelete): this {
    this.spec.references!.onDelete = action;

    return this;
  }
}

/**
 * The foreign key of an existing column (`table.foreign('form_id')` in `alter()`); `constrained()` names the table it references.
 * See `docs/migrations.md#a-reference-that-comes-later`.
 */
export class ForeignKeyReference {
  readonly #spec: ForeignKeySpec;

  /** @internal — references come from {@link Blueprint.foreign}. */
  constructor(spec: ForeignKeySpec) {
    this.#spec = spec;
  }

  /**
   * References `table.column` — by default the table named after the column, in the English plural (`form_id` → `forms`), and its `id`,
   * as `foreignId().constrained()` does.
   */
  constrained(table = pluralTable(this.#spec.column.replace(/_id$/, '')), column = 'id'): ConstrainedForeignKey {
    if (closedSpecs.has(this.#spec)) throw closedPlan();
    this.#spec.references = { table, column };

    return new ConstrainedForeignKey(this.#spec);
  }
}

/** A foreign key on an existing column with its reference — now it can say what happens when the referenced row is deleted. */
export class ConstrainedForeignKey {
  readonly #spec: ForeignKeySpec;

  /** @internal — from {@link ForeignKeyReference.constrained}. */
  constructor(spec: ForeignKeySpec) {
    this.#spec = spec;
  }

  cascadeOnDelete(): this {
    return this.#onDelete('cascade');
  }

  nullOnDelete(): this {
    return this.#onDelete('set null');
  }

  restrictOnDelete(): this {
    return this.#onDelete('restrict');
  }

  /** Names the relation the referenced table gets back, as {@link ConstrainedColumn.inverse} does. */
  inverse(name: string): this {
    checkInverse(this.#spec.column, name);
    this.#open().inverse = name;

    return this;
  }

  #onDelete(action: OnDelete): this {
    this.#open().onDelete = action;

    return this;
  }

  #open(): ReferenceSpec {
    if (closedSpecs.has(this.#spec)) throw closedPlan();

    return this.#spec.references!;
  }
}

/**
 * The rows a partial index covers: every key is a column of the table (a name without a dot), the entries are ANDed. A value gives
 * `column = value`, `null` gives `column IS NULL`, `{ not: null }` gives `column IS NOT NULL`. A value is a string of up to 255 characters
 * without a NUL character or a backslash, a safe integer, a boolean, `null` or `{ not: null }`; anything else, and an empty condition,
 * throws. See `docs/migrations.md#partial-indexes`.
 */
export type IndexCondition = Readonly<Record<string, string | number | boolean | null | { readonly not: null }>>;

/**
 * What `index()` and `unique()` take besides the columns. `C` is the columns of the index, which `descending` picks from; a plain
 * `IndexOptions` fits every index and names no descending column.
 */
export interface IndexOptions<C extends string = never> {
  /** The name of the index; default `{table}_{columns}_{index|unique}`. */
  readonly name?: string;
  /** Makes the index partial: it covers only the rows that match. */
  readonly where?: IndexCondition;
  /**
   * The columns of the index it sorts descending; the others ascend, as with an empty list. A column the index does not have, or one
   * named twice, throws. See `docs/migrations.md#descending-columns`.
   */
  readonly descending?: readonly C[];
}

type IndexSpec = {
  /** The names of the columns, in the order of the index: the direction is in `descending`, never in a name. */
  readonly columns: readonly string[];
  readonly unique: boolean;
  readonly name: string;
  readonly where?: IndexCondition;
  /** The columns sorted descending, in the order of `columns`; present only when there is one. */
  readonly descending?: readonly string[];
};

const OPTION_KEYS = new Set(['name', 'where', 'descending']);

/** The options of `index()` and `unique()`: a plain object with a `name`, a `where` and a `descending` at most, so a misspelt key is no silent full or ascending index. */
function checkOptions(table: string, options: unknown): IndexOptions<string> {
  const prototype = typeof options === 'object' && options !== null ? Object.getPrototypeOf(options) : undefined;
  const isObject = prototype === Object.prototype || prototype === null;
  const unknown = isObject ? Object.keys(options as object).filter((key) => !OPTION_KEYS.has(key)) : [];

  if (!isObject || unknown.length) {
    throw new Error(
      `The options of an index on "${table}" are an object with \`name\`, \`where\` and \`descending\` only${unknown.length ? `; got ${unknown.map((key) => JSON.stringify(key)).join(', ')}` : ''}.`,
    );
  }

  const { name } = options as IndexOptions<string>;

  if (name !== undefined && (typeof name !== 'string' || name === ''))
    throw new Error(`The \`name\` of an index on "${table}" is a non-empty string.`);

  return options as IndexOptions<string>;
}

/**
 * The columns an index sorts descending, in the order of `columns`: each one a column of the index, named once. A JS caller passes
 * past the type of `descending`, so a name the index does not have throws here instead of being left ascending.
 */
function checkDescending(table: string, columns: readonly string[], descending: unknown): readonly string[] {
  if (!Array.isArray(descending) || descending.some((column) => typeof column !== 'string'))
    throw new Error(`The \`descending\` of an index on "${table}" is a list of the index's column names.`);
  for (const [at, column] of descending.entries()) {
    if (!columns.includes(column))
      throw new Error(
        `The \`descending\` of an index on "${table}" names "${column}", which is not a column of the index (${columns.map((c) => JSON.stringify(c)).join(', ')}).`,
      );
    if (descending.indexOf(column) !== at)
      throw new Error(`The \`descending\` of an index on "${table}" names "${column}" twice.`);
  }

  return Object.freeze(columns.filter((column) => descending.includes(column)));
}

/** The rules for the condition of a partial index: values the projection and both drivers read the same way, written as literals into the DDL. */
function checkCondition(table: string, where: unknown): IndexCondition {
  const shown = (value: unknown) =>
    typeof value === 'bigint'
      ? `${value}n`
      : typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null
        ? JSON.stringify(value)
        : Array.isArray(value)
          ? 'an array'
          : typeof value;
  const entries = typeof where === 'object' && where !== null && !Array.isArray(where) ? Object.entries(where) : [];

  if (!entries.length)
    throw new Error(`The \`where\` of an index on "${table}" needs at least one column, like { stage: 'live' }.`);
  for (const [column, value] of entries) {
    const text = typeof value === 'string' && value.length <= 255 && !value.includes('\0') && !value.includes('\\');
    const number = typeof value === 'number' && Number.isSafeInteger(value);
    const not =
      typeof value === 'object' && value !== null && Object.keys(value).length === 1 && (value as { not?: unknown }).not === null;

    if (column === '' || column.includes('.'))
      throw new Error(
        `The \`where\` of an index on "${table}" takes column names without a dot or an empty name; got ${JSON.stringify(column)}.`,
      );
    if (!(text || number || not || typeof value === 'boolean' || value === null)) {
      throw new Error(
        `The \`where\` of an index on "${table}" takes, for "${column}", a string of up to 255 characters without a NUL character or a backslash, a safe integer, a boolean, null or { not: null }; got ${shown(value)}.`,
      );
    }
  }

  return Object.freeze(
    Object.fromEntries(
      entries.map(([column, value]) => [
        column,
        value !== null && typeof value === 'object' ? Object.freeze({ not: null }) : value,
      ]),
    ),
  ) as IndexCondition;
}

/** What a {@link Blueprint} holds about its table; the migrator's plan reads it through {@link blueprintParts}. */
interface BlueprintParts {
  /** Columns to add (create, or alter). */
  readonly columns: ColumnSpec[];
  readonly indexes: IndexSpec[];
  readonly drops: string[];
  readonly dropIndexes: string[];
  /** The names `dropUnique()` gave, which are in `dropIndexes` too: only the message of a name Postgres would cut tells the two calls apart. */
  readonly dropUniques: string[];
  readonly renames: { from: string; to: string }[];
  /** Existing columns that become NOT NULL (`nullable: false`) or nullable (`nullable: true`). */
  readonly nullability: { column: string; nullable: boolean }[];
  /** Columns taken out of use (`retire()`): the projection forgets them, the database keeps them. */
  readonly retirements: string[];
  /** Foreign keys to add to existing columns (`foreign()`). */
  readonly foreignKeys: ForeignKeySpec[];
  /** New lists for existing columns (`oneOf(column, values)`). */
  readonly oneOfChanges: OneOfChange[];
  /** Named check constraints to add (`check()`). */
  readonly checks: { name: string; sql: string }[];
  /** Check constraints to drop by name (`dropCheck()`). */
  readonly dropChecks: string[];
  /** `timestamps()` and `softDeletes()` were called. */
  readonly markers: Set<TableMarker>;
  /** `notPivot()` was called. */
  notPivot: boolean;
}

let partsOf: (blueprint: Blueprint) => BlueprintParts;

/** What a blueprint holds, for the plan and the projection. Not exported by the package: a migration reaches a table through the methods of `Blueprint` only. */
export function blueprintParts(blueprint: Blueprint): BlueprintParts {
  return partsOf(blueprint);
}

/**
 * Describes a table's columns, indexes and foreign keys, and compiles them for SQLite or Postgres. It names the MySQL type of each column too
 * (for the projection); the DDL of MySQL is not written yet.
 * The declared types are chosen so the type generator (and the SQLite adapter) recognize them:
 * `boolean`, `json`, `datetime`/`timestamptz` stay recognizable on both drivers.
 */
export class Blueprint {
  declare readonly table: string;

  readonly #parts: BlueprintParts = {
    columns: [],
    indexes: [],
    drops: [],
    dropIndexes: [],
    dropUniques: [],
    renames: [],
    nullability: [],
    retirements: [],
    foreignKeys: [],
    oneOfChanges: [],
    checks: [],
    dropChecks: [],
    markers: new Set(),
    notPivot: false,
  };

  #sealed = false;

  static {
    partsOf = (blueprint) => blueprint.#parts;
  }

  /** @internal — a blueprint is handed to the callback of `schema.create()` and `schema.alter()`. */
  constructor(table: string) {
    // Not writable: the build callback of `create()` cannot change the table after its name was checked.
    Object.defineProperty(this, 'table', { value: table, writable: false, enumerable: true });
  }

  /** Auto-incrementing big integer primary key. */
  id(name = 'id'): Column<number> {
    return new Column<number>(
      this.#spec(name, { sqlite: 'integer', pgsql: 'bigint', mysql: 'bigint' }, { primary: true, identity: true }),
    );
  }

  string(name: string, length = 255): Column<string> {
    return this.#add(name, {
      sqlite: `varchar(${length})` as DataTypeExpression,
      pgsql: `varchar(${length})` as DataTypeExpression,
      mysql: `varchar(${length})` as DataTypeExpression,
    });
  }

  text(name: string): Column<string> {
    return this.#add(name, { sqlite: 'text', pgsql: 'text', mysql: MYSQL_TEXT });
  }

  integer(name: string): Column<number> {
    return this.#add(name, { sqlite: 'integer', pgsql: 'integer', mysql: 'integer' });
  }

  /** Read back as `number` (values beyond 2^53 throw instead of rounding). */
  bigInteger(name: string): Column<number> {
    return this.#add(name, { sqlite: 'integer', pgsql: 'bigint', mysql: 'bigint' });
  }

  float(name: string): Column<number> {
    return this.#add(name, { sqlite: 'real', pgsql: 'double precision', mysql: 'double' as DataTypeExpression });
  }

  /** Exact decimal — read back as a `string`, so no precision is lost. */
  decimal(name: string, precision = 8, scale = 2): Column<string> {
    const type = `numeric(${precision}, ${scale})` as DataTypeExpression;

    return this.#add(name, { sqlite: type, pgsql: type, mysql: type });
  }

  boolean(name: string): Column<boolean> {
    return this.#add(name, { sqlite: 'boolean', pgsql: 'boolean', mysql: 'boolean' });
  }

  /** JSON (`jsonb` on Postgres). Defaults are given as values: `.default({})`. */
  json(name: string): Column<unknown> {
    return this.#add(name, { sqlite: 'json', pgsql: 'jsonb', mysql: 'json' });
  }

  /** Values are 36-character strings; `useUuidv7()` lets the database generate them. */
  uuid(name: string): UuidColumn<string> {
    return new UuidColumn<string>(
      this.#spec(name, {
        sqlite: 'uuid' as DataTypeExpression,
        pgsql: 'uuid' as DataTypeExpression,
        mysql: 'char(36)' as DataTypeExpression,
      }),
    );
  }

  /** A UUIDv7 primary key made by the database: shorthand for `uuid(name).primary().useUuidv7()`. */
  uuidId(name = 'id'): Column<string> {
    return this.uuid(name).primary().useUuidv7();
  }

  binary(name: string): Column<Uint8Array> {
    return this.#add(name, { sqlite: 'blob', pgsql: 'bytea', mysql: 'longblob' as DataTypeExpression });
  }

  /** A calendar date, read back as `YYYY-MM-DD`. */
  date(name: string): Column<string> {
    return this.#add(name, { sqlite: 'date', pgsql: 'date', mysql: 'date' });
  }

  /** A point in time with millisecond precision, read back as an ISO-8601 string in UTC. */
  timestamp(name: string): TimestampColumn<string | Date> {
    return new TimestampColumn<string | Date>(
      this.#spec(name, { sqlite: 'datetime', pgsql: 'timestamptz(3)', mysql: 'datetime(3)' as DataTypeExpression }),
    );
  }

  /**
   * `created_at` and `updated_at`, both set to the current time on insert — and a mark on the table: a repository's `insert()`,
   * `insertMany()`, `update()` and relation writes (a pivot's links too) stamp them from the app's clock, the column default covers other writes. See `docs/migrations.md#timestamps-and-soft-deletes`.
   */
  timestamps(): void {
    this.timestamp('created_at').useCurrent();
    this.timestamp('updated_at').useCurrent();
    this.#parts.markers.add('timestamps');
  }

  /**
   * `deleted_at` — and a mark on the table: a repository's `delete()` sets it, and its reads leave deleted rows out.
   * See `docs/migrations.md#timestamps-and-soft-deletes`.
   */
  softDeletes(): void {
    this.timestamp('deleted_at').nullable();
    this.#parts.markers.add('soft_deletes');
  }

  /**
   * Says that this table is a record of its own, though it has exactly two foreign keys to two other tables that are unique together
   * (a file per person and event): `db:types` gives it a `belongsTo` per key and no `belongsToMany` between the two tables. Without it
   * such a table is read as a pivot. See `docs/migrations.md#relations-from-foreign-keys`.
   */
  notPivot(): void {
    this.#open();
    this.#parts.notPivot = true;
  }

  /** A big integer that references another table: `table.foreignId('user_id').constrained().cascadeOnDelete()`. */
  foreignId(name: string): ForeignIdColumn<number> {
    return new ForeignIdColumn<number>(this.#spec(name, { sqlite: 'integer', pgsql: 'bigint', mysql: 'bigint' }));
  }

  /** A UUID that references another table: `table.foreignUuid('user_id').constrained().cascadeOnDelete()`. */
  foreignUuid(name: string): ForeignIdColumn<string> {
    return new ForeignIdColumn<string>(
      this.#spec(name, {
        sqlite: 'uuid' as DataTypeExpression,
        pgsql: 'uuid' as DataTypeExpression,
        mysql: 'char(36)' as DataTypeExpression,
      }),
    );
  }

  /**
   * Changing a table only, on Postgres only: ties an existing column to another table — `table.foreign('form_id').constrained('forms').nullOnDelete()` —
   * so it gets the constraint `{table}_{column}_fkey` and `db:types` the relation. A row that has no match fails the migration, which is rolled back (not on MySQL, see `docs/migrations.md#mysql`):
   * clean the column first with `schema.data()`. SQLite adds no constraint in place: `migrate` refuses the plan. In `create()` use
   * `foreignId(…).constrained()`. See `docs/migrations.md#a-reference-that-comes-later`.
   */
  foreign(column: string): ForeignKeyReference {
    this.#open();
    if (this.#parts.foreignKeys.some((key) => key.column === column))
      throw new Error(`foreign('${column}') is called twice on table "${this.table}".`);
    const spec: ForeignKeySpec = { column };

    this.#parts.foreignKeys.push(spec);

    return new ForeignKeyReference(spec);
  }

  /**
   * Changing a table only, on Postgres only: replaces the list an existing `string()` or `text()` column is held to, in one statement — the constraint of the
   * column is dropped and made again under its own name — and `db:types` writes the new union. A column that has no list gets one. The values follow the rules of
   * `Column.oneOf()`. A row that holds a value the new list lacks fails the migration, which is rolled back (not on MySQL, see `docs/migrations.md#mysql`): rewrite those rows first with `schema.data()`. SQLite
   * changes no constraint in place: `migrate` refuses the plan. In `create()` use `table.string(…).oneOf(…)`. See `docs/migrations.md#check-constraints`.
   */
  oneOf(column: string, values: readonly string[]): void {
    this.#open();
    if (this.#parts.oneOfChanges.some((change) => change.column === column))
      throw new Error(`oneOf() on "${column}" is called twice on table "${this.table}".`);
    checkOneOfValues(column, values);
    this.#parts.oneOfChanges.push({ column, values: Object.freeze([...values]) });
  }

  /**
   * An index over one or more columns. Pass a name, or `{ name, where, descending }`: `where` makes it partial, `descending` sorts
   * some of its columns from the highest value down. See `docs/migrations.md#partial-indexes` and
   * `docs/migrations.md#descending-columns`.
   */
  index<const C extends string>(columns: C | readonly C[], nameOrOptions?: string | IndexOptions<NoInfer<C>>): void;
  // The plain form keeps `Parameters<Blueprint['index']>` an options type that fits every index, as it was before `descending`.
  index(columns: string | readonly string[], nameOrOptions?: string | IndexOptions): void;
  index(columns: string | readonly string[], nameOrOptions?: string | IndexOptions<string>): void {
    this.#index(columns, false, nameOrOptions);
  }

  /**
   * A unique index over one or more columns (for one column, `.unique()` on the column is shorter). With `where` it is unique among the rows
   * that match only, and so identifies no row of the table; `descending` changes its order, not what it keeps unique. See `docs/migrations.md#partial-indexes` and
   * `docs/migrations.md#descending-columns`.
   */
  unique<const C extends string>(columns: C | readonly C[], nameOrOptions?: string | IndexOptions<NoInfer<C>>): void;
  // The plain form keeps `Parameters<Blueprint['unique']>` an options type that fits every index, as it was before `descending`.
  unique(columns: string | readonly string[], nameOrOptions?: string | IndexOptions): void;
  unique(columns: string | readonly string[], nameOrOptions?: string | IndexOptions<string>): void {
    this.#index(columns, true, nameOrOptions);
  }

  /** Changing a table only: drops a column. */
  dropColumn(name: string): void {
    this.#open();
    this.#parts.drops.push(name);
  }

  /** Changing a table only: drops an index by name (`{table}_{columns}_index`). */
  dropIndex(name: string): void {
    this.#open();
    this.#parts.dropIndexes.push(name);
  }

  /** Changing a table only: drops a unique index by name (`{table}_{columns}_unique`). SQLite drops no indexed column. */
  dropUnique(name: string): void {
    this.#open();
    this.#parts.dropIndexes.push(name);
    this.#parts.dropUniques.push(name);
  }

  /**
   * A named check constraint on the table: `table.check('events_dates_check', 'ends_at >= starts_at')`. `sql` is the condition, written
   * in SQL that both drivers accept; it is not looked into. Giving it to an existing table works on Postgres only (SQLite cannot add a
   * constraint to a table: use raw SQL). See `docs/migrations.md#check-constraints`.
   */
  check(name: string, sql: string): void {
    this.#open();
    if (!name || !sql.trim()) throw new Error(`check() on table "${this.table}" needs a name and a condition.`);
    this.#parts.checks.push({ name, sql });
  }

  /** Changing a table only, on Postgres only: drops a check constraint by name (`{table}_{column}_check` for `oneOf()`). */
  dropCheck(name: string): void {
    this.#open();
    this.#parts.dropChecks.push(name);
  }

  /** Changing a table only: renames a column. */
  renameColumn(from: string, to: string): void {
    this.#open();
    this.#parts.renames.push({ from, to });
  }

  /**
   * Changing a table only: makes an existing column NOT NULL — after a `schema.data()` step has filled it. A NULL left in it stops the
   * migration, which is rolled back (not on MySQL, see `docs/migrations.md#mysql`). Postgres only: `migrate` refuses the plan on SQLite. See `docs/migrations.md#changing-the-data`.
   */
  notNull(column: string): void {
    this.#nullability(column, false);
  }

  /** Changing a table only: lets an existing column hold NULL. Postgres only, like `notNull()`. */
  nullable(column: string): void {
    this.#nullability(column, true);
  }

  /** Changing a table only: takes a column out of use one release before it is dropped; runs no statement. On MySQL the later `dropColumn()` of a column with a foreign key is refused before the migration runs (the server's errors 1828 and 1829), see `docs/migrations.md#what-mysql-refuses-before-a-migration-runs`. See `docs/migrations.md#retiring-a-column`. */
  retire(column: string): void {
    this.#open();
    this.#parts.retirements.push(column);
  }

  /**
   * @internal — closes the description once the callback that built it has returned: a column modifier or a new column after that (from an
   * `async` callback, or a later step) throws instead of changing a table the plan already holds.
   */
  seal(): void {
    this.#sealed = true;
    for (const spec of this.#parts.columns) closedSpecs.add(spec);
    for (const key of this.#parts.foreignKeys) {
      if (!key.references)
        throw new Error(
          `foreign('${key.column}') on table "${this.table}" needs constrained(): table.foreign('${key.column}').constrained('…').`,
        );
      closedSpecs.add(key);
      Object.freeze(key.references);
      Object.freeze(key);
    }

    for (const spec of this.#parts.columns) {
      if (spec.references) Object.freeze(spec.references);
      if (spec.default) Object.freeze(spec.default);
      Object.freeze(spec);
    }

    const {
      columns,
      indexes,
      drops,
      dropIndexes,
      dropUniques,
      renames,
      nullability,
      retirements,
      foreignKeys,
      oneOfChanges,
      checks,
      dropChecks,
    } = this.#parts;

    for (const list of [
      columns,
      indexes,
      drops,
      dropIndexes,
      dropUniques,
      renames,
      nullability,
      retirements,
      foreignKeys,
      oneOfChanges,
      checks,
      dropChecks,
    ])
      Object.freeze(list);
  }

  /** @internal — every index to create: table-level ones and `.unique()` on columns — all named, so all droppable. */
  allIndexes(): IndexSpec[] {
    const columnUniques = this.#parts.columns
      .filter((c) => c.unique)
      .map((c) => ({ columns: [c.name], unique: true, name: `${this.table}_${c.name}_unique` }));

    return [...columnUniques, ...this.#parts.indexes];
  }

  #open(): void {
    if (this.#sealed) throw closedPlan();
  }

  #nullability(column: string, nullable: boolean): void {
    this.#open();
    if (this.#parts.nullability.some((change) => change.column === column))
      throw new Error(`Column "${column}" of table "${this.table}" is made NOT NULL or nullable twice.`);
    this.#parts.nullability.push({ column, nullable });
  }

  #index(columns: string | readonly string[], unique: boolean, nameOrOptions?: string | IndexOptions<string>): void {
    this.#open();
    // A copy: `descending` is checked against these columns, and a caller's array changed later would part the two.
    const list = Object.freeze(typeof columns === 'string' ? [columns] : [...columns]);

    if (
      nameOrOptions !== undefined &&
      typeof nameOrOptions !== 'object' &&
      (typeof nameOrOptions !== 'string' || nameOrOptions === '')
    ) {
      throw new Error(`The name of an index on "${this.table}" is a non-empty string.`);
    }

    const options =
      nameOrOptions === undefined || typeof nameOrOptions === 'string'
        ? { name: nameOrOptions, where: undefined, descending: undefined }
        : checkOptions(this.table, nameOrOptions);
    const where = options.where === undefined ? undefined : checkCondition(this.table, options.where);
    const descending = options.descending === undefined ? undefined : checkDescending(this.table, list, options.descending);

    this.#parts.indexes.push({
      columns: list,
      unique,
      name: options.name ?? `${this.table}_${list.join('_')}_${unique ? 'unique' : 'index'}`,
      ...(where ? { where } : {}),
      ...(descending?.length ? { descending } : {}),
    });
  }

  #add<T>(name: string, type: Record<Driver, DataTypeExpression>): Column<T> {
    return new Column<T>(this.#spec(name, type));
  }

  #spec(name: string, type: Record<Driver, DataTypeExpression>, extra: Partial<ColumnSpec> = {}): ColumnSpec {
    this.#open();
    if (this.#parts.columns.some((column) => column.name === name))
      throw new Error(`Column "${name}" is defined twice on table "${this.table}".`);
    const spec: ColumnSpec = {
      name,
      table: this.table,
      type,
      nullable: false,
      primary: false,
      identity: false,
      unique: false,
      secret: false,
      ...extra,
    };

    this.#parts.columns.push(spec);

    return spec;
  }
}

/**
 * The type of a column on MySQL. It is the declared one, except that a `text()` column in the primary key, a unique index or an index of
 * the same blueprint is a `varchar(768)`: MySQL indexes no `longtext` in full. The compile and the projection both read it here.
 */
export function mysqlTypeOf(spec: ColumnSpec, blueprint: Blueprint): DataTypeExpression {
  if (spec.type.mysql !== MYSQL_TEXT) return spec.type.mysql;
  const keyed =
    spec.primary || spec.unique || blueprintParts(blueprint).indexes.some((index) => index.columns.includes(spec.name));

  return keyed ? MYSQL_KEYED_TEXT : MYSQL_TEXT;
}

/** The type of a column for `driver` as the DDL of `blueprint` writes it. */
export function typeOf(spec: ColumnSpec, driver: Driver, blueprint: Blueprint): DataTypeExpression {
  switch (driver) {
    case 'sqlite':
      return spec.type.sqlite;
    case 'pgsql':
      return spec.type.pgsql;
    case 'mysql':
      return mysqlTypeOf(spec, blueprint);
    default:
      return unknownDriver(driver);
  }
}

/** The names MySQL has for types that Kysely does not list: these exact words, never a type that arrives from elsewhere, are written into the statement as they are. */
const MYSQL_ONLY_TYPES: ReadonlySet<unknown> = new Set(['longtext', 'longblob', 'double']);

/** The type as Kysely writes it, which checks it: only the three MySQL names it does not know go in raw. */
function writable(type: DataTypeExpression): DataTypeExpression {
  return MYSQL_ONLY_TYPES.has(type) ? sql.raw(type as string) : type;
}

/** Applies a column's modifiers to Kysely's column builder for `driver`. */
export function compileColumn(
  spec: ColumnSpec,
  driver: Driver,
  blueprint: Blueprint,
): [DataTypeExpression, (column: ColumnDefinitionBuilder) => ColumnDefinitionBuilder] {
  return [
    writable(typeOf(spec, driver, blueprint)),
    (column) => {
      let c = column;

      if (spec.primary) c = c.primaryKey();
      if (spec.identity) {
        switch (driver) {
          case 'sqlite':
          case 'mysql':
            c = c.autoIncrement();
            break;
          case 'pgsql':
            c = c.generatedByDefaultAsIdentity();
            break;
          default:
            return unknownDriver(driver);
        }
      }

      if (!spec.nullable && !spec.primary) c = c.notNull();
      if (spec.default) c = c.defaultTo(defaultOf(spec.default, driver, typeOf(spec, driver, blueprint)));
      if (spec.oneOf) c = c.modifyEnd(oneOfCheck(spec));
      // MySQL reads a column's own REFERENCES and drops it: it takes the key as a constraint of the table (`mysqlForeignKeys`).
      if (spec.references && driver !== 'mysql') {
        c = c.references(`${spec.references.table}.${spec.references.column}`);
        if (spec.references.onDelete) c = c.onDelete(spec.references.onDelete);
      }

      return c;
    },
  ];
}

/** The foreign keys of a table that MySQL needs as constraints of their own: the ones its columns state, as `[name, column, references]`. */
export function mysqlForeignKeys(
  specs: readonly ColumnSpec[],
  table: string,
): [name: string, column: string, references: ReferenceSpec][] {
  return specs.flatMap((spec): [string, string, ReferenceSpec][] =>
    spec.references ? [[foreignKeyName(table, spec.name), spec.name, spec.references]] : [],
  );
}

/** The name of the constraint `oneOf()` makes. */
export const oneOfName = (table: string, column: string): string => `${table}_${column}_check`;

/** `check ("c" in ('a', 'b'))`; the values are written as literals with their quotes doubled. */
export function oneOfCondition(column: string, values: readonly string[]): RawBuilder<unknown> {
  return sql`check (${sql.id(column)} in (${sql.join(values.map((value) => sql.lit(value)))}))`;
}

/** `constraint "t_c_check" check ("c" in ('a', 'b'))` */
function oneOfCheck(spec: ColumnSpec): RawBuilder<unknown> {
  return sql`constraint ${sql.id(oneOfName(spec.table, spec.name))} ${oneOfCondition(spec.name, spec.oneOf!)}`;
}

/** `type` is the type the column is created with: MySQL takes no literal default for a `longtext` or `json` column, only an expression in parentheses. */
function defaultOf(value: NonNullable<ColumnSpec['default']>, driver: Driver, type: DataTypeExpression): unknown {
  if ('now' in value) return now(driver);
  if ('uuidv7' in value) {
    switch (driver) {
      case 'sqlite':
        return sql.raw(UUIDV7_SQLITE);
      case 'pgsql':
        return sql.raw(UUIDV7_PGSQL);
      case 'mysql':
        return sql.raw(UUIDV7_MYSQL);
      default:
        return unknownDriver(driver);
    }
  }

  const given = literal(value.value, driver);

  if (driver !== 'mysql' || !MYSQL_EXPRESSION_ONLY.has(String(type))) return given;

  return type === MYSQL_JSON ? sql`(cast(${sql.lit(given)} as json))` : sql`(${sql.lit(given)})`;
}

const MYSQL_JSON = 'json' as DataTypeExpression;
/** The types MySQL gives no literal default (it would be ER_BLOB_CANT_HAVE_DEFAULT). */
const MYSQL_EXPRESSION_ONLY: ReadonlySet<string> = new Set([String(MYSQL_TEXT), String(MYSQL_JSON)]);

export function now(driver: Driver): Expression<string> {
  switch (driver) {
    // SQLite stores what the adapter reads back from Postgres: ISO-8601 in UTC, milliseconds.
    case 'sqlite':
      return sql<string>`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;
    case 'pgsql':
      return sql<string>`now()`;
    // `datetime(3)` holds UTC, as the session's time zone is +00:00; a function in a default needs the parentheses of an expression.
    case 'mysql':
      return sql<string>`(utc_timestamp(3))`;
    default:
      return unknownDriver(driver);
  }
}

function literal(value: unknown, driver: Driver): unknown {
  // MySQL reads no `Z` in a datetime literal.
  if (value instanceof Date) return driver === 'mysql' ? value.toISOString().slice(0, 23).replace('T', ' ') : value.toISOString();
  if (value !== null && typeof value === 'object') return JSON.stringify(value);

  return value;
}

/** The name Postgres gives the constraint of a foreign key on one column. */
export const foreignKeyName = (table: string, column: string): string => `${table}_${column}_fkey`;

export type { ColumnSpec, ForeignKeySpec, IndexSpec, OneOfChange };
