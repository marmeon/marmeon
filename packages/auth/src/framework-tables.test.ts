import { copyFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Application, ModuleDefinition } from '@marmeon/core';
import { Migrator, type Connections, type ProjectedTable } from '@marmeon/database';
import { projectApp, TypeGenerator } from '@marmeon/database/internal';
import { beforeAll, describe, expect, it } from 'vitest';
import { tempDir, workspaceTempDir } from '../../../scripts/test/temp-dir.js';
import { newAppKit } from './__fixtures__/kit.ts';
import { REPLACED_MIGRATIONS } from './make-auth.ts';
import { describeTable, kinds, open } from './__fixtures__/schema-compare.ts';

// The framework's tables as a new app gets them (the starter's auth migrations, and the migration of each `make:*-table` command) against
// the tables of `apps/web-app`, which came from the first stubs and a series of upgrades. A table that differs is a finding, not a reason to
// compare less.

const repo = new URL('../../../', import.meta.url);
/** The migrations of the starter kit of a new app, which `make:auth` copies into `modules/auth`; made in `beforeAll`. */
let AUTH: URL;

beforeAll(() => {
  AUTH = newAppKit();
});
/**
 * The files each `make:*-table` command copies into `modules/system`, found in the stubs of its package (these packages are no dependency of
 * this one), in the order of their stamps: a package ships one or more.
 */
const SYSTEM = ['cache', 'session', 'queue', 'notifications', 'storage'].flatMap((name) => {
  const directory = new URL(`../../${name}/stubs/migrations/`, import.meta.url);
  const files = readdirSync(directory)
    .filter((file) => file.endsWith('.ts'))
    .sort();

  if (files.length === 0) throw new Error(`${name} ships no migration in stubs/migrations.`);

  return files.map((file) => new URL(file, directory));
});

/** What the migrations of the `make:*-table` commands ask of the configuration to pick their connection: everything on `default`. */
const defaultConnections = { driver: 'memory', connection: 'default', connections: {}, failed: { driver: 'memory' } };

const appOf = (root: string, directories: { auth: string; system: string }): Application =>
  ({
    root,
    modules: [
      { name: 'auth', migrations: directories.auth },
      { name: 'system', migrations: directories.system },
    ] as ModuleDefinition[],
    container: { has: () => false, make: () => defaultConnections },
  }) as unknown as Application;

/** The web app, read from where it lies in the repository. Its projection is written to a directory of its own. */
function webApp(): Application {
  return appOf(workspaceTempDir('marmeon-framework-tables-'), {
    auth: fileURLToPath(new URL('apps/web-app/modules/auth/migrations', repo)),
    system: fileURLToPath(new URL('apps/web-app/modules/system/migrations', repo)),
  });
}

/** A new app: the migrations of the kit in `modules/auth`, one file per command in `modules/system`, each with a timestamp as `publish` names it. */
function newApp(): Application {
  const root = realpathSync(tempDir('marmeon-framework-tables-'));

  // The copies import the packages of the framework, as they do in an app.
  symlinkSync(fileURLToPath(new URL('apps/web-app/node_modules', repo)), join(root, 'node_modules'), 'dir');
  const auth = join(root, 'modules/auth/migrations');
  const system = join(root, 'modules/system/migrations');

  mkdirSync(auth, { recursive: true });
  mkdirSync(system, { recursive: true });
  for (const file of readdirSync(AUTH).filter((name) => name.endsWith('.ts')))
    copyFileSync(new URL(file, AUTH), join(auth, file));
  SYSTEM.forEach((url, i) =>
    copyFileSync(
      url,
      join(
        system,
        /^\d{4}_\d{2}_\d{2}_\d{6}_/.test(basename(url.pathname))
          ? basename(url.pathname)
          : `2026_01_01_${String(i).padStart(6, '0')}_${basename(url.pathname)}`,
      ),
    ),
  );

  return appOf(root, { auth, system });
}

