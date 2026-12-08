import { Application } from '@marmeon/core';
import { withCode } from '@marmeon/core/internal';
import type { HealthCheck } from '@marmeon/core';
import { LiveConfig } from './config.ts';
import { idIsAutoincrement } from './sqlite-autoincrement.ts';
import { DATABASE_LIVE_DRIVERS, LIVE_DATABASE_DRIVER, LIVE_HINTS_TABLE, LIVE_TABLE_SHAPES } from './database.ts';

/**
 * Readiness: the `live_hints` table counts its ids the way the poller needs — `AUTOINCREMENT` on SQLite, an identity (or serial) column
 * on Postgres, `AUTO_INCREMENT` on MySQL (whose table must then be exactly the one the migration creates). A plain SQLite rowid table hands out the id of a pruned row again, and the poller would take the new row for one it
 * has read. A missing table is reported here with the command that creates it, a table without its `id` column with the finding that its
 * shape is not the migration's, and on Postgres a role without the privileges the backend needs (`SELECT`, `INSERT` on its columns, `DELETE`) with the ones it lacks (D6 all); a table whose definition cannot be read fails the check. Registered by the `LiveServiceProvider` for `LIVE_DRIVER=database`.
 */
export class LiveTableHealthCheck implements HealthCheck {
  static check = 'live-table';

  readonly #app: Application;
  readonly #config: LiveConfig;

  /** @internal Built by the container. */
  constructor(app: Application, config: LiveConfig) {
    this.#app = app;
    this.#config = config;
  }

