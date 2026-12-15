import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../test/temp-dir.js';
import { listenerSource, socketProblem } from './request-worker.ts';
import { ensureImportable, ensurePrivateDir, importProblem, removeNodeModules } from './integrity.ts';

/** A fixture checkout with one installed package stands in for a bench worktree. */
function checkout(): string {
  const dir = tempDir('marmeon-bench-fixture-');

  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', private: true, type: 'module' }));
  installDependency(dir);
  mkdirSync(join(dir, 'packages/a/node_modules/x'), { recursive: true });

  return dir;
}

function installDependency(dir: string, source = 'export const ok = true;\n'): void {
  mkdirSync(join(dir, 'node_modules/dep'), { recursive: true });
  writeFileSync(
    join(dir, 'node_modules/dep/package.json'),
    JSON.stringify({ name: 'dep', type: 'module', exports: './index.js' }),
  );
  writeFileSync(join(dir, 'node_modules/dep/index.js'), source);
}

const probe = (dir: string) => ({ cwd: dir, specifiers: ['dep'] });

describe('pnpm bench — a checkout is importable before it is measured', () => {
  it('a healthy checkout is left alone', () => {
    const dir = checkout();
    const installs: string[] = [];

    ensureImportable(dir, probe(dir), { install: (at) => installs.push(at), log: () => {} });
    expect(installs).toEqual([]);
    expect(existsSync(join(dir, 'packages/a/node_modules/x'))).toBe(true);
  });

  it('damaged node_modules (a file gone) are removed — every one of them — and installed again, instead of ERR_MODULE_NOT_FOUND mid-run', () => {
    const dir = checkout();

    rmSync(join(dir, 'node_modules/dep/index.js'));
    expect(importProblem(probe(dir))).toMatch(/ERR_MODULE_NOT_FOUND/);
    const seen: { root: boolean; workspace: boolean }[] = [];
    const lines: string[] = [];

    ensureImportable(dir, probe(dir), {
      install: (at) => {
        seen.push({ root: existsSync(join(at, 'node_modules')), workspace: existsSync(join(at, 'packages/a/node_modules')) });
        installDependency(at);
      },
      log: (line) => lines.push(line),
    });
    expect(seen).toEqual([{ root: false, workspace: false }]);
    expect(lines.join('\n')).toContain('removing them and installing again');
    expect(importProblem(probe(dir))).toBeUndefined();
  });

  it('a damage a fresh install does not fix, or a failure that is no missing module, stops the run', () => {
    const dir = checkout();

    rmSync(join(dir, 'node_modules/dep/index.js'));
    expect(() => ensureImportable(dir, probe(dir), { install: () => {}, log: () => {} })).toThrow(
      /still cannot import what the measurement needs after a fresh install/,
    );
    const broken = checkout();

    installDependency(broken, 'export const = ;\n');
    let installed = false;

    expect(() => ensureImportable(broken, probe(broken), { install: () => (installed = true), log: () => {} })).toThrow(
      /SyntaxError/,
    );
    expect(installed).toBe(false);
  });

  it('removeNodeModules takes the root and every workspace package', () => {
    const dir = checkout();

    mkdirSync(join(dir, 'apps/web/node_modules'), { recursive: true });
    removeNodeModules(dir);
    expect(
      ['node_modules', 'packages/a/node_modules', 'apps/web/node_modules'].filter((path) => existsSync(join(dir, path))),
    ).toEqual([]);
    expect(existsSync(join(dir, 'packages/a'))).toBe(true);
  });
});

describe.skipIf(process.getuid === undefined)('pnpm bench — the checkouts live in a directory only this user can write', () => {
  it('creates the directory private and accepts it again', () => {
    const dir = join(tempDir('marmeon-bench-'), 'marmeon-bench');
    const real = realpathSync.native(dirname(dir));

    expect(ensurePrivateDir(dir)).toBe(join(real, 'marmeon-bench'));
    expect(ensurePrivateDir(dir)).toBe(join(real, 'marmeon-bench'));
  });

  it('refuses a directory other users can write to', () => {
    const dir = tempDir('marmeon-bench-');

    for (const mode of [0o770, 0o707, 0o777]) {
      chmodSync(dir, mode);
      expect(() => ensurePrivateDir(dir)).toThrow(/writable by other users/);
    }
  });

  it('refuses a parent others can write to unless it is sticky', () => {
    const parent = tempDir('marmeon-bench-');

    chmodSync(parent, 0o777);
    expect(() => ensurePrivateDir(join(parent, 'marmeon-bench'))).toThrow(/without the sticky bit/);
    chmodSync(parent, 0o1777);
    expect(ensurePrivateDir(join(parent, 'marmeon-bench'))).toBe(join(realpathSync.native(parent), 'marmeon-bench'));
  });

  it('refuses a link at the path, even to a private directory', () => {
    const target = tempDir('marmeon-bench-');
    const link = join(tempDir('marmeon-bench-'), 'marmeon-bench');

    symlinkSync(target, link);
    expect(() => ensurePrivateDir(link)).toThrow(/not a plain directory/);
  });
});

describe('pnpm bench --socket — the listener of the measured side', () => {
  it('uses the adapter listener of a checkout without node-listener.ts and node-listener.ts of one with it', () => {
    const dir = tempDir('marmeon-bench-listener-');

    expect(listenerSource(dir)).toBe('hono-adapter');
    mkdirSync(join(dir, 'packages/server/src'), { recursive: true });
    writeFileSync(join(dir, 'packages/server/src/node-listener.ts'), '');
    expect(listenerSource(dir)).toBe('node-listener');
  });
});

describe('pnpm bench --socket — a side without the response guard is refused', () => {
  it('names the side and the commit to start from, and lets a checkout with the guard run', () => {
    const dir = tempDir('marmeon-bench-guard-');

    expect(socketProblem('base ac4b238aa', dir)).toMatch(/--socket: base ac4b238aa .*needs a checkout from 1a3e3b819 on/);
    mkdirSync(join(dir, 'packages/server/src'), { recursive: true });
    writeFileSync(join(dir, 'packages/server/src/response-guard.ts'), '');
    expect(socketProblem('base ac4b238aa', dir)).toBeUndefined();
  });
});
