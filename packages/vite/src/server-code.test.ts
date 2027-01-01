import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { serverCode } from './server-code.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

/** An app root with `files`; `links` are link paths and their targets. */
function app(files: readonly string[], links: Record<string, string> = {}): string {
  const root = tempDir('marmeon-server-code-');

  for (const path of [...files, 'package.json']) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), path === 'package.json' ? '{ "name": "fixture" }' : path);
  }

  for (const [path, target] of Object.entries(links)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    symlinkSync(target, join(root, path));
  }

  return root;
}

function ignoresCase(): boolean {
  const dir = tempDir('marmeon-server-code-');

  writeFileSync(join(dir, 'case.txt'), '');

  return existsSync(join(dir, 'CASE.TXT'));
}

describe('serverCode().serverFile()', () => {
  it('judges the path as written, also for a file that does not exist', () => {
    const root = app(['modules/demo/config.ts', 'modules/demo/shared.ts']);
    const code = serverCode({ root });

    expect(code.serverFile(join(root, 'modules/demo/config.ts'))).toMatchObject({
      rel: 'modules/demo/config.ts',
      server: { pattern: 'modules/*/config.ts' },
    });
    expect(code.serverFile(join(root, 'modules/demo/jobs/missing.sql'))?.rel).toBe('modules/demo/jobs/missing.sql');
    expect(code.serverFile(join(root, 'modules/demo/shared.ts'))).toBeUndefined();
    expect(code.serverFile(join(root, 'modules/demo/views/missing.ts'))).toBeUndefined();
  });

  it('judges a link by the file it opens, and by its own name', () => {
    const outside = app(['secret.txt']);
    const root = app(['modules/demo/config.ts', 'modules/demo/shared.ts'], {
      'modules/demo/views/link.ts': '../config.ts',
      'modules/demo/views/plain.ts': '../shared.ts',
      'modules/demo/jobs/out.txt': join(outside, 'secret.txt'),
    });
    const code = serverCode({ root });

    expect(code.serverFile(join(root, 'modules/demo/views/link.ts'))?.rel).toBe('modules/demo/config.ts');
    expect(code.serverFile(join(root, 'modules/demo/views/plain.ts'))).toBeUndefined();
    expect(code.serverFile(join(root, 'modules/demo/jobs/out.txt'))?.rel).toBe('modules/demo/jobs/out.txt');
  });

  it('judges a link under node_modules by the file it opens', () => {
    const root = app(['modules/demo/config.ts', 'node_modules/real/config/a.ts'], { 'node_modules/@app': '../modules' });
    const code = serverCode({ root }, ['**/config/**']);

    expect(code.serverFile(join(root, 'node_modules/@app/demo/config.ts'))?.rel).toBe('modules/demo/config.ts');
    expect(code.serverFile(join(root, 'node_modules/real/config/a.ts'))).toBeUndefined();
  });

  it('takes !glob out, and judges no file of node_modules, no relative path and no virtual id', () => {
    const root = app(['modules/demo/jobs/labels.ts', 'node_modules/x/config/a.ts', 'config/a.ts']);
    const code = serverCode({ root }, ['**/config/**', '!modules/demo/jobs/labels.ts']);

    expect(code.serverFile(join(root, 'config/a.ts'))?.rel).toBe('config/a.ts');
    expect(code.serverFile(join(root, 'modules/demo/jobs/labels.ts'))).toBeUndefined();
    expect(code.serverFile(join(root, 'node_modules/x/config/a.ts'))).toBeUndefined();
    expect(code.serverFile(relative(process.cwd(), join(root, 'config/a.ts')))).toBeUndefined();
    expect(code.serverFile(`\0${join(root, 'config/a.ts')}`)).toBeUndefined();
    expect(code.serverFile('virtual:config/a.ts')).toBeUndefined();
  });

  it('judges the app whose root itself lies under a node_modules folder', () => {
    const host = app(['node_modules/app/modules/demo/config.ts', 'node_modules/app/node_modules/x/config/a.ts']);
    const root = join(host, 'node_modules/app');
    const code = serverCode({ root }, ['**/config/**']);

    expect(code.serverFile(join(root, 'modules/demo/config.ts'))?.rel).toBe('modules/demo/config.ts');
    expect(code.serverFile(join(root, 'node_modules/x/config/a.ts'))).toBeUndefined();
  });

  it.skipIf(!ignoresCase())('names the file as on disk for a path in another letter case', () => {
    const root = app(['modules/demo/config.ts']);

    expect(serverCode({ root }).serverFile(join(root, 'Modules/demo/Config.ts'))?.rel).toBe('modules/demo/config.ts');
  });

  it.skipIf(ignoresCase())('keeps two files apart that differ in case only', () => {
    const root = app(['modules/demo/Config.ts', 'modules/demo/config.ts']);
    const code = serverCode({ root });

    expect(code.serverFile(join(root, 'modules/demo/Config.ts'))).toBeUndefined();
    expect(code.serverFile(join(root, 'modules/demo/config.ts'))?.rel).toBe('modules/demo/config.ts');
  });
});
