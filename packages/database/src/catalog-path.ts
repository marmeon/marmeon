import { CompiledQuery, type DatabaseConnection, type Kysely } from 'kysely';
import { exclusively } from './exclusive-turns.ts';
import type { CatalogQuery } from './introspection.ts';

/**
 * Postgres resolves the operators and the type names of a statement through `search_path`, like its functions and relations: a schema the
 * path names before `pg_catalog` can stand in for `=` or `oid`, and one named after it still wins for a pair of types `pg_catalog` has no
 * operator for. A read of the catalog therefore runs with the path `pg_catalog, pg_temp`, nothing else.
 *
 * What a read needs from the app's own path (which relation an unqualified name finds) is asked first, under the app's path, with
 * `pg_catalog`-qualified functions and casts and no operator, and handed to the read as a parameter.
 *
 * The path is set for the transaction only (`set_config(…, true)`) and set back to what it was when the work ends, also when it fails; a
 * failure that aborted the transaction leaves the restoring to the caller's rollback. Nothing is written at session level.
 */
const PINNED = 'pg_catalog, pg_temp';

export type Execute = <R>(text: string, parameters?: readonly unknown[]) => Promise<R[]>;

const executeOn =
  (executor: Pick<Kysely<any>, 'executeQuery'>): Execute =>
  async (text, parameters = []) =>
    (await executor.executeQuery<any>(CompiledQuery.raw(text, [...parameters]))).rows;

/** Inside a transaction already: asks `before` under the app's path, pins the path, runs `work`, sets the path back. */
export async function pinned<T, B>(execute: Execute, before: () => Promise<B>, work: (before: B) => Promise<T>): Promise<T> {
  const asked = await before();
  const [{ path }] = (await execute<{ path: string }>(`select pg_catalog.current_setting('search_path') as path`)) as [
    { path: string },
  ];

  await execute(`select pg_catalog.set_config('search_path', $1, true)`, [PINNED]);
  const restore = () => execute(`select pg_catalog.set_config('search_path', $1, true)`, [path]);
  let result: T;

  try {
    result = await work(asked);
  } catch (error) {
    try {
      await restore();
    } catch {
      // The transaction is aborted: the caller's rollback (whole, or to an earlier savepoint) undoes the local setting, and the error that matters is the first.
    }

    throw error;
  }

  await restore();

  return result;
}

/**
 * Runs `work` on the connection of `db`, in a transaction (its own, or the caller's), with the search path `pg_catalog, pg_temp`, and
 * gives the caller's path back afterwards. `before` is asked first under the caller's path (see above) and its answer is passed on.
 * `work` may also run DDL: nothing is rolled back to undo the setting.
 */
export async function underCatalogPath<T, B = undefined>(
  db: Kysely<any>,
  work: (db: Kysely<any>, before: B) => Promise<T>,
  before?: (db: Kysely<any>) => Promise<B>,
): Promise<T> {
  if (!db.isTransaction) return db.transaction().execute((trx) => underCatalogPath(trx, work, before));

  return pinned(
    executeOn(db),
    () => (before ? before(db) : Promise.resolve(undefined as B)),
    (asked) => work(db, asked),
  );
}

/** The oids of the relations an unqualified name finds under the current path, without the catalog's own and the temporary ones: asked by functions only. */
async function visibleRelations(execute: Execute): Promise<number[]> {
  const [own] = await execute<{ catalog: number; temp: number }>(
    `select 'pg_catalog'::pg_catalog.regnamespace::pg_catalog.oid as catalog, pg_catalog.pg_my_temp_schema() as temp`,
  );
  const rows = await execute<{ oid: number; ns: number }>(
    `select c.oid::pg_catalog.oid as oid, c.relnamespace::pg_catalog.oid as ns from pg_catalog.pg_class c where pg_catalog.pg_table_is_visible(c.oid)`,
  );

  return rows
    .filter((row) => Number(row.ns) !== Number(own!.catalog) && Number(row.ns) !== Number(own!.temp))
    .map((row) => Number(row.oid));
}

/**
 * A {@link CatalogQuery} of `db`. On Postgres every read runs under {@link underCatalogPath}; a statement that has `$1` gets the oids of the
 * relations an unqualified name finds (`$1::pg_catalog.oid[]`). The other drivers run the text as it is.
 */
export function catalogRunner(db: Kysely<any>, driver: string): CatalogQuery {
  if (driver !== 'pgsql') return async (text) => executeOn(db)(text) as never;

  return (text) =>
    underCatalogPath<never, number[] | undefined>(
      db,
      (pinnedDb, visible) => executeOn(pinnedDb)(text, visible === undefined ? [] : [visible]) as never,
      async (appDb) => (text.includes('$1') ? visibleRelations(executeOn(appDb)) : undefined),
    );
}

const code = (error: unknown): unknown =>
  (error as { code?: unknown } | null)?.code ?? (error as { cause?: { code?: unknown } } | null)?.cause?.code;

/**
 * A {@link CatalogQuery} of one driver connection that may be inside a transaction of the caller (the metadata of a connection another tool
 * manages), with the guarantees of {@link underCatalogPath}: outside a transaction the read gets one of its own. A probe with `savepoint`
 * tells which (Postgres answers 25P01 outside one). The probe, the read and the way back are one turn of the connection ({@link exclusively}): a statement
 * of the caller between them would be undone by the rollback of a failed read, and an end of the caller's savepoint would take the probe's savepoint along.
 */
export function catalogRunnerOn(connection: DatabaseConnection, driver: string): CatalogQuery {
  if (driver !== 'pgsql') return executeOn(connection as unknown as Pick<Kysely<any>, 'executeQuery'>) as CatalogQuery;

  return (text) => exclusively(connection, (own) => probedRead(own, text)) as Promise<never>;
}

async function probedRead(connection: DatabaseConnection, text: string): Promise<unknown[]> {
  const execute = executeOn(connection as unknown as Pick<Kysely<any>, 'executeQuery'>);
  const run = () =>
    pinned(
      execute,
      () => (text.includes('$1') ? visibleRelations(execute) : Promise.resolve(undefined)),
      (visible) => execute(text, visible === undefined ? [] : [visible]),
    );
  let inside = true;

  try {
    await execute('savepoint marmeon_catalog_probe');
  } catch (error) {
    if (code(error) !== '25P01') throw error;
    inside = false;
  }

  if (!inside) {
    await execute('begin');
    try {
      const rows = await run();

      await execute('commit');

      return rows;
    } catch (error) {
      await execute('rollback').catch(() => undefined);
      throw error;
    }
  }

  try {
    const rows = await run();

    await execute('release savepoint marmeon_catalog_probe');

    return rows;
  } catch (error) {
    // The savepoint is rolled back so that a failed read leaves the caller's transaction usable.
    await execute('rollback to savepoint marmeon_catalog_probe').catch(() => undefined);
    throw error;
  }
}
