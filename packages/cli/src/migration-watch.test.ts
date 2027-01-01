import { chmodSync, existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Application } from '@marmeon/core';
import { describe, expect, it, onTestFinished } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { watchMigrations } from './migration-watch.ts';

describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'the migration watcher and a copy of @marmeon/database above the app',
  () => {
    /** An app at `<top>/app`, its own workspace, and a copy above it whose entry writes `marker` when it runs. */
    function fixture({ open }: { open: boolean }) {
      const top = realpathSync(tempDir('marmeon-watch-above-'));
      const root = join(top, 'app');
      const dir = join(top, 'node_modules/@marmeon/database');
      const marker = join(top, 'loaded');

      mkdirSync(root);
      writeFileSync(join(root, 'pnpm-lock.yaml'), '');
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', type: 'module' }));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@marmeon/database', type: 'module' }));
      writeFileSync(
        join(dir, 'internal.js'),
        `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, '');\nexport const watchMigrations = () => ({ from: 'above', close() {} });\n`,
      );
      if (open) {
        chmodSync(join(top, 'node_modules'), 0o777);
        onTestFinished(() => chmodSync(join(top, 'node_modules'), 0o755));
      }

      return { root, marker };
    }

    const watching = async (root: string, modules: object[] = [{ migrations: new URL('file:///migrations/') }]) => {
      const warnings: string[] = [];
      const output = { warn: (message: string) => warnings.push(message) } as never;
      const watcher = await watchMigrations({ modules } as unknown as Application, root, output);

      return { watcher, warnings };
    };

    it('warns, and imports nothing, when the copy lies in a folder everyone can write to', async () => {
      const { root, marker } = fixture({ open: true });
      const { watcher, warnings } = await watching(root);

      expect(existsSync(marker)).toBe(false);
      expect(watcher).toBeUndefined();
      expect(warnings).toEqual([
        expect.stringContaining(
          'Could not watch the migrations: [marmeon:K7] @marmeon/database lies in ../node_modules, which everyone can write to',
        ),
      ]);
    });

    it('returns the watcher of a copy in a clean folder', async () => {
      const { root, marker } = fixture({ open: false });
      const { watcher, warnings } = await watching(root);

      expect(existsSync(marker)).toBe(true);
      expect(watcher).toMatchObject({ from: 'above' });
      expect(warnings).toEqual([]);
    });

    it('imports nothing in an app whose modules have no migrations', async () => {
      const { root, marker } = fixture({ open: false });
      const { watcher, warnings } = await watching(root, [{}]);

      expect(existsSync(marker)).toBe(false);
      expect(watcher).toBeUndefined();
      expect(warnings).toEqual([]);
    });

    /** An app at `root` with nothing installed but what the test puts there. */
    function emptyApp(root: string) {
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, 'pnpm-lock.yaml'), '');
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', type: 'module' }));
    }

    /** A copy of the package in `dir` whose watcher says where it is `from`. */
    function copy(dir: string, from: string) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@marmeon/database', type: 'module' }));
      writeFileSync(join(dir, 'internal.js'), `export const watchMigrations = () => ({ from: '${from}', close() {} });\n`);
    }

    it.skipIf(!existsSync(tmpdir().toUpperCase()))('finds a copy whose link spells its target in another case', async () => {
      const top = realpathSync(tempDir('marmeon-watch-case-'));
      const root = join(top, 'app');

      emptyApp(root);
      copy(join(top, 'packages/database'), 'linked');
      mkdirSync(join(root, 'node_modules/@marmeon'), { recursive: true });
      symlinkSync(join(top, 'Packages/database'), join(root, 'node_modules/@marmeon/database'), 'dir');
      const { watcher, warnings } = await watching(root);

      expect(warnings).toEqual([]);
      expect(watcher).toMatchObject({ from: 'linked' });
    });

    it('looks the package up from the real path of an app reached through a link', async () => {
      const top = realpathSync(tempDir('marmeon-watch-link-'));
      const root = join(top, 'link/app');

      emptyApp(join(top, 'real/app'));
      copy(join(top, 'real/node_modules/@marmeon/database'), 'real');
      copy(join(top, 'link/node_modules/@marmeon/database'), 'link');
      symlinkSync(join(top, 'real/app'), root, 'dir');
      const { watcher, warnings } = await watching(root);

      expect(warnings).toEqual([]);
      expect(watcher).toMatchObject({ from: 'real' });
    });

    it('says that a copy without its internal file is installed and cannot be resolved', async () => {
      const root = join(realpathSync(tempDir('marmeon-watch-broken-')), 'app');
      const dir = join(root, 'node_modules/@marmeon/database');

      emptyApp(root);
      mkdirSync(dir, { recursive: true });
      // With `exports`, `require.resolve` throws; without, it would go on to the NODE_PATH of `pnpm test`.
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@marmeon/database', exports: './index.js' }));
      const { watcher, warnings } = await watching(root);

      expect(watcher).toBeUndefined();
      expect(warnings).toEqual([
        'Could not watch the migrations: @marmeon/database is installed, but @marmeon/database/internal cannot be resolved in its folder (reinstall it).',
      ]);
    });

    it('says nothing when the package is not installed', async () => {
      const root = join(realpathSync(tempDir('marmeon-watch-none-')), 'app');

      emptyApp(root);
      const { watcher, warnings } = await watching(root);

      expect(watcher).toBeUndefined();
      expect(warnings).toEqual([]);
    });
  },
);