const byName = <T extends { name: string }>(entries: readonly T[]): T[] =>
  [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

/**
 * The tables of the projection. Columns and indexes are sorted by name: an upgrade that makes a column again (the remember-me selector of
 * `sign_ins`, as a secret) puts it last, and a table is the same whatever the order of its columns.
 */
async function tablesOf(app: Application): Promise<Record<string, ProjectedTable>> {
  await projectApp(app);
  const { tables } = JSON.parse(readFileSync(join(app.root, '.marmeon/schema.json'), 'utf8')) as {
    tables: Record<string, ProjectedTable>;
  };

  return Object.fromEntries(
    Object.entries(tables).map(([name, table]) => [
      name,
      { ...table, columns: byName(table.columns), indexes: byName(table.indexes) },
    ]),
  );
}

/** The text of each entry of an interface in the generated declaration, by the name it declares. */
function entriesOf(source: string, name: string): Map<string, string> {
  const lines = source.split('\n');
  const start = lines.indexOf(`  interface ${name} {`);
  const entries = new Map<string, string>();

  if (start < 0) return entries;
  let current: string[] = [];

  for (const line of lines.slice(start + 1)) {
    if (line === '  }') break;
    current.push(line);
    if (line === '    };') {
      const key = current.find((text) => /^ {4}\S.*: \{$/.test(text))!;
      // Columns in the same order, for the reason given at `tablesOf`.
      const columns = current.filter((text) => /^ {6}\S/.test(text)).sort();

      entries.set(
        key.trim().replace(/: \{$/, ''),
        [...current.filter((text) => !/^ {6}\S/.test(text)).slice(0, -1), ...columns, '    };'].join('\n'),
      );
      current = [];
    }
  }

  return entries;
}

async function declarationsOf(app: Application, driver: 'sqlite' | 'pgsql') {
  const connections = { options: () => ({ driver }) } as unknown as Connections;
  const { source } = await new TypeGenerator(app, connections, new Migrator(app, connections)).render();

  return { tables: entriesOf(source, 'Tables'), relations: entriesOf(source, 'Relations') };
}

/** What `users` is in a new app: the web app has columns of its own (`avatar_path`) besides these. */
const OWN_TO_WEB_APP = ['users'];

/**
 * `passkeys` of the web app is upgrade history, the table of an existing app: a unique `credential_id`. A new app has the migration with
 * `credential_id_hash`, which is unique instead. Every other column, index and key is the same, and these tests assert exactly that difference.
 */
const HASHED = 'passkeys';
const UNIQUE_ID = 'passkeys_credential_id_unique';
const UNIQUE_HASH = 'passkeys_credential_id_hash_unique';

describe('the framework tables of a new app and of the web app', () => {
  it('differ by one replaced kit migration only', () => {
    expect(
      [...REPLACED_MIGRATIONS],
      'a new pair of REPLACED_MIGRATIONS is an exception to CONTRIBUTING rule 6 (an updated database is identical to a new one): pin its exact difference here, then extend this list',
    ).toEqual([['create_passkeys_table', 'create_passkeys_with_id_hash_table']]);
  });

  it('have the same columns, indexes, keys and secret marks in the projection', async () => {
    const [web, fresh] = [await tablesOf(webApp()), await tablesOf(newApp())];

    expect(Object.keys(fresh)).toEqual(
      expect.arrayContaining([
        'users',
        'email_changes',
        'sign_ins',
        'passkeys',
        'personal_access_tokens',
        'cache',
        'sessions',
        'jobs',
        'job_batches',
        'job_batch_members',
        'job_results',
        'notifications',
        'notification_delivery_proofs',
        'temporary_uploads',
      ]),
    );
    expect(Object.keys(fresh), 'remember_tokens is in neither').not.toContain('remember_tokens');
    expect(Object.keys(web)).not.toContain('remember_tokens');
    for (const [name, table] of Object.entries(fresh)) {
      expect(web[name], `${name} is in the web app`).toBeDefined();
      if (OWN_TO_WEB_APP.includes(name)) {
        for (const column of table.columns)
          expect(
            web[name]!.columns.find((candidate) => candidate.name === column.name),
            `${name}.${column.name}`,
          ).toEqual(column);
        expect(web[name]!.columns.map((column) => column.name)).toEqual(expect.arrayContaining(['locale', 'avatar_path']));
        continue;
      }

      if (name === HASHED) {
        const hash = table.columns.filter((column) => column.name === 'credential_id_hash');

        expect(hash).toEqual([
          expect.objectContaining({
            nullable: false,
            secret: false,
            type: { sqlite: 'varchar(64)', pgsql: 'varchar(64)', mysql: 'varchar(64)' },
          }),
        ]);
        expect(table.indexes).toEqual([{ name: UNIQUE_HASH, columns: ['credential_id_hash'], unique: true }]);
        expect(web[name]!.indexes).toEqual([{ name: UNIQUE_ID, columns: ['credential_id'], unique: true }]);
        expect(table.uniques).toEqual([['id'], ['credential_id_hash']]);
        expect(web[name]!.uniques).toEqual([['id'], ['credential_id']]);
        // `credential_id` itself is a plain column in the new app.
        expect(
          {
            ...table,
            columns: table.columns.filter((column) => column.name !== 'credential_id_hash'),
            indexes: web[name]!.indexes,
            uniques: web[name]!.uniques,
          },
          name,
        ).toEqual(web[name]);
        continue;
      }

      expect(web[name], name).toEqual(table);
    }
  });

  it('are declared by the same text in database.d.ts, table by table and relation by relation', async () => {
    const [web, fresh] = [await declarationsOf(webApp(), 'sqlite'), await declarationsOf(newApp(), 'sqlite')];

    expect(fresh.tables.size).toBeGreaterThan(10);
    for (const [name, text] of fresh.tables) {
      if (OWN_TO_WEB_APP.includes(name)) continue;
      if (name === HASHED) {
        const [ours, theirs] = [text.split('\n'), web.tables.get(name)!.split('\n')];

        expect(
          ours.filter((line) => !theirs.includes(line)),
          name,
        ).toEqual(['     * Unique: credential_id_hash.', '      credential_id_hash: string;']);
        expect(
          theirs.filter((line) => !ours.includes(line)),
          name,
        ).toEqual(['     * Unique: credential_id.']);
        expect(ours, name).toHaveLength(theirs.length + 1);
        continue;
      }

      expect(web.tables.get(name), name).toBe(text);
    }

    expect([...fresh.relations.keys()]).toEqual(expect.arrayContaining(['users', 'sign_ins']));
    for (const [name, text] of fresh.relations) {
      // The web app also has tables of its own that point at `users` (the linked provider accounts): its `users` has those relations besides these.
      if (OWN_TO_WEB_APP.includes(name)) {
        const freshLines = text.split('\n').filter((candidate) => candidate.trim() !== '');
        const webLines = (web.relations.get(name) ?? '').split('\n').filter((candidate) => candidate.trim() !== '');

        for (const line of freshLines) expect(webLines, `relations of ${name}: ${line.trim()}`).toContain(line);
        // Exactly the linked provider accounts, so that a stray or lost relation of `users` in the web app does not pass unnoticed.
        expect(
          webLines.filter((line) => !freshLines.includes(line)).map((line) => line.trim().split(':')[0]),
          `relations of ${name} beyond the kit's`,
        ).toEqual(['social_accounts']);
        continue;
      }

      expect(web.relations.get(name), `relations of ${name}`).toBe(text);
    }
  });

  // Two apps are migrated, one after the other, each with dozens of statements; on a busy machine that is well over the default 5 s.
  describe.each(kinds)('in the database on %s', { timeout: 30_000 }, (kind) => {
    it('are the same tables, with the same columns, indexes and constraints', async () => {
      const [webApplication, freshApplication] = [webApp(), newApp()];
      const [web, fresh] = [await open(kind, true), await open(kind, true)];

      try {
        await new Migrator(webApplication, web.connections).migrate();
        await new Migrator(freshApplication, fresh.connections).migrate();
        const tableNames = async (connections: Connections) =>
          (await connections.get<any>().introspection.getTables())
            .map((table: { name: string }) => table.name)
            .filter((name: string) => name !== 'migrations');
        const names = await tableNames(fresh.connections);

        expect(names).toEqual(expect.arrayContaining(['users', 'email_changes', 'sign_ins', 'sessions', 'temporary_uploads']));
        expect(names, 'remember_tokens is in neither').not.toContain('remember_tokens');
        expect(await tableNames(web.connections)).not.toContain('remember_tokens');
        for (const name of names) {
          const [ours, theirs] = [await describeTable(fresh.connections, name), await describeTable(web.connections, name)];

          if (OWN_TO_WEB_APP.includes(name)) {
            // Every column of the new app is in the web app, which has its own besides.
            for (const column of ours.columns) expect(theirs.columns, `${name}: ${column}`).toContain(column);
            continue;
          }

          if (name === HASHED) {
            // Postgres also names the `not null` of the new column among the constraints.
            const swapped = (names?: string[], more: string[] = []) =>
              names && [...names.map((entry) => (entry === UNIQUE_ID ? UNIQUE_HASH : entry)), ...more].sort();

            expect(ours.columns.filter((column) => column.startsWith('credential_id_hash:'))).toHaveLength(1);
            expect(
              { ...ours, columns: ours.columns.filter((column) => !column.startsWith('credential_id_hash:')) },
              name,
            ).toEqual({
              ...theirs,
              indexes: swapped(theirs.indexes),
              constraints: swapped(theirs.constraints, ['passkeys_credential_id_hash_not_null']),
            });
            continue;
          }

          expect(theirs, name).toEqual(ours);
        }
      } finally {
        await fresh.drop();
        await web.drop();
      }
    });
  });
});
