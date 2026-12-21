import { err, inTransaction, ok, type Result } from '@marmeon/core';
import { errOfRollback, rollBackOnErr, withCode } from '@marmeon/core/internal';
import { HttpError, type RouteBinder, type RouteBindingContext, type RouteBindingWith } from '@marmeon/router';
import { sql, type ExpressionBuilder } from 'kysely';
import type { Driver } from './schema/blueprint.ts';
import type { Connection, NewRowOf, RowOf, RowUpdateOf, SelectQuery, Transaction } from './builder.ts';
import { Connections } from './connections.ts';
import { retryDeadlock } from './deadlock.ts';
import { shielded, unshielded } from './driver.ts';
import { withinTransactionLevel } from './transaction-level.ts';
import { canonicalDecimal, decimalBound } from './mysql-decimal.ts';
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
import { keyset, paginate, type CheckPageRequest, type Paginated, type PageRequest } from './pagination.ts';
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

/** The name the key of a row is read under on MySQL, next to the row, for the comparison in JavaScript. */
const KEY_ALIAS = '__marmeon_key';

/** The key column to read under {@link KEY_ALIAS}: through the mark of `secret()`, so a key that is a secret column can be compared too. */
const keyRead =
  (column: string, alias: string = KEY_ALIAS) =>
  (eb: ExpressionBuilder<any, any>) =>
    readAs(eb, column, alias);

/** The key column of a lookup and the value to compare it with; on MySQL also whether a stored key is the requested one. */
interface Key {
  readonly column: string;
  readonly value: unknown;
  readonly matches?: (stored: unknown) => boolean;
  /** MySQL, decimal keys: the form a stored key is compared in — exactly, through a cast to the column's decimal type. */
  readonly bind?: (stored: unknown) => unknown;
}

const bound = (key: Key, stored: unknown): unknown => key.bind?.(stored) ?? stored;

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

/**
 * Optional base for a table's repository — rows in, rows out: no identity map, no lazy loading, no dirty tracking. Declare
 * the table again as a value (`static table = 'users' as const`); the only dependency is the connection, which is what lets
 * {@link using} bind one to a transaction. Soft deletes and timestamps follow the table's migration (`softDeletes()`,
 * `timestamps()`). See `docs/queries.md#repositories`.
 */
export abstract class Repository<T extends keyof DB & string, DB = Tables> implements RouteBinder<RowOf<DB[T]>> {
  /** Says a route binding scoped by a parent (`scopedBy`) is looked up within it: see `resolveRouteBinding`. */
  static readonly routeBindingScoped = true;
  /** Types only: `Route.bind('post', PostRepository, { with: ['author'] })` takes the table's relations and types them on the row. */
  declare readonly routeBindingWith?: RepositoryBindingWith<DB, T>;
  readonly #db: Connection<DB>;
  /** The app's connections, for `transaction()`. */
  readonly #connections: Connections | undefined;

  constructor(connections: Connections) {
    const statics = this.#statics();

    if (typeof statics.table !== 'string') {
      throw new TypeError(`${new.target.name} needs its table as a runtime value: static table = '…' as const;`);
    }

    this.#db = connections.get<DB>(statics.connection);
    // Absent for a repository bound with `using(…)` (its stand-in only hands out the transaction).
    this.#connections = typeof (connections as Partial<Connections>).transaction === 'function' ? connections : undefined;
  }

  /** The table name (from `static table`). */
  get table(): T {
    return this.#statics().table as T;
  }

  /** The connection or the transaction this instance works in. */
  protected get db(): Connection<DB> {
    return this.#db;
  }

