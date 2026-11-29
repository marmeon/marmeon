import { sql } from 'kysely';
import type { Connections } from './connections.ts';
import type { ColumnKind } from './metadata.ts';

/**
 * Whether `table` has `column` on the connection `name`, as the connection's schema metadata says, and of the kind `kind` when one is
 * given (`integer` covers every integer type): the projection of the app's migrations on a managed connection (a migration that has not
 * run refuses every query, so it is the database's state), the catalog as last read on one another tool manages. Loads the metadata
 * first when it is not (one `select 1`, as readiness does), so a failing load throws instead of answering `false`. @internal
 */
export async function tableHasColumn(connections: Connections, name: string, table: string, column: string, kind?: Exclude<ColumnKind, object>): Promise<boolean> {
  const metadata = connections.metadata(name);
  if (!metadata.fresh) await sql`select 1`.execute(connections.get(name));
  const found = metadata.kinds.get(table)?.get(column);
  return found !== undefined && (kind === undefined || found === kind);
}
