import { Application } from '@marmeon/core';
import { withCode } from '@marmeon/core/internal';
import type { HealthCheck } from '@marmeon/core';
import { LiveConfig } from './config.ts';
import { DATABASE_LIVE_DRIVERS, LIVE_DATABASE_DRIVER, LIVE_HINTS_TABLE, LIVE_TABLE_SHAPES } from './database.ts';

/**
 * Readiness: the `live_hints` table counts its ids the way the poller needs — `AUTOINCREMENT` on SQLite, an identity (or serial) column
 * on Postgres, `AUTO_INCREMENT` on MySQL (whose table must then be exactly the one the migration creates). A plain SQLite rowid table hands out the id of a pruned row again, and the poller would take the new row for one it
 * has read. A missing table is reported here with the command that creates it (a missing column is the schema requirement's finding); a
 * table whose definition cannot be read fails the check. Registered by the `LiveServiceProvider` for `LIVE_DRIVER=database`.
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
    const { requireDriver } = await import('@marmeon/database/internal');
    const connections = this.#app.container.make(Connections);
    const driver = requireDriver(connections.options(this.#config.connection).driver, DATABASE_LIVE_DRIVERS, LIVE_DATABASE_DRIVER);
    const db = connections.get(this.#config.connection);
    switch (driver) {
      case 'sqlite': {
        const { rows } = await sql<{ sql: string | null }>`select sql from sqlite_master where type = 'table' and name = ${LIVE_HINTS_TABLE}`.execute(db);
        if (rows.length === 0) throw missing();
        if (!/\bAUTOINCREMENT\b/i.test(rows[0]!.sql ?? '')) throw new Error(withCode('H7', unsafeIds('its id is not AUTOINCREMENT')));
        break;
      }
      case 'pgsql': {
        const { rows } = await sql<{ is_identity: string; column_default: string | null }>`select is_identity, column_default from information_schema.columns
          where table_schema = current_schema() and table_name = ${LIVE_HINTS_TABLE} and column_name = 'id'`.execute(db);
        if (rows.length === 0) throw missing();
        if (rows[0]!.is_identity !== 'YES' && !rows[0]!.column_default?.startsWith('nextval(')) throw new Error(withCode('H7', unsafeIds('its id is neither an identity nor a serial column')));
        break;
      }
      case 'mysql': {
        const { rows } = await sql<{ extra: string | null }>`select extra as extra from information_schema.columns
          where table_schema = database() and table_name = ${LIVE_HINTS_TABLE} and column_name = 'id'`.execute(db);
        if (rows.length === 0) throw missing();
        // The extra is a list of words (`auto_increment`, `DEFAULT_GENERATED`, `INVISIBLE`): the word itself, not a text that contains it.
        if (!(rows[0]!.extra ?? '').toLowerCase().split(/\s+/).includes('auto_increment')) throw new Error(withCode('H7', unsafeIds('its id is not AUTO_INCREMENT')));
        // Everything else the backend's statements rest on (the column types, the byte-exact channel, the indexes): the same check the backend makes on first use.
        const { requireMysqlTables } = await import('@marmeon/database/internal');
        await requireMysqlTables(db, LIVE_TABLE_SHAPES, { what: 'LIVE_DRIVER=database', command: 'marmeon make:live-table' });
        break;
      }
      default:
        throw new Error(`The hints table has no check on ${String(driver satisfies never)}.`);
    }
    return this.#config.connection;
  }
}

function missing(): Error {
  return new Error(withCode('D6', `The ${LIVE_HINTS_TABLE} table is missing, which LIVE_DRIVER=database needs: marmeon make:live-table && marmeon migrate.`));
}

function unsafeIds(why: string): string {
  return `The ${LIVE_HINTS_TABLE} table cannot serve LIVE_DRIVER=database: ${why}, so ids of pruned rows can come back and hints would be skipped. Drop the table and create it again from the migration of \`marmeon make:live-table\` (marmeon migrate).`;
}
