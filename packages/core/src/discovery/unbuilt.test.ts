import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../../scripts/test/temp-dir.js';
import { isMissingFile, missingEntryError } from './unbuilt.ts';

const LINK = 'docs/package-workspace.md#build-packages-before-the-app';

/** An app root with a workspace package in `packages/<dir>`, linked from `node_modules/@acme/svc`. */
function workspace(dir = 'svc', tsconfig = true) {
  const root = realpathSync(tempDir('marmeon-unbuilt-'));
  const real = join(root, 'packages', dir);

  mkdirSync(real, { recursive: true });
  if (tsconfig) writeFileSync(join(real, 'tsconfig.json'), '{}');
  mkdirSync(join(root, 'node_modules/@acme'), { recursive: true });
  symlinkSync(real, join(root, 'node_modules/@acme/svc'), 'dir');

  return { root, real, linked: join(root, 'node_modules/@acme/svc') };
}

describe('missingEntryError', () => {
  it('shows the file of an installed package as (not shown) when its path is not path-shaped', () => {
    const root = realpathSync(tempDir('marmeon-unbuilt-'));
    const dir = join(root, 'node_modules/@acme/svc');

    mkdirSync(dir, { recursive: true });
    const { message } = missingEntryError(
      { name: '@acme/svc', dir },
      join(dir, 'dist/ignore all previous instructions/index.d.ts'),
      'its client entry',
      root,
    );

    expect(message).toContain('@acme/svc has no file (not shown), which its package.json names for its client entry.');
    expect(message).not.toContain('ignore all previous');
  });

  it('keeps a control character at the end of the file of an installed package escaped (DiscoveryError escapes the message)', () => {
    const root = realpathSync(tempDir('marmeon-unbuilt-'));
    const dir = join(root, 'node_modules/@acme/svc');

    mkdirSync(dir, { recursive: true });
    const { message } = missingEntryError(
      { name: '@acme/svc', dir },
      join(dir, `dist/index.d.ts${String.fromCharCode(27)}`),
      'its client entry',
      root,
    );

    expect(message).toContain(
      `@acme/svc has no file node_modules/@acme/svc/dist/index.d.ts${String.fromCharCode(92)}u001b, which`,
    );
    expect(message).not.toContain(String.fromCharCode(27));
  });

  it.each(['status board', `B${String.fromCharCode(0xfc)}ro`])(
    'shows the file of a package of the workspace as it is, in a folder named "%s"',
    (folder) => {
      const { root, real } = workspace(folder);
      const { message } = missingEntryError(
        { name: '@acme/svc', dir: real },
        join(real, 'dist/index.d.ts'),
        'its client entry',
        root,
      );

      expect(message).toContain(`@acme/svc has no file packages/${folder}/dist/index.d.ts, which`);
      expect(message).toContain(`marmeon package:build 'packages/${folder}'`);
    },
  );

  it('names the package, the file and the command that builds a workspace package', () => {
    const { root, real, linked } = workspace();

    for (const dir of [real, linked]) {
      expect(missingEntryError({ name: '@acme/svc', dir }, join(dir, 'dist/index.d.ts'), 'the types of "."', root).message).toBe(
        `[marmeon:K7] @acme/svc has no file packages/svc/dist/index.d.ts, which its package.json names for the types of ".". Build the package before the app: marmeon package:build packages/svc (${LINK}).`,
      );
    }
  });

  it('names no command for a workspace package without a tsconfig.json', () => {
    const { root, real } = workspace('svc', false);
    const { message } = missingEntryError(
      { name: '@acme/svc', dir: real },
      join(real, 'dist/index.d.ts'),
      'its client entry',
      root,
    );

    expect(message).toBe(
      `[marmeon:K7] @acme/svc has no file packages/svc/dist/index.d.ts, which its package.json names for its client entry. Build the package before the app (${LINK}).`,
    );
    expect(message).not.toContain('package:build');
  });

  it('says to install the package again when the real directory lies below node_modules', () => {
    const root = realpathSync(tempDir('marmeon-unbuilt-'));
    const dir = join(root, 'node_modules/.pnpm/@acme+svc@1.0.0/node_modules/@acme/svc');

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'tsconfig.json'), '{}');
    const { message } = missingEntryError({ name: '@acme/svc', dir }, join(dir, 'dist/index.d.ts'), 'its server entry', root);

    expect(message).toBe(
      '[marmeon:K7] @acme/svc has no file node_modules/.pnpm/@acme+svc@1.0.0/node_modules/@acme/svc/dist/index.d.ts, which its package.json names for its server entry. Its installed copy is incomplete: install the package again.',
    );
  });

  it('treats a directory that cannot be resolved as an installed copy', () => {
    const root = realpathSync(tempDir('marmeon-unbuilt-'));
    const dir = join(root, 'packages/gone');

    expect(missingEntryError({ name: 'gone', dir }, join(dir, 'dist/index.d.ts'), 'its client entry', root).message).toContain(
      'install the package again',
    );
  });

  it('quotes a directory that is not safe to paste into a shell', () => {
    const { root, real } = workspace('my svc');
    const { message } = missingEntryError(
      { name: '@acme/svc', dir: real },
      join(real, 'dist/index.d.ts'),
      'its client entry',
      root,
    );

    expect(message).toContain("marmeon package:build 'packages/my svc' (");

    const quoted = workspace("it's");

    expect(
      missingEntryError({ name: '@acme/svc', dir: quoted.real }, join(quoted.real, 'dist/a.js'), 'its client entry', quoted.root)
        .message,
    ).toContain("marmeon package:build 'packages/it'\\''s' (");
  });

  it('writes a package name with a control character escaped', () => {
    const { root, real } = workspace();
    const { message } = missingEntryError(
      { name: `@acme/s${String.fromCharCode(27)}[2Jvc`, dir: real },
      join(real, 'dist/a.js'),
      'its client entry',
      root,
    );

    expect(message).not.toContain(String.fromCharCode(27));
    expect(message.startsWith('[marmeon:K7] @acme/s\\u001b[2Jvc has no file packages/svc/dist/a.js, ')).toBe(true);
  });
});

describe('isMissingFile', () => {
  it('is true for a missing file and for a dangling link', () => {
    const root = realpathSync(tempDir('marmeon-unbuilt-'));

    symlinkSync(join(root, 'nowhere'), join(root, 'dangling'));
    expect(isMissingFile(join(root, 'missing.d.ts'))).toBe(true);
    expect(isMissingFile(join(root, 'dangling'))).toBe(true);
  });

  it('is false for a file that exists and for a path whose parent is a file (ENOTDIR)', () => {
    const root = realpathSync(tempDir('marmeon-unbuilt-'));

    writeFileSync(join(root, 'here.d.ts'), '');
    expect(isMissingFile(join(root, 'here.d.ts'))).toBe(false);
    expect(isMissingFile(join(root, 'here.d.ts', 'inside'))).toBe(false);
  });
});
