import { pathToFileURL } from 'node:url';
import { Application } from '@marmeon/core';
import type { CommandInput } from '../command.ts';
import { safeRedactor } from '../load.ts';
import { ownFile, packageEntry } from '../own-package.ts';

/** What `@marmeon/database/internal` offers this command — found in the app, since the CLI does not depend on the package. */
interface DatabaseInternals {
  projectApp(app: Application): Promise<{ path: string; migrations: number; tables: number; written: boolean; stale: boolean }>;
}

/**
 * Computes the schema the app's migrations describe and keeps it in `.marmeon/schema.json` (`@marmeon/database`; an app without it
 * has nothing to do unless a module has migrations). A step of `marmeon build`, which runs it, so a migration whose plan cannot be projected stops the build instead of the deploy.
 * See docs/deployment.md#building-and-starting.
 */
export class SchemaProjectCommand {
  static command = 'schema:project';
  static description = 'Write the schema the migrations describe to .marmeon/schema.json';
  static hidden = true;
  /** Registers the modules and boots nothing, like `route:types` — `marmeon build` runs it without secrets. */
  static boots = 'build' as const;

  readonly #app: Application;

  constructor(app: Application) {
    this.#app = app;
  }

  async handle({ output, root }: CommandInput): Promise<number> {
    // Only the app's node_modules chain counts: `require.resolve` also searches NODE_PATH, which pnpm's shims point at the store.
    const own = ownFile(root, '@marmeon/database', '@marmeon/database/internal');
    const migrations = this.#app.modules.some((module) => (module as { migrations?: unknown }).migrations);

    if (own && 'refused' in own) {
      const message = safeRedactor(this.#app).text(own.refused.message);

      // An app without migrations has nothing to project, so it must still build.
      if (!migrations) {
        output.warn(message);

        return 0;
      }

      output.error(message);

      return 1;
    }

    if (own && 'unresolved' in own) {
      if (!migrations) return 0;
      output.error(`A module has migrations, so they must be projected: ${own.unresolved}`);

      return 1;
    }

    if (!own) {
      // Without the package nothing reads a schema, unless a module brings migrations: those must be projected.
      if (!migrations) return 0;
      output.error(
        'A module has migrations, but @marmeon/database is not installed in this app, so they cannot be projected: marmeon add database (if the app does not boot yet: pnpm add -E @marmeon/database@<version of your app>).',
      );

      return 1;
    }

    const { projectApp } = (await import(pathToFileURL(own.file).href)) as DatabaseInternals;

    try {
      const projected = await projectApp(this.#app);

      if (projected.stale) {
        output.error(
          `${projected.path} cannot be written here, and an earlier one remains that a start would read: remove ${projected.path} or make .marmeon writable.`,
        );

        return 1;
      }

      if (projected.written)
        output.success(
          `Projected ${projected.tables} table${projected.tables === 1 ? '' : 's'} of ${projected.migrations} migration${projected.migrations === 1 ? '' : 's'} → ${projected.path}`,
        );
      else
        output.warn(
          `Projected ${projected.tables} tables of ${projected.migrations} migrations, but ${projected.path} cannot be written here (and none exists): a start computes them itself.`,
        );

      return 0;
    } catch (error) {
      output.error(safeRedactor(this.#app).text(error instanceof Error ? error.message : String(error)));

      return 1;
    }
  }
}

/** Whether `name` (default `@marmeon/database`) is installed for the app at `root`, in its `node_modules` or one above. */
export function hasPackage(root: string, name = '@marmeon/database'): boolean {
  return packageEntry(root, name) !== undefined;
}
