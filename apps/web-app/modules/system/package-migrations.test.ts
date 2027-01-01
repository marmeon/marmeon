import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tempDir } from '../../../../scripts/test/temp-dir.js';
import definition from '../../bootstrap/app.ts';

let app: TestApp;
beforeAll(async () => {
  app = await createTestApp(definition);
});
afterAll(() => app.close());

// The app shows what `marmeon check` asks of every app: the migrations of the packages it publishes from are in it.
it('has every migration of the packages it uses', async () => {
  const run = await app.command('publish', { options: { check: true } });
  expect(run.lines).toEqual(['✓ Every package you publish from has its migrations in your app']);
  expect(run.code).toBe(0);
});

// Each of the nine packages that ship tables is found by its provider and has every migration in the app.
it.each([
  '@marmeon/auth',
  '@marmeon/cache',
  '@marmeon/live',
  '@marmeon/notifications',
  '@marmeon/oauth',
  '@marmeon/queue',
  '@marmeon/search',
  '@marmeon/session',
  '@marmeon/storage',
])('has every migration of %s', async (name) => {
  const run = await app.command('publish', { args: [name], options: { check: true } });
  expect(run.lines).toEqual([`✓ Every migration of ${name} is in your app`]);
  expect(run.code).toBe(0);
});

// `marmeon-stubs.json` is what `publish` records, and what a later release of a package is compared with: for each of the nine packages
// it holds every migration of the package that the app has, with the hash of the package's file now.
it.each(['auth', 'cache', 'live', 'notifications', 'oauth', 'queue', 'search', 'session', 'storage'])(
  'records every migration of @marmeon/%s in marmeon-stubs.json',
  (directory) => {
    const appRoot = fileURLToPath(new URL('../..', import.meta.url));
    const manifest = JSON.parse(readFileSync(join(appRoot, 'marmeon-stubs.json'), 'utf8')) as {
      sets: Record<string, { files: Record<string, { stub: string; sha256: string }> }>;
    };
    const stubs = fileURLToPath(new URL(`../../../../packages/${directory}/stubs/migrations/`, import.meta.url));
    const appFiles = readdirSync(join(appRoot, 'modules'), { recursive: true, encoding: 'utf8' }).filter((path) =>
      path.endsWith('.ts'),
    );
    const expected: Record<string, { stub: string; sha256: string }> = {};
    for (const file of readdirSync(stubs).filter((name) => name.endsWith('.ts'))) {
      const migration = file.replace(/^\d{4}_\d{2}_\d{2}_\d{6}_/, '');
      const own = appFiles.filter((path) => path.replace(/^.*\//, '').replace(/^\d{4}_\d{2}_\d{2}_\d{6}_/, '') === migration);
      expect(own, file).toHaveLength(1);
      expected[`modules/${own[0]}`] = {
        stub: `stubs/migrations/${file}`,
        sha256: `sha256:${createHash('sha256')
          .update(readFileSync(join(stubs, file)))
          .digest('hex')}`,
      };
    }
    expect(manifest.sets[`@marmeon/${directory}:stubs/migrations`]?.files).toEqual(expected);
  },
);

// The web app's copy of a package migration is the package's file, byte for byte. The exception is the sign-ins table of @marmeon/auth,
// its only migration: the web app ran an older form of it and upgraded it with a migration of its own, and a migration that ran is never
// rewritten. packages/auth/src/framework-tables.test.ts proves that upgraded table equals the package's, so auth is not listed here.
const UPGRADE_HISTORY = ['create_sign_ins_table.ts'];
it.each(['cache', 'live', 'notifications', 'oauth', 'queue', 'search', 'session', 'storage'])(
  'has the migrations of @marmeon/%s as the package ships them',
  (directory) => {
    const appRoot = fileURLToPath(new URL('../..', import.meta.url));
    const stubs = fileURLToPath(new URL(`../../../../packages/${directory}/stubs/migrations/`, import.meta.url));
    const appFiles = readdirSync(join(appRoot, 'modules'), { recursive: true, encoding: 'utf8' }).filter((path) =>
      path.endsWith('.ts'),
    );
    const named = (path: string) => path.replace(/^.*\//, '').replace(/^\d{4}_\d{2}_\d{2}_\d{6}_/, '');
    const files = readdirSync(stubs).filter((name) => name.endsWith('.ts') && !UPGRADE_HISTORY.includes(named(name)));
    expect(files.length, `@marmeon/${directory} ships no migration to compare`).toBeGreaterThan(0);
    for (const file of files) {
      const own = appFiles.filter((path) => named(path) === named(file));
      expect(own, file).toHaveLength(1);
      expect(readFileSync(join(appRoot, 'modules', own[0]!), 'utf8'), file).toBe(readFileSync(join(stubs, file), 'utf8'));
    }
  },
);

const MAKE_COMMANDS = [
  ['@marmeon/cache', 'cache', 'make:cache-table'],
  ['@marmeon/session', 'session', 'make:session-table'],
  ['@marmeon/queue', 'queue', 'make:queue-table'],
  ['@marmeon/notifications', 'notifications', 'make:notifications-table'],
  ['@marmeon/storage', 'storage', 'make:uploads-table'],
  ['@marmeon/auth', 'auth', 'make:sign-ins-table'],
  ['@marmeon/live', 'live', 'make:live-table'],
  ['@marmeon/oauth', 'oauth', 'make:social-accounts-table'],
] as const;

// A make:*-table command is publish for its own package: both write the same files, into the same module (only the packages of
// the workspace are all here, so the comparison of the eight lives in this app).
it.each(MAKE_COMMANDS)(
  '%s: its make command writes the same bytes as publish, to the same path',
  async (name, directory, command) => {
    const appRoot = (): string => {
      const root = tempDir('marmeon-make-or-publish-');
      writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { [name]: 'workspace:*' } }));
      mkdirSync(join(root, 'node_modules/@marmeon'), { recursive: true });
      symlinkSync(fileURLToPath(new URL(`../../../../packages/${directory}`, import.meta.url)), join(root, 'node_modules', name));
      return root;
    };
    const published = appRoot();
    const made = appRoot();
    expect((await app.command('publish', { root: published, args: [name] })).code).toBe(0);
    expect((await app.command(command, { root: made })).code).toBe(0);
    const files = (root: string) =>
      readdirSync(join(root, 'modules'), { recursive: true, encoding: 'utf8' })
        .filter((path) => path.endsWith('.ts'))
        .sort();
    const stripped = (path: string) => path.replace(/\/\d{4}_\d{2}_\d{2}_\d{6}_/, '/');
    expect(files(made).map(stripped)).toEqual(files(published).map(stripped));
    expect(files(published).length).toBeGreaterThan(1);
    for (const [index, path] of files(published).entries()) {
      expect(readFileSync(join(made, 'modules', files(made)[index]!), 'utf8')).toBe(
        readFileSync(join(published, 'modules', path), 'utf8'),
      );
    }
    // A second run writes nothing, and ends well.
    expect((await app.command(command, { root: made })).code).toBe(0);
    expect(files(made)).toHaveLength(files(published).length);
  },
);

