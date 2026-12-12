import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { tempDir } from '../../../../scripts/test/temp-dir.js';
import { entryInside, leavesApp } from './contain.ts';

/** Paths whose `lstat` fails with EACCES: the link check meets an error that is neither ENOENT nor ENOTDIR. */
const unreadable = vi.hoisted(() => new Set<string>());

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();

  return {
    ...fs,
    lstatSync: ((path: unknown, ...rest: unknown[]) => {
      if (unreadable.has(String(path))) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });

      return (fs.lstatSync as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof fs.lstatSync,
  };
});

describe('entryInside', () => {
  it('follows a link the way the system does: `d/../x` is taken from where `d` leads', () => {
    const base = realpathSync(tempDir('marmeon-contain-'));
    const dir = join(base, 'pkg');

    mkdirSync(dir);
    mkdirSync(join(base, 'outside', 'sub'), { recursive: true });
    writeFileSync(join(dir, 'x'), 'inside');
    writeFileSync(join(base, 'outside', 'x'), 'outside');
    symlinkSync(join('..', 'outside', 'sub'), join(dir, 'd'));
    symlinkSync('d/../x', join(dir, 'evil'));
    expect(entryInside(dir, join(dir, 'evil'))).toBe(false);
    expect(entryInside(dir, join(dir, 'x'))).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)(
    'refuses on an error other than a missing path: an entry below a directory the process cannot enter',
    () => {
      const dir = realpathSync(tempDir('marmeon-contain-'));

      mkdirSync(join(dir, 'locked'));
      writeFileSync(join(dir, 'locked', 'index.d.ts'), 'export {};\n');
      chmodSync(join(dir, 'locked'), 0o000);
      onTestFinished(() => chmodSync(join(dir, 'locked'), 0o755));
      expect(entryInside(dir, join(dir, 'locked', 'index.d.ts'))).toBe(false);
    },
  );

  it('reads a path below a file as absent, and judges the file: a JSON file in the package is inside, a link out of it is not', () => {
    const base = realpathSync(tempDir('marmeon-contain-'));
    const dir = join(base, 'pkg');

    mkdirSync(dir);
    writeFileSync(join(dir, 'data.json'), '{}');
    writeFileSync(join(base, 'outside.json'), '{}');
    symlinkSync(join('..', 'outside.json'), join(dir, 'link.json'));
    expect(entryInside(dir, join(dir, 'data.json', 'index.d.ts'))).toBe(true);
    expect(entryInside(dir, join(dir, 'link.json', 'index.d.ts'))).toBe(false);
  });

  it('does not take a failing link check for "no link": the error surfaces', () => {
    const dir = realpathSync(tempDir('marmeon-contain-'));
    const entry = join(dir, 'missing.d.ts');

    unreadable.add(entry);
    onTestFinished(() => void unreadable.delete(entry));
    expect(() => entryInside(dir, entry)).toThrow(/EACCES/);
  });
});

describe('leavesApp', () => {
  /** An app root, and a file that exists at `relative` below it (made, with its folders). */
  const app = () => {
    const root = realpathSync.native(tempDir('marmeon-contain-'));
    const file = (...path: string[]) => {
      const full = join(root, ...path);

      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, '');

      return full;
    };

    return { root, file };
  };

  it('keeps a file directly in the root, and one in a module folder', () => {
    const { root, file } = app();

    expect(leavesApp(root, file('A.ts')), 'in the root').toBe(false);
    expect(leavesApp(root, file('modules', 'x', 'A.ts')), 'in a module').toBe(false);
  });

  it('leaves the app for a file in a folder with its own package.json', () => {
    const { root, file } = app();

    writeFileSync(file('packages', 'p', 'package.json'), '{}');

    expect(leavesApp(root, file('packages', 'p', 'A.ts'))).toBe(true);
  });

  it("leaves the app when the package.json is in a folder further up, not the file's own", () => {
    const { root, file } = app();

    writeFileSync(file('packages', 'p', 'package.json'), '{}');

    expect(leavesApp(root, file('packages', 'p', 'src', 'deep', 'A.ts'))).toBe(true);
  });

  it('does not count the package.json of the root itself', () => {
    const { root, file } = app();

    writeFileSync(file('package.json'), '{}');

    expect(leavesApp(root, file('modules', 'x', 'A.ts'))).toBe(false);
  });

  it('leaves the app for a dangling package.json link in a folder between', () => {
    const { root, file } = app();
    const source = file('packages', 'p', 'A.ts');

    symlinkSync(join(root, 'nowhere.json'), join(root, 'packages', 'p', 'package.json'));

    expect(leavesApp(root, source)).toBe(true);
  });

  it('leaves the app for a file outside the root', () => {
    const { root } = app();
    const sibling = app();

    expect(leavesApp(root, sibling.file('A.ts'))).toBe(true);
  });

  it('leaves the app for a file that does not exist', () => {
    const { root } = app();

    expect(leavesApp(root, join(root, 'modules', 'missing.ts'))).toBe(true);
  });

  it('leaves the app when a folder between cannot be inspected', () => {
    const { root, file } = app();
    const source = file('modules', 'x', 'A.ts');
    const manifest = join(root, 'modules', 'x', 'package.json');

    unreadable.add(manifest);
    onTestFinished(() => {
      unreadable.delete(manifest);
    });

    expect(leavesApp(root, source), "the file's own folder").toBe(true);
  });

  it('leaves the app when a folder further up cannot be inspected', () => {
    const { root, file } = app();
    const source = file('modules', 'x', 'y', 'A.ts');
    const manifest = join(root, 'modules', 'package.json');

    unreadable.add(manifest);
    onTestFinished(() => {
      unreadable.delete(manifest);
    });

    expect(leavesApp(root, source)).toBe(true);
  });

  it('leaves the app for a file reached through a folder link that leads out', () => {
    const { root, file } = app();
    const elsewhere = app();

    elsewhere.file('A.ts');
    mkdirSync(join(root, 'modules'), { recursive: true });
    symlinkSync(elsewhere.root, join(root, 'modules', 'x'));

    expect(leavesApp(root, join(root, 'modules', 'x', 'A.ts'))).toBe(true);
    expect(leavesApp(root, file('B.ts')), 'a plain file of the same app stays').toBe(false);
  });

  it('leaves the app for a file that is a link leading out', () => {
    const { root } = app();
    const sibling = app();

    mkdirSync(join(root, 'modules'), { recursive: true });
    symlinkSync(sibling.file('L.ts'), join(root, 'modules', 'L.ts'));

    expect(leavesApp(root, join(root, 'modules', 'L.ts'))).toBe(true);
  });

  it('judges a root written through a link by where it leads', () => {
    const { root, file } = app();
    const link = join(tempDir('marmeon-contain-'), 'app-link');

    symlinkSync(root, link);

    expect(leavesApp(link, file('modules', 'x', 'A.ts'))).toBe(false);
  });
});
