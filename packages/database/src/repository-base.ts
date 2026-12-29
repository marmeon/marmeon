import { err, inTransaction, ok, type Result } from '@marmeon/core';
import { errOfRollback, rollBackOnErr, withCode } from '@marmeon/core/internal';
import { HttpError, type RouteBinder, type RouteBindingContext, type RouteBindingWith } from '@marmeon/router';
import { sql, type Compilable, type CompiledQuery, type Expression, type SqlBool } from 'kysely';
import type { Driver } from './schema/blueprint.ts';
import type { Connection, NewRowOf, RowOf, RowUpdateOf, Transaction } from './builder.ts';
import { Connections } from './connections.ts';
import { retryDeadlock } from './deadlock.ts';
import { shielded, unshielded } from './driver.ts';
import { withinTransactionLevel } from './transaction-level.ts';
import { canonicalDecimal, castDecimal, decimalType, type DecimalType } from './mysql-decimal.ts';
import { keyClassOf, type KeyClass } from './mysql-key-class.ts';
import { mysqlDuplicateKey, uniqueIndexColumns } from './mysql-duplicates.ts';
import {
  checkNames,
  checkOnIdentity,
  checkPlainKeyValue,
  insertAndRead,
  insertKeyed,
  keyedRow,
  readBackKey,
  readByKey,
  refuseUnmanagedOn,
  skipsDuplicate,
  uniqueIndexNames,
  type ReadBackKey,
} from './mysql-returning.ts';
import { isUniqueViolation, uniqueViolationColumns } from './errors.ts';
import type { RelationName, WithRelations } from './chain.ts';
import { TOUCH_COLUMN } from './placeholders.ts';
import { stampTimestamps } from './timestamps.ts';
import { readAs } from './secrets.ts';
import { relationWriter, type RelationWriter, type WritableRelationName } from './relation-writes.ts';
import { metadataOf, nowOf, softDelete, softDeleteFilter } from './schema-resolver.ts';
import type { ColumnKind, SchemaMetadata } from './metadata.ts';
import type { PrimaryKeys, Tables } from './types.ts';
import { unknownDriver } from './supported-driver.ts';

/** `findOrFail` found nothing: answers 404 — without telling the client what was looked up. */
export class RecordNotFoundError extends HttpError {
  override name = 'RecordNotFoundError';
  readonly table: string;
  readonly key: unknown;

  constructor(table: string, key: unknown) {
    super(404);
    this.table = table;
    this.key = key;
  }
}

/**
 * The type of a table's primary key column — `never` for a table without a primary key or with a composite one, which no
 * repository method takes. See `docs/queries.md#table-types`.
 */
export type PrimaryKeyOf<T extends keyof DB, DB = Tables> = T extends keyof PrimaryKeys
  ? PrimaryKeys[T] extends infer C extends string
    ? C extends keyof RowOf<DB[T]>
      ? RowOf<DB[T]>[C]
      : never
    : never
  : never;

/** What a repository class declares statically, next to `extends Repository<'users'>`. */
export interface RepositoryStatics {
  /** The table — a runtime value, like `static request` on controllers. */
  readonly table: string;
  /** Default connection name. */
  readonly connection?: string;
  /** The column a route parameter matches (`Route.bind`) — default the table's primary key. */
  readonly routeKey?: string;
  /**
   * What a route parameter must look like before it is looked up — default by the kind of the route key's column: digits for an
   * integer, a UUID for a uuid, at most 255 characters otherwise (anything else is a 404 without a query; Postgres would fail
   * comparing a bigint with `'abc'`). On MySQL a route key that is a boolean column never matches text: the value is no `true` or `false`.
   */
  readonly routeKeyPattern?: RegExp;
}

/** A column `returning` may name: one of the row as it is read, so never a secret one. */
type ReturnableColumn<Table> = keyof RowOf<Table> & string;

/** @internal — bound parameters one statement takes: 65 535 on Postgres and MySQL, 32 766 on SQLite. Without Marmeon's plugins the driver is unknown: the smaller limit is right for all. */
export function parameterLimit(driver: Driver | undefined): number {
  switch (driver) {
    case 'pgsql':
    case 'mysql':
      return 65_535;
    case 'sqlite':
    case undefined:
      return 32_766;
    default:
      return unknownDriver(driver);
  }
}

/** The driver's refusal of an `ON CONFLICT` target no unique index backs: Postgres `42P10`, SQLite's message. */
function noMatchingIndex(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };

  // Exact: a MySQL duplicate's message carries the caller's value, which could imitate the text.
  return (
    code === '42P10' ||
    (code === 'ERR_SQLITE_ERROR' && message === 'ON CONFLICT clause does not match any PRIMARY KEY or UNIQUE constraint')
  );
}

/** One text per value, equal for `1`, `'1'` and `1n`, so rows sort the same whichever type a caller hands in. */
function keyText(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');

  return String(value);
}

/** Orders the `on` values of two rows by their text: total and transitive, whatever the types. */
export function compareKeys(a: readonly unknown[], b: readonly unknown[]): number {
  for (let at = 0; at < a.length; at++) {
    const [left, right] = [keyText(a[at]), keyText(b[at])];

    if (left < right) return -1;
    if (left > right) return 1;
  }

  return 0;
}

let savepoints = 0;

/** What a UUID looks like (any version, either case); anything else on a uuid column would make Postgres throw `22P02`. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DATE_TEXT = /^\d{4}-\d\d-\d\d$/;
/** Whether `YYYY-MM-DD` is a day of the calendar: `Date` turns `2026-02-30` into March 2, so the text must survive the round trip. */
const isCalendarDate = (text: string): boolean => {
  const at = new Date(`${text}T00:00:00.000Z`);

  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === text;
};
const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/;

/**
 * The value a MySQL key column is compared with, in the column's class, or `undefined` when no row can have it. MySQL compares a
 * number with text as numbers (`'05' = 5`, `'5abc' = 5`) and text with a decimal or a float as floats, so a value goes to the server only in
 * the form its column holds, and {@link sameMysqlKey} checks what comes back.
 */
function mysqlKey(kind: KeyClass, value: unknown): unknown {
  switch (kind) {
    case 'integer':
      if (typeof value === 'number') return Number.isSafeInteger(value) ? value : undefined;
      if (typeof value === 'string' && /^(?:0|[1-9]\d{0,15})$/.test(value))
        return Number.isSafeInteger(Number(value)) ? Number(value) : undefined;

      return undefined;
    case 'uuid':
      return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : undefined;
    case 'text':
      if (typeof value === 'string') return value;

      return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : undefined;
    case 'boolean':
      return typeof value === 'boolean' ? value : undefined;
    case 'binary':
      return value instanceof Uint8Array ? value : undefined;
    case 'number': {
      const number = typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;

      return typeof number === 'number' && Number.isFinite(number) ? number : undefined;
    }

    case 'decimal': {
      if (typeof value === 'string') return canonicalDecimal(value);

      return typeof value === 'number' && Number.isFinite(value) && !/e/i.test(String(value))
        ? canonicalDecimal(String(value))
        : undefined;
    }

    case 'timestamp': {
      // Text beyond a millisecond is refused: `Date` would cut it and the key would find the row of the millisecond before. So is a day or
      // hour that does not exist (`02-30`, `T24:00`): `Date` would move it to another instant.
      const exact = typeof value === 'string' && ISO_UTC.test(value) && /^0*$/.test(/\.(\d+)/.exec(value)?.[1]?.slice(3) ?? '');
      const at = exact ? new Date(value as string) : typeof value === 'string' ? undefined : value;

      if (
        typeof value === 'string' &&
        at instanceof Date &&
        !(!Number.isNaN(at.getTime()) && at.toISOString().slice(0, 19) === value.slice(0, 19))
      )
        return undefined;

      return at instanceof Date && !Number.isNaN(at.getTime()) ? at : undefined;
    }

    case 'date':
      return typeof value === 'string' && DATE_TEXT.test(value) && isCalendarDate(value) ? value : undefined;
    default:
      return value;
  }
}

/** Whether the key a MySQL row stores is the one that was asked for, compared here, not by the server. */
function sameMysqlKey(kind: KeyClass, requested: unknown, stored: unknown): boolean {
  switch (kind) {
    case 'integer':
      return (
        (typeof stored === 'number' || typeof stored === 'string' || typeof stored === 'bigint') && Number(stored) === requested
      );
    case 'number':
      return (typeof stored === 'number' || typeof stored === 'string') && Number(stored) === requested;
    case 'boolean':
      return typeof stored === 'number' ? stored === Number(requested) : stored === requested;
    case 'binary':
      return (
        stored instanceof Uint8Array &&
        requested instanceof Uint8Array &&
        stored.length === requested.length &&
        stored.every((byte, i) => byte === (requested as Uint8Array)[i])
      );
    case 'date':
      return stored === requested;
    case 'decimal':
      return (typeof stored === 'string' || typeof stored === 'number') && canonicalDecimal(String(stored)) === requested;
    case 'timestamp': {
      const at = stored instanceof Date ? stored.getTime() : typeof stored === 'string' ? Date.parse(stored) : Number.NaN;

      return at === (requested as Date).getTime();
    }

    default:
      if (stored instanceof Date && requested instanceof Date) return stored.getTime() === requested.getTime();

      return stored === requested;
  }
}

/** The name the key of a row is read under, next to the row: compared in JavaScript on MySQL, and read by a scoped write on every driver. */
export const KEY_ALIAS = '__marmeon_key';

/** The key column of a lookup and the value to compare it with; on MySQL also whether a stored key is the requested one. */
interface Key {
  readonly column: string;
  readonly value: unknown;
  readonly matches?: (stored: unknown) => boolean;
  /** MySQL, decimal keys: the type a value is cast to, so that it is compared exactly. */
  readonly decimal?: DecimalType;
}

/** `value` as a write compares the key column with it. */
const bound = (key: Key, value: unknown): unknown => (key.decimal ? castDecimal(value, key.decimal) : value);

