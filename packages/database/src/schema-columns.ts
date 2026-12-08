import { sql } from 'kysely';
import type { Connections } from './connections.ts';
import type { ColumnKind } from './metadata.ts';

/** What `sql\`…\`.execute()` runs on: a connection, or a transaction of one. */
type Queryable = Parameters<ReturnType<typeof sql>['execute']>[0];

/**
 * Whether `table` has `column` on the connection `name`, as the connection's schema metadata says, and of the kind `kind` when one is
 * given (`integer` covers every integer type): the projection of the app's migrations on a managed connection (a migration that has not
 * run refuses every query, so it is the database's state), the catalog as last read on one another tool manages. Loads the metadata
 * first when it is not fresh (one `select 1`, as readiness does). Through `through` — a transaction, so that on SQLite the query does not wait for
 * its lock — that `select 1` runs inside the transaction and reloads nothing: the answer is then the state the metadata had, or
 * the transaction's own view of a schema change it made. `keep` says whether the answer may be remembered: it is not when the metadata is not
 * fresh after the load (a transaction or a migration of this process is changing the schema, and may roll back). A failing load throws
 * instead of answering `found: false`. @internal
 */
export async function tableHasColumn(
  connections: Connections,
  name: string,
  table: string,
  column: string,
  kind?: Exclude<ColumnKind, object>,
  through?: Queryable,
): Promise<{ readonly found: boolean; readonly keep: boolean }> {
  const metadata = connections.metadata(name);

  if (!metadata.fresh) await sql`select 1`.execute(through ?? connections.get(name));
  const actual = metadata.kinds.get(table)?.get(column);

  return { found: actual !== undefined && (kind === undefined || actual === kind), keep: metadata.fresh };
}
