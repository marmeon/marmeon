import { token } from '@marmeon/core';
import type { Connection, Transaction } from '../builder.ts';
import { Connections } from '../connections.ts';
import type { ExposedTables, ModuleDatabase, Modules, ModuleTables, OwnedTables, TableOwners, Tables } from '../types.ts';
import type { RunOptions } from './options.ts';
import { usableMetadata } from './statement.ts';
import type { ReadsOf, Reads, SqlExpr } from './types.ts';
import type { Writes, WritesOf } from './write-types.ts';
import { databaseOn } from './writes.ts';

declare const WRITES: unique symbol;

/** What `db.rows()` and `db.first()` give: a row, so a type that is known and no object is a mistake. */
type OneRow<T> = unknown extends T
  ? unknown
  : [T] extends [object]
    ? unknown
    : { readonly 'sql<…> names what one row holds, such as sql<{ id: number }>': never };

/** Where a query of a module starts. `Read` are the tables it reads, `Write` those it inserts into, updates and deletes from. */
export interface ModuleRoot<Read, Write> extends Reads<Read>, Writes<Write> {
  readonly [WRITES]?: Write;
}

/**
 * Where a query starts, with whole statements beside it. A module's database has none: nobody reads their text for the tables a module
 * may touch.
 */
export interface QueryRoot<Read, Write> extends ModuleRoot<Read, Write> {
  /**
   * The rows of a whole statement in `sql`, as they come from a raw query. Nobody reads its text: not for secret columns, and not for
   * the tables a module may touch. See `docs/query-builder.md#your-own-sql`.
   */
  rows<T extends object>(statement: SqlExpr<T>, options?: RunOptions): Promise<T[]>;
  rows<T>(statement: SqlExpr<T> & OneRow<T>, options?: RunOptions): Promise<T[]>;
  /** The first row of a whole statement, or `undefined`. It reads all of them: write `limit 1` into the statement. */
  first<T extends object>(statement: SqlExpr<T>, options?: RunOptions): Promise<T | undefined>;
  first<T>(statement: SqlExpr<T> & OneRow<T>, options?: RunOptions): Promise<T | undefined>;
  /** Runs a whole statement and says how many rows it wrote, as the database counts them. */
  run(statement: SqlExpr<unknown>, options?: RunOptions): Promise<number>;
}

/**
 * The tables module `M` writes: those it owns. You do not write it: it is what the compiler names in the declaration of a method
 * that returns a database.
 */
export type WritableTables<All, Owners, M extends string> = {
  [T in keyof OwnedTables<All, Owners, M>]: OwnedTables<All, Owners, M>[T];
};

/**
 * The default connection with the query builder of this entry point, typed by the app's tables: `constructor(db: Database)`. With
 * the name of a module it reads the module's own tables and those other modules expose, writes only its own and sends no whole
 * statement; the boundary is a type, the object is the same. A statement joins an open transaction. See
 * `docs/query-builder.md#getting-the-database`.
 */
export type Database<M extends keyof Modules & string = never> = [M] extends [never]
  ? QueryRoot<Tables, Tables>
  : ModuleRoot<ReadsOf<ModuleTables<Tables, TableOwners, ExposedTables, M>>, WritableTables<Tables, TableOwners, M>>;
export const Database = token<QueryRoot<Tables, Tables>>('@marmeon/database/query Database');

/**
 * The query builder on another connection (`databaseOf(connections, 'reporting')`), on a transaction's handle (`databaseOf(trx)`) or on
 * the connection a class has already (`databaseOf(this.db)`). A module's database of `@marmeon/database` keeps its boundary and gives
 * no whole statements. Without a name, or with `undefined`, `Connections` gives the `default`
 * connection. It throws at once for a connection name that is not configured, and with a `TypeError` for a name that is no text,
 * a name beside a handle, a handle without Marmeon's plugins or with another one, and anything else. See
 * `docs/query-builder.md#getting-the-database`.
 */
export function databaseOf<DB = Tables>(connections: Connections, name?: string): QueryRoot<ReadsOf<DB>, WritesOf<DB>>;
export function databaseOf<All, Owners, Exposed, M extends string, Foreign>(
  database: ModuleDatabase<All, Owners, Exposed, M, Foreign>,
): ModuleRoot<ReadsOf<ModuleTables<All, Owners, Exposed, M>, All>, WritableTables<All, Owners, M>>;
export function databaseOf<DB>(connection: Connection<DB> | Transaction<DB>): QueryRoot<ReadsOf<DB>, WritesOf<DB>>;
export function databaseOf(given: unknown, name?: unknown): Reads<any> & Writes<any> {
  if (given instanceof Connections) {
    if (name !== undefined && typeof name !== 'string')
      throw new TypeError("databaseOf() takes the name of a connection as text: databaseOf(connections, 'reporting').");
    // Here, not at the first query: a name that is not configured.
    given.options(name);

    return databaseOn(() => given.get(name));
  }

  if (!isHandle(given))
    throw new TypeError(
      "databaseOf() takes the app's Connections, a connection (connections.get(), Database of `@marmeon/database`) or the handle of a transaction.",
    );
  if (name !== undefined)
    throw new TypeError(
      "databaseOf() takes a name only with the app's Connections: this handle is on one connection already, so the name would be ignored.",
    );
  usableMetadata(given);

  return databaseOn(() => given);
}

/** @internal A connection or the handle of a transaction. */
export const isHandle = (given: unknown): given is Connection<any> =>
  typeof given === 'object' && given !== null && typeof (given as { getExecutor?: unknown }).getExecutor === 'function';