/** `read` of the row a key names. On MySQL with the key it stores, and up to a second row: two rows for one key are refused, not chosen from. */
const byKey = (key: Key, read: KeyRead): RowRead => ({
  ...read,
  where: [{ column: key.column, equals: key.value, ...(key.decimal ? { decimal: key.decimal } : {}) }],
  ...(key.matches ? { keys: [{ column: key.column, alias: KEY_ALIAS }], limit: 2 } : { first: true }),
});

/**
 * `V`, but keys it does not share with `Shape` become `never` — so a variable with an extra field
 * (`update(id, ctx.body)` after a column was renamed) is an error. TypeScript's excess-property check
 * only covers object literals.
 */
export type Exact<V, Shape> = V & { [K in Exclude<keyof V, keyof Shape>]: never };

/** The `err` of `tryInsert()` and `tryUpdate()` on a taken value: `columns` are the columns of the unique index that was hit, empty when unknown. See `docs/queries.md#writing`. */
export interface DuplicateError {
  readonly kind: 'duplicate';
  readonly columns: readonly string[];
}

/** One condition of a {@link RowRead}, on a column of the table. */
export type RowCondition =
  | {
      readonly column: string;
      readonly isNull: true;
      readonly equals?: never;
      readonly decimal?: never;
      readonly bytes?: never;
      readonly json?: never;
    }
  | {
      readonly column: string;
      /** Always compared with `=`, a `null` too. */
      readonly equals: unknown;
      /** MySQL, a decimal column: the type `equals` is cast to. */
      readonly decimal?: DecimalType;
      /** MySQL, a text column: compared by its bytes as well, whatever its collation. */
      readonly bytes?: true;
      /** `equals` is a value an app passed to `findBy()` or `firstWhere()`: a JSON column is compared with it as the database does it. */
      readonly json?: true;
      readonly isNull?: never;
    };

/**
 * A read of the base class in plain values, for the query builder of the class to write. Conditions, relations and keys keep their order in the
 * statement. Every field is binding: a reader applies all of them or throws. A lost condition can only be noticed where the base compares a
 * stored key, on MySQL: a scope or an `isNull` left out returns another row on every driver, any other condition on SQLite and Postgres.
 */
export type RowRead =
  | {
      /** The number of rows as `count`, in one row. */
      readonly columns: 'count';
      readonly where?: readonly RowCondition[];
      readonly relations?: never;
      readonly keys?: never;
      readonly limit?: never;
      readonly trashed?: never;
      readonly lock?: never;
      readonly first?: never;
      readonly on?: never;
    }
  | {
      /** The columns of the row: all but the secret ones, those named, or none, to see whether a row is there. */
      readonly columns: 'all' | 'none' | readonly string[];
      readonly where?: readonly RowCondition[];
      /** Relations loaded with the row, as `with()` loads them. */
      readonly relations?: readonly string[] | undefined;
      /**
       * Columns read next to the row under an alias, for a comparison in JavaScript: a secret one too, which never leaves the base class. An
       * alias never equals a selected column.
       */
      readonly keys?: readonly { readonly column: string; readonly alias: string }[];
      readonly limit?: number;
      /** The soft-deleted rows too. */
      readonly trashed?: true;
      /** Locks the row until the transaction ends (SQLite leaves the clause out). */
      readonly lock?: boolean;
      /** Takes the first row with `executeTakeFirst()`, not every row with `execute()`: an overridden `query()` may tell the two apart. */
      readonly first?: true;
      /** The connection the statement runs on, where it is not the reader's own: see {@link SCOPE}. */
      readonly on?: Connection<any>;
    };

/** What a read by key says itself; {@link byKey} adds the rest. */
interface KeyRead {
  readonly columns: 'all' | 'none' | readonly string[];
  readonly relations?: readonly string[] | undefined;
  readonly lock?: boolean;
}

/** Runs one read on the query it was opened for. */
export type RowReader = (read: RowRead) => Promise<Record<string, unknown>[]>;

/** Which rows a write by id may change, all of it from one `query()`. */
export interface Scope {
  readonly read: RowReader;
  /** The conditions of `query()` for the `where` of an update or a delete of the table; `trashed` leaves out the one on soft-deleted rows. */
  condition(
    metadata: SchemaMetadata,
    trashed?: true,
  ): {
    readonly condition: Expression<SqlBool>;
    /** On MySQL: the condition reads the table itself, and locks all of its rows. */
    readonly readsItself: boolean;
    /** Marks the statement secret in the query log. */
    readonly mark?: (query: CompiledQuery) => void;
  };
}

/** An update or a delete that takes one more condition. */
interface Narrowable {
  where(condition: Expression<SqlBool>): Compilable;
}

/** Sends a write by id with the conditions of `query()` in it. SECURITY: it changes one row or none, or throws. */
type Held = (query: Narrowable) => Promise<{ readonly rows: Record<string, unknown>[]; readonly count: bigint }>;

/** The row a write by id may change. */
interface Locked {
  readonly stored: unknown;
  readonly held?: Held;
}

/** Whether a delete or an update of one row changed it: through `held` where the repository has a scope, else as it is. */
async function changed(
  query: Narrowable & { executeTakeFirst(): Promise<{ readonly numDeletedRows?: bigint; readonly numUpdatedRows?: bigint }> },
  held: Held | undefined,
): Promise<boolean> {
  if (held) return (await held(query)).count > 0n;
  const result = await query.executeTakeFirst();

  return (result.numDeletedRows ?? result.numUpdatedRows!) > 0n;
}

// The links between the base class and a repository class of a query builder. Symbols, so that no member of an app's class can take their place, and
// protected, so that `keyof` a repository does not name them.
/** Opens a query of the class. */
export const READ_ROWS: unique symbol = Symbol('marmeon.repository.read-rows');
/** The connection `transaction()` works on. */
export const CONNECTION: unique symbol = Symbol('marmeon.repository.connection');
/** The table's primary key column. */
export const KEY_COLUMN: unique symbol = Symbol('marmeon.repository.key-column');
/** The reader of `query()`, where that leaves out rows which the writes by id have to leave alone too. */
export const SCOPE: unique symbol = Symbol('marmeon.repository.scope');
/** The reader of `query()` as it is when a read is called, before anything is awaited. */
export const OPENED: unique symbol = Symbol('marmeon.repository.opened');
/** Takes the conditions of `query()` as they are now, to hold them too in what runs inside the function it returns. */
export const AT_CALL: unique symbol = Symbol('marmeon.repository.at-call');
/** How many conditions `query()` has beside the one on soft-deleted rows. */
export const CONDITIONS: unique symbol = Symbol('marmeon.repository.conditions');
/** On a copy `transaction()` made: the repository it was made of. */
export const ORIGINAL: unique symbol = Symbol('marmeon.repository.original');
/** Judges a copy of `using()` whose `query()` threw then, and throws while nothing says what it leaves out. */
export const REJUDGE: unique symbol = Symbol('marmeon.repository.rejudge');
/** The kind of a column that may be compared, or a refusal. */
export const COLUMN_KIND: unique symbol = Symbol('marmeon.repository.column-kind');
/** What a value is compared with where the server compares loosely (MySQL). */
export const COMPARED: unique symbol = Symbol('marmeon.repository.compared');

/** The answer of {@link COMPARED}, in plain values. */
export interface Compared {
  /** The name a row comes back under. */
  readonly column: string;
  readonly value: unknown;
  /** A decimal column: the type `value` is cast to. */
  readonly decimal?: DecimalType;
  readonly matches?: (stored: unknown) => boolean;
  readonly none?: true;
  readonly unsupported?: string;
}

/** Where a copy `transaction()` made comes from. */
export interface Link<R> {
  readonly of: R;
  /** Code of the app gets the copy, so its own `query()` holds beside the one of `of`. */
  readonly app: boolean;
}

/**
 * The callbacks of the base's own transactions that run no code of the app on the repository they get. Such a copy is not judged by
 * `using()`: what it reads of `query()` is the original's alone ({@link ORIGINAL}).
 */
const OWN_WORK = new WeakSet<object>();

function ownWork<F extends object>(callback: F): F {
  OWN_WORK.add(callback);

  return callback;
}

/** What `read` gives now, or what it throws now, for later. */
function deferred<V>(read: () => V): () => V {
  try {
    const value = read();

    return () => value;
  } catch (error) {
    return () => {
      throw error;
    };
  }
}

/** The statics of a repository's class. */
export const staticsOf = (repository: object): RepositoryStatics => repository.constructor as unknown as RepositoryStatics;

/**
 * What the repository classes share, whichever query builder they offer: everything that takes and returns plain rows. A class adds
 * `query()`; the reads of this one and the row lookup of `relation()` go through it ({@link READ_ROWS}), so an app that overrides `query()`
 * narrows them too. `update()`, `tryUpdate()`, `delete()`, `forceDelete()` and `restore()` do so in a class that gives a scope
 * ({@link SCOPE}). Not exported from the package: an app extends `Repository`.
 */
export abstract class RepositoryBase<T extends keyof DB & string, DB = Tables> implements RouteBinder<RowOf<DB[T]>> {
  /** Says a route binding scoped by a parent (`scopedBy`) is looked up within it: see `resolveRouteBinding`. */
  static readonly routeBindingScoped = true;
  /** Types only: `Route.bind('post', PostRepository, { with: ['author'] })` takes the table's relations and types them on the row. */
  declare readonly routeBindingWith?: RepositoryBindingWith<DB, T>;
  readonly #db: Connection<DB>;
  /** The app's connections, for `transaction()`. */
  readonly #connections: Connections | undefined;

  constructor(connections: Connections) {
    const statics = staticsOf(this);

    if (typeof statics.table !== 'string') {
      throw new TypeError(`${new.target.name} needs its table as a runtime value: static table = '…' as const;`);
    }

    this.#db = connections.get<DB>(statics.connection);
    // Absent for a repository bound with `using(…)` (its stand-in only hands out the transaction).
    this.#connections = typeof (connections as Partial<Connections>).transaction === 'function' ? connections : undefined;
  }

