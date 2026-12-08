import type { CommandInput } from 'marmeon';
import { printable } from '@marmeon/core/internal';
import { sql } from 'kysely';
import { inspectionConnection } from '../migrator-connection.ts';
import { describeConnection } from '../config.ts';
import { Connections } from '../connections.ts';
import { unknownDriver } from '../supported-driver.ts';

/**
 * Shows where a connection points, the server version and its tables. The target is `describeConnection`'s text and
 * nothing else — the password, every query parameter except host/port/sslmode/application_name, and the fragment never
 * reach the output, in text or `--json`.
 */
export class DbShowCommand {
  static command = 'db:show';
  static description = 'Show the database connection and its tables';
  static usage = '[--database=<connection>] [--json]';
  static options = { database: { type: 'string' }, json: { type: 'boolean' } } as const;

  readonly #connections: Connections;

  constructor(connections: Connections) {
    this.#connections = connections;
  }

  async handle({ options, output }: CommandInput): Promise<number> {
    const name = typeof options.database === 'string' ? options.database : 'default';
    const settings = this.#connections.options(name);
    // The database as it is, also while migrations are pending: that is when one wants to look. It counts rows and reads none.
    const db = inspectionConnection(this.#connections, name);

    let version: string;

    switch (settings.driver) {
      case 'sqlite':
        version = `SQLite ${(await sql<{ v: string }>`select sqlite_version() as v`.execute(db)).rows[0]?.v}`;
        break;
      case 'pgsql':
        version = (await sql<{ v: string }>`select version() as v`.execute(db)).rows[0]?.v.split(' on ')[0] ?? 'PostgreSQL';
        break;
      case 'mysql':
        version = `MySQL ${(await sql<{ v: string }>`select @@version as v`.execute(db)).rows[0]?.v}`;
        break;
      default:
        return unknownDriver(settings);
    }

    const tables = await db.introspection.getTables();
    const found = await Promise.all(
      tables.map(async (table) => {
        // `sql.id` keeps a dot in a name; `selectFrom` would read it as a schema separator.
        // MySQL's introspector names the database as the schema: it is the connection's own, and no table of another one is listed.
        const schema = settings.driver === 'mysql' ? undefined : table.schema;
        const { count } = (
          await sql<{
            count: number;
          }>`select count(*) as count from ${schema ? sql.id(schema, table.name) : sql.id(table.name)}`.execute(db)
        ).rows[0]!;

        return { name: table.name, schema: schema ?? null, columns: table.columns.length, rows: Number(count) };
      }),
    );
    const described = describeConnection(settings);

    if (options.json === true) {
      output.json({
        format: 1,
        connection: name,
        driver: settings.driver,
        target: described.slice(settings.driver.length + 1),
        server: version,
        tables: found,
        warnings: [],
      });

      return 0;
    }

    const rows = found.map((table) => [
      printable(table.schema ? `${table.schema}.${table.name}` : table.name),
      String(table.columns),
      String(table.rows),
    ]);

    output.line(`Connection  ${name}`);
    output.line(`Target      ${described}`);
    output.line(`Server      ${version}`);
    output.line();
    if (rows.length === 0) output.line('No tables yet.');
    else output.table(['TABLE', 'COLUMNS', 'ROWS'], rows);

    return 0;
  }
}
