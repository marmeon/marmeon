import { existsSync, linkSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError } from './environment.ts';
import { linkBelow, refusedLink, refusedOverwrite, refusedWrite, writeGeneratedFile } from './project-file.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

function project(): { root: string; outside: string } {
  const outside = realpathSync(tempDir('marmeon-project-file-outside-'));

  writeFileSync(join(outside, 'kept.txt'), 'untouched');
  const root = realpathSync(tempDir('marmeon-project-file-'));

  mkdirSync(join(root, 'bootstrap'));

  return { root, outside };
}

describe('writeGeneratedFile', () => {
  it('creates and rewrites a regular file', () => {
    const { root } = project();
    const file = join(root, 'bootstrap/routes.ts');

    writeGeneratedFile(root, file, 'one');
    writeGeneratedFile(root, file, 'two');
    expect(readFileSync(file, 'utf8')).toBe('two');
  });

  it('refuses a link at the name that stays inside the project, and leaves its target', () => {
    const { root } = project();

    writeFileSync(join(root, 'real.ts'), 'untouched');
    symlinkSync(join(root, 'real.ts'), join(root, 'bootstrap/routes.ts'));
    expect(() => writeGeneratedFile(root, join(root, 'bootstrap/routes.ts'), 'x')).toThrow(
      expect.objectContaining({ name: 'ConfigError', message: expect.stringMatching(/Nothing was written/) }),
    );
    expect(readFileSync(join(root, 'real.ts'), 'utf8')).toBe('untouched');
  });

  it('refuses a link to nothing that points inside the project, and creates nothing behind it', () => {
    const { root } = project();

    symlinkSync(join(root, 'later.ts'), join(root, 'bootstrap/routes.ts'));
    expect(() => writeGeneratedFile(root, join(root, 'bootstrap/routes.ts'), 'x')).toThrow(ConfigError);
    expect(() => writeGeneratedFile(root, join(root, 'bootstrap/routes.ts'), 'x')).toThrow(
      /link to nothing.*Nothing was written/,
    );
    expect(existsSync(join(root, 'later.ts'))).toBe(false);
  });

  it('refuses a hard link to a file outside the project, and leaves the file', () => {
    const { root, outside } = project();

    linkSync(join(outside, 'kept.txt'), join(root, 'bootstrap/routes.ts'));
    expect(() => writeGeneratedFile(root, join(root, 'bootstrap/routes.ts'), 'x')).toThrow(/hard link.*Nothing was written/);
    expect(readFileSync(join(outside, 'kept.txt'), 'utf8')).toBe('untouched');
  });
});

describe('refusedWrite', () => {
  it('accepts a plain file, one that is not there yet, and a link that stays inside the project', () => {
    const { root } = project();

    writeFileSync(join(root, 'real.ts'), '');
    symlinkSync(join(root, 'real.ts'), join(root, 'bootstrap/link.ts'));
    const files = ['real.ts', 'later.ts', 'bootstrap/link.ts', 'real.ts/below'].map((file) => join(root, file));

    expect(refusedWrite(root, files)).toBeUndefined();
  });

  it('names the link that leads out of the project', () => {
    const { root, outside } = project();

    symlinkSync(outside, join(root, 'shared'), 'dir');
    expect(refusedWrite(root, [join(root, 'bootstrap'), join(root, 'shared/kept.txt')])).toBe(
      'shared leads out of the project, and the command would write through it. Replace the link with a real file or directory. Nothing was written.',
    );
  });

  it('refuses a link to nothing that points inside the project', () => {
    const { root } = project();

    symlinkSync(join(root, 'later.ts'), join(root, 'bootstrap/app.ts'));
    expect(refusedWrite(root, [join(root, 'bootstrap/app.ts')])).toBe(
      'bootstrap/app.ts is a link to nothing, and the command would create what it points at. Remove the link. Nothing was written.',
    );
  });
});

describe('refusedOverwrite', () => {
  const message = (name: string) =>
    `${name} is a link, a hard link or no regular file, and --force would write through it. Remove it, then run the command again. Nothing was written.`;

  it('accepts a plain file, one that is not there, and one below a file', () => {
    const { root } = project();

    writeFileSync(join(root, 'plain.ts'), '');
    expect(
      refusedOverwrite(
        root,
        ['plain.ts', 'later.ts', 'plain.ts/below'].map((file) => join(root, file)),
      ),
    ).toBeUndefined();
  });

  it('refuses a hard link, a link and a directory', () => {
    const { root, outside } = project();

    linkSync(join(outside, 'kept.txt'), join(root, 'hard.ts'));
    writeFileSync(join(root, 'single.ts'), '');
    symlinkSync(join(root, 'single.ts'), join(root, 'soft.ts'));
    for (const name of ['hard.ts', 'soft.ts', 'bootstrap'])
      expect(refusedOverwrite(root, [join(root, name)])).toBe(message(name));
  });
});