  /** The table name (from `static table`). */
  get table(): T {
    return staticsOf(this).table as T;
  }

  /**
   * @internal Opens a query for one read: calls the class's `query()` now, once, and runs the read when the function it returns is called. In two
   * steps, because `firstWhere()` and a scoped binding open their query before they have checked every value.
   */
  protected abstract [READ_ROWS](): RowReader;

  /**
   * @internal The connection {@link transaction} and {@link insertMissing} ask whether it is a transaction. `transaction()` runs on it only when it
   * is one, or when the repository is bound with `using()`. A class whose `db` an app can override returns that one.
   */
  protected get [CONNECTION](): Connection<DB> {
    return this.#db;
  }

  /**
   * @internal What a write by id first looks its row up with and locks it, and the conditions it then writes with: from one `query()`,
   * read on the connection of `RowRead.on`. `undefined` sends the write alone: a class whose `query()` narrows nothing but its reads.
   */
  protected [SCOPE](): Scope | undefined {
    return undefined;
  }

  /** @internal {@link AT_CALL}. A class whose `query()` narrows nothing but its reads has nothing to hold. */
  protected [AT_CALL](): <R>(run: () => R) => R {
    return (run) => run();
  }

  /** @internal {@link OPENED}. `undefined` opens `query()` once the key is known. */
  protected [OPENED](): RowReader | undefined {
    return undefined;
  }

  /** @internal {@link CONDITIONS}. A class whose `query()` narrows nothing but its reads has none. */
  protected [CONDITIONS](): number {
    return 0;
  }

  #original: Link<this> | undefined;
  /** The repository this one still has to be judged against: its `query()` threw when `using()` built this one, or that one was not judged yet. */
  #pending: this | undefined;
  /** Set while `transaction()` calls `using()` for a copy that {@link OWN_WORK} gets. */
  #unjudged = false;

  /** @internal */
  protected [ORIGINAL](): Link<this> | undefined {
    return this.#original;
  }

  /** @internal Link by link, oldest first. A failed judgement keeps the mark. */
  protected [REJUDGE](): void {
    // A `transaction()` copy is judged through its original.
    this.#original?.of[REJUDGE]();

    const of = this.#pending;

    if (!of) return;
    of[REJUDGE]();
    of.#refuseFewer(this.constructor.name, this[CONDITIONS]());
    this.#pending = undefined;
  }

  #marked(): boolean {
    const link = this.#original;

