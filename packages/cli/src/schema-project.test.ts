import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { marmeon, repo } from './__fixtures__/cli.js';
import { tempDir } from '../../../scripts/test/temp-dir.js';

describe('marmeon schema:project (the schema projection of the migrations)', { timeout: 60_000 }, () => {
  const blank = join(repo, 'apps/blank-app');

  function app(): string {
    const dir = realpathSync(tempDir('marmeon-project-'));

    cpSync(blank, dir, {
      recursive: true,
      filter: (source) =>
        !/[/\\](node_modules|\.marmeon|storage|dist)([/\\]|$)/.test(source.slice(blank.length)) && !/[/\\]\.env$/.test(source),
    });
    symlinkSync(join(blank, 'node_modules'), join(dir, 'node_modules'), 'dir');
    mkdirSync(join(dir, 'storage'));

    return dir;
  }

  it('writes .marmeon/schema.json with the tables of the migrations, and is hidden from the list', () => {
    const dir = app();
    const { code, stdout } = marmeon(dir, ['schema:project']);

    expect(code).toBe(0);
    expect(stdout).toContain('→ .marmeon/schema.json');
    const file = JSON.parse(readFileSync(join(dir, '.marmeon/schema.json'), 'utf8')) as {
      format: number;
      migrations: unknown[];
      tables: Record<string, unknown>;
    };

    expect(file.format).toBe(3);
    expect(file.migrations).toHaveLength(6);
    expect(Object.keys(file.tables)).toEqual([
      'jobs',
      'failed_jobs',
      'notifications',
      'live_hints',
      'job_batches',
      'job_batch_members',
      'job_results',
      'notification_delivery_proofs',
    ]);
    expect(marmeon(dir, ['list']).stdout).not.toContain('schema:project');
  });

  it('stops marmeon build when two migrations create the same table', () => {
    const dir = app();

    writeFileSync(
      join(dir, 'modules/system/migrations/2026_10_04_000000_create_jobs_again.ts'),
      "export default { up(schema) { schema.create('jobs', (t) => { t.id(); }); } };\n",
    );
    const { code, stderr } = marmeon(dir, ['build', '--no-typecheck']);

    expect(code).toBe(1);
    expect(stderr).toContain('creates table "jobs"');
    expect(stderr).toContain('Not built: marmeon schema:project failed');
    expect(existsSync(join(dir, 'dist'))).toBe(false);
    expect(existsSync(join(dir, '.marmeon/schema.json'))).toBe(false);
  });

  it('masks a secret that the error of a migration quotes', () => {
    const dir = app();

    writeFileSync(
      join(dir, 'modules/system/migrations/2026_10_04_000000_broken.ts'),
      "throw new Error('cannot reach postgres://u:s3cret@h/db');\n",
    );
    const { code, stdout, stderr } = marmeon(dir, ['schema:project']);

    expect(code).toBe(1);
    expect(stdout + stderr).toContain('cannot reach');
    expect(stdout + stderr).not.toContain('s3cret');
  });

  /** A copy of the blank app whose `node_modules` has every package but `@marmeon/database`. */
  function appWithoutDatabase(migrations: boolean, dir = realpathSync(tempDir('marmeon-project-'))): string {
    cpSync(blank, dir, {
      recursive: true,
      filter: (source) =>
        !/[/\\](node_modules|\.marmeon|storage|dist)([/\\]|$)/.test(source.slice(blank.length)) && !/[/\\]\.env$/.test(source),
    });
    mkdirSync(join(dir, 'node_modules/@marmeon'), { recursive: true });
    for (const entry of readdirSync(join(blank, 'node_modules')))
      if (entry !== '@marmeon') symlinkSync(join(blank, 'node_modules', entry), join(dir, 'node_modules', entry));
    for (const entry of readdirSync(join(blank, 'node_modules/@marmeon')))
      if (entry !== 'database')
        symlinkSync(join(blank, 'node_modules/@marmeon', entry), join(dir, 'node_modules/@marmeon', entry));
    mkdirSync(join(dir, 'storage'));
    if (!migrations)
      writeFileSync(
        join(dir, 'modules/system/index.ts'),
        "import { defineModule } from '@marmeon/core';\nexport default defineModule({ name: 'system' });\n",
      );

    return dir;
  }

  it('does nothing in an app without @marmeon/database and without migrations', () => {
    const dir = appWithoutDatabase(false);
    const { code } = marmeon(dir, ['schema:project']);

    expect(code).toBe(0);
    expect(existsSync(join(dir, '.marmeon/schema.json'))).toBe(false);
  });

  it('fails in an app with migrations but without @marmeon/database, and says what to add', () => {
    const dir = appWithoutDatabase(true);
    const { code, stderr } = marmeon(dir, ['schema:project']);

    expect(code).toBe(1);
    expect(stderr).toContain(
      'marmeon add database (if the app does not boot yet: pnpm add -E @marmeon/database@<version of your app>)',
    );
  });

  it('always computes the schema again: a file with altered tables and matching hashes is written over', () => {
    const dir = app();

    expect(marmeon(dir, ['schema:project']).code).toBe(0);
    const path = join(dir, '.marmeon/schema.json');
    const original = readFileSync(path, 'utf8');
    const altered = JSON.parse(original) as { tables: Record<string, unknown> };

    altered.tables = {};
    writeFileSync(path, JSON.stringify(altered));

    expect(marmeon(dir, ['schema:project']).code).toBe(0);
    expect(readFileSync(path, 'utf8')).toBe(original);
  });

  it.skipIf(process.getuid?.() === 0)(
    'fails when .marmeon cannot be written and an earlier schema.json remains, and only warns when none does',
    () => {
      const lock = (dir: string) => {
        chmodSync(join(dir, '.marmeon'), 0o500);
        onTestFinished(() => chmodSync(join(dir, '.marmeon'), 0o700));
      };
      const stale = app();

      expect(marmeon(stale, ['schema:project']).code).toBe(0);
      writeFileSync(join(stale, '.marmeon/schema.json'), '{}');
      lock(stale);
      const failed = marmeon(stale, ['schema:project']);

      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain('remove .marmeon/schema.json or make .marmeon writable');

      const none = app();

      mkdirSync(join(none, '.marmeon'));
      lock(none);
      const warned = marmeon(none, ['schema:project']);

      expect(warned.code).toBe(0);
      expect(warned.stderr).toContain('cannot be written here (and none exists)');
    },
  );

  describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a copy of @marmeon/database above the app', () => {
    const open = (dir: string) => {
      chmodSync(dir, 0o777);
      onTestFinished(() => chmodSync(dir, 0o755));
    };

    /** An app at `<top>/mid/app`, its own workspace, without the package; `planted` writes an entry that leaves `marker`. */
    function above(migrations: boolean) {
      const top = realpathSync(tempDir('marmeon-project-above-'));
      const root = join(top, 'mid/app');
      const marker = join(top, 'loaded');

      mkdirSync(root, { recursive: true });
      appWithoutDatabase(migrations, root);
      writeFileSync(join(root, 'pnpm-lock.yaml'), '');
      const planted = (file: string) => {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(
          file,
          `const { writeFileSync } = require('node:fs');\nwriteFileSync(${JSON.stringify(marker)}, '');\nexports.projectApp = async () => ({ path: 'planted.json', migrations: 1, tables: 1, written: true, stale: false });\n`,
        );
      };
      const install = (entry: boolean) => {
        const dir = join(top, 'node_modules/@marmeon/database');

        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@marmeon/database' }));
        if (entry) planted(join(dir, 'internal.js'));
      };

      return { top, root, marker, planted, install };
    }

    const K7 =
      '@marmeon/database lies in ../../node_modules, which everyone can write to: whoever can write there can change the code the app runs, so discovery does not load it.';

    it.each([
      ['warns and builds on without migrations', false, 0],
      ['fails with migrations', true, 1],
    ])('is never imported from a folder everyone can write to: %s', (_, migrations, expected) => {
      const { top, root, marker, install } = above(migrations);

      install(true);
      open(join(top, 'node_modules'));
      const { code, stderr } = marmeon(root, ['schema:project']);

      expect(existsSync(marker)).toBe(false);
      expect(stderr).toContain(K7);
      expect(code).toBe(expected);
    });

    it('is installed, but not resolvable, without its internal file', () => {
      const { root, install } = above(true);

      install(false);
      // `pnpm test` runs with a NODE_PATH that `require.resolve` would go on to.
      const { code, stderr } = marmeon(root, ['schema:project'], { NODE_PATH: '' });

      expect(stderr).toContain(
        '@marmeon/database is installed, but @marmeon/database/internal cannot be resolved in its folder (reinstall it).',
      );
      expect(stderr).not.toContain('not installed');
      expect(code).toBe(1);
    });

    it('is loaded from a clean folder', () => {
      const { root, marker, install } = above(true);

      install(true);
      const { code, stdout } = marmeon(root, ['schema:project']);

      expect(existsSync(marker)).toBe(true);
      expect(stdout).toContain('planted.json');
      expect(code).toBe(0);
    });

    const OUTSIDE = '@marmeon/database is installed, but @marmeon/database/internal resolves to a file outside its folder.';

    it('is not passed over for a file in a nearer open folder without a package.json', () => {
      const { top, root, marker, planted, install } = above(true);

      install(false);
      planted(join(top, 'mid/node_modules/@marmeon/database/internal.js'));
      open(join(top, 'mid/node_modules'));
      const { code, stderr } = marmeon(root, ['schema:project']);

      expect(existsSync(marker)).toBe(false);
      expect(stderr).toContain(OUTSIDE);
      expect(code).toBe(1);
    });

    it.each([
      ['an empty folder', (path: string) => mkdirSync(path)],
      ['a plain file', (path: string) => writeFileSync(path, '')],
    ])('is loaded past %s of its name nearer the app', (_, leftover) => {
      const { root, marker, install } = above(true);

      install(true);
      leftover(join(root, 'node_modules/@marmeon/database'));
      const { code, stdout } = marmeon(root, ['schema:project']);

      expect(existsSync(marker)).toBe(true);
      expect(stdout).toContain('planted.json');
      expect(code).toBe(0);
    });

    it('is judged past an empty folder of its name nearer the app', () => {
      const { top, root, marker, install } = above(true);

      install(true);
      mkdirSync(join(root, 'node_modules/@marmeon/database'));
      open(join(top, 'node_modules'));
      const { code, stderr } = marmeon(root, ['schema:project']);

      expect(existsSync(marker)).toBe(false);
      expect(stderr).toContain(K7);
      expect(code).toBe(1);
    });

    it('is not replaced by a copy in NODE_PATH when its exports lack the internal entry', () => {
      const { top, root, marker, planted, install } = above(true);

      install(false);
      writeFileSync(
        join(top, 'node_modules/@marmeon/database/package.json'),
        JSON.stringify({ name: '@marmeon/database', exports: { '.': './index.js' } }),
      );
      planted(join(top, 'elsewhere/@marmeon/database/internal.js'));
      const { code, stderr } = marmeon(root, ['schema:project'], { NODE_PATH: join(top, 'elsewhere') });

      expect(existsSync(marker)).toBe(false);
      expect(stderr).toContain('@marmeon/database/internal cannot be resolved in its folder (reinstall it).');
      expect(code).toBe(1);
    });

    it('does not take a file from NODE_PATH for one of the found package', () => {
      const { top, root, marker, planted, install } = above(false);

      install(false);
      planted(join(top, 'elsewhere/@marmeon/database/internal.js'));
      const { code } = marmeon(root, ['schema:project'], { NODE_PATH: join(top, 'elsewhere') });

      expect(existsSync(marker)).toBe(false);
      expect(code).toBe(0);
    });
  });
});