// The delivery proofs are the second migration of @marmeon/notifications: an app that published only the first is asked for it.
describe('the later migrations of @marmeon/notifications', () => {
  it('names the delivery proofs as missing for an app that recorded the table of the inbox alone', async () => {
    const root = tempDir('marmeon-notification-proofs-publish-');
    const name = '@marmeon/notifications';
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { [name]: 'workspace:*' } }));
    mkdirSync(join(root, 'node_modules/@marmeon'), { recursive: true });
    symlinkSync(
      realpathSync(join(fileURLToPath(new URL('../..', import.meta.url)), 'node_modules', name)),
      join(root, 'node_modules', name),
    );
    const proofs = () =>
      readdirSync(join(root, 'modules/system/migrations')).filter((file) =>
        file.endsWith('_create_notification_delivery_proofs_table.ts'),
      );

    expect((await app.command('publish', { root, args: [name] })).code).toBe(0);
    const manifestPath = join(root, 'marmeon-stubs.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      sets: Record<string, { files: Record<string, unknown> }>;
    };
    for (const path of Object.keys(manifest.sets[`${name}:stubs/migrations`]!.files)) {
      if (path.endsWith('_create_notification_delivery_proofs_table.ts'))
        delete manifest.sets[`${name}:stubs/migrations`]!.files[path];
    }
    writeFileSync(manifestPath, JSON.stringify(manifest));
    for (const file of proofs()) unlinkSync(join(root, 'modules/system/migrations', file));

    const checked = await app.command('publish', { root, args: [name], options: { check: true, module: 'system' } });
    expect(checked.code).toBe(1);
    expect(checked.lines).toEqual([
      `✗ ${name} lacks 1: create_notification_delivery_proofs_table — marmeon publish ${name} writes it`,
    ]);
    expect((await app.command('publish', { root, args: [name], options: { module: 'system' } })).code).toBe(0);
    expect(proofs()).toHaveLength(1);
  });
});