  async handle(): Promise<string> {
    const { Connections, sql } = await import('@marmeon/database');
    const { requireDriver, underCatalogPath } = await import('@marmeon/database/internal');
    const connections = this.#app.container.make(Connections);
    const driver = requireDriver(
      connections.options(this.#config.connection).driver,
      DATABASE_LIVE_DRIVERS,
      LIVE_DATABASE_DRIVER,
    );
    const db = connections.get(this.#config.connection);

    switch (driver) {
      case 'sqlite': {
        const { rows } = await sql<{
          sql: string | null;
        }>`select sql from sqlite_master where type = 'table' and name = ${LIVE_HINTS_TABLE}`.execute(db);

        if (rows.length === 0) throw missing();
        // The name is matched as it is written (an `ID` column breaks `returning id`), and the id must be the table's one key.
        const { rows: columns } = await sql<{
          name: string;
          type: string;
          pk: number;
        }>`select name, type, pk from pragma_table_info(${LIVE_HINTS_TABLE})`.execute(db);
        const id = columns.find((column) => column.name === 'id');

        if (id === undefined) throw withoutId();
        if (id.pk !== 1 || columns.some((column) => column !== id && column.pk > 0) || id.type.toUpperCase() !== 'INTEGER')
          throw new Error(withCode('H7', unsafeIds('its id is not the only primary key of the table, declared INTEGER')));
        if (!idIsAutoincrement(rows[0]!.sql ?? '')) throw new Error(withCode('H7', unsafeIds('its id is not AUTOINCREMENT')));
        break;
      }

      case 'pgsql': {
        // pg_catalog, not information_schema: that shows a role only the columns it has privileges on, and a column it cannot see is not a column that is missing.
        // Numbers, not booleans: an app's own parser for booleans (global to `pg`) may turn the answer into a string, and 'f' is truthy.
        // null for a column the table does not have: asking for its privilege would be an error, and a missing column is not this check's finding.
        const grant = (
          privilege: 'SELECT' | 'INSERT',
          column: string,
        ) => sql`(select case when pg_catalog.has_column_privilege(c.oid, x.attnum, ${privilege}) then 1 else 0 end
          from pg_catalog.pg_attribute x where x.attrelid = c.oid and x.attname = ${column} and x.attnum > 0 and not x.attisdropped)`;
        // The schema is read first: under the catalog-only path below, `current_schema()` is `pg_catalog`.
        const schema =
          (await sql<{ schema: string | null }>`select pg_catalog.current_schema() as schema`.execute(db)).rows[0]?.schema ??
          null;
        const { rows } = await underCatalogPath(db, (read) =>
          sql<
            Record<string, string | number | null>
          >`select a.attname::text as id, a.attidentity::text as identity, pg_catalog.pg_get_expr(d.adbin, d.adrelid) as column_default,
          ${grant('SELECT', 'id')} as select_id, ${grant('SELECT', 'channel')} as select_channel, ${grant('SELECT', 'message')} as select_message, ${grant('SELECT', 'created_at')} as select_created_at,
          ${grant('INSERT', 'channel')} as insert_channel, ${grant('INSERT', 'message')} as insert_message, ${grant('INSERT', 'created_at')} as insert_created_at,
          case when pg_catalog.has_table_privilege(c.oid, 'DELETE') then 1 else 0 end as delete_rows
          from pg_catalog.pg_class c
          join pg_catalog.pg_namespace n on n.oid = c.relnamespace
          left join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attname = 'id' and a.attnum > 0 and not a.attisdropped
          left join pg_catalog.pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
          where n.nspname = ${schema} and c.relname = ${LIVE_HINTS_TABLE} and c.relkind in ('r', 'p')`.execute(read),
        );

        if (rows.length === 0) throw missing();
        const [column] = rows;
        // pg_catalog shows a table to a role that may not use it. The poll and the prune read these columns, a hint inserts these, the prune deletes rows.
        // (A role without USAGE on the schema never has it as `current_schema()`: such a table is reported as missing.)
        const lacking = [
          ...['id', 'channel', 'message', 'created_at']
            .filter((name) => column![`select_${name}`] !== null && Number(column![`select_${name}`]) !== 1)
            .map((name) => `SELECT on ${LIVE_HINTS_TABLE}.${name}`),
          ...['channel', 'message', 'created_at']
            .filter((name) => column![`insert_${name}`] !== null && Number(column![`insert_${name}`]) !== 1)
            .map((name) => `INSERT on ${LIVE_HINTS_TABLE}.${name}`),
          ...(Number(column!.delete_rows) === 1 ? [] : [`DELETE on ${LIVE_HINTS_TABLE}`]),
        ];

        if (lacking.length > 0)
          throw new Error(
            withCode(
              'D6',
              `The ${LIVE_HINTS_TABLE} table exists, but the role of this connection lacks ${lacking.join(', ')}, which LIVE_DRIVER=database needs: grant it to that role.`,
            ),
          );
        if (column!.id === null) throw withoutId();
        if (!['a', 'd'].includes(String(column!.identity ?? '')) && !String(column!.column_default ?? '').startsWith('nextval('))
          throw new Error(withCode('H7', unsafeIds('its id is neither an identity nor a serial column')));
        break;
      }

      case 'mysql': {
        const { rows } = await sql<{ extra: string | null }>`select extra as extra from information_schema.columns
          where table_schema = database() and table_name = ${LIVE_HINTS_TABLE} and column_name = 'id'`.execute(db);
        let withoutIdColumn = false;

        if (rows.length === 0) {
          const { rows: tables } =
            await sql`select 1 from information_schema.tables where table_schema = database() and table_name = ${LIVE_HINTS_TABLE}`.execute(
              db,
            );

          if (tables.length === 0) throw missing();
          // The shape check below names the difference and the statement that fixes it.
          withoutIdColumn = true;
        } else if (!(rows[0]!.extra ?? '').toLowerCase().split(/\s+/).includes('auto_increment')) {
          // The extra is a list of words (`auto_increment`, `DEFAULT_GENERATED`, `INVISIBLE`): the word itself, not a text that contains it.
          throw new Error(withCode('H7', unsafeIds('its id is not AUTO_INCREMENT')));
        }

        // Everything else the backend's statements rest on (the column types, the byte-exact channel, the indexes): the same check the backend makes on first use.
        const { requireMysqlTables } = await import('@marmeon/database/internal');

        await requireMysqlTables(db, LIVE_TABLE_SHAPES, { what: 'LIVE_DRIVER=database', command: 'marmeon make:live-table' });
        if (withoutIdColumn) throw withoutId();
        break;
      }

      default:
        throw new Error(`The hints table has no check on ${String(driver satisfies never)}.`);
    }

    return this.#config.connection;
  }
}

function missing(): Error {
  return new Error(
    withCode(
      'D6',
      `The ${LIVE_HINTS_TABLE} table is missing, which LIVE_DRIVER=database needs: marmeon make:live-table && marmeon migrate.`,
    ),
  );
}

function withoutId(): Error {
  return new Error(
    withCode('D6', `The ${LIVE_HINTS_TABLE} table exists but has no id column, so LIVE_DRIVER=database cannot use it. ${FIX}`),
  );
}

function unsafeIds(why: string): string {
  return `The ${LIVE_HINTS_TABLE} table cannot serve LIVE_DRIVER=database: ${why}, so ids of pruned rows can come back and hints would be skipped. ${FIX}`;
}

/** What to do with a table of another shape. */
const FIX =
  "The table is not the one the migration of `marmeon make:live-table` creates: give it that shape, for example in a new migration that drops live_hints and creates it as that migration's up() does (its rows are short-lived hints, nothing worth keeping); if that migration never ran, drop the table and run `marmeon migrate`.";