  /** The base class works on a table only known at runtime — typed at its public surface instead. */
  get #untyped(): Connection<any> {
    return this.#db as Connection<any>;
  }

  get #name(): string {
    return this.#statics().table;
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

    return new Class({ get: () => trx } as unknown as Connections);
  }

  /** Whether a call now runs inside a transaction: the repository's own (`using(trx)`), or one of `connections.transaction()` around the call. */
  #inTransaction(): boolean {
    return (
      this.db.isTransaction || (this.#connections ? this.#connections.inTransaction(this.#statics().connection) : inTransaction())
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
    const db = this.db;

    if (!db.isTransaction) {
      if (this.#connections)
        return this.#connections.transaction(
          () => callback(this),
          this.#statics().connection ? { connection: this.#statics().connection! } : {},
        );
      try {
        return await db
          .transaction()
          .execute(async (trx) => rollBackOnErr(await shielded(async () => callback(this.using(trx)))));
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
   * A select on the table — without soft-deleted rows when its migration called `softDeletes()`; `query().withTrashed()` keeps
   * them.
   */
  query(): SelectQuery<DB, T, {}> {
    return this.#untyped.selectFrom(this.#name).where(softDeleteFilter(this.#name)) as unknown as SelectQuery<DB, T, {}>;
  }

  /**
   * One page of a query on this repository's connection — which page: the route's parsed query (`ctx.query`, with `pageQuery()` in
   * its schema) or `{ page, perPage }`: `this.paginate(this.query().selectAll().orderBy('id'), ctx.query)`.
   */
  paginate<TB extends keyof DB, O, const Q = PageRequest>(
    query: SelectQuery<DB, TB, O>,
    request?: CheckPageRequest<Q>,
  ): Promise<Paginated<O>> {
    return paginate(this.db, query, request as PageRequest | undefined);
  }

  /**
   * The row with this primary key, or `undefined`. On a uuid key, a value that is no UUID finds nothing — without a query. A table
   * without a single-column primary key is refused with a `TypeError`: use `query()`.
   */
  async find(id: PrimaryKeyOf<T, DB>): Promise<RowOf<DB[T]> | undefined> {
    const key = await this.#lookup(id);

    if (key === undefined) return undefined;
    const query = this.query()
      .selectAll()
      .where(key.column as never, '=', key.value as never);

    if (key.matches === undefined) return (await query.executeTakeFirst()) as RowOf<DB[T]> | undefined;

    return this.#exactRow(
      'find()',
      key,
      await query
        .select(keyRead(key.column) as never)
        .limit(2)
        .execute(),
    ) as RowOf<DB[T]> | undefined;
  }

  /**
   * The row, or a 404 (`RecordNotFoundError`) — with the relations `with` names loaded in the same query, as `with()` loads them.
   * See `docs/queries.md#reading`.
   */
  async findOrFail<const W extends readonly RelationName<DB, T>[] = []>(
    id: PrimaryKeyOf<T, DB>,
    options: { readonly with?: W } = {},
  ): Promise<WithRelations<DB, T, W[number]>> {
    const key = await this.#lookup(id);
    let row: unknown;

    if (key !== undefined) {
      const query = this.#loading(
        this.query()
          .selectAll()
          .where(key.column as never, '=', key.value as never),
        options.with,
      );

      row =
        key.matches === undefined
          ? await query.executeTakeFirst()
          : this.#exactRow(
              'findOrFail()',
              key,
              await query
                .select(keyRead(key.column) as never)
                .limit(2)
                .execute(),
            );
    }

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
    const rows = await this.query()
      .select(column as never)
      .execute();

    return rows.map((row) => (row as Record<string, unknown>)[column]) as RowOf<DB[T]>[C][];
  }

  /**
   * The rows in batches of `size`, by their primary key — no offset: rows removed meanwhile do not make it skip others. A row added
   * meanwhile comes at the end — or, when another transaction commits it later with a smaller key, not at all. One query per batch; `query` narrows what is read (conditions, relations). See `docs/queries.md#reading`.
   *
   * ```ts
   * for await (const users of this.chunk(500, (query) => query.where('email_verified_at', 'is', null))) …
   * ```
   */
  async *chunk<O = RowOf<DB[T]>>(
    size: number,
    query?: (query: SelectQuery<DB, T, RowOf<DB[T]>>) => SelectQuery<DB, T, O>,
  ): AsyncGenerator<O[], void, undefined> {
    if (!Number.isSafeInteger(size) || size < 1)
      throw new RangeError(`chunk() takes a size that is a whole number ≥ 1, got ${size}.`);
    const all = this.query().selectAll() as unknown as SelectQuery<DB, T, RowOf<DB[T]>>;
    const base = query ? query(all) : (all as unknown as SelectQuery<DB, T, O>);
    const column = await this.#keyColumn();

    // The batches go by key: another order would be dropped without a word.
    if (base.toOperationNode().orderBy)
      throw new TypeError('chunk() reads the rows in the order of their primary key — leave orderBy() out of its callback.');
    let after: unknown[] | undefined;

    for (;;) {
      const rows = await keyset(base, [`${this.#name}.${column}`], after, 'asc', size).execute();
      const last = rows.at(-1) as Record<string, unknown> | undefined;

      if (last && !Object.hasOwn(last, column))
        throw new TypeError(
          `chunk() reads the rows by their key "${column}", but the query does not select it — keep it in the selection.`,
        );
      if (rows.length > 0) yield rows;
      if (!last || rows.length < size) return;
      after = [last[column]];
    }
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
      value: keyClass === 'decimal' ? this.#decimalBound(column)(key) : key,
      matches: (stored) => sameMysqlKey(keyClass, key, stored),
    };
  }

  async exists(id: PrimaryKeyOf<T, DB>): Promise<boolean> {
    const key = await this.#lookup(id);

    if (key === undefined) return false;
    if (key.matches !== undefined)
      return (
        this.#exactRow(
          'exists()',
          key,
          await this.query()
            .select(keyRead(key.column) as never)
            .where(key.column as never, '=', key.value as never)
            .limit(2)
            .execute(),
        ) !== undefined
      );
    const row = await this.query()
      .select(sql<number>`1`.as('found'))
      .where(key.column as never, '=', key.value as never)
      .executeTakeFirst();

    return row !== undefined;
  }

  async count(): Promise<number> {
    const row = await this.query()
      .select(sql<number | string>`count(*)`.as('count'))
      .executeTakeFirstOrThrow();

    return Number((row as { count: number | string }).count);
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

      return (await this.transaction((repository) => insertAndRead(repository.#untyped, key, row, 'all', 'insert'))) as RowOf<
        DB[T]
      >;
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
    try {
      return ok(await this.transaction((repository) => repository.insert(values)));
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
          this.transaction(async (repository) => {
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
          });

        // InnoDB's duplicate check locks index records, so two writers of the same keys can deadlock whatever the order. The victim's whole transaction is gone and
        // nothing of it applied: outside a transaction of the caller a run again is safe (rows another writer committed meanwhile are skipped as present). Inside
        // one, the transaction of the caller is gone, so the error reaches the caller.
        return await (on && !this.#inTransaction() ? retryDeadlock(rowByRow) : rowByRow());
      }

      return await this.transaction(async (repository) => {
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
      });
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
    try {
      const row = await this.transaction((repository) => repository.update(id, values));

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
    return relationWriter({
      table: this.#name,
      name,
      missing: () => new RecordNotFoundError(this.table, id),
      run: (work) =>
        this.transaction(async (repository) => {
          const metadata = await repository.#schema(`relation('${name}')`);
          // The row's key, locked (SQLite leaves the clause out): a concurrent soft delete of it waits until the links are written.
          const key = async (column: string) => {
            const idKey = await repository.#lookup(id);

            if (idKey === undefined) return undefined;
            const query = repository
              .query()
              .select(column as never)
              .where(idKey.column as never, '=', idKey.value as never)
              .forUpdate();

            if (idKey.matches !== undefined) {
              // MySQL: the row whose stored key is the one asked for; another that the server matched loosely is no row.
              const rows = (await query
                .select(keyRead(idKey.column) as never)
                .limit(2)
                .execute()) as Record<string, unknown>[];
              const row = repository.#exactRow(`relation('${name}')`, idKey, rows) as Record<string, unknown> | undefined;

              return row && { value: row[column] };
            }

            const row = (await query.executeTakeFirst()) as Record<string, unknown> | undefined;

            return row && { value: row[column] };
          };

          return work(repository.#untyped, key, metadata);
        }),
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
    const key = await this.#lookup(id);

    if (key === undefined) return undefined;
    const set = { ...(values as Record<string, unknown>), [TOUCH_COLUMN]: new Date(nowOf(this.#db)) };

    if (metadataOf(this.#db)?.driver === 'mysql') {
      const readBack = readBackKey(await this.#schema('update()'), this.#name, 'update');

      checkNames(readBack, Object.keys(values as object), 'update');
      const changesKey = readBack.columns.includes(key.column) && (values as Record<string, unknown>)[key.column] !== undefined;

      if (changesKey) checkPlainKeyValue(readBack, key.column, (values as Record<string, unknown>)[key.column], 'update');

      return (await this.transaction(async (repository) => {
        // The row is read and locked by its key and changed by the key it stores; two rows for one key throw, and the transaction rolls back.
        const locked = await repository.#lockedKey('update()', key, (select) => select.where(softDeleteFilter(this.#name)));

        if (locked === undefined) return undefined;
        const result = await repository.#untyped
          .updateTable(this.#name)
          .set(set)
          .where(key.column, '=', bound(key, locked.stored))
          .where(softDeleteFilter(this.#name))
          .executeTakeFirst();

        // FOUND_ROWS: an update that changes nothing still counts the row it matched.
        if (result.numUpdatedRows === 0n) return undefined;
        const value = changesKey ? (values as Record<string, unknown>)[key.column] : locked.stored;

        return readByKey(repository.#untyped, readBack, { [key.column]: bound(key, value) }, 'all', 'update');
      })) as RowOf<DB[T]> | undefined;
    }

    return (await this.#untyped
      .updateTable(this.#name)
      .set(set)
      .where(key.column, '=', key.value)
      .where(softDeleteFilter(this.#name))
      .returningAll()
      .executeTakeFirst()) as RowOf<DB[T]> | undefined;
  }

  /** Deletes a row — sets `deleted_at` instead when the table's migration called `softDeletes()`. Returns whether there was one. */
  async delete(id: PrimaryKeyOf<T, DB>): Promise<boolean> {
    const key = await this.#lookup(id);

    if (key === undefined) return false;
    if (key.matches !== undefined) {
      return this.#lockedWrite(
        'delete()',
        key,
        (select) => select.where(softDeleteFilter(this.#name)),
        async (db, stored) => {
          const result = await db
            .deleteFrom(this.#name)
            .where(key.column, '=', bound(key, stored))
            .where(softDelete(this.#name))
            .executeTakeFirst();

          return result.numDeletedRows > 0n;
        },
      );
    }

    const result = await this.#untyped
      .deleteFrom(this.#name)
      .where(key.column, '=', key.value)
      .where(softDelete(this.#name))
      .executeTakeFirst();

    return result.numDeletedRows > 0n;
  }

  /** Deletes a row for real, soft deletes or not. */
  async forceDelete(id: PrimaryKeyOf<T, DB>): Promise<boolean> {
    const key = await this.#lookup(id);

    if (key === undefined) return false;
    if (key.matches !== undefined) {
      return this.#lockedWrite(
        'forceDelete()',
        key,
        (select) => select,
        async (db, stored) => {
          const result = await db.deleteFrom(this.#name).where(key.column, '=', bound(key, stored)).executeTakeFirst();

          return result.numDeletedRows > 0n;
        },
      );
    }

    const result = await this.#untyped.deleteFrom(this.#name).where(key.column, '=', key.value).executeTakeFirst();

    return result.numDeletedRows > 0n;
  }

  /** Brings a soft-deleted row back. Returns whether there was one: `false` for a row that is not deleted, or missing. */
  async restore(id: PrimaryKeyOf<T, DB>): Promise<boolean> {
    const key = await this.#lookup(id);

    if (key === undefined) return false;
    if (key.matches !== undefined) {
      return this.#lockedWrite(
        'restore()',
        key,
        (select) => select.where('deleted_at', 'is not', null),
        async (db, stored) => {
          const result = await db
            .updateTable(this.#name)
            .set({ deleted_at: null })
            .where(key.column, '=', bound(key, stored))
            .where('deleted_at', 'is not', null)
            .executeTakeFirst();

          return result.numUpdatedRows > 0n;
        },
      );
    }

    const result = await this.#untyped
      .updateTable(this.#name)
      .set({ deleted_at: null })
      .where(key.column, '=', key.value)
      .where('deleted_at', 'is not', null)
      .executeTakeFirst();

    return result.numUpdatedRows > 0n;
  }

  /**
   * `Route.bind('user', UserRepository)`: the row whose route key (the primary key unless `static routeKey` names another column) is `value` — within the parent
   * for scoped bindings (`scope.column` = the column of the parent that the foreign key references, its primary key as a rule), so
   * another parent's row is a 404 — with the relations the binding names (`{ with }`) loaded in the same query. A value that cannot
   * be a key (not digits on an integer, not a UUID on a uuid, over 255 characters on text) is a 404 without a query. A scope column
   * without a foreign key, or a route key of a kind that needs a `routeKeyPattern` (timestamp, boolean, json, decimal), is a `TypeError`.
   */
  async resolveRouteBinding(value: string, binding: RouteBindingContext): Promise<RowOf<DB[T]> | undefined> {
    const key = this.#statics().routeKey ?? (await this.#keyColumn());
    const kind = await this.#kind(key);
    // The pattern follows the column, so a value that cannot be a key never reaches the database: Postgres would throw `22P02`
    // on text compared with a bigint or a uuid, and a string of any length would go into the index.
    const custom = this.#statics().routeKeyPattern;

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
    let query = this.#loading(this.query().selectAll(), binding.with).where(
      key as never,
      '=',
      (keyClass === 'decimal' ? this.#decimalBound(key)(compared) : compared) as never,
    );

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
      const scopeValue =
        mysql &&
        keyClassOf(await this.#kind(column), metadataOf(this.#db)?.types.get(this.#name)?.get(column) ?? '') === 'decimal'
          ? this.#decimalBound(column)(parent)
          : parent;

      query = query.where(column as never, '=', scopeValue as never);
    }

    if (keyClass === undefined) return (await query.executeTakeFirst()) as RowOf<DB[T]> | undefined;
    for (const record of (await query
      .select(keyRead(key) as never)
      .limit(2)
      .execute()) as Record<string, unknown>[]) {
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
   * The table's primary key column, from the schema metadata. Never a guess: a table without a primary key or with a composite one
   * cannot be looked up by one value, and a reader that guessed `id` would find another row or none.
   */
  async #keyColumn(): Promise<string> {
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
    const column = await this.#keyColumn();

    if (metadataOf(this.#db)?.driver === 'mysql') {
      const kind = await this.#keyClass(column);
      const key = mysqlKey(kind, value);

      if (key === undefined) return undefined;
      const bind = kind === 'decimal' ? this.#decimalBound(column) : undefined;

      return {
        column,
        value: bind ? bind(key) : key,
        matches: (stored) => sameMysqlKey(kind, key, stored),
        ...(bind ? { bind } : {}),
      };
    }

    const key = await this.#key(column, value);

    return key === undefined ? undefined : { column, value: key };
  }

  /** {@link decimalBound} for `column`, from the type the catalog gives it. */
  #decimalBound(column: string): (value: unknown) => unknown {
    return decimalBound(metadataOf(this.#db)?.types.get(this.#name)?.get(column) ?? '', `${this.#name}.${column}`);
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

  /**
   * The one row of a MySQL read of the key (with its stored key under {@link KEY_ALIAS}), when that key is the requested one, without
   * the extra column. More than one row is a key the server compared loosely (or a table without its primary key): nothing is chosen.
   */
  #exactRow(method: string, key: Key, rows: readonly unknown[]): unknown {
    if (rows.length > 1) throw new TypeError(this.#looseMessage(method, key.column, rows.length));
    const record = rows[0] as Record<string, unknown> | undefined;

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
        .select(keyRead(key.column) as never)
        .where(key.column, '=', key.value),
    );
    const rows = (await select.limit(2).forUpdate().execute()) as Record<string, unknown>[];

    if (rows.length === 0) return undefined;
    if (rows.length > 1) throw new TypeError(this.#looseMessage(method, key.column, rows.length));
    const stored = rows[0]![KEY_ALIAS];

    return key.matches!(stored) ? { stored } : undefined;
  }

  /** MySQL: {@link #lockedKey}, then `act` on the row by the stored key — all in one transaction. `false` when there is no such row. */
  #lockedWrite(
    method: string,
    key: Key,
    filter: (select: any) => any,
    act: (db: Connection<any>, stored: unknown) => Promise<boolean>,
  ): Promise<boolean> {
    return this.transaction(async (repository) => {
      const locked = await repository.#lockedKey(method, key, filter);

      return locked === undefined ? false : act(repository.#untyped, locked.stored);
    });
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

  /** `query` with the relations `names` loaded (`with()`) — names from the code's types, checked against the metadata when it runs. */
  #loading<O>(query: SelectQuery<DB, T, O>, names: readonly string[] | undefined): SelectQuery<DB, T, O> {
    let loading = query as unknown as SelectQuery<any, any, any>;

    for (const name of names ?? []) loading = loading.with(name as never);

    return loading as unknown as SelectQuery<DB, T, O>;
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
    let query = this.query().selectAll().limit(1) as unknown as SelectQuery<any, any, any>;

    for (const [column, value] of conditions) {
      // A missing value is a mistake (a field the request did not have), never "any value".
      if (value === undefined) {
        throw new TypeError(
          `${method}() was given no value for ${column} (undefined) — a condition without a value would match any row. Pass null to find a NULL.`,
        );
      }

      if (value === null) {
        query = query.where(column, 'is', null);
        continue;
      }

      if (!mysql) {
        query = query.where(column, '=', value);
        continue;
      }

      const kind = await this.#keyClass(column);
      const key = mysqlKey(kind, value);

      if (key === undefined) return undefined;
      exact.push({ column, kind, value: key });
      // The plain comparison stays for the index; the one on bytes (the column as utf8mb4, whatever its character set) makes it exact.
      query = query.where(column, '=', kind === 'decimal' ? this.#decimalBound(column)(key) : key);
      if (kind === 'text')
        query = query.where(
          sql<boolean>`cast(convert(${sql.ref(`${this.#name}.${column}`)} using utf8mb4) as binary) = cast(${key} as binary)`,
        );
    }

    if (!mysql) return (await query.executeTakeFirst()) as RowOf<DB[T]> | undefined;
    for (const [at, { column }] of exact.entries()) query = query.select(keyRead(column, `${KEY_ALIAS}${at}`) as never);
    const record = (await query.executeTakeFirst()) as Record<string, unknown> | undefined;

    if (record === undefined) return undefined;
    const row: Record<string, unknown> = {};
    const stored: unknown[] = [];

    for (const [name, field] of Object.entries(record)) {
      if (name.startsWith(KEY_ALIAS)) stored[Number(name.slice(KEY_ALIAS.length))] = field;
      else row[name] = field;
    }

    return exact.every(({ kind, value }, at) => sameMysqlKey(kind, value, stored[at])) ? (row as RowOf<DB[T]>) : undefined;
  }

  #statics(): RepositoryStatics {
    return this.constructor as unknown as RepositoryStatics;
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