// The priority column and the batch tables of the queue are a second and a third migration of @marmeon/queue. An app that published the
// first one with `publish` sees the check ask for the others; `make:queue-table` writes and records all three, so the check has nothing to ask of it.
describe('the later migrations of @marmeon/queue', () => {
  const queueApp = (): string => {
    const root = tempDir('marmeon-queue-priority-publish-');
    const name = '@marmeon/queue';
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { [name]: 'workspace:*' } }));
    mkdirSync(join(root, 'node_modules/@marmeon'), { recursive: true });
    symlinkSync(
      realpathSync(join(fileURLToPath(new URL('../..', import.meta.url)), 'node_modules', name)),
      join(root, 'node_modules', name),
    );
    return root;
  };
  const added = (root: string) =>
    readdirSync(join(root, 'modules/system/migrations')).filter((file) => file.endsWith('_add_priority_to_jobs_table.ts'));

  const batched = (root: string) =>
    readdirSync(join(root, 'modules/system/migrations')).filter((file) => file.endsWith('_create_job_batch_tables.ts'));

  it('names the third, the batch tables, as missing for an app that recorded the first two with publish', async () => {
    const root = queueApp();
    expect((await app.command('publish', { root, args: ['@marmeon/queue'] })).code).toBe(0);
    const manifestPath = join(root, 'marmeon-stubs.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      sets: Record<string, { files: Record<string, unknown> }>;
    };
    for (const path of Object.keys(manifest.sets['@marmeon/queue:stubs/migrations']!.files)) {
      if (path.endsWith('_create_job_batch_tables.ts')) delete manifest.sets['@marmeon/queue:stubs/migrations']!.files[path];
    }
    writeFileSync(manifestPath, JSON.stringify(manifest));
    for (const file of batched(root)) unlinkSync(join(root, 'modules/system/migrations', file));
    expect(added(root)).toHaveLength(1);

    const checked = await app.command('publish', { root, args: ['@marmeon/queue'], options: { check: true, module: 'system' } });
    expect(checked.code).toBe(1);
    expect(checked.lines).toEqual([
      '✗ @marmeon/queue lacks 1: create_job_batch_tables — marmeon publish @marmeon/queue writes it',
    ]);
    expect((await app.command('publish', { root, args: ['@marmeon/queue'], options: { module: 'system' } })).code).toBe(0);
    expect(batched(root)).toHaveLength(1);
  });

  it('still writes the batch tables to an app whose own migration, in another module, is named create_job_batches_table', async () => {
    const root = queueApp();
    expect((await app.command('publish', { root, args: ['@marmeon/queue'] })).code).toBe(0);
    const manifestPath = join(root, 'marmeon-stubs.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      sets: Record<string, { files: Record<string, unknown> }>;
    };
    for (const path of Object.keys(manifest.sets['@marmeon/queue:stubs/migrations']!.files)) {
      if (path.endsWith('_create_job_batch_tables.ts')) delete manifest.sets['@marmeon/queue:stubs/migrations']!.files[path];
    }
    writeFileSync(manifestPath, JSON.stringify(manifest));
    for (const file of batched(root)) unlinkSync(join(root, 'modules/system/migrations', file));
    // An own table of another shape under the name the queue's migration does not have.
    mkdirSync(join(root, 'modules/billing/migrations'), { recursive: true });
    const own = "export default { up(schema) { schema.create('job_batches', (t) => { t.id(); t.string('title'); }); } };\n";
    writeFileSync(join(root, 'modules/billing/migrations/2026_12_01_000000_create_job_batches_table.ts'), own);

    const checked = await app.command('publish', { root, args: ['@marmeon/queue'], options: { check: true, module: 'system' } });
    expect(checked.code).toBe(1);
    expect(checked.lines).toEqual([
      '✗ @marmeon/queue lacks 1: create_job_batch_tables — marmeon publish @marmeon/queue writes it',
    ]);
    expect((await app.command('make:queue-table', { root })).code).toBe(0);
    expect(batched(root)).toHaveLength(1);
    expect(readFileSync(join(root, 'modules/billing/migrations/2026_12_01_000000_create_job_batches_table.ts'), 'utf8')).toBe(
      own,
    );
    expect(
      (await app.command('publish', { root, args: ['@marmeon/queue'], options: { check: true, module: 'system' } })).code,
    ).toBe(0);
  });

  it('is missing, by name, for an app that recorded the first with publish', async () => {
    const root = queueApp();
    expect((await app.command('publish', { root, args: ['@marmeon/queue'] })).code).toBe(0);
    // An app whose record and files hold the first migration alone.
    const manifestPath = join(root, 'marmeon-stubs.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      sets: Record<string, { files: Record<string, unknown> }>;
    };
    for (const path of Object.keys(manifest.sets['@marmeon/queue:stubs/migrations']!.files)) {
      if (/_(add_priority_to_jobs_table|create_job_batch_tables)\.ts$/.test(path))
        delete manifest.sets['@marmeon/queue:stubs/migrations']!.files[path];
    }
    writeFileSync(manifestPath, JSON.stringify(manifest));
    for (const file of [...added(root), ...batched(root)]) unlinkSync(join(root, 'modules/system/migrations', file));
    expect(added(root)).toEqual([]);

    const checked = await app.command('publish', { root, args: ['@marmeon/queue'], options: { check: true, module: 'system' } });
    expect(checked.code).toBe(1);
    expect(checked.lines).toEqual([
      '✗ @marmeon/queue lacks 2: add_priority_to_jobs_table, create_job_batch_tables — marmeon publish @marmeon/queue writes them',
    ]);
    // publish writes the missing ones alone, behind the files of the app.
    expect((await app.command('publish', { root, args: ['@marmeon/queue'], options: { module: 'system' } })).code).toBe(0);
    expect(added(root)).toHaveLength(1);
    expect(batched(root)).toHaveLength(1);
    expect(
      (await app.command('publish', { root, args: ['@marmeon/queue'], options: { check: true, module: 'system' } })).code,
    ).toBe(0);
  });

  it('is nothing the check asks of an app that wrote its queue tables with make:queue-table, which records all three', async () => {
    const root = queueApp();
    expect((await app.command('make:queue-table', { root })).code).toBe(0);
    expect(added(root)).toHaveLength(1);
    expect(batched(root)).toHaveLength(1);
    const manifest = JSON.parse(readFileSync(join(root, 'marmeon-stubs.json'), 'utf8')) as {
      sets: Record<string, { files: Record<string, unknown> }>;
    };
    expect(Object.keys(manifest.sets['@marmeon/queue:stubs/migrations']!.files)).toHaveLength(3);
    expect(await app.command('publish', { root, options: { check: true } })).toMatchObject({
      code: 0,
      lines: ['✓ Every package you publish from has its migrations in your app'],
    });
    expect(await app.command('publish', { root, args: ['@marmeon/queue'], options: { check: true } })).toMatchObject({
      code: 0,
      lines: ['✓ Every migration of @marmeon/queue is in your app'],
    });
  });
});

