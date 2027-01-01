import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { resolveFirst } from './manifest.ts';

/** A migration as `publish` and the migrator know it: its name is the file name without timestamp and extension. */
const MIGRATION = /^\d{4}_\d{2}_\d{2}_\d{6}_([a-z0-9_]+)\.(?:ts|js|mts|mjs)$/;

/** The entries of `directory`, none when it is not there or is no folder; any other failure is thrown. */
function entries(directory: string): string[] {
  try {
    return readdirSync(directory).sort();
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return [];
    throw error;
  }
}

const migrationNames = (directory: string): string[] =>
  entries(directory).flatMap((file) => {
    const match = MIGRATION.exec(file);

    return match ? [match[1]!] : [];
  });

/** Whether nothing is at `path`: `false` also when that cannot be examined. */
function isAbsent(path: string): boolean {
  try {
    lstatSync(path);

    return false;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT';
  }
}

/**
 * The migrations the installed package `name` ships that no module of the app has, by name as `marmeon publish` compares them. It reads
 * file names only and imports nothing. A folder that cannot be read gives none, because an unread folder may hold the migration.
 */
export function lackingMigrations(root: string, name: string): string[] {
  try {
    const directory = resolveFirst(root, name, root)?.dir;

    if (directory === undefined) return [];
    const shipped = migrationNames(join(directory, 'stubs/migrations'));

    if (shipped.length === 0) return [];
    const modules = join(root, 'modules');
    const present = new Set(entries(modules).flatMap((module) => migrationNames(join(modules, module, 'migrations'))));

    return shipped.filter((migration) => !present.has(migration));
  } catch {
    return [];
  }
}

/** The line that names what {@link lackingMigrations} finds and the command that copies it, or `undefined` when nothing is lacking. */
export function migrationHint(root: string, name: string): string | undefined {
  const lacking = lackingMigrations(root, name);

  if (lacking.length === 0) return undefined;
  const missing = `  Not in modules/*/migrations: ${lacking.join(', ')}.`;

  // `make:auth` looks for create_sign_ins_table only in modules/auth: after a publish into `system` it would create the table twice.
  // With a modules/auth it refuses and offers only `--force`, which overwrites the app's sign-in: then it is not named, and the
  // migration goes where a later `make:auth --force` finds it.
  const auth = name === '@marmeon/auth';

  if (auth && isAbsent(join(root, 'modules/auth')))
    return `${missing} Run \`marmeon make:auth\` for the auth module, which brings it, or \`marmeon publish ${name}\` if you write the sign-in yourself. Do not run both.`;

  return `${missing} If your app uses the database tables of this package, run \`marmeon publish ${name}${auth ? ' --module=auth' : ''}\`.`;
}