    return this.#pending !== undefined || (link !== undefined && link.of.#marked());
  }

  /** The base class works on a table only known at runtime — typed at its public surface instead. */
  get #untyped(): Connection<any> {
    return this.#db as Connection<any>;
  }

  get #name(): string {
    return staticsOf(this).table;
  }

  /**
   * The same repository, working inside `trx` — explicitly. Inside `connections.transaction(…)` a repository joins the
   * transaction by itself; `using(trx)` is for transactions you control yourself (Kysely's
   * `db.startTransaction()`, a second connection at the same time, code outside the transaction's call chain).
   */
  using(trx: Transaction<DB> | Connection<DB>): this {
    // A real instance (a copy via Object.create would lack the private fields and methods of its class),
    // built with connections that hand out `trx`.
    const Class = this.constructor as new (connections: Connections) => this;

    if (Class.length > 1) {
      throw new TypeError(
        `${Class.name}.using() builds the repository with the transaction as its only dependency, but its constructor takes ${Class.length}. ` +
          'Keep repositories to data access (the connection); give other dependencies to the service that uses them.',
      );
    }

    // The `Database` of `@marmeon/database/query` and everything made of it: Kysely's handles have no such method.
    if (typeof (trx as { toOperationNode?: unknown } | null | undefined)?.toOperationNode === 'function')
      throw new TypeError(
        `${Class.name}.using() takes the handle of a transaction, not the Database of @marmeon/database/query: pass the trx of connections.transaction(async (trx) => …).`,
      );
    const bound = new Class({ get: () => trx } as unknown as Connections);

    // Against this one, never against what it is compared with itself: what was assigned to it is not on the new one.
    if (!this.#unjudged) this.#refuseLoss(Class.name, bound);
    if (this.#marked()) bound.#pending = this;

    return bound;
  }

  /**
   * Refuses a copy that would show and write rows which this repository leaves out, as far as the number of conditions tells: what
   * was assigned to this object is not on the new one. See `docs/query-builder.md#in-a-repository`.
   */
  #refuseLoss(name: string, copy: this): void {
    let kept: number;

    try {
      kept = copy[CONDITIONS]();
    } catch {
      // A `query()` that throws reads and writes nothing now. It may not throw later, so the copy is judged again then.
      copy.#pending = this;

      return;
    }

    this.#refuseFewer(name, kept);
  }

  #refuseFewer(name: string, kept: number): void {
    let needed: number;

    try {
      needed = this[CONDITIONS]();
    } catch (cause) {
      throw new TypeError(
        `${name}.using() builds a new repository, and query() of this one throws while that of the new one does not, so nothing says which rows the new one may leave out. Take it from the constructor or the class.`,
        { cause },
      );
    }

    if (kept < needed)
      throw new TypeError(
        `${name}.using() builds a new repository, and its query() no longer leaves out the rows this one does: what was assigned to this one after it was built is not on the new one. Take it from the constructor or the class.`,
      );
  }

  /** The copy `transaction()` binds to its own handle. */
  #copy(trx: Transaction<DB>, unjudged: boolean): this {
    let copy: this;

    this.#unjudged = unjudged;
    try {
      copy = this.using(trx);
    } finally {
      this.#unjudged = false;
    }

    if (copy !== this) copy.#original = { of: this, app: !unjudged };

    return copy;
  }

  /** Whether a call now runs inside a transaction: the repository's own (`using(trx)`), or one of `connections.transaction()` around the call. */
  #inTransaction(): boolean {
    return (
      this[CONNECTION].isTransaction ||
      (this.#connections ? this.#connections.inTransaction(staticsOf(this).connection) : inTransaction())
    );
  }

  /**
   * Runs `callback` in a transaction of the repository's connection — `connections.transaction()`: everything
   * awaited inside joins it, other repositories too. Inside another transaction it becomes a savepoint (also for a
   * repository bound with `using(trx)` — Kysely itself refuses a transaction in a transaction). An `err` returned by the
   * callback rolls back like a thrown error and is returned. See `docs/transactions.md#returning-an-err`.
   *
   * Bound with `using(trx)`, the savepoint is one the connection's driver knows: a commit of `trx` while the callback runs is refused,
   * and so is a nested transaction, a batch or flow of `queue.using(trx)` or another such call started beside it, from outside the
   * callback (`Promise.all` over two of them) — see `docs/transactions.md#savepoints-beside-each-other`. A transaction of no Marmeon driver
   * keeps a plain savepoint.
   * Inside `connections.transaction()`, after-commit and after-rollback work registered inside the callback waits for that savepoint: it is
   * dropped, or run, when it rolls back (an `err` the callback returns counts as a rollback). Inside a `db.transaction()` or `startTransaction()` of
   * your own, the work waits for that one too: its rollback drops after-commit work and defers after-rollback work until the outermost transaction has ended (`docs/transactions.md#after-a-rollback`). Started from code outside the callback of that transaction, the call is refused with a `TransactionError`.
   */
  async transaction<R>(callback: (repository: this) => Promise<R>): Promise<R> {
    const db = this[CONNECTION];

    if (!db.isTransaction) {
      if (this.#connections)
        return this.#connections.transaction(
          () => callback(this),
          staticsOf(this).connection ? { connection: staticsOf(this).connection! } : {},
        );
      try {
        return await db
          .transaction()
          .execute(async (trx) => rollBackOnErr(await shielded(async () => callback(this.#copy(trx, OWN_WORK.has(callback))))));
      } catch (error) {
        const original = unshielded(error);
        const result = errOfRollback(original);

        if (result) return result as R;
        throw original;
      }
    }

    // A savepoint level the driver knows: a commit or a level opened beside it (Promise.all over this and a nested transaction or a batch) is refused
    // instead of tearing it. A transaction of no Marmeon driver keeps a savepoint of the repository's own.
    const work = async (): Promise<R> => rollBackOnErr(await callback(this));
    const raw = async (): Promise<R> => {
      const name = sql.raw(`repository_savepoint_${++savepoints}`);

      await sql`savepoint ${name}`.execute(db);
      try {
        const result = await work();

        await sql`release savepoint ${name}`.execute(db);

        return result;
      } catch (error) {
        await sql`rollback to savepoint ${name}`.execute(db);
        throw error;
      }
    };

    try {
      return await withinTransactionLevel(db as Transaction<DB>, work, raw);
    } catch (error) {
      const result = errOfRollback(error);

      if (result) return result as R;
      throw error;
    }
  }

  /**
   * The row with this primary key, or `undefined`. On a uuid key, a value that is no UUID finds nothing — without a query. A table
   * without a single-column primary key is refused with a `TypeError`: use `query()`.
   */
  async find(id: PrimaryKeyOf<T, DB>): Promise<RowOf<DB[T]> | undefined> {
    const opened = this[OPENED]();
    const key = await this.#lookup(id);

    if (key === undefined) return undefined;

    return (await this.#rowOf('find()', key, { columns: 'all' }, opened)) as RowOf<DB[T]> | undefined;
  }

  /**
   * The row, or a 404 (`RecordNotFoundError`) — with the relations `with` names loaded in the same query, as `with()` loads them.
   * See `docs/queries.md#reading`.
   */
  async findOrFail<const W extends readonly RelationName<DB, T>[] = []>(
    id: PrimaryKeyOf<T, DB>,
    options: { readonly with?: W } = {},
  ): Promise<WithRelations<DB, T, W[number]>> {
    const opened = this[OPENED]();
    const key = await this.#lookup(id);
    const row = key && (await this.#rowOf('findOrFail()', key, { columns: 'all', relations: options.with }, opened));

    if (!row) throw new RecordNotFoundError(this.table, id);

    return row as WithRelations<DB, T, W[number]>;
  }

  /**
   * The first row whose `column` holds `value` (`null` finds a NULL) — `undefined` when there is none. Never a soft-deleted one.
   * See `docs/queries.md#reading`.
   */
  findBy<C extends keyof RowOf<DB[T]> & string>(column: C, value: RowOf<DB[T]>[C]): Promise<RowOf<DB[T]> | undefined> {
    return this.#firstWhere('findBy', { [column]: value });
  }

  /** The first row that holds every value of `values` (`null` finds a NULL) — `undefined` when there is none. See `docs/queries.md#reading`. */
  firstWhere<V extends Partial<RowOf<DB[T]>>>(values: Exact<V, RowOf<DB[T]>>): Promise<RowOf<DB[T]> | undefined> {
    return this.#firstWhere('firstWhere', values as Record<string, unknown>);
  }

  /** One column of every row, without the soft-deleted ones. A secret column is refused. See `docs/queries.md#reading`. */
  async pluck<C extends keyof RowOf<DB[T]> & string>(column: C): Promise<RowOf<DB[T]>[C][]> {
    const rows = await this[READ_ROWS]()({ columns: [column] });

    return rows.map((row) => row[column]) as RowOf<DB[T]>[C][];
  }

  /**
   * @internal What `exists()` and `unique()` of @marmeon/validation compare the column `name` (`id` or `users.id`) with, for `value`. `undefined` off MySQL: compare
   * `value` as it is. On MySQL, which compares a number with text as numbers (`'5abc' = 5`): the value in the form of the column and a
   * check of what a row stores; `none` when no stored value can be `value`; `unsupported` (the column's type) when the column's type
   * cannot be compared exactly. `column` is the name a row comes back under; `value` is what to ask the server for in every case.
   */
  async exactComparison(
    name: string,
    value: unknown,
  ): Promise<
    | {
        readonly column: string;
        readonly value: unknown;
        readonly matches?: (stored: unknown) => boolean;
        readonly none?: true;
        readonly unsupported?: string;
      }
    | undefined
  > {
    const compared = await this[COMPARED](name, value);

    if (!compared?.decimal) return compared;
    const { decimal, ...rest } = compared;

    return { ...rest, value: castDecimal(rest.value, decimal) };
  }

  /** @internal The kind of a column of the table; a secret one, or one it does not have, is a `TypeError` that names `method`. */
  protected async [COLUMN_KIND](method: string, column: string): Promise<ColumnKind | undefined> {
    await this.#checkColumns(method, 'compares', [column]);

    return this.#kind(column);
  }

  /** @internal {@link exactComparison} in plain values, for the query builder of the class to write. */
  protected async [COMPARED](name: string, value: unknown): Promise<Compared | undefined> {
    if (metadataOf(this.#db)?.driver !== 'mysql') return undefined;
    // `users.id` names the column of this table: the kind and the key a row comes back under are those of `id`.
    const dot = name.indexOf('.');
    const column = dot < 0 ? name : name.slice(dot + 1);

    if (dot >= 0 && name.slice(0, dot) !== this.#name) {
      throw new TypeError(
        `${name} names a column of another table than ${this.#name}, which a MySQL comparison of ${this.#name} cannot judge exactly — name a column of ${this.#name}.`,
      );
    }

    const kind = await this.#kind(column);
    const type = metadataOf(this.#db)?.types.get(this.#name)?.get(column) ?? '';
    const keyClass = keyClassOf(kind, type);

    if (keyClass === undefined) return { column, value, unsupported: type };
    // A number on a text column is its canonical string, as `String()` writes it.
    const given = keyClass === 'text' && typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
    const key = mysqlKey(keyClass, given);

    if (key === undefined) return { column, value, none: true };

    return {
      column,
      value: key,
      ...(keyClass === 'decimal' ? { decimal: this.#decimalType(column) } : {}),
      matches: (stored) => sameMysqlKey(keyClass, key, stored),
    };
  }

  async exists(id: PrimaryKeyOf<T, DB>): Promise<boolean> {
    const opened = this[OPENED]();
    const key = await this.#lookup(id);

    if (key === undefined) return false;

    return (await this.#rowOf('exists()', key, { columns: 'none' }, opened)) !== undefined;
  }

  async count(): Promise<number> {
    const [row] = await this[READ_ROWS]()({ columns: 'count' });

    return Number(row!.count);
  }

  /**
   * Inserts a row and returns it as stored — defaults and generated id included. On MySQL the row is read back by its primary key,
   * see `docs/queries.md#writing-on-mysql`.
   */
  async insert<V extends NewRowOf<DB[T]>>(values: Exact<V, NewRowOf<DB[T]>>): Promise<RowOf<DB[T]>> {
    const stamped = (await stampTimestamps(this.#untyped, this.#name, [values as Record<string, unknown>]))[0]!;

    if (metadataOf(this.#db)?.driver === 'mysql') {
      // Every refusal comes before the transaction: nothing is sent for a table whose row cannot be read back.
      const key = readBackKey(await this.#schema('insert()'), this.#name, 'insert');
      const row = keyedRow(key, stamped, 'insert');

      const write = (repository: this) => insertAndRead(repository.#untyped, key, row, 'all', 'insert');

      return (await this.transaction(ownWork(write))) as RowOf<DB[T]>;
    }

    return (await this.#untyped.insertInto(this.#name).values(stamped).returningAll().executeTakeFirstOrThrow()) as RowOf<DB[T]>;
  }

  /**
   * Inserts a row unless a unique index already holds its values — then an `err` of kind `duplicate` (an e-mail that is taken,
   * say) whose `columns` name the index that was hit (empty when the columns are not known), so a table with several unique indexes
   * tells "code taken" from "address taken". Race-free, unlike checking first. Runs in a savepoint: on Postgres a failed statement aborts the whole surrounding
   * transaction. Returned from a transaction's callback, the `err` rolls that transaction back. See `docs/queries.md#writing`.
   */
  async tryInsert<V extends NewRowOf<DB[T]>>(values: Exact<V, NewRowOf<DB[T]>>): Promise<Result<RowOf<DB[T]>, DuplicateError>> {
    const write = (repository: this) => repository.insert(values);

    try {
      // An overridden `insert()` may read `query()` of the repository it runs on, as with `tryUpdate()`.
      return ok(await this.transaction(this.insert === RepositoryBase.prototype.insert ? ownWork(write) : write));
    } catch (error) {
      if (isUniqueViolation(error)) return err({ kind: 'duplicate', columns: await this.#duplicateColumns(error) });
      throw error;
    }
  }

  /**
   * Inserts many rows in chunks the driver accepts (a statement takes at most 65 535 parameters on Postgres and MySQL, 32 766 on SQLite), in
   * one transaction — a savepoint inside an open one: all rows or none. Resolves with the number of rows inserted, `0` for none without
   * a statement. With `returning`, the rows come back instead, holding only the columns you name (never a secret one: a `TypeError`),
   * in no promised order — match them by a column you wrote, such as a unique one. Every row must have the same columns, and at least one,
   * else a `TypeError`. Throws on a unique violation like {@link insert}, with every chunk rolled back; {@link tryInsertMany} returns
   * it instead. On MySQL, with `returning`, row by row (`docs/queries.md#writing-on-mysql`). See `docs/queries.md#writing`.
   */
  insertMany<V extends NewRowOf<DB[T]>>(rows: readonly Exact<V, NewRowOf<DB[T]>>[]): Promise<number>;
  insertMany<V extends NewRowOf<DB[T]>, const C extends readonly [ReturnableColumn<DB[T]>, ...ReturnableColumn<DB[T]>[]]>(
    rows: readonly Exact<V, NewRowOf<DB[T]>>[],
    options: { readonly returning: C },
  ): Promise<Pick<RowOf<DB[T]>, C[number]>[]>;
  async insertMany(
    rows: readonly Record<string, unknown>[],
    options?: { readonly returning?: readonly string[] },
  ): Promise<number | Record<string, unknown>[]> {
    const written = await this.#insertChunks('insertMany', rows, { returning: options?.returning });

    return options?.returning ? written.rows : written.count;
  }

  /**
   * {@link insertMany}, except that a unique index which already holds a value of any chunk is an `err` of kind `duplicate`, with
   * `columns` like {@link tryInsert} — every chunk rolled back, a transaction around it still usable. With `returning`, `ok` holds the rows
   * as {@link insertMany} returns them. See `docs/queries.md#writing`.
   */
  tryInsertMany<V extends NewRowOf<DB[T]>>(rows: readonly Exact<V, NewRowOf<DB[T]>>[]): Promise<Result<number, DuplicateError>>;
  tryInsertMany<V extends NewRowOf<DB[T]>, const C extends readonly [ReturnableColumn<DB[T]>, ...ReturnableColumn<DB[T]>[]]>(
    rows: readonly Exact<V, NewRowOf<DB[T]>>[],
    options: { readonly returning: C },
  ): Promise<Result<Pick<RowOf<DB[T]>, C[number]>[], DuplicateError>>;
  async tryInsertMany(
    rows: readonly Record<string, unknown>[],
    options?: { readonly returning?: readonly string[] },
  ): Promise<Result<number | Record<string, unknown>[], DuplicateError>> {
    try {
      const written = await this.#insertChunks('tryInsertMany', rows, { returning: options?.returning });

      return ok(options?.returning ? written.rows : written.count);
    } catch (error) {
      if (isUniqueViolation(error)) return err({ kind: 'duplicate', columns: await this.#duplicateColumns(error) });
      throw error;
    }
  }

  /**
   * Inserts the rows whose `on` values the table does not hold yet and leaves the others alone. `on` names the columns of exactly
   * one unique index, none of them secret, and every row needs a value in each (never null: a NULL never conflicts), else a
   * `TypeError`. A unique violation on any other index throws, with every chunk rolled back. A soft-deleted row counts as present.
   * Resolves with the number of rows inserted; with `returning`, those rows, as {@link insertMany} returns them. Lock order and
   * concurrency: `docs/queries.md#writing`. On MySQL, row by row: a row is skipped when a row with its exact `on` values is there;
   * an auto-increment `on` column (on `managed: false`, any primary key column) needs a positive whole number (a `TypeError`), see `docs/queries.md#writing-on-mysql`. Outside a transaction of yours, a call that InnoDB ends as a deadlock victim runs again, at most three times in all, and then throws the deadlock error.
   */
  insertMissing<V extends NewRowOf<DB[T]>>(
    rows: readonly Exact<V, NewRowOf<DB[T]>>[],
    options: { readonly on: readonly [ReturnableColumn<DB[T]>, ...ReturnableColumn<DB[T]>[]] },
  ): Promise<number>;
  insertMissing<V extends NewRowOf<DB[T]>, const C extends readonly [ReturnableColumn<DB[T]>, ...ReturnableColumn<DB[T]>[]]>(
    rows: readonly Exact<V, NewRowOf<DB[T]>>[],
    options: { readonly on: readonly [ReturnableColumn<DB[T]>, ...ReturnableColumn<DB[T]>[]]; readonly returning: C },
  ): Promise<Pick<RowOf<DB[T]>, C[number]>[]>;
  async insertMissing(
    rows: readonly Record<string, unknown>[],
    options: { readonly on: readonly string[]; readonly returning?: readonly string[] },
  ): Promise<number | Record<string, unknown>[]> {
    const on = options?.on;

    if (!Array.isArray(on) || on.length === 0) {
      throw new TypeError(
        `insertMissing() needs { on: [...] }, the columns of the unique index that decides which rows are there — it was given none.`,
      );
    }

    const written = await this.#insertChunks('insertMissing', rows, { on, returning: options.returning });

    return options.returning ? written.rows : written.count;
  }

  async #insertChunks(
    method: string,
    rows: readonly Record<string, unknown>[],
    options: { readonly on?: readonly string[]; readonly returning?: readonly string[] } = {},
  ): Promise<{ count: number; rows: Record<string, unknown>[] }> {
    const { on, returning } = options;

    if (on !== undefined) await this.#checkColumns(method, 'matches', on);
    if (returning !== undefined) await this.#checkReturning(method, returning);
    if (rows.length === 0) return { count: 0, rows: [] };
    const columnsOf = (row: object) =>
      Object.entries(row)
        .filter(([, value]) => value !== undefined)
        .map(([column]) => column)
        .sort();
    const columns = columnsOf(rows[0]!);

    if (columns.length === 0) throw new TypeError(`${method}() needs at least one column to write — the first row has none.`);
    rows.forEach((row, index) => {
      const own = columnsOf(row);

      if (own.length !== columns.length || own.some((column, at) => column !== columns[at])) {
        throw new TypeError(
          `${method}() writes the columns of the first row (${columns.join(', ')}) in every row — row ${index} has ${own.join(', ') || 'none'}.`,
        );
      }
    });
    const mysql = metadataOf(this.#db)?.driver === 'mysql';
    const limit = parameterLimit(metadataOf(this.#db)?.driver);

    if (on) {
      rows.forEach((row, index) => {
        const missing = on.find((column) => row[column] === null || row[column] === undefined);

        if (missing !== undefined)
          throw new TypeError(
            `${method}() matches on ${missing}, but row ${index} has no value for it (${row[missing] === null ? 'null' : 'undefined'}) — a NULL never conflicts, so the row would be written again on every run.`,
          );
      });
    }

    // MySQL: what row-by-row writing refuses (no index over `on`, an `on` id MySQL would replace, a table without a key to read back by) comes here, before a statement is sent.
    let names: ReadonlySet<string> = new Set();
    let key: ReadBackKey | undefined;

    if (mysql) {
      const metadata = await this.#schema(`${method}()`);

      if (on) {
        names = uniqueIndexNames(metadata, this.#name, on);
        if (names.size === 0) {
          if (metadata.managed) throw this.#noUniqueIndex(method, on);
          refuseUnmanagedOn(this.#name, method);
        }

        checkOnIdentity(metadata, this.#name, on, rows, method);
      }

      if (returning) key = readBackKey(metadata, this.#name, method);
    }

    // Stamped once: the rows of one call share their time, whatever chunk they are written in.
    const stamped = await stampTimestamps(this.#untyped, this.#name, rows);

    // In the order of the `on` values, so two calls with the same keys lock them in the same order and cannot deadlock on Postgres (on MySQL they can, see the retry below).
    if (on)
      stamped.sort((a, b) =>
        compareKeys(
          on.map((column) => a[column]),
          on.map((column) => b[column]),
        ),
      );
    const size = Math.floor(limit / columnsOf(stamped[0]!).length);
    const keyed = key ? stamped.map((row) => keyedRow(key, row, method)) : stamped;

    try {
      if (mysql && (on || returning)) {
        const rowByRow = (): Promise<{ count: number; rows: Record<string, unknown>[] }> =>
          this.transaction(
            ownWork(async (repository: this) => {
              const db = repository.#untyped;
              let count = 0;
              const written: Record<string, unknown>[] = [];

              for (const row of keyed) {
                if (!on) {
                  written.push(await insertAndRead(db, key!, row, returning!, method));
                  continue;
                }

                // A row is skipped only for a duplicate on a unique index over exactly `on`, or when a row with its exact `on` values is there
                // (`skipsDuplicate`). `INSERT IGNORE` and `ON DUPLICATE KEY UPDATE` would skip a duplicate of any index, a fault the caller has to see.
                let values: Record<string, unknown> | undefined;

                try {
                  if (key) values = await insertKeyed(db, key, row, method);
                  else await db.insertInto(repository.#name).values(row).execute();
                } catch (error) {
                  if (await skipsDuplicate(db, error, repository.#name, names, on, row)) continue;
                  throw error;
                }

                count++;
                if (key && values) written.push(await readByKey(db, key, values, returning!, method));
              }

              return { count: returning ? written.length : count, rows: written };
            }),
          );

        // InnoDB's duplicate check locks index records, so two writers of the same keys can deadlock whatever the order. The victim's whole transaction is gone and
        // nothing of it applied: outside a transaction of the caller a run again is safe (rows another writer committed meanwhile are skipped as present). Inside
        // one, the transaction of the caller is gone, so the error reaches the caller.
        return await (on && !this.#inTransaction() ? retryDeadlock(rowByRow) : rowByRow());
      }

      return await this.transaction(
        ownWork(async (repository: this) => {
          let count = 0;
          const written: Record<string, unknown>[] = [];

          for (let at = 0; at < stamped.length; at += size) {
            let insert = repository.#untyped.insertInto(repository.#name).values(stamped.slice(at, at + size));

            if (on) insert = insert.onConflict((conflict) => conflict.columns(on as string[]).doNothing());
            if (returning) {
              written.push(...((await insert.returning(returning as string[]).execute()) as Record<string, unknown>[]));
            } else {
              count += Number((await insert.executeTakeFirst()).numInsertedOrUpdatedRows ?? 0);
            }
          }

          return returning ? { count: written.length, rows: written } : { count: on ? count : rows.length, rows: written };
        }),
      );
    } catch (error) {
      if (on && noMatchingIndex(error)) {
        throw this.#noUniqueIndex(method, on, error);
      }

      throw error;
    }
  }

  #noUniqueIndex(method: string, on: readonly string[], cause?: unknown): TypeError {
    return new TypeError(
      `${method}() found no unique index on ${this.#name} (${on.join(', ')}) — add table.unique([${on.map((column) => `'${column}'`).join(', ')}]) in a migration, or name the columns of an index that exists.`,
      cause === undefined ? undefined : { cause },
    );
  }

  async #checkReturning(method: string, returning: readonly string[]): Promise<void> {
    if (!Array.isArray(returning) || returning.length === 0) {
      throw new TypeError(`${method}() needs at least one column in returning — it was given none.`);
    }

    await this.#checkColumns(method, 'returns', returning);
  }

  /** The columns a write names are columns of the table and none is secret — checked before a statement runs, for a cast or a list a request made. */
  async #checkColumns(method: string, verb: string, columns: readonly string[]): Promise<void> {
    const metadata = await this.#schema(`${method}()`);

    for (const column of columns) {
      const secret = metadata.secrets.get(this.#name)?.has(column) === true;

      if (secret || metadata.kinds.get(this.#name)?.has(column) !== true) {
        const message = `${method}() ${verb} columns of ${this.#name} that are not secret — ${column} is ${secret ? 'a secret column' : 'not a column of it'}.`;

        throw new TypeError(secret ? withCode('D9', message) : message);
      }
    }
  }

  /**
   * Updates a row unless a unique index already holds the new values — then an `err` of kind `duplicate`; of kind `missing` when
   * there is no such row (or it is soft-deleted). In a savepoint, like `tryInsert`, and with the same `columns`. See `docs/queries.md#writing`.
   */
  async tryUpdate<V extends RowUpdateOf<DB[T]>>(
    id: PrimaryKeyOf<T, DB>,
    values: Exact<V, RowUpdateOf<DB[T]>>,
  ): Promise<Result<RowOf<DB[T]>, DuplicateError | { kind: 'missing' }>> {
    // An overridden `update()` may read `query()` of the repository it runs on: its copy is judged as any other.
    const own = this.update === RepositoryBase.prototype.update;
    // Read at the call, as in {@link update}: the transaction opens first.
    const scope = own ? this[SCOPE]() : undefined;
    const atCall = own ? undefined : this[AT_CALL]();
    const write = own
      ? ownWork((repository: this) => repository.#update(id, values, scope))
      : (repository: this) => atCall!(() => repository.update(id, values));

    try {
      const row = await this.transaction(write);

      return row ? ok(row) : err({ kind: 'missing' });
    } catch (error) {
      if (isUniqueViolation(error)) return err({ kind: 'duplicate', columns: await this.#duplicateColumns(error) });
      throw error;
    }
  }

  /**
   * Writes through a relation of the row `id`: `sync()`, `attach()` and `detach()` the links of a belongsToMany, `create()` and
   * `createMany()` rows of a hasMany or a hasOne with the foreign key set — each in a transaction. A missing or soft-deleted row
   * is a 404 (`RecordNotFoundError`); a link to a missing or soft-deleted related row is refused. See
   * `docs/queries.md#writing-through-relations`.
   */
  relation<N extends WritableRelationName<DB, T>>(id: PrimaryKeyOf<T, DB>, name: N): RelationWriter<DB, T, N> {
    // At the call, as for a write by id. This method is not `async`: what `query()` throws fails the write, not this call.
    const scoped = deferred(() => this[SCOPE]());

    return relationWriter({
      table: this.#name,
      name,
      missing: () => new RecordNotFoundError(this.table, id),
      run: (work) =>
        this.transaction(
          ownWork(async (repository: this) => {
            const scope = scoped();
            const metadata = await repository.#schema(`relation('${name}')`);
            // The row's key, locked (SQLite leaves the clause out): a concurrent soft delete of it waits until the links are written.
            const key = async (column: string) => {
              const idKey = await repository.#lookup(id);

              if (idKey === undefined) return undefined;
              // A MySQL condition on the table itself locks all of its rows below, and no row is locked before that: see #scopedKey.
              const lock = !(idKey.matches && scope?.condition(metadata).readsItself);
              // With the conditions of the call, and on the connection of the transaction.
              const reader: RowReader | undefined =
                scope && ((read) => scope.read({ ...read, on: repository.#untyped } as RowRead));
              const row = await repository.#rowOf(`relation('${name}')`, idKey, { columns: [column], lock }, reader);

              if (!row || (scope && !(await repository.#stillHas(`relation('${name}')`, idKey, scope)))) return undefined;

              return { value: row[column] };
            };

            return work(repository.#untyped, key, metadata);
          }),
        ),
    }) as unknown as RelationWriter<DB, T, N>;
  }

  /**
   * Updates a row and returns it — `undefined` when there is none (or it is soft-deleted). Sets `updated_at` when the
   * table's migration called `timestamps()`, unless `values` set it. On MySQL the row is read back by its primary key, see
   * `docs/queries.md#writing-on-mysql`.
   */
  async update<V extends RowUpdateOf<DB[T]>>(
    id: PrimaryKeyOf<T, DB>,
    values: Exact<V, RowUpdateOf<DB[T]>>,
  ): Promise<RowOf<DB[T]> | undefined> {
    // Before the first `await`, here and in the other writes by id: what the app changes after the call decides nothing.
    return this.#update(id, values, this[SCOPE]());
  }

  async #update(id: PrimaryKeyOf<T, DB>, values: object, scope: Scope | undefined): Promise<RowOf<DB[T]> | undefined> {
    const key = await this.#lookup(id);

    if (key === undefined) return undefined;
    const set = { ...(values as Record<string, unknown>), [TOUCH_COLUMN]: new Date(nowOf(this.#db)) };

    if (metadataOf(this.#db)?.driver === 'mysql') {
      const readBack = readBackKey(await this.#schema('update()'), this.#name, 'update');

      checkNames(readBack, Object.keys(values), 'update');
      const changesKey = readBack.columns.includes(key.column) && (values as Record<string, unknown>)[key.column] !== undefined;

      if (changesKey) checkPlainKeyValue(readBack, key.column, (values as Record<string, unknown>)[key.column], 'update');

      const change = async (repository: this) => {
        // The row is read and locked by its key and changed by the key it stores; two rows for one key throw, and the transaction rolls back.
        const locked: Locked | undefined = scope
          ? await repository.#scopedKey('update()', key, scope)
          : await repository.#lockedKey('update()', key, (select) => select.where(softDeleteFilter(this.#name)));

        if (locked === undefined) return undefined;
        const query = repository.#untyped
          .updateTable(this.#name)
          .set(set)
          .where(key.column, '=', bound(key, locked.stored))
          .where(softDeleteFilter(this.#name));

        // FOUND_ROWS: an update that changes nothing still counts the row it matched.
        if (!(await changed(query, locked.held))) return undefined;
        const value = changesKey ? (values as Record<string, unknown>)[key.column] : locked.stored;

        return readByKey(repository.#untyped, readBack, { [key.column]: bound(key, value) }, 'all', 'update');
      };

      return (await this.transaction(ownWork(change))) as RowOf<DB[T]> | undefined;
    }

    const write = async (db: Connection<any>, held?: Held) => {
      const query = db
        .updateTable(this.#name)
        .set(set)
        .where(key.column, '=', key.value)
        .where(softDeleteFilter(this.#name))
        .returningAll();

      return (held ? (await held(query)).rows[0] : await query.executeTakeFirst()) as RowOf<DB[T]> | undefined;
    };

    return scope ? this.#scopedWrite('update()', key, scope, undefined, write) : write(this.#untyped);
  }

  /** Deletes a row — sets `deleted_at` instead when the table's migration called `softDeletes()`. Returns whether there was one. */
  async delete(id: PrimaryKeyOf<T, DB>): Promise<boolean> {
    const scope = this[SCOPE]();
    const key = await this.#lookup(id);

    if (key === undefined) return false;

    if (key.matches !== undefined) {
      return this.#lockedWrite(
        'delete()',
        key,
        scope ? { scope } : (select) => select.where(softDeleteFilter(this.#name)),
        (db, stored, held) =>
          changed(db.deleteFrom(this.#name).where(key.column, '=', bound(key, stored)).where(softDelete(this.#name)), held),
      );
    }

    const write = (db: Connection<any>, held?: Held) =>
      changed(db.deleteFrom(this.#name).where(key.column, '=', key.value).where(softDelete(this.#name)), held);

    return scope ? ((await this.#scopedWrite('delete()', key, scope, undefined, write)) ?? false) : write(this.#untyped);
  }

  /** Deletes a row for real, soft deletes or not. */
  async forceDelete(id: PrimaryKeyOf<T, DB>): Promise<boolean> {
    const scope = this[SCOPE]();
    const key = await this.#lookup(id);

    if (key === undefined) return false;

    if (key.matches !== undefined) {
      return this.#lockedWrite('forceDelete()', key, scope ? { scope, trashed: true } : (select) => select, (db, stored, held) =>
        changed(db.deleteFrom(this.#name).where(key.column, '=', bound(key, stored)), held),
      );
    }

    const write = (db: Connection<any>, held?: Held) =>
      changed(db.deleteFrom(this.#name).where(key.column, '=', key.value), held);

    return scope ? ((await this.#scopedWrite('forceDelete()', key, scope, true, write)) ?? false) : write(this.#untyped);
  }

  /** Brings a soft-deleted row back. Returns whether there was one: `false` for a row that is not deleted, or missing. */
  async restore(id: PrimaryKeyOf<T, DB>): Promise<boolean> {
    const scope = this[SCOPE]();
    const key = await this.#lookup(id);

    if (key === undefined) return false;

    if (key.matches !== undefined) {
      return this.#lockedWrite(
        'restore()',
        key,
        scope ? { scope, trashed: true } : (select) => select.where('deleted_at', 'is not', null),
        (db, stored, held) =>
          changed(
            db
              .updateTable(this.#name)
              .set({ deleted_at: null })
              .where(key.column, '=', bound(key, stored))
              .where('deleted_at', 'is not', null),
            held,
          ),
      );
    }

    const write = (db: Connection<any>, held?: Held) =>
      changed(
        db
          .updateTable(this.#name)
          .set({ deleted_at: null })
          .where(key.column, '=', key.value)
          .where('deleted_at', 'is not', null),
        held,
      );

    return scope ? ((await this.#scopedWrite('restore()', key, scope, true, write)) ?? false) : write(this.#untyped);
  }

  /**
   * `Route.bind('user', UserRepository)`: the row whose route key (the primary key unless `static routeKey` names another column) is `value` — within the parent
   * for scoped bindings (`scope.column` = the column of the parent that the foreign key references, its primary key as a rule), so
   * another parent's row is a 404 — with the relations the binding names (`{ with }`) loaded in the same query. A value that cannot
   * be a key (not digits on an integer, not a UUID on a uuid, over 255 characters on text) is a 404 without a query. A scope column
   * without a foreign key, or a route key of a kind that needs a `routeKeyPattern` (timestamp, boolean, json, decimal), is a `TypeError`.
   */
  async resolveRouteBinding(value: string, binding: RouteBindingContext): Promise<RowOf<DB[T]> | undefined> {
    const opened = this[OPENED]();
    const key = staticsOf(this).routeKey ?? (await this[KEY_COLUMN]());
    const kind = await this.#kind(key);
    // The pattern follows the column, so a value that cannot be a key never reaches the database: Postgres would throw `22P02`
    // on text compared with a bigint or a uuid, and a string of any length would go into the index.
    const custom = staticsOf(this).routeKeyPattern;

    if (!custom && kind !== undefined && kind !== 'integer' && kind !== 'uuid' && kind !== 'other') {
      throw new TypeError(
        `${this.#name}.${key} is a column that cannot be matched against text unchecked — set a static routeKeyPattern on ${this.constructor.name}.`,
      );
    }

    const pattern = custom ?? (kind === 'integer' ? /^\d{1,15}$/ : kind === 'uuid' ? UUID : /^[\s\S]{1,255}$/);

    if (!pattern.test(value)) return undefined;
    // An integer is compared as a number (Postgres refuses bigint = text); a uuid as the lower-case text SQLite stores.
    const mysql = metadataOf(this.#db)?.driver === 'mysql';
    const keyClass = mysql ? await this.#keyClass(key) : undefined;
    let compared: unknown = kind === 'integer' ? Number(value) : kind === 'uuid' ? value.toLowerCase() : value;

    if (typeof compared === 'number' && !Number.isSafeInteger(compared)) return undefined;
    // MySQL: the value in the form of the column, and the row's stored key is compared with it below.
    if (keyClass !== undefined) compared = mysqlKey(keyClass, compared);
    if (compared === undefined) return undefined;
    const rows = opened ?? this[READ_ROWS]();
    const where = [this.#equals(key, compared, keyClass)];

    if (binding.scope) {
      // The parent's column the foreign key references — its primary key as a rule, a slug for a table keyed by one.
      const column = binding.scope.column;
      const relation = [...((await this.#schema('A scoped binding')).relations.get(this.#name)?.values() ?? [])].find(
        (r) => r.kind === 'belongsTo' && r.foreignKey === column,
      );

      if (!relation)
        throw new TypeError(
          `${this.#name}.${column} is not a foreign key (or its relation could not be derived — see marmeon db:types), so a binding scoped by it has no parent column to compare with — scope by a column that references the parent's table.`,
        );
      const parent = (binding.scope.parent as Record<string, unknown> | undefined)?.[relation.targetKey];

      if (parent === undefined) return undefined;
      // A decimal parent key comes back as text: the cast makes the comparison independent of how the server types a parameter.
      const scopeClass = mysql
        ? keyClassOf(await this.#kind(column), metadataOf(this.#db)?.types.get(this.#name)?.get(column) ?? '')
        : undefined;

      where.push(this.#equals(column, parent, scopeClass));
    }

    const read: RowRead = { columns: 'all', relations: binding.with, where };

    if (keyClass === undefined) return (await rows({ ...read, first: true }))[0] as RowOf<DB[T]> | undefined;
    for (const record of await rows({ ...read, keys: [{ column: key, alias: KEY_ALIAS }], limit: 2 })) {
      const { [KEY_ALIAS]: stored, ...row } = record;

      if (sameMysqlKey(keyClass, compared, stored)) return row as RowOf<DB[T]>;
    }

    return undefined;
  }

  /**
   * The row whose route key (`static routeKey`, default the primary key) is `value`, as a route binding finds it, for lookups outside of
   * routes — `undefined` when there is none, or when `value` cannot be a key. There is no request context: a repository whose
   * `resolveRouteBinding` reads `binding.ctx` throws a `TypeError`. See `docs/queries.md#reading`.
   */
  findByRouteKey(value: string): Promise<RowOf<DB[T]> | undefined> {
    const name = this.constructor.name;
    const ctx = new Proxy(
      {},
      {
        get() {
          throw new TypeError(
            `${name}.findByRouteKey() has no request — ${name}.resolveRouteBinding reads binding.ctx; look the row up with find…, or bind it on a route`,
          );
        },
      },
    ) as RouteBindingContext['ctx'];

    return this.resolveRouteBinding(value, { ctx });
  }

  /**
   * The kind of `column`, once the schema is known: a query on this connection loads it (once per process, or after a schema
   * change). `undefined` on a connection without Marmeon's plugins, where nothing is known.
   */
  async #kind(column: string): Promise<ColumnKind | undefined> {
    const metadata = metadataOf(this.#db);

    if (!metadata) return undefined;
    if (!metadata.fresh) await sql`select 1`.execute(this.#db);

    return metadata.kinds.get(this.#name)?.get(column);
  }

  /**
   * The table's columns a unique violation hit. An index the migrations describe is looked up by its name (Postgres's constraint,
   * SQLite's `index '…'`): exact, also when the driver gives no detail. Any other index is read from what the driver reports: the
   * name where that is all there is (the longest known columns first, so `tenant_id` wins over `id`), otherwise the words of its
   * message that are columns of the table. On MySQL, which names only the index, the columns come from the exact index name or are `[]`.
   * `[]` on a connection without Marmeon's plugins, where no column is known.
   */
  async #duplicateColumns(error: unknown): Promise<readonly string[]> {
    const metadata = metadataOf(this.#db);

    if (!metadata) return [];
    if (!metadata.fresh) await sql`select 1`.execute(this.#db);
    if (metadata.driver === 'mysql') {
      const key = mysqlDuplicateKey(error);

      return key?.table === this.#name ? [...(uniqueIndexColumns(metadata, key.table, key.index) ?? [])] : [];
    }

    const named = (error as { constraint?: unknown }).constraint;
    const name =
      typeof named === 'string' ? named : /UNIQUE constraint failed: index '(.+)'/.exec(String((error as Error).message))?.[1];
    const indexed =
      name === undefined
        ? undefined
        : metadata.projection?.tables.get(this.#name)?.indexes.find((index) => index.unique && index.name === name);

    // A copy: the projection's array is shared by every request, and the caller gets to change what it receives.
    if (indexed) return [...indexed.columns];
    const kinds = metadata.kinds.get(this.#name);
    const detailed = typeof (error as { detail?: unknown }).detail === 'string';

    if (name !== undefined && !detailed) return columnsInName(name, this.#name, [...(kinds?.keys() ?? [])]);

    return [...new Set(uniqueViolationColumns(error))].filter((word) => kinds?.has(word));
  }

  /**
   * @internal The table's primary key column, from the schema metadata. Never a guess: a table without a primary key or with a composite one
   * cannot be looked up by one value, and a reader that guessed `id` would find another row or none.
   */
  protected async [KEY_COLUMN](): Promise<string> {
    const metadata = await this.#schema('A lookup by primary key');

    if (!metadata.columns.has(this.#name)) {
      throw new TypeError(
        `${this.#name} is not a table the migrations created with schema.create(), so its primary key is unknown — create it with schema.create() or use query() (docs/migrations.md#raw-sql).`,
      );
    }

    const key = metadata.primaryKeys.get(this.#name);

    if (key?.length !== 1) throw new TypeError(`${this.#name} has no single-column primary key — use query().`);

    return key[0]!;
  }

  /**
   * The key column and the value to compare it with for `value` — `undefined` when no row can have it, see {@link #key}. On MySQL, which
   * compares a number with text numerically, `matches` tells whether the key a row stores is the requested one; it is `undefined` elsewhere.
   */
  async #lookup(value: unknown): Promise<Key | undefined> {
    const column = await this[KEY_COLUMN]();

    if (metadataOf(this.#db)?.driver === 'mysql') {
      const kind = await this.#keyClass(column);
      const key = mysqlKey(kind, value);

      if (key === undefined) return undefined;

      return {
        column,
        value: key,
        matches: (stored) => sameMysqlKey(kind, key, stored),
        ...(kind === 'decimal' ? { decimal: this.#decimalType(column) } : {}),
      };
    }

    const key = await this.#key(column, value);

    return key === undefined ? undefined : { column, value: key };
  }

  /** The {@link decimalType} of `column`, from the type the catalog gives it. */
  #decimalType(column: string): DecimalType {
    return decimalType(metadataOf(this.#db)?.types.get(this.#name)?.get(column) ?? '', `${this.#name}.${column}`);
  }

  /** The condition that `column` holds `value`, compared on MySQL as its class asks for. */
  #equals(column: string, value: unknown, keyClass: KeyClass | undefined): Extract<RowCondition, { readonly equals: unknown }> {
    return { column, equals: value, ...(keyClass === 'decimal' ? { decimal: this.#decimalType(column) } : {}) };
  }

  /** How MySQL compares `column`, once the schema is known. A type whose values cannot be compared exactly with one from JavaScript is refused. */
  async #keyClass(column: string): Promise<KeyClass> {
    const kind = await this.#kind(column);
    const type = metadataOf(this.#db)?.types.get(this.#name)?.get(column) ?? '';
    const found = keyClassOf(kind, type);

    if (found === undefined) {
      throw new TypeError(
        `${this.#name}.${column} is a ${type} column, and a key of that type cannot be compared exactly with a value from JavaScript on MySQL — read the row with query().`,
      );
    }

    return found;
  }

  /** What `read` gives of the row whose key is `key`, through the class's `query()`; on MySQL {@link #exactRow} of it. */
  async #rowOf(method: string, key: Key, read: KeyRead, opened?: RowReader): Promise<Record<string, unknown> | undefined> {
    const rows = await (opened ?? this[READ_ROWS]())(byKey(key, read));

    return key.matches === undefined ? rows[0] : this.#exactRow(method, key, rows);
  }

  /**
   * The one row of a MySQL read of the key (with its stored key under {@link KEY_ALIAS}), when that key is the requested one, without
   * the extra column. More than one row is a key the server compared loosely (or a table without its primary key): nothing is chosen.
   */
  #exactRow(method: string, key: Key, rows: readonly Record<string, unknown>[]): Record<string, unknown> | undefined {
    if (rows.length > 1) throw new TypeError(this.#looseMessage(method, key.column, rows.length));
    const record = rows[0];

    if (record === undefined) return undefined;
    const { [KEY_ALIAS]: stored, ...row } = record;

    return key.matches!(stored) ? row : undefined;
  }

  #looseMessage(method: string, column: string, count: number): string {
    return `${method} on MySQL found ${count} rows of ${this.#name} for one value of ${column}, so none was chosen and nothing was changed: the key was compared loosely (a number against text, or a collation that ignores case or accents) — pass the key in the column's type, and see docs/queries.md#reading-on-mysql.`;
  }

  /**
   * MySQL, in the transaction of `this`: reads the row by its key and locks it. `undefined` for none, or for one whose stored key is not
   * the requested one; two rows throw. The caller changes the row by `stored`, never by the requested value, which the server may have
   * matched loosely.
   */
  async #lockedKey(method: string, key: Key, filter: (select: any) => any): Promise<{ readonly stored: unknown } | undefined> {
    const select = filter(
      this.#untyped
        .selectFrom(this.#name)
        // Through the mark of `secret()`, so a key that is a secret column can be compared too.
        .select((eb) => readAs(eb, key.column, KEY_ALIAS))
        .where(key.column, '=', bound(key, key.value)),
    );
    const rows = (await select.limit(2).forUpdate().execute()) as Record<string, unknown>[];

    if (rows.length === 0) return undefined;
    if (rows.length > 1) throw new TypeError(this.#looseMessage(method, key.column, rows.length));
    const stored = rows[0]![KEY_ALIAS];

    return key.matches!(stored) ? { stored } : undefined;
  }

  /**
   * MySQL: the row is read and locked ({@link #lockedKey}, or {@link #scopedKey} for a scope), then `act` changes it by the stored key,
   * all in one transaction. `false` when there is no such row.
   */
  #lockedWrite(
    method: string,
    key: Key,
    filter: ((select: any) => any) | { readonly scope: Scope; readonly trashed?: true },
    act: (db: Connection<any>, stored: unknown, held: Held | undefined) => Promise<boolean>,
  ): Promise<boolean> {
    return this.transaction(
      ownWork(async (repository: this) => {
        const locked: Locked | undefined =
          typeof filter === 'function'
            ? await repository.#lockedKey(method, key, filter)
            : await repository.#scopedKey(method, key, filter.scope, filter.trashed);

        return locked === undefined ? false : act(repository.#untyped, locked.stored, locked.held);
      }),
    );
  }

  /**
   * SECURITY: the row a write by id may change, read through `scope` and locked in the transaction of `this`: nobody moves it out of the
   * rows of the repository before the write. A row beyond them is `undefined`, like one that is not there. The rows of another table
   * that a condition reads are not locked, so the write goes through `held`, which asks for the conditions again.
   */
  async #scopedKey(method: string, key: Key, scope: Scope, trashed?: true): Promise<Required<Locked> | undefined> {
    const { condition, readsItself, mark } = scope.condition(await this.#schema(method), trashed);
    const held: Held = async (query) => {
      const compiled = query.where(condition).compile();

      mark?.(compiled);
      const { rows, numAffectedRows } = await this.#untyped.executeQuery<Record<string, unknown>>(compiled);
      // A statement that returns its rows says how many there are, the others how many they affected.
      const count = rows.length ? BigInt(rows.length) : (numAffectedRows ?? 0n);

      if (count > 1n)
        throw new TypeError(
          `${method} would have changed ${count} rows of ${this.#name} for one value of its primary key, so it was rolled back.`,
        );

      return { rows, count };
    };
    const rows = await scope.read({
      columns: 'none',
      where: [{ column: key.column, equals: key.value, ...(key.decimal ? { decimal: key.decimal } : {}) }],
      keys: [{ column: key.column, alias: KEY_ALIAS }],
      limit: 2,
      // MySQL, a condition on the table itself: the write locks every row of it, in one order. A row locked before that is one two
      // writes wait for each other on.
      lock: !(readsItself && key.matches),
      on: this.#untyped,
      ...(trashed ? { trashed } : {}),
    });

    if (rows.length === 0) return undefined;
    if (rows.length > 1) {
      if (key.matches) throw new TypeError(this.#looseMessage(method, key.column, rows.length));
      throw new TypeError(
        `${method} found ${rows.length} rows of ${this.#name} for one value of ${key.column}, its primary key, so nothing was changed.`,
      );
    }

    const stored = rows[0]![KEY_ALIAS];

    if (key.matches) return key.matches(stored) ? { stored, held } : undefined;

    return { stored: key.value, held };
  }

  /**
   * SECURITY: whether the repository still has the row, asked once it is locked: a condition on another table was judged before the
   * wait for that lock.
   */
  async #stillHas(method: string, key: Key, scope: Scope): Promise<boolean> {
    const found = await this.#scopedKey(method, key, scope);

    if (!found || !key.matches) return found !== undefined;
    // MySQL reads other tables of a locking read as the transaction first saw them, those of an update as they are. This one changes
    // nothing, and FOUND_ROWS counts the row it matched.
    const same = this.#untyped
      .updateTable(this.#name)
      .set({ [key.column]: sql.ref(key.column) })
      .where(key.column, '=', bound(key, found.stored));

    return (await found.held(same)).count > 0n;
  }

  /** SQLite and Postgres: {@link #scopedKey}, then `write`, in one transaction. `undefined` when the repository has no such row. */
  #scopedWrite<R>(
    method: string,
    key: Key,
    scope: Scope,
    trashed: true | undefined,
    write: (db: Connection<any>, held: Held) => Promise<R>,
  ): Promise<R | undefined> {
    return this.transaction(
      ownWork(async (repository: this) => {
        const locked = await repository.#scopedKey(method, key, scope, trashed);

        return locked && write(repository.#untyped, locked.held);
      }),
    );
  }

  /**
   * The value to compare a key column with, or `undefined` when no row can have it: on a uuid column, anything that is no UUID
   * (Postgres would throw `22P02` and a typo in a URL would become a 500), and a UUID in lower case, as SQLite stores it. Other
   * columns, and numbers, pass as they are — without a lookup of the schema.
   */
  async #key(column: string, value: unknown): Promise<unknown> {
    if (typeof value !== 'string') return value;
    if ((await this.#kind(column)) !== 'uuid') return value;

    return UUID.test(value) ? value.toLowerCase() : undefined;
  }

  /**
   * The connection's schema metadata, loaded: a query on this connection loads it (once, on the first of a process or after a
   * schema change).
   */
  async #schema(label: string): Promise<SchemaMetadata> {
    const metadata = metadataOf(this.#db);

    if (!metadata)
      throw new Error(
        `${label} needs the app's connection, which knows the schema — this repository runs on one without Marmeon's plugins.`,
      );
    if (!metadata.fresh) await sql`select 1`.execute(this.#db);

    return metadata;
  }

  async #firstWhere(method: string, values: Record<string, unknown>): Promise<RowOf<DB[T]> | undefined> {
    const conditions = Object.entries(values);

    if (conditions.length === 0) throw new TypeError(`${method}() needs at least one column to match — it was given none.`);
    const opened = this[OPENED]();
    // The names come from the code's types — checked here too, for a cast or an object a request made: never a secret column.
    const metadata = await this.#schema(`${method}()`);

    for (const [column] of conditions) {
      const secret = metadata.secrets.get(this.#name)?.has(column) === true;

      if (secret || metadata.kinds.get(this.#name)?.has(column) !== true) {
        const message = `${method}() compares columns of ${this.#name} that are not secret — ${column} is ${secret ? 'a secret column' : 'not a column of it'}.`;

        throw new TypeError(secret ? withCode('D9', message) : message);
      }
    }

    const mysql = metadata.driver === 'mysql';
    // MySQL compares a number with text as numbers, and text by its collation: a value goes in the form of its column, a text column
    // is compared byte for byte as well, and the row it returns is checked here again. A value that cannot be of its column's class matches nothing.
    const exact: { column: string; kind: KeyClass; value: unknown }[] = [];
    const rows = opened ?? this[READ_ROWS]();
    const where: RowCondition[] = [];

    for (const [column, value] of conditions) {
      // A missing value is a mistake (a field the request did not have), never "any value".
      if (value === undefined) {
        throw new TypeError(
          `${method}() was given no value for ${column} (undefined) — a condition without a value would match any row. Pass null to find a NULL.`,
        );
      }

      if (value === null) {
        where.push({ column, isNull: true });
        continue;
      }

      if (!mysql) {
        // SQLite compares what it stores as text, which is left to a table another tool made.
        const json = metadata.driver === 'pgsql' || !metadata.managed;

        where.push({ column, equals: value, ...(json ? { json: true as const } : {}) });
        continue;
      }

      const kind = await this.#keyClass(column);
      const key = mysqlKey(kind, value);

      if (key === undefined) return undefined;
      exact.push({ column, kind, value: key });
      // The plain comparison stays for the index; the one on bytes (the column as utf8mb4, whatever its character set) makes it exact.
      where.push({ ...this.#equals(column, key, kind), ...(kind === 'text' ? { bytes: true } : {}) });
    }

    const [record] = await rows({
      columns: 'all',
      where,
      keys: exact.map(({ column }, at) => ({ column, alias: `${KEY_ALIAS}${at}` })),
      limit: 1,
      first: true,
    });

    if (!mysql) return record as RowOf<DB[T]> | undefined;

    if (record === undefined) return undefined;
    const row: Record<string, unknown> = {};
    const stored: unknown[] = [];

    for (const [name, field] of Object.entries(record)) {
      if (name.startsWith(KEY_ALIAS)) stored[Number(name.slice(KEY_ALIAS.length))] = field;
      else row[name] = field;
    }

    return exact.every(({ kind, value }, at) => sameMysqlKey(kind, value, stored[at])) ? (row as RowOf<DB[T]>) : undefined;
  }
}

/** What `Route.bind(…, { with })` takes for a repository — the table's relations — and the row it then binds, with them loaded. */
export interface RepositoryBindingWith<DB, T extends keyof DB> extends RouteBindingWith {
  readonly with: readonly RelationName<DB, T>[];
  readonly value: WithRelations<DB, T, this['with'][number]>;
}

/** The columns an index name mentions: `<table>_` and `_unique` taken off, then the longest known column at each place. */
function columnsInName(name: string, table: string, known: readonly string[]): string[] {
  const rest = name.replace(new RegExp(`^${table}_`), '').replace(/_unique$/, '');
  const longestFirst = [...known].sort((a, b) => b.length - a.length);
  const found: string[] = [];

  for (let at = 0; at < rest.length;) {
    const column = longestFirst.find(
      (candidate) => rest.startsWith(candidate, at) && (rest[at + candidate.length] ?? '_') === '_',
    );

    if (column && !found.includes(column)) found.push(column);
    const next = rest.indexOf('_', at + (column?.length ?? 0));

    at = next === -1 ? rest.length : next + 1;
  }

  return found;
}