// In an app that has the tables it ends with 0 and writes nothing, the record included, though this app installs the packages by
// workspace:*.
it.each(MAKE_COMMANDS.map(([name, , command]) => [name, command] as const))(
  'has nothing left for the make command of %s',
  async (name, command) => {
    const root = tempDir('marmeon-web-app-tables-');
    const source = fileURLToPath(new URL('../..', import.meta.url));
    cpSync(join(source, 'modules'), join(root, 'modules'), { recursive: true });
    cpSync(join(source, 'package.json'), join(root, 'package.json'));
    cpSync(join(source, 'marmeon-stubs.json'), join(root, 'marmeon-stubs.json'));
    mkdirSync(join(root, 'node_modules/@marmeon'), { recursive: true });
    symlinkSync(realpathSync(join(source, 'node_modules', name)), join(root, 'node_modules', name));
    const run = await app.command(command, { root });
    expect(run.lines.filter((line) => !line.endsWith('is there — skipped'))).toEqual([
      `✓ Nothing to publish — every migration of ${name} is in your app`,
    ]);
    expect(run.code).toBe(0);
    expect(readFileSync(join(root, 'marmeon-stubs.json'), 'utf8')).toBe(readFileSync(join(source, 'marmeon-stubs.json'), 'utf8'));
  },
);

