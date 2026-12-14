import { chmodSync, mkdirSync, rmSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { tempDir, workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { DiscoveryError, loadDiscoveredPackages, marmeonField, packageMailViews } from './discover.ts';
import type { PackageInfo } from './resolve.ts';

const NAME = '@acme/board';

interface Fixture {
  /** The app. */
  readonly root: string;
  /** The real folder of the package, outside the app's `node_modules`. */
  readonly pkg: string;
  /** A folder outside the package. */
  readonly outside: string;
}

/** An app that lists `@acme/board`, a workspace package linked into its `node_modules` and declaring `marmeon`. */
function workspace(marmeon: unknown, dirs: readonly string[] = ['src/mail']): Fixture {
  const base = realpathSync(workspaceTempDir('marmeon-mail-views-pkg-'));
  const root = join(base, 'app');
  const pkg = join(base, 'packages', 'board');
  const outside = join(base, 'elsewhere');

  mkdirSync(join(root, 'node_modules/@acme'), { recursive: true });
  mkdirSync(outside);
  mkdirSync(pkg, { recursive: true });
  for (const dir of dirs) mkdirSync(join(pkg, dir), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', type: 'module', dependencies: { [NAME]: '1.0.0' } }));
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: NAME, version: '1.0.0', type: 'module', marmeon }));
  symlinkSync(pkg, join(root, 'node_modules', NAME), 'dir');

  return { root, pkg, outside };
}

function messageOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(DiscoveryError);
    expect((error as Error).message).toMatch(/^\[marmeon:K7\]/);

    return (error as Error).message;
  }

  throw new Error('expected a DiscoveryError');
}

const field = (marmeon: unknown): PackageInfo => ({
  name: NAME,
  dir: '/x',
  json: { name: NAME, marmeon } as PackageInfo['json'],
});

