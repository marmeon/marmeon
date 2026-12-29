/** A table whose primary key is wider in the database than the schema says, as `schema.raw()` can leave it. */
import { sql } from 'kysely';
import type { ModuleDefinition } from '@marmeon/core';
import type { TestDriver } from '../../__fixtures__/databases.ts';
import type { Connections } from '../../connections.ts';
import type { Generated, Timestamp } from '../../index.ts';

export interface WidenedTables {
  widened: { id: Generated<number>; tenant_id: number; name: string; deleted_at: Timestamp | null };
}

export const widenedModule: ModuleDefinition = { name: 'widened', migrations: new URL('./widened/', import.meta.url) };

/** Widens the key to `(tenant_id, id)`, after the migration of {@link widenedModule} ran. */
export async function widen(connections: Connections, driver: TestDriver): Promise<void> {
  const statements = {
    // SQLite changes no primary key: the table is built again.
    sqlite: [
      'drop table widened',
      'create table widened (id integer not null, tenant_id integer not null, name text not null, deleted_at text, primary key (tenant_id, id))',
    ],
    pgsql: ['alter table widened drop constraint widened_pkey, add primary key (tenant_id, id)'],
    mysql: ['alter table widened drop primary key, add primary key (tenant_id, id), add key (id)'],
  }[driver];

  for (const statement of statements) await sql.raw(statement).execute(connections.get());
}