// The nine packages declare their directory on their provider. The reader that assigns a declaration to a package is tested in the
// database package; this app shows what the framework's providers declare: always `stubs/migrations`, into `system`.
it("has every provider that declares migrations be one of the framework's, from stubs/migrations into system", async () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  // The back office package is a fixture the app publishes from into a module of its own (`back-office/back-office-package.test.ts`), not one of the framework's.
  const declared = app.application.providers.flatMap((Provider) =>
    Provider.migrations !== undefined && Provider.name !== 'BackOfficeServiceProvider'
      ? [{ provider: Provider.name, ...Provider.migrations }]
      : [],
  );
  expect(declared.map((entry) => entry.provider).sort()).toEqual([
    'AuthServiceProvider',
    'CacheServiceProvider',
    'LiveServiceProvider',
    'NotificationServiceProvider',
    'OAuthServiceProvider',
    'QueueServiceProvider',
    'SearchServiceProvider',
    'SessionServiceProvider',
    'StorageServiceProvider',
  ]);
  const claimed: string[] = [];
  // @marmeon/search has no make command: `publish` is the only way to its migration.
  for (const name of [...MAKE_COMMANDS.map(([name]) => name), '@marmeon/search']) {
    const packageDirectory = realpathSync(join(root, 'node_modules', name));
    const entry = declared.find((candidate) => fileURLToPath(candidate.from).startsWith(`${packageDirectory}${sep}`));
    expect(entry, name).toBeDefined();
    claimed.push(entry!.provider);
    expect(entry!.module, name).toBe('system');
    expect(entry!.from.protocol).toBe('file:');
    expect(fileURLToPath(entry!.from), name).toBe(join(packageDirectory, 'stubs/migrations'));
    expect(readdirSync(entry!.from).filter((file) => file.endsWith('.ts')).length, name).toBeGreaterThan(0);
  }
  expect(claimed.sort()).toEqual(declared.map((entry) => entry.provider).sort());
});
