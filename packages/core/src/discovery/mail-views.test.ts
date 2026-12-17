import { chmodSync, mkdirSync, readFileSync, rmSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { tempDir, workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { mailViewOf } from '../mail-views.ts';
import { DiscoveryError, fileDigest, loadDiscoveredPackages, manifestPath, marmeonField, packageMailViews } from './discover.ts';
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

  describe('skips a folder that is not there', () => {
    it('as a package that ships only its build declares one: no folder, no error, and a .tsx there stays refused', () => {
      const { root, pkg } = workspace({ mailViews: ['src/mail'] }, ['dist']);

      writeFileSync(join(pkg, 'dist/Page.tsx'), '');
      expect(packageMailViews({ root })).toEqual([]);
      expect(() => mailViewOf(root, join(pkg, 'dist/Page.tsx'))).toThrow(/is TSX outside modules/);
    });

    it('keeps the folders that are there', () => {
      const { root, pkg } = workspace({ mailViews: ['src/mail', 'src/gone'] });

      expect(packageMailViews({ root })).toEqual([{ package: NAME, dir: pkg, folders: [join(pkg, 'src/mail')], browser: [] }]);
    });

    it('below a file', () => {
      const { root, pkg } = workspace({ mailViews: ['src/x/mail'] }, ['src']);

      writeFileSync(join(pkg, 'src/x'), '');

      expect(packageMailViews({ root })).toEqual([]);
    });
  });

  describe('refuses a folder it cannot resolve inside the package', () => {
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

  it('stops a start whose manifest is fresh, once a declared folder has become a file', async () => {
    const { root, pkg } = workspace({ mailViews: ['src/mail'] });

    await loadDiscoveredPackages({ root });
    rmSync(join(pkg, 'src/mail'), { recursive: true });
    writeFileSync(join(pkg, 'src/mail'), '');

    await expect(loadDiscoveredPackages({ root })).rejects.toThrow(
      /^\[marmeon:K7\] @acme\/board .*"src\/mail", which is not a folder/,
    );
  });

  it('judges the folders from the manifest at a fresh start, without walking the packages', async () => {
    const base = realpathSync(tempDir('marmeon-mail-views-walk-'));
    const root = join(base, 'app');
    const dir = join(root, 'node_modules', NAME);
    const write = (marmeon: unknown) =>
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: NAME, version: '1.0.0', type: 'module', marmeon }));

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', type: 'module', dependencies: { [NAME]: '1.0.0' } }));
    write({});
    expect((await loadDiscoveredPackages({ root })).regenerated).toBe(true);

    // An installed package is not watched: only a walk of the packages reads this declaration, and refuses its shape.
    write({ mailViews: ['../x'] });
    expect(() => packageMailViews({ root })).toThrow(/"mailViews" is not a list/);
    expect((await loadDiscoveredPackages({ root })).regenerated).toBe(false);
  });

  describe('at a start with a manifest that looks fresh', () => {
    const MAIL = 'src/mail/client/Widget.tsx';

    it('notices an edit of a package linked from outside the workspace, whose package.json the manifest does not watch', async () => {
      const base = realpathSync(tempDir('marmeon-mail-views-linked-'));
      const root = join(base, 'app');
      const pkg = join(base, 'outside', 'board');

      mkdirSync(join(root, 'node_modules/@acme'), { recursive: true });
      mkdirSync(join(pkg, 'src/mail/client'), { recursive: true });
      writeFileSync(join(pkg, MAIL), '');
      writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({ name: 'app', type: 'module', dependencies: { [NAME]: '1.0.0' } }),
      );
      const declare = (marmeon: unknown) =>
        writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: NAME, version: '1.0.0', type: 'module', marmeon }));

      declare({ mailViews: ['src/mail'] });
      symlinkSync(pkg, join(root, 'node_modules', NAME), 'dir');

      expect((await loadDiscoveredPackages({ root })).regenerated).toBe(true);
      expect((await loadDiscoveredPackages({ root })).regenerated).toBe(false);
      expect(mailViewOf(root, join(pkg, MAIL)).key).toBe(`${NAME}:${MAIL}`);

      declare({ mailViews: ['src/mail'], browser: ['src/mail/client/**'] });

      expect((await loadDiscoveredPackages({ root })).regenerated).toBe(true);
      expect(() => mailViewOf(root, join(pkg, MAIL))).toThrow(/is TSX outside modules/);

      writeFileSync(join(pkg, 'package.json'), '{');
      await expect(loadDiscoveredPackages({ root })).rejects.toThrow();
    });

    const watchedOf = (root: string) => (JSON.parse(readFileSync(manifestPath(root), 'utf8')) as { watched: unknown }).watched;

    it('notices mailViews added to, and removed from, a linked package that had no `marmeon` field', async () => {
      const base = realpathSync(tempDir('marmeon-mail-views-added-'));
      const root = join(base, 'app');
      const pkg = join(base, 'outside', 'board');
      const file = join(pkg, 'package.json');

      mkdirSync(join(root, 'node_modules/@acme'), { recursive: true });
      mkdirSync(join(pkg, 'src/mail/client'), { recursive: true });
      writeFileSync(join(pkg, MAIL), '');
      writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({ name: 'app', type: 'module', dependencies: { [NAME]: '1.0.0' } }),
      );
      const declare = (marmeon?: unknown) =>
        writeFileSync(
          file,
          JSON.stringify({ name: NAME, version: '1.0.0', type: 'module', ...(marmeon === undefined ? {} : { marmeon }) }),
        );

      declare();
      symlinkSync(pkg, join(root, 'node_modules', NAME), 'dir');

      expect((await loadDiscoveredPackages({ root })).regenerated).toBe(true);
      expect(watchedOf(root)).toEqual([{ dir: '../outside/board', digest: fileDigest(readFileSync(file)) }]);
      expect((await loadDiscoveredPackages({ root })).regenerated).toBe(false);
      expect(() => mailViewOf(root, join(pkg, MAIL))).toThrow(/is TSX outside modules/);

      declare({ mailViews: ['src/mail'] });

      expect((await loadDiscoveredPackages({ root })).regenerated).toBe(true);
      expect(watchedOf(root)).toEqual([]);
      expect(mailViewOf(root, join(pkg, MAIL)).key).toBe(`${NAME}:${MAIL}`);

      declare({});

      expect((await loadDiscoveredPackages({ root })).regenerated).toBe(true);
      expect(watchedOf(root)).toEqual([{ dir: '../outside/board', digest: fileDigest(readFileSync(file)) }]);
      expect(() => mailViewOf(root, join(pkg, MAIL))).toThrow(/is TSX outside modules/);

      // A watched package.json that cannot be parsed is never fresh: the start regenerates, and the walk refuses it.
      writeFileSync(file, '{');
      await expect(loadDiscoveredPackages({ root })).rejects.toThrow();
      // One that is gone is never fresh either: the start regenerates and finds no package there to watch.
      rmSync(file);
      expect((await loadDiscoveredPackages({ root })).regenerated).toBe(true);
      expect(watchedOf(root)).toEqual([]);
    });

    describe.each([
      ['a package that is watched, and has no mailViews', undefined, 'watched'],
      ['a package that declares mailViews', { mailViews: ['src/mail'] }, 'mailViews'],
    ] as const)('removes the link of %s', (_label, marmeon, field) => {
      it('and writes the manifest again, as the manifest binds the package it linked', async () => {
        const base = realpathSync(tempDir('marmeon-mail-views-gone-'));
        const root = join(base, 'app');
        const pkg = join(base, 'outside', 'board');
        const link = join(root, 'node_modules', NAME);

        mkdirSync(join(root, 'node_modules/@acme'), { recursive: true });
        mkdirSync(join(pkg, 'src/mail/client'), { recursive: true });
        writeFileSync(join(pkg, MAIL), '');
        writeFileSync(
          join(root, 'package.json'),
          JSON.stringify({ name: 'app', type: 'module', dependencies: { [NAME]: '1.0.0' } }),
        );
        writeFileSync(
          join(pkg, 'package.json'),
          JSON.stringify({ name: NAME, version: '1.0.0', type: 'module', ...(marmeon === undefined ? {} : { marmeon }) }),
        );
        symlinkSync(pkg, link, 'dir');

        expect((await loadDiscoveredPackages({ root })).regenerated).toBe(true);
        const manifest = JSON.parse(readFileSync(manifestPath(root), 'utf8')) as Record<string, unknown[]>;

        expect(manifest[field]).toHaveLength(1);
        expect((await loadDiscoveredPackages({ root })).regenerated).toBe(false);
        rmSync(link);
        expect((await loadDiscoveredPackages({ root })).regenerated).toBe(true);
        expect((await loadDiscoveredPackages({ root })).regenerated).toBe(false);
      });
    });

    it('watches neither a workspace package, an installed one nor one that declares mailViews', async () => {
      const inside = workspace({});

      await loadDiscoveredPackages({ root: inside.root });
      expect(watchedOf(inside.root)).toEqual([]);

      const base = realpathSync(tempDir('marmeon-mail-views-unwatched-'));
      const root = join(base, 'app');
      const linked = join(base, 'outside', 'board');
      const installed = join(root, 'node_modules', '@acme', 'dep');

      mkdirSync(linked, { recursive: true });
      mkdirSync(installed, { recursive: true });
      writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({ name: 'app', type: 'module', dependencies: { [NAME]: '1.0.0', '@acme/dep': '1.0.0' } }),
      );
      writeFileSync(
        join(linked, 'package.json'),
        JSON.stringify({ name: NAME, version: '1.0.0', type: 'module', marmeon: { mailViews: ['src/mail'] } }),
      );
      writeFileSync(join(installed, 'package.json'), JSON.stringify({ name: '@acme/dep', version: '1.0.0', type: 'module' }));
      symlinkSync(linked, join(root, 'node_modules', NAME), 'dir');

      await loadDiscoveredPackages({ root });
      expect(watchedOf(root)).toEqual([]);
    });

    it('regenerates a manifest of this version whose `watched` is not a list of folders with digests', async () => {
      const { root } = workspace({});

      await loadDiscoveredPackages({ root });
      const file = manifestPath(root);
      const manifest = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;

      writeFileSync(file, JSON.stringify(manifest));
      expect((await loadDiscoveredPackages({ root })).regenerated).toBe(false);

      for (const damaged of [undefined, 'x', [null], [{ dir: 1, digest: 'x' }], [{ dir: 'x', digest: 1 }]]) {
        writeFileSync(file, JSON.stringify({ ...manifest, watched: damaged }));
        expect((await loadDiscoveredPackages({ root })).regenerated).toBe(true);
      }
    });

    it('lets the load hook use the start’s judgement, not a new walk', async () => {
      const { root, pkg } = workspace({ mailViews: ['src/mail'] }, ['src']);

      await loadDiscoveredPackages({ root });
      mkdirSync(join(pkg, 'src/mail'));
      writeFileSync(join(pkg, 'src/mail/Body.tsx'), '');

      // The folder was not there at the start: a walk now would accept the view, the start's verdict has no folder.
      expect(packageMailViews({ root })).toHaveLength(1);
      expect(() => mailViewOf(root, join(pkg, 'src/mail/Body.tsx'))).toThrow(/is TSX outside modules/);
    });

    it('regenerates a manifest of this version that lacks `mailViews`', async () => {
      const { root } = workspace({ mailViews: ['src/mail'] });

      await loadDiscoveredPackages({ root });
      const file = manifestPath(root);
      const manifest = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;

      delete manifest.mailViews;
      writeFileSync(file, JSON.stringify(manifest));

      expect((await loadDiscoveredPackages({ root })).regenerated).toBe(true);
    });
  });
});