describe('"marmeon"."mailViews" of a package', () => {
  it('resolves a folder to its real path', () => {
    const { root, pkg } = workspace({ mailViews: ['src/mail'] });

    expect(packageMailViews({ root })).toEqual([{ package: NAME, dir: pkg, folders: [join(pkg, 'src/mail')], browser: [] }]);
  });

  it('resolves two folders, and carries the browser globs', () => {
    const { root, pkg } = workspace({ mailViews: ['src/mail', 'src/more/mail'], browser: ['src/client/**'] }, [
      'src/mail',
      'src/more/mail',
    ]);

    expect(packageMailViews({ root })).toEqual([
      { package: NAME, dir: pkg, folders: [join(pkg, 'src/mail'), join(pkg, 'src/more/mail')], browser: ['src/client/**'] },
    ]);
  });

  it('skips an installed package, whose folder is not required', () => {
    const base = realpathSync(tempDir('marmeon-mail-views-installed-'));
    const root = join(base, 'app');
    const dir = join(root, 'node_modules', NAME);

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', type: 'module', dependencies: { [NAME]: '1.0.0' } }));
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: NAME, version: '1.0.0', type: 'module', marmeon: { mailViews: ['src/mail'] } }),
    );

    expect(packageMailViews({ root })).toEqual([]);
  });

  it('ignores a package the app does not list, and counts a development dependency', () => {
    const { root, pkg } = workspace({});
    const other = join(pkg, '..', 'other');
    const dev = join(root, 'node_modules/@acme/dev');

    // `@acme/board` depends on `@acme/other`, whose folder is missing; the app lists only `@acme/board`.
    mkdirSync(join(root, 'node_modules/@acme/board/node_modules/@acme'), { recursive: true });
    mkdirSync(other, { recursive: true });
    writeFileSync(
      join(pkg, 'package.json'),
      JSON.stringify({ name: NAME, version: '1.0.0', type: 'module', dependencies: { '@acme/other': '1.0.0' } }),
    );
    writeFileSync(
      join(other, 'package.json'),
      JSON.stringify({ name: '@acme/other', version: '1.0.0', type: 'module', marmeon: { mailViews: ['src/missing'] } }),
    );
    symlinkSync(other, join(pkg, 'node_modules/@acme/other'), 'dir');

    expect(packageMailViews({ root })).toEqual([]);

    mkdirSync(join(dev, '..'), { recursive: true });
    mkdirSync(join(pkg, '..', 'dev', 'src/mail'), { recursive: true });
    writeFileSync(
      join(pkg, '..', 'dev', 'package.json'),
      JSON.stringify({ name: '@acme/dev', version: '1.0.0', type: 'module', marmeon: { mailViews: ['src/mail'] } }),
    );
    symlinkSync(join(pkg, '..', 'dev'), dev, 'dir');
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'app',
        type: 'module',
        dependencies: { [NAME]: '1.0.0' },
        devDependencies: { '@acme/dev': '1.0.0' },
      }),
    );

    expect(packageMailViews({ root }).map((entry) => entry.package)).toEqual(['@acme/dev']);
  });

  it('skips a package that declares nothing, and the app’s own package.json', () => {
    const { root } = workspace({});

    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'app', type: 'module', dependencies: { [NAME]: '1.0.0' }, marmeon: { mailViews: ['src/mail'] } }),
    );

    expect(packageMailViews({ root })).toEqual([]);
  });

  it('keeps the shape check for an installed package', () => {
    const base = realpathSync(tempDir('marmeon-mail-views-installed-'));
    const root = join(base, 'app');
    const dir = join(root, 'node_modules', NAME);

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', type: 'module', dependencies: { [NAME]: '1.0.0' } }));
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: NAME, version: '1.0.0', type: 'module', marmeon: { mailViews: ['../x'] } }),
    );

    expect(messageOf(() => packageMailViews({ root }))).toContain(
      '"mailViews" is not a list of at least one and at most 16 folders',
    );
  });

  describe('refuses a shape that is not a list of folders', () => {
    const HOSTILE = 'hostile-value-7f3a';
    const cases: readonly [string, unknown][] = [
      ['a string', `src/${HOSTILE}`],
      ['an empty list', []],
      ['a number', [1]],
      ['a parent', [`../${HOSTILE}`]],
      ['a parent inside', [`src/../${HOSTILE}`]],
      ['an absolute path', [`/${HOSTILE}`]],
      ['a leading ./', [`./src/${HOSTILE}`]],
      ['a backslash', [`src\\${HOSTILE}`]],
      ['a glob', [`src/*${HOSTILE}`]],
      ['an empty segment', [`src//${HOSTILE}`]],
      ['a hidden segment', [`.${HOSTILE}`]],
      ['a trailing slash', [`src/${HOSTILE}/`]],
      ['node_modules', [`src/node_modules/${HOSTILE}`]],
      ['NODE_MODULES', [`NODE_MODULES/${HOSTILE}`]],
      ['a long entry', ['a'.repeat(257)]],
      ['17 entries', Array.from({ length: 17 }, (_, index) => `src/${HOSTILE}${index}`)],
    ];

    it.each(cases)('%s', (_name, mailViews) => {
      const message = messageOf(() => marmeonField(field({ mailViews })));

      expect(message).toContain(NAME);
      expect(message).toContain('"mailViews"');
      expect(message).not.toContain(HOSTILE);
    });

    it('accepts an entry of 256 characters', () => {
      const long = `${'a'.repeat(127)}/${'b'.repeat(128)}`;

      expect(long).toHaveLength(256);
      expect(marmeonField(field({ mailViews: [long] }))?.mailViews).toEqual([long]);
    });

    it('returns `browser` only beside `mailViews`', () => {
      expect(marmeonField(field({ browser: ['x/**'] }))).toEqual({ providers: [] });
    });

    it('accepts 16 entries and a name with dots and hyphens', () => {
      const many = Array.from({ length: 16 }, (_, index) => `src/m-${index}.v2/mail_x`);

      expect(marmeonField(field({ mailViews: many }))?.mailViews).toEqual(many);
    });
  });

  describe('refuses a folder it cannot resolve inside the package', () => {
    it('that does not exist', () => {
      const { root } = workspace({ mailViews: ['src/mail'] }, ['src']);

      expect(messageOf(() => packageMailViews({ root }))).toBe(
        `[marmeon:K7] ${NAME} has a "marmeon" field whose "mailViews" names "src/mail", which does not exist in the package.`,
      );
    });

    it('below a file', () => {
      const { root, pkg } = workspace({ mailViews: ['src/x/mail'] }, ['src']);

      writeFileSync(join(pkg, 'src/x'), '');

      expect(messageOf(() => packageMailViews({ root }))).toContain('"src/x/mail", which does not exist in the package.');
    });

    it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')('that cannot be listed', () => {
      const { root, pkg } = workspace({ mailViews: ['src/mail'] });
      const folder = join(pkg, 'src/mail');

      onTestFinished(() => chmodSync(folder, 0o755));
      chmodSync(folder, 0o000);
      const message = messageOf(() => packageMailViews({ root }));

      expect(message).toContain(`${NAME} has a "marmeon" field whose "mailViews" cannot be checked`);
      expect(message).toContain('cannot be read (EACCES)');
    });

    it('that is a file', () => {
      const { root, pkg } = workspace({ mailViews: ['src/mail'] }, ['src']);

      writeFileSync(join(pkg, 'src/mail'), '');
      const message = messageOf(() => packageMailViews({ root }));

      expect(message).toContain(NAME);
      expect(message).toContain('"src/mail", which is not a folder');
    });

    it('that is a link to a folder outside the package', () => {
      const { root, pkg, outside } = workspace({ mailViews: ['src/mail'] }, ['src']);

      symlinkSync(outside, join(pkg, 'src/mail'), 'dir');
      const message = messageOf(() => packageMailViews({ root }));

      expect(message).toContain(
        `${NAME} has a "marmeon" field whose "mailViews" names "src/mail", which leads out of the package`,
      );
    });

    it('that is a link to the package’s parent', () => {
      const { root, pkg } = workspace({ mailViews: ['src/mail'] }, ['src']);

      symlinkSync(join(pkg, '..'), join(pkg, 'src/mail'), 'dir');

      expect(messageOf(() => packageMailViews({ root }))).toContain('leads out of the package');
    });

    it('that is a link to the package itself', () => {
      const { root, pkg } = workspace({ mailViews: ['src/mail'] }, ['src']);

      symlinkSync(pkg, join(pkg, 'src/mail'), 'dir');

      expect(messageOf(() => packageMailViews({ root }))).toContain('leads out of the package');
    });

    it('that is reached through a linked parent', () => {
      const { root, pkg, outside } = workspace({ mailViews: ['src/mail'] }, []);

      mkdirSync(join(outside, 'mail'));
      symlinkSync(outside, join(pkg, 'src'), 'dir');

      expect(messageOf(() => packageMailViews({ root }))).toContain('leads out of the package');
    });

    it('that is a link to a folder under node_modules of the package', () => {
      const { root, pkg } = workspace({ mailViews: ['src/mail'] }, ['src', 'node_modules/dep/mail']);

      symlinkSync(join(pkg, 'node_modules/dep/mail'), join(pkg, 'src/mail'), 'dir');

      expect(messageOf(() => packageMailViews({ root }))).toContain('leads out of the package');
    });

    it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')('whose parent cannot be read', () => {
      const { root, pkg } = workspace({ mailViews: ['src/mail'] });
      const parent = join(pkg, 'src');

      onTestFinished(() => chmodSync(parent, 0o755));
      chmodSync(parent, 0o000);
      const message = messageOf(() => packageMailViews({ root }));

      expect(message).toContain(`${NAME} has a "marmeon" field whose "mailViews" cannot be checked`);
      expect(message).toContain('cannot be read (EACCES)');
    });
  });

  it('stops a start whose manifest is fresh, once a declared folder is gone', async () => {
    const { root, pkg } = workspace({ mailViews: ['src/mail'] });

    await loadDiscoveredPackages({ root });
    rmSync(join(pkg, 'src/mail'), { recursive: true });

    await expect(loadDiscoveredPackages({ root })).rejects.toThrow(
      /^\[marmeon:K7\] @acme\/board .*"src\/mail", which does not exist/,
    );
  });
});
