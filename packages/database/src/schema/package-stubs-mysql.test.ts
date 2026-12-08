import { existsSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { check, planOf } from './plan.ts';

// The migrations the framework's packages publish into an app, and the kit migrations `make:auth` writes, pass the MySQL plan check:
// one that fails it stops every pending migration of the app, its own and the app's, before the first statement. A step that raw SQL leaves
// out on MySQL (`mysql: null`) passes by design; what the database itself refuses on MySQL is checked when the migration runs.
const packages = new URL('../../../', import.meta.url);

/** Every `migrations` directory below `directory`, with the migrations in it. */
function migrationsBelow(directory: URL): { path: string; url: URL }[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory()) return [];
    const child = new URL(`${entry.name}/`, directory);

    if (entry.name !== 'migrations')
      return migrationsBelow(child).map((found) => ({ ...found, path: `${entry.name}/${found.path}` }));

    return readdirSync(child)
      .filter((file) => file.endsWith('.ts'))
      .map((file) => ({ path: `migrations/${file}`, url: new URL(file, child) }));
  });
}

// The shape of `packages/*/stubs/**/migrations/*.ts`: the files of `stubs/migrations` are named by package and file, the kit's by their path in the stubs.
const stubs = readdirSync(packages, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(new URL(`${entry.name}/stubs/`, packages)))
  .flatMap((entry) =>
    migrationsBelow(new URL(`${entry.name}/stubs/`, packages)).map((found) => ({
      name: `${entry.name}/${found.path.replace(/^migrations\//, '')}`,
      url: found.url,
    })),
  );

// The passkeys migration of an app made earlier: its unique `credential_id` of 1400 characters is longer than MySQL indexes, and Marmeon refuses
// it by name before the first statement. A new app has the migration with the hash.
const KNOWN_MYSQL_REFUSALS = ['auth/react/modules/auth/migrations/0001_01_01_000005_create_passkeys_table.ts'];

describe('the migrations of the packages on MySQL', () => {
  it('finds the stub migrations, the search table among them', () => {
    expect(stubs.map((stub) => stub.name)).toContain('search/0001_01_01_000000_create_search_documents_table.ts');
  });

  it('finds the kit migrations of a new app, the passkeys table with the id hash among them', () => {
    expect(stubs.map((stub) => stub.name)).toContain(
      'auth/react/modules/auth/migrations/0001_01_01_000009_create_passkeys_with_id_hash_table.ts',
    );
  });

  it.each(stubs.filter((stub) => !KNOWN_MYSQL_REFUSALS.includes(stub.name)).map((stub) => [stub.name, stub.url] as const))(
    'passes the plan check: %s',
    async (name, url) => {
      const migration = (await import(/* @vite-ignore */ url.href)).default;

      expect(() => check('mysql', planOf(migration, 'up', name))).not.toThrow();
    },
  );

  it.each(KNOWN_MYSQL_REFUSALS)('is refused with D18, as the list says: %s', async (name) => {
    const stub = stubs.find((candidate) => candidate.name === name);

    expect(stub, `${name} is shipped`).toBeDefined();
    const migration = (await import(/* @vite-ignore */ stub!.url.href)).default;

    expect(() => check('mysql', planOf(migration, 'up', name))).toThrow(
      /^\[marmeon:D18\] .*"passkeys_credential_id_unique" 5600 bytes wide on MySQL, which allows 3072/s,
    );
  });
});