describe('linkBelow', () => {
  it('finds the first link on the way, at a folder or at the file, and not the base itself', () => {
    const { root } = project();

    mkdirSync(join(root, 'real'));
    symlinkSync(join(root, 'real'), join(root, 'bootstrap/folder'), 'dir');
    // A second link further down the same path: the first one is the answer.
    symlinkSync(join(root, 'gone'), join(root, 'real/file.ts'));
    symlinkSync(join(root, 'gone'), join(root, 'bootstrap/nothing'));
    expect(linkBelow(root, join(root, 'bootstrap/folder/file.ts'))).toBe(join(root, 'bootstrap/folder'));
    expect(linkBelow(root, join(root, 'bootstrap/nothing'))).toBe(join(root, 'bootstrap/nothing'));
    expect(linkBelow(join(root, 'bootstrap/folder'), join(root, 'bootstrap/folder/other.ts'))).toBeUndefined();
  });

  it('finds none on a plain path, one that is not there, and one below a file', () => {
    const { root } = project();

    writeFileSync(join(root, 'bootstrap/app.ts'), '');
    for (const name of ['bootstrap/app.ts', 'later/file.ts', 'bootstrap/app.ts/below'])
      expect(linkBelow(root, join(root, name))).toBeUndefined();
  });

  it('throws when the file is not below the base', () => {
    const { root, outside } = project();

    for (const file of [root, outside, join(root, '..')]) expect(() => linkBelow(root, file)).toThrow(TypeError);
  });
});

describe('refusedLink', () => {
  const through = (name: string) =>
    `${name} is a link, and make:auth would write through it. Replace the link with a real file or directory, then run marmeon make:auth again. Nothing was written.`;

  it('refuses a link inside the project at a folder on the way, at the file, and to nothing', () => {
    const { root } = project();

    mkdirSync(join(root, 'real'));
    writeFileSync(join(root, 'real.ts'), '');
    symlinkSync(join(root, 'real'), join(root, 'bootstrap/folder'), 'dir');
    symlinkSync(join(root, 'real.ts'), join(root, 'bootstrap/file.ts'));
    symlinkSync(join(root, 'later.ts'), join(root, 'bootstrap/nothing.ts'));
    for (const [file, name] of [
      ['bootstrap/folder/new.ts', 'bootstrap/folder'],
      ['bootstrap/file.ts', 'bootstrap/file.ts'],
      ['bootstrap/nothing.ts', 'bootstrap/nothing.ts'],
    ] as const)
      expect(refusedLink(root, [join(root, file)], 'make:auth')).toBe(through(name));
  });

  it('names a folder that is a link to itself', () => {
    const { root } = project();

    symlinkSync(join(root, 'bootstrap/loop'), join(root, 'bootstrap/loop'), 'dir');
    expect(refusedLink(root, [join(root, 'bootstrap/loop/file.ts')], 'make:auth')).toBe(through('bootstrap/loop'));
  });

  it('names a link out of the project before a link inside it, wherever it stands in the list', () => {
    const { root, outside } = project();

    writeFileSync(join(root, 'real.ts'), '');
    symlinkSync(join(root, 'real.ts'), join(root, 'bootstrap/file.ts'));
    symlinkSync(outside, join(root, 'shared'), 'dir');
    const files = ['bootstrap/file.ts', 'shared/kept.txt'].map((file) => join(root, file));

    expect(refusedLink(root, files, 'make:auth')).toBe(
      'shared leads out of the project, and make:auth would write through it. Replace the link with a real file or directory, then run marmeon make:auth again. Nothing was written.',
    );
  });

  it('accepts a plain path, one that is not there yet, and a hard link', () => {
    const { root, outside } = project();

    writeFileSync(join(root, 'bootstrap/app.ts'), '');
    linkSync(join(outside, 'kept.txt'), join(root, 'hard.ts'));
    const files = ['bootstrap/app.ts', 'later/file.ts', 'hard.ts'].map((file) => join(root, file));

    expect(refusedLink(root, files, 'make:auth')).toBeUndefined();
  });
});
