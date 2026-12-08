import { Application } from '@marmeon/core';
import type { CommandInput } from 'marmeon';

/** The migration the command copies — a real file, so the store tests run exactly what apps get. */
export const SESSIONS_MIGRATION = new URL('../../stubs/migrations/0001_01_01_000000_create_sessions_table.ts', import.meta.url);

/**
 * `marmeon make:session-table [--module=system]`: writes the migration of the `database` session driver's table into an app
 * module (the table is the app's, `db:types` sees it like any other). Then `marmeon migrate`.
 */
export class MakeSessionTableCommand {
  static command = 'make:session-table';
  static description = 'Create the migration for the database session driver (sessions)';
  static usage = '[--module=system]';
  static options = { module: { type: 'string', short: 'm' } } as const;

  readonly #app: Application;

  constructor(app: Application) {
    this.#app = app;
  }

  async handle(input: CommandInput): Promise<number> {
    const [{ publishOwnMigrations }, { SessionServiceProvider }] = await Promise.all([
      import('@marmeon/database/internal'),
      import('../provider.ts'),
    ]);

    return publishOwnMigrations(input, new URL('../../', import.meta.url), SessionServiceProvider, this.#app.providers);
  }
}
