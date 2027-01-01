import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../../scripts/test/temp-dir.js';
import { packageServerCode } from './server-code.ts';

const NAME = '@acme/board';
const IMPORT = [['import']] as const;

function write(dir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

const manifest = (json: Record<string, unknown>) => JSON.stringify({ version: '1.0.0', type: 'module', ...json });

/** An app in `app` that lists `@acme/board`, installed in its `node_modules`. */
function app(json: Record<string, unknown>, files: Record<string, string> = {}): { root: string; dir: string } {
  const root = join(realpathSync(tempDir('marmeon-server-code-')), 'app');
  const dir = join(root, 'node_modules', NAME);

  write(root, { 'package.json': manifest({ name: 'app', dependencies: { [NAME]: '1.0.0' } }) });
  write(dir, { 'package.json': manifest({ name: NAME, ...json }), ...files });

  return { root, dir };
}

describe('the server code a listed package declares', () => {
  it('lists the entry of each condition set once', () => {
    const { root, dir } = app(
      {
        exports: { '.': { browser: './dist/browser.js', node: './dist/node.js', default: './dist/node.js' } },
        marmeon: { providers: ['BoardServiceProvider'] },
      },
      { 'dist/browser.js': 'export {};\n', 'dist/node.js': 'export {};\n' },
    );

    expect(packageServerCode({ root, conditions: [['browser'], ['node'], ['default']] })).toEqual([
      {
        package: NAME,
        dir,
        providers: ['BoardServiceProvider'],
        entries: [join(dir, 'dist/browser.js'), join(dir, 'dist/node.js')],
        mailViews: [],
        browser: [],
      },
    ]);
  });

  it('takes the mail-view folders of an installed package', () => {
    const { root, dir } = app(
      { exports: './index.js', marmeon: { mailViews: ['src/mail', 'dist/mail'], browser: ['src/client/**'] } },
      { 'index.js': 'export {};\n', 'dist/mail/Welcome.js': 'export {};\n' },
    );
    const [found] = packageServerCode({ root, conditions: IMPORT });

    expect(found?.mailViews).toEqual([join(dir, 'dist/mail')]);
    expect(found?.browser).toEqual(['src/client/**']);
  });

  it('leaves out a folder that does not exist, leads out of the package or holds the app', () => {
    const { root, dir } = app(
      { exports: './index.js', marmeon: { mailViews: ['missing', 'out', 'around', 'mail'] } },
      { 'index.js': 'export {};\n', 'mail/Welcome.tsx': 'export default 1;\n' },
    );
    const outside = join(dirname(root), 'outside');

    mkdirSync(outside);
    symlinkSync(outside, join(dir, 'out'), 'dir');
    symlinkSync(root, join(dir, 'around'), 'dir');

    expect(packageServerCode({ root, conditions: IMPORT })[0]?.mailViews).toEqual([join(dir, 'mail')]);
  });

  it('leaves out a folder that links into a node_modules folder of the package', () => {
    const { root, dir } = app(
      { exports: './index.js', marmeon: { mailViews: ['linked'] } },
      { 'index.js': 'export {};\n', 'node_modules/dep/mail/Welcome.js': 'export {};\n' },
    );

    symlinkSync(join(dir, 'node_modules/dep/mail'), join(dir, 'linked'), 'dir');

    expect(packageServerCode({ root, conditions: IMPORT })[0]?.mailViews).toEqual([]);
  });

  it('leaves out a folder of the package that holds the app', () => {
    const base = realpathSync(tempDir('marmeon-server-code-'));
    const dir = join(base, 'board');
    const root = join(dir, 'demo/app');

    write(dir, {
      'package.json': manifest({ name: NAME, marmeon: { mailViews: ['demo', 'demo/app', 'mail'] } }),
      'mail/Welcome.tsx': 'export default 1;\n',
    });
    write(root, { 'package.json': manifest({ name: 'app', dependencies: { [NAME]: '1.0.0' } }) });
    mkdirSync(join(root, 'node_modules/@acme'), { recursive: true });
    symlinkSync(dir, join(root, 'node_modules', NAME), 'dir');

    expect(packageServerCode({ root, conditions: IMPORT })[0]?.mailViews).toEqual([join(dir, 'mail')]);
  });

  it('leaves out an entry outside the package and a package the app does not list', () => {
    const { root, dir } = app({ exports: { '.': './out.js' }, marmeon: { providers: [] } });
    const outside = join(dirname(root), 'outside.js');

    writeFileSync(outside, 'export {};\n');
    symlinkSync(outside, join(dir, 'out.js'));
    write(join(root, 'node_modules/unlisted'), {
      'package.json': manifest({ name: 'unlisted', marmeon: { providers: [] } }),
    });

    const found = packageServerCode({ root, conditions: IMPORT });

    expect(found.map((code) => code.package)).toEqual([NAME]);
    expect(found[0]?.entries).toEqual([]);
  });
});
