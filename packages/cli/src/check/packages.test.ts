import { chmodSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { tempDir } from '../../../../scripts/test/temp-dir.js';
import { packageAdvice, packageProblems, packagesCheck, problemsAgainst, secondCopies, UnreadableTree } from './packages.ts';

interface Installed {
  version: string;
  spec?: string;
  dev?: boolean;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  nested?: Record<string, Installed>;
}

function write(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}

function install(modules: string, packages: Record<string, Installed>): void {
  for (const [name, { version, dependencies, peerDependencies, nested }] of Object.entries(packages)) {
    write(join(modules, name, 'package.json'), { name, version, dependencies, peerDependencies });
    if (nested) install(join(modules, name, 'node_modules'), nested);
  }
}

/** An app that lists `packages` and has them installed in `node_modules`, as a flat install lays them out. */
function app(packages: Record<string, Installed>): string {
  const root = realpathSync(tempDir('marmeon-packages-'));
  const dependencies: Record<string, string> = {};
  const devDependencies: Record<string, string> = {};

  for (const [name, { version, spec, dev }] of Object.entries(packages))
    (dev ? devDependencies : dependencies)[name] = spec ?? version;
  write(join(root, 'package.json'), { name: 'shop', dependencies, devDependencies });
  install(join(root, 'node_modules'), packages);

  return root;
}

const RC = '1.0.0-rc.1';

describe('packageProblems', () => {
  it('finds nothing in an app whose packages are all in one version', () => {
    const root = app({
      '@marmeon/core': { version: RC },
      '@marmeon/storage': { version: RC, dependencies: { '@marmeon/core': RC } },
      marmeon: { version: RC, dev: true },
    });

    expect(packageProblems(root)).toEqual([]);
    expect(packageAdvice(root)).toEqual([]);
    expect(packagesCheck(root).report).toMatchObject({ name: 'packages', status: 'passed' });
  });

  it('names a package in another version, both versions and the command that fixes it', () => {
    const root = app({ '@marmeon/core': { version: RC }, '@marmeon/storage': { version: '0.4.0' } });

    expect(packageProblems(root)).toEqual([
      expect.objectContaining({
        severity: 'error',
        message: `@marmeon/storage is 0.4.0, the app's framework is ${RC} — install it in that version`,
        fix: `pnpm add -E @marmeon/storage@${RC}`,
      }),
    ]);
    expect(packagesCheck(root).report.status).toBe('failed');
    expect(packageAdvice(root)[0]).toContain(`pnpm add -E @marmeon/storage@${RC}`);
  });

  it('does not print a version it cannot read in an error either, whatever the manifest says', () => {
    const bad = '9.9.9\n! FAKE';
    const first = app({ '@marmeon/core': { version: RC }, '@marmeon/storage': { version: bad } });
    const nested = app({
      '@marmeon/core': { version: RC },
      '@marmeon/storage': {
        version: RC,
        dependencies: { '@marmeon/core': '0.4.0' },
        nested: { '@marmeon/core': { version: bad } },
      },
    });
    const other = app({
      '@marmeon/core': { version: RC },
      'some-plugin': { version: bad, dependencies: { '@marmeon/core': '0.9.0' }, nested: { '@marmeon/core': { version: bad } } },
    });

    for (const root of [first, nested, other]) {
      const problems = packageProblems(root)!;

      expect(problems).toEqual([
        expect.objectContaining({ severity: 'error', message: expect.stringContaining('in a version that cannot be read') }),
      ]);
      for (const problem of problems) expect(problem.message).not.toContain('\n');
    }
  });

  it('does not print a version it cannot read in the error of the transitive walk', () => {
    // The peer belongs to a package one level down, which only the walk reaches.
    const root = app({
      '@marmeon/core': { version: RC },
      'some-plugin': {
        version: '2.0.0',
        dependencies: { inner: '1.0.0' },
        nested: {
          inner: {
            version: '1.0.0',
            peerDependencies: { '@marmeon/storage': RC },
            nested: { '@marmeon/storage': { version: '9.9.9\n! FAKE' } },
          },
        },
      },
    });
    const problems = problemsAgainst(root, '@marmeon/core', { transitive: true })!;

    expect(problems).toEqual([
      expect.objectContaining({
        severity: 'error',
        message: expect.stringContaining('uses @marmeon/storage in a version that cannot be read'),
      }),
    ]);
    expect(problems[0]?.message).not.toContain('\n');
  });

  it.each([
    ['key', '@marmeon/x\n! FAKE KEY/../../../y', undefined],
    ['name', '@marmeon/storage', '@marmeon/y\n! FAKE NAME'],
  ])('does not print a %s of a manifest that adds a line, in the error of the transitive walk', (_label, key, realName) => {
    // The peer belongs to a package one level down, which only the walk reaches.
    const root = app({
      '@marmeon/core': { version: RC },
      'some-plugin': {
        version: '2.0.0',
        dependencies: { inner: '1.0.0' },
        nested: { inner: { version: '1.0.0', peerDependencies: { [key]: RC }, nested: { [key]: { version: '0.4.0' } } } },
      },
    });

    if (realName !== undefined)
      write(join(root, 'node_modules/some-plugin/node_modules/inner/node_modules', key, 'package.json'), {
        name: realName,
        version: '0.4.0',
      });
    const problems = problemsAgainst(root, '@marmeon/core', { transitive: true })!;

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ severity: 'error' });
    expect(problems[0]?.message).toContain('uses ');
    expect(problems[0]?.message).not.toContain('\n');
  });

  it('puts -D in the command for a package the app lists as a development dependency', () => {
    const root = app({ '@marmeon/core': { version: RC }, marmeon: { version: '0.4.0', dev: true } });

    expect(packageProblems(root)![0]?.fix).toBe(`pnpm add -E -D marmeon@${RC}`);
  });

  it('warns about a range, also when the installed version is the right one', () => {
    const root = app({ '@marmeon/core': { version: RC, spec: `^${RC}` } });

    expect(packageProblems(root)).toEqual([
      expect.objectContaining({
        severity: 'warning',
        message: expect.stringContaining('pin it exactly'),
        fix: `pnpm add -E @marmeon/core@${RC}`,
      }),
    ]);
    expect(packagesCheck(root).report.status).toBe('warning');
  });

  it("finds a second core that a package brings beside the app's", () => {
    const root = app({
      '@marmeon/core': { version: RC },
      '@marmeon/storage': {
        version: RC,
        dependencies: { '@marmeon/core': '0.4.0' },
        nested: { '@marmeon/core': { version: '0.4.0' } },
      },
    });

    expect(packageProblems(root)).toEqual([
      expect.objectContaining({
        severity: 'error',
        message: `@marmeon/storage ${RC} uses @marmeon/core 0.4.0, a second copy next to the app's ${RC} — install it in the app's version`,
        fix: `pnpm add -E @marmeon/core@${RC}`,
      }),
    ]);
  });

  it('reports a package in another version once, not again for what it pins', () => {
    const root = app({
      '@marmeon/core': { version: RC },
      '@marmeon/storage': {
        version: '0.4.0',
        dependencies: { '@marmeon/core': '0.4.0' },
        nested: { '@marmeon/core': { version: '0.4.0' } },
      },
    });

    expect(packageProblems(root)).toHaveLength(1);
  });

  it('does not report workspace links or the 0.0.0 of a development checkout', () => {
    const root = app({
      '@marmeon/core': { version: '0.0.0', spec: 'workspace:*' },
      '@marmeon/storage': { version: '0.0.0', spec: 'workspace:*', dependencies: { '@marmeon/core': 'workspace:*' } },
      marmeon: { version: '0.0.0', spec: 'link:../../packages/cli', dev: true },
    });

    expect(packageProblems(root)).toEqual([]);
  });

  it('is skipped when the app has no framework package installed', () => {
    const root = app({});

    expect(packageProblems(root)).toBeUndefined();
    expect(packagesCheck(root).report).toMatchObject({ status: 'skipped', reason: 'no @marmeon/core installed' });
  });

  it('shows the command of the package manager whose lockfile the app has', () => {
    const packages = {
      '@marmeon/core': { version: RC },
      '@marmeon/storage': { version: '0.4.0' },
      marmeon: { version: '0.4.0', dev: true },
    };
    const withNpm = app(packages);

    writeFileSync(join(withNpm, 'package-lock.json'), '{}');
    expect(packageProblems(withNpm)!.map((problem) => problem.fix)).toEqual([
      `npm install -E -D marmeon@${RC}`,
      `npm install -E @marmeon/storage@${RC}`,
    ]);
    const both = app(packages);

    writeFileSync(join(both, 'package-lock.json'), '{}');
    writeFileSync(join(both, 'pnpm-lock.yaml'), '');
    expect(packageProblems(both)![1]?.fix).toBe(`pnpm add -E @marmeon/storage@${RC}`);
  });

  it('finds a second core that a package of someone else brings', () => {
    const root = app({
      '@marmeon/core': { version: RC },
      'some-plugin': {
        version: '2.0.0',
        dependencies: { '@marmeon/core': '0.9.0' },
        nested: { '@marmeon/core': { version: '0.9.0' } },
      },
    });

    expect(packageProblems(root)).toEqual([
      expect.objectContaining({
        severity: 'error',
        message: expect.stringContaining(`some-plugin 2.0.0 uses @marmeon/core 0.9.0, a second copy next to the app's ${RC}`),
      }),
    ]);
  });

  it('finds the newer framework package a peer of a package of someone else resolves to, when the app does not list it', () => {
    const root = app({
      '@marmeon/core': { version: RC },
      'some-plugin': {
        version: '2.0.0',
        peerDependencies: { '@marmeon/chat-notifications': '^1.0.0-rc.1' },
        nested: { '@marmeon/chat-notifications': { version: '1.0.0' } },
      },
    });

    expect(packageProblems(root)).toEqual([
      expect.objectContaining({
        severity: 'error',
        message: `some-plugin 2.0.0 uses @marmeon/chat-notifications 1.0.0 as its peer, not the app's ${RC} — list @marmeon/chat-notifications in the app in that version`,
        fix: `pnpm add -E @marmeon/chat-notifications@${RC}`,
      }),
    ]);
  });

  it('finds that peer where the package manager put it next to the app, unlisted', () => {
    const root = app({
      '@marmeon/core': { version: RC },
      'some-plugin': { version: '2.0.0', peerDependencies: { '@marmeon/chat-notifications': '^1.0.0-rc.1' } },
    });

    write(join(root, 'node_modules/@marmeon/chat-notifications/package.json'), {
      name: '@marmeon/chat-notifications',
      version: '1.0.0',
    });
    expect(packageProblems(root)).toEqual([
      expect.objectContaining({
        severity: 'error',
        message: `some-plugin 2.0.0 uses @marmeon/chat-notifications 1.0.0 as its peer, not the app's ${RC} — list @marmeon/chat-notifications in the app in that version`,
        fix: `pnpm add -E @marmeon/chat-notifications@${RC}`,
      }),
    ]);
  });

  it('finds nothing for a peer of a package of someone else in the version of the app', () => {
    const root = app({
      '@marmeon/core': { version: RC },
      'some-plugin': { version: '2.0.0', peerDependencies: { '@marmeon/chat-notifications': '^1.0.0-rc.1' } },
    });

    write(join(root, 'node_modules/@marmeon/chat-notifications/package.json'), {
      name: '@marmeon/chat-notifications',
      version: RC,
    });
    expect(packageProblems(root)).toEqual([]);
  });

  it("leaves a peer the app lists to the error about the app's own version", () => {
    const root = app({
      '@marmeon/core': { version: RC },
      '@marmeon/chat-notifications': { version: '0.4.0' },
      'some-plugin': {
        version: '2.0.0',
        peerDependencies: { '@marmeon/chat-notifications': '^1.0.0-rc.1' },
        nested: { '@marmeon/chat-notifications': { version: '1.0.0' } },
      },
    });
    const messages = packageProblems(root)!.map((problem) => problem.message);

    expect(messages).toContainEqual(expect.stringContaining('@marmeon/chat-notifications is 0.4.0'));
    expect(messages.filter((message) => message.includes('as its peer'))).toEqual([]);
  });

  it('finds the peer of a package the app lists as a development dependency', () => {
    const root = app({
      '@marmeon/core': { version: RC },
      'some-plugin': {
        version: '2.0.0',
        dev: true,
        peerDependencies: { '@marmeon/chat-notifications': '^1.0.0-rc.1' },
        nested: { '@marmeon/chat-notifications': { version: '1.0.0' } },
      },
    });

    expect(packageProblems(root)).toEqual([
      expect.objectContaining({ severity: 'error', message: expect.stringContaining('as its peer') }),
    ]);
  });

  it.each([
    ['when it is declared as a dependency and as a peer', { group: 'both' }, {}],
    ['when the walk sees it as well', { group: 'peer' }, { transitive: true }],
  ] as const)('reports a peer in another version once %s', (_label, { group }, options) => {
    const range = { '@marmeon/chat-notifications': '^1.0.0-rc.1' };
    const root = app({
      '@marmeon/core': { version: RC },
      'some-plugin': {
        version: '2.0.0',
        ...(group === 'both' ? { dependencies: range } : {}),
        peerDependencies: range,
        nested: { '@marmeon/chat-notifications': { version: '1.0.0' } },
      },
    });

    expect(problemsAgainst(root, '@marmeon/core', options)).toHaveLength(1);
  });

  it('reports a peer in another version once when the app resolves a copy of its own elsewhere', () => {
    const root = app({
      '@marmeon/core': { version: RC },
      'some-plugin': {
        version: '2.0.0',
        peerDependencies: { '@marmeon/chat-notifications': '^1.0.0-rc.1' },
        nested: { '@marmeon/chat-notifications': { version: '1.0.0' } },
      },
    });

    write(join(root, 'node_modules/@marmeon/chat-notifications/package.json'), {
      name: '@marmeon/chat-notifications',
      version: RC,
    });
    expect(packageProblems(root)).toEqual([
      expect.objectContaining({ severity: 'error', message: expect.stringContaining('as its peer') }),
    ]);
  });

  it('does not print a version it cannot read in the error about a peer', () => {
    const root = app({
      '@marmeon/core': { version: RC },
      'some-plugin': {
        version: '2.0.0\n! FAKE',
        peerDependencies: { '@marmeon/chat-notifications': '^1.0.0-rc.1' },
        nested: { '@marmeon/chat-notifications': { version: '9.9.9\n! FAKE' } },
      },
    });
    const [problem] = packageProblems(root)!;

    expect(problem?.message).toBe(
      `some-plugin in a version that cannot be read uses @marmeon/chat-notifications in a version that cannot be read as its peer, not the app's ${RC} — list @marmeon/chat-notifications in the app in that version`,
    );
    expect(packageAdvice(root).join('')).not.toContain('\n');
  });

  it('reports a peer once when the app resolves a copy elsewhere in the same version', () => {
    const root = app({
      '@marmeon/core': { version: RC },
      'some-plugin': {
        version: '2.0.0',
        peerDependencies: { '@marmeon/chat-notifications': '^1.0.0-rc.1' },
        nested: { '@marmeon/chat-notifications': { version: '1.0.0' } },
      },
    });

    write(join(root, 'node_modules/@marmeon/chat-notifications/package.json'), {
      name: '@marmeon/chat-notifications',
      version: '1.0.0',
    });
    expect(packageProblems(root)).toEqual([
      expect.objectContaining({ severity: 'error', message: expect.stringContaining('as its peer') }),
    ]);
  });

  it('judges the copy of a linked package that the app loads when strict, not one of the same name above the app', () => {
    const outer = realpathSync(tempDir('marmeon-packages-outer-'));
    const root = join(outer, 'app');
    const plugin = join(outer, 'plugin');

    write(join(root, 'package.json'), { name: 'shop', dependencies: { '@marmeon/core': RC, 'some-plugin': 'link:../plugin' } });
    write(join(root, 'node_modules/@marmeon/core/package.json'), { name: '@marmeon/core', version: RC });
    write(join(plugin, 'package.json'), {
      name: 'some-plugin',
      peerDependencies: { '@marmeon/chat-notifications': '^1.0.0-rc.1' },
    });
    write(join(plugin, 'node_modules/@marmeon/chat-notifications/package.json'), {
      name: '@marmeon/chat-notifications',
      version: RC,
    });
    link(plugin, join(root, 'node_modules/some-plugin'));
    write(join(outer, 'node_modules/some-plugin/package.json'), {
      name: 'some-plugin',
      version: '1.9.0',
      peerDependencies: { '@marmeon/chat-notifications': '^1.0.0-rc.1' },
    });
    write(join(outer, 'node_modules/some-plugin/node_modules/@marmeon/chat-notifications/package.json'), {
      name: '@marmeon/chat-notifications',
      version: '1.0.0',
    });

    expect(problemsAgainst(root, '@marmeon/core', { strict: true, transitive: true })).toEqual([]);
  });

  it('leaves a peer whose range is not a string to the warning about its copy', () => {
    const root = app({
      '@marmeon/core': { version: RC },
      'some-plugin': { version: '2.0.0', nested: { '@marmeon/chat-notifications': { version: '1.0.0' } } },
    });

    write(join(root, 'node_modules/some-plugin/package.json'), {
      name: 'some-plugin',
      version: '2.0.0',
      peerDependencies: { '@marmeon/chat-notifications': 1 },
    });
    write(join(root, 'node_modules/@marmeon/chat-notifications/package.json'), {
      name: '@marmeon/chat-notifications',
      version: RC,
    });
    expect(packageProblems(root)).toEqual([expect.objectContaining({ severity: 'warning' })]);
  });

  it('refuses a package of someone else it cannot read when strict, without the walk', () => {
    const root = app({ '@marmeon/core': { version: RC }, 'some-plugin': { version: '2.0.0' } });

    writeFileSync(join(root, 'node_modules/some-plugin/package.json'), '{ not json');
    expect(() => problemsAgainst(root, '@marmeon/core', { strict: true })).toThrow(
      'node_modules/some-plugin has no package.json that can be read',
    );
  });

  it('leaves a peer with a workspace range alone', () => {
    const root = app({
      '@marmeon/core': { version: RC },
      'some-plugin': {
        version: '2.0.0',
        peerDependencies: { '@marmeon/chat-notifications': 'workspace:*' },
        nested: { '@marmeon/chat-notifications': { version: '1.0.0' } },
      },
    });

    expect(packageProblems(root)).toEqual([]);
  });

  it('finds nothing for a peer of a package of someone else that is not installed', () => {
    const root = app({
      '@marmeon/core': { version: RC },
      'some-plugin': { version: '2.0.0', peerDependencies: { '@marmeon/chat-notifications': '^1.0.0-rc.1' } },
    });

    expect(packageProblems(root)).toEqual([]);
  });

  it('does not warn about the range of a package it already reports', () => {
    const root = app({ '@marmeon/core': { version: RC }, '@marmeon/storage': { version: '0.4.0', spec: '^0.4.0' } });

    expect(packageProblems(root)).toHaveLength(1);
  });

  it('says that package.json could not be read, not that core is missing', () => {
    const root = realpathSync(tempDir('marmeon-packages-'));

    writeFileSync(join(root, 'package.json'), '{ not json');
    expect(packagesCheck(root).report).toMatchObject({
      status: 'error',
      reason: 'the packages could not be read: package.json could not be read',
    });
  });
});

/**
 * A pnpm-like layout built with links: the app lists `@marmeon/core`, `@marmeon/storage` and a package `ui` of someone else. `ui` declares
 * `@marmeon/storage` in `group` and resolves it from its own real directory, to the copy the app uses (`shared`) or to a second directory.
 */
interface Workspace {
  group?: 'dependencies' | 'peerDependencies';
  /** How `ui` spells the range of the declared package. */
  spec?: string;
  dev?: boolean;
  /** `ui` resolves the package to the directory the app resolves it to. */
  shared?: boolean;
  /** The version of the second copy. */
  copy?: string;
  /** `ui` has no copy of its own to resolve. */
  unresolved?: boolean;
  /** The app has no `@marmeon/storage`. */
  missing?: boolean;
  /** The declared package (default `@marmeon/storage`). */
  declared?: string;
  /** `ui` lives outside the app's directory, so that nothing resolves from its real directory. */
  outside?: boolean;
  /** The app lists no `@marmeon/core` (it is installed). */
  unlisted?: boolean;
}

function real(dir: string, manifest: Record<string, unknown>): string {
  write(join(dir, 'package.json'), manifest);

  return dir;
}

function link(target: string, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path, 'dir');
}

function workspace({
  group = 'dependencies',
  spec = RC,
  dev = false,
  shared = false,
  copy = RC,
  unresolved = false,
  missing = false,
  declared = '@marmeon/storage',
  outside = false,
  unlisted = false,
}: Workspace = {}): string {
  const root = realpathSync(tempDir('marmeon-copies-'));
  const store = join(root, 'node_modules/.pnpm');
  const modules = join(root, 'node_modules');
  const listed: Record<string, string> = {
    ...(unlisted ? {} : { '@marmeon/core': RC }),
    ...(missing ? {} : { [declared]: RC }),
    ...(dev ? {} : { ui: '1.0.0' }),
  };

  write(join(root, 'package.json'), { name: 'shop', dependencies: listed, ...(dev ? { devDependencies: { ui: '1.0.0' } } : {}) });
  link(
    real(join(store, 'core/node_modules/@marmeon/core'), { name: '@marmeon/core', version: RC }),
    join(modules, '@marmeon/core'),
  );
  const own = missing ? undefined : real(join(store, 'own/node_modules', declared), { name: declared, version: RC });

  if (own !== undefined) link(own, join(modules, declared));
  const ui = real(join(outside ? realpathSync(tempDir('marmeon-outside-')) : store, 'ui/node_modules/ui'), {
    name: 'ui',
    version: '1.0.0',
    [group]: { [declared]: spec },
  });

  link(ui, join(modules, 'ui'));
  if (!unresolved)
    link(
      shared && own !== undefined ? own : real(join(store, 'other/node_modules', declared), { name: declared, version: copy }),
      join(dirname(ui), declared),
    );

  return root;
}

describe('a second copy of a framework package in one version', () => {
  const finding = (root: string) => packageProblems(root)!.filter((problem) => problem.severity === 'warning');

  it.each([
    ['a dependency', { group: 'dependencies' }],
    ['a peer', { group: 'peerDependencies' }],
    ['a workspace range', { spec: 'workspace:*' }],
    ['a dependency of a development dependency', { dev: true }],
  ] as const)('warns about the copy a package of someone else resolves as %s', (_label, options) => {
    const root = workspace(options);

    expect(packageProblems(root)).toEqual([
      expect.objectContaining({
        severity: 'warning',
        message: 'ui resolves another copy of @marmeon/storage (the same version, other peers)',
        fix: "align the peers' versions, then pnpm dedupe",
        docs: 'docs/package-publishing.md#one-copy-of-a-framework-package',
        rule: 'marmeon(packages)',
      }),
    ]);
    expect(packagesCheck(root).report.status).toBe('warning');
    expect(packageAdvice(root)).toEqual([
      `ui resolves another copy of @marmeon/storage (the same version, other peers): align the peers' versions, then pnpm dedupe`,
    ]);
  });

  it('says it once when a package declares the copy twice', () => {
    const root = workspace();
    const ui = join(root, 'node_modules/.pnpm/ui/node_modules/ui');

    write(join(ui, 'package.json'), {
      name: 'ui',
      version: '1.0.0',
      dependencies: { '@marmeon/storage': RC },
      peerDependencies: { '@marmeon/storage': RC },
    });
    expect(finding(root)).toHaveLength(1);
  });

  it('finds nothing when both links lead to one real directory', () => {
    const root = workspace({ shared: true });

    expect(packageProblems(root)).toEqual([]);
    expect(packageAdvice(root)).toEqual([]);
  });

  it('finds nothing for a package that reaches the same directory as the app by walking up from its real directory', () => {
    expect(packageProblems(workspace({ unresolved: true }))).toEqual([]);
  });

  it('finds nothing for a package that does not resolve from the real directory of the package at all', () => {
    expect(packageProblems(workspace({ unresolved: true, outside: true }))).toEqual([]);
  });

  it('finds nothing for a package that is not a framework package, in two directories at one version', () => {
    const root = workspace({ declared: 'react' });

    expect(packageProblems(root)).toEqual([]);
    expect(packageAdvice(root, 'copies')).toEqual([]);
  });

  it.each([
    ['a peer', { group: 'peerDependencies' }],
    ['a workspace range', { spec: 'workspace:*' }],
  ] as const)('warns, never an error, about a copy in another version that %s declares', (_label, options) => {
    const root = workspace({ ...options, copy: '0.4.0' });

    expect(packageProblems(root)).toEqual([
      expect.objectContaining({
        severity: 'warning',
        message: `ui resolves its own copy of @marmeon/storage 0.4.0, the app has ${RC}`,
        fix: "align the peers' versions, then pnpm dedupe",
      }),
    ]);
    expect(packagesCheck(root).report.status).toBe('warning');
  });

  it('does not print a version it cannot read, whatever the manifest says', () => {
    const root = workspace({ group: 'peerDependencies', copy: '1.0.0\nforged line' });
    const [problem] = packageProblems(root)!;

    expect(problem?.message).toBe(
      `ui resolves its own copy of @marmeon/storage in a version that cannot be read, the app has ${RC}`,
    );
    expect(packageAdvice(root).join('')).not.toContain('\n');
  });

  it.each([
    ['in a name that is not a package of the framework', '@marmeon/../evil\nforged'],
    ['in a name with a line break', '@marmeon/evil\nforged'],
  ])('skips a key of a foreign manifest %s', (_label, key) => {
    for (const copy of [RC, '0.4.0']) {
      const root = workspace();
      const ui = join(root, 'node_modules/.pnpm/ui/node_modules/ui');

      write(join(ui, 'package.json'), {
        name: 'ui',
        version: '1.0.0',
        dependencies: { [key]: RC },
        peerDependencies: { [key]: RC },
      });
      write(join(root, 'node_modules/evil\nforged/package.json'), { name: 'evil', version: RC });
      write(join(root, 'node_modules/@marmeon/evil\nforged/package.json'), { name: 'evil', version: RC });
      write(join(ui, 'node_modules/evil\nforged/package.json'), { name: 'evil', version: copy });
      write(join(root, 'node_modules/.pnpm/ui/node_modules/@marmeon/evil\nforged/package.json'), { name: 'evil', version: copy });
      expect(packageProblems(root)).toEqual([]);
      expect(packageAdvice(root).join('')).not.toContain('\n');
      expect(packageAdvice(root, 'copies')).toEqual([]);
    }
  });

  it('gives nothing as copies where the app does not list the installed core', () => {
    const root = workspace({ unlisted: true });

    expect(packageProblems(root)).toBeUndefined();
    expect(packageAdvice(root, 'copies')).toEqual([]);
    expect(packageAdvice(workspace(), 'copies')).toHaveLength(1);
  });

  it('finds nothing when the app has no copy of the package to compare', () => {
    expect(packageProblems(workspace({ missing: true }))).toEqual([]);
  });

  it('leaves the CLI out: it is types only', () => {
    expect(packageProblems(workspace({ declared: 'marmeon' }))).toEqual([]);
  });

  it('keeps another version as the one error, with no warning beside it', () => {
    const root = workspace({ copy: '0.4.0' });
    const problems = packageProblems(root)!;

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ severity: 'error', message: expect.stringContaining('uses @marmeon/storage 0.4.0') });
    expect(problems.filter((problem) => problem.severity === 'warning')).toEqual([]);
  });

  it('leaves the check unable to run when a manifest cannot be read, not a thrown error', () => {
    const root = workspace();

    writeFileSync(join(root, 'package.json'), '{');
    expect(packagesCheck(root).report).toMatchObject({
      status: 'error',
      reason: 'the packages could not be read: package.json could not be read',
    });
    expect(packageAdvice(root)).toEqual([]);
  });

  it('gives only the copies as advice when asked for those', () => {
    const root = workspace();

    expect(packageAdvice(root, 'copies')).toEqual([
      `ui resolves another copy of @marmeon/storage (the same version, other peers): align the peers' versions, then pnpm dedupe`,
    ]);
    const mixed = workspace({ copy: '0.4.0' });

    expect(packageAdvice(mixed)).toHaveLength(1);
    expect(packageAdvice(mixed, 'copies')).toEqual([]);
  });
});

describe('a folder in node_modules without a package.json that can be read', () => {
  /** An app below a directory with a `node_modules` of its own, which a lookup reaches past the app's. */
  function nested(packages: Record<string, Installed>, above: Record<string, Installed>): string {
    const outer = realpathSync(tempDir('marmeon-packages-outer-'));
    const root = join(outer, 'app');
    const dependencies = Object.fromEntries(Object.entries(packages).map(([name, { version, spec }]) => [name, spec ?? version]));

    write(join(root, 'package.json'), { name: 'shop', dependencies });
    install(join(root, 'node_modules'), packages);
    install(join(outer, 'node_modules'), above);

    return root;
  }

  /** Puts an empty folder where the package was installed. */
  function empty(folder: string): void {
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
  }

  const unreadable = (name: string, install = 'pnpm install --force') =>
    expect.objectContaining({
      severity: 'error',
      message: `Node takes node_modules/${name} for ${name}, which has no package.json that can be read`,
      fix: `remove that folder, then run ${install}`,
    });

  /** The app as a deploy's `current` link names it. */
  function linked(root: string): string {
    const current = join(tempDir('marmeon-packages-current-'), 'current');

    symlinkSync(root, current, 'dir');

    return current;
  }

  it('is an error for a listed package, though a good copy lies further up', () => {
    const packages = { '@marmeon/core': { version: RC }, '@marmeon/storage': { version: RC, spec: `^${RC}` } };
    const root = nested(packages, { '@marmeon/storage': { version: RC } });

    empty(join(root, 'node_modules/@marmeon/storage'));

    expect(packageProblems(root)).toEqual([unreadable('@marmeon/storage')]);
  });

  it('fails the check for @marmeon/core itself instead of skipping it, with one finding', () => {
    const packages = {
      '@marmeon/core': { version: RC },
      '@marmeon/storage': { version: RC },
      // Its own copy of storage is a warning while the core can be read.
      'some-plugin': {
        version: '2.0.0',
        dependencies: { '@marmeon/storage': 'workspace:*' },
        nested: { '@marmeon/storage': { version: RC } },
      },
    };
    const root = nested(packages, { '@marmeon/core': { version: RC } });

    empty(join(root, 'node_modules/@marmeon/core'));

    expect(packagesCheck(root).report.status).toBe('failed');
    expect(packageProblems(root)).toEqual([unreadable('@marmeon/core')]);
  });

  it('is an error for a package.json that is not JSON, with the npm command in an npm app', () => {
    const root = nested({ '@marmeon/core': { version: RC }, '@marmeon/storage': { version: RC } }, {});

    writeFileSync(join(root, 'node_modules/@marmeon/storage/package.json'), '{ not json');
    writeFileSync(join(root, 'package-lock.json'), '{}');

    expect(packageProblems(root)).toEqual([unreadable('@marmeon/storage', 'npm install')]);
  });

  it.each([
    ['the app as it is', (root: string) => root],
    ['the app behind a symlink', linked],
  ])('is one finding where other packages resolve the same folder: %s', (_label, at) => {
    const root = nested(
      {
        '@marmeon/core': { version: RC },
        '@marmeon/storage': { version: RC },
        '@marmeon/mail': { version: RC, dependencies: { '@marmeon/storage': RC } },
        'some-plugin': { version: '2.0.0', dependencies: { '@marmeon/storage': RC } },
      },
      {},
    );

    empty(join(root, 'node_modules/@marmeon/storage'));

    expect(packageProblems(at(root))).toEqual([unreadable('@marmeon/storage')]);
  });

  it.each([
    ['the app as it is', '{ not json', '../packages/storage', (root: string) => root],
    ['the app behind a symlink', '{ not json', '../packages/storage', linked],
    ['one without a package.json', undefined, 'node_modules/@marmeon/storage', (root: string) => root],
  ])('never says to remove the source of a workspace package: %s', (_label, manifest, path, at) => {
    const root = nested({ '@marmeon/core': { version: RC } }, {});
    const source = join(root, '../packages/storage');

    write(join(root, 'package.json'), {
      name: 'shop',
      dependencies: { '@marmeon/core': RC, '@marmeon/storage': 'workspace:*' },
    });
    mkdirSync(source, { recursive: true });
    if (manifest !== undefined) writeFileSync(join(source, 'package.json'), manifest);
    link(source, join(root, 'node_modules/@marmeon/storage'));

    expect(packageProblems(at(root))).toEqual([
      expect.objectContaining({
        severity: 'error',
        message: `Node takes ${path} for @marmeon/storage, which has no package.json that can be read`,
        fix: 'give it a package.json that can be read',
      }),
    ]);
  });

  it('is one error for a listed package with an empty folder, beside a plugin that has a good copy of its own', () => {
    const root = nested(
      {
        '@marmeon/core': { version: RC },
        '@marmeon/storage': { version: RC },
        'some-plugin': {
          version: '2.0.0',
          dependencies: { '@marmeon/storage': RC },
          nested: { '@marmeon/storage': { version: RC } },
        },
      },
      {},
    );

    empty(join(root, 'node_modules/@marmeon/storage'));

    expect(packageProblems(root)).toEqual([unreadable('@marmeon/storage')]);
  });

  it('keeps its message about a version that cannot be read when strict', () => {
    const root = nested({ '@marmeon/core': { version: RC }, '@marmeon/storage': { version: RC } }, {});

    empty(join(root, 'node_modules/@marmeon/storage'));

    expect(problemsAgainst(root, '@marmeon/core', { strict: true })).toEqual([
      expect.objectContaining({
        severity: 'error',
        message: `@marmeon/storage is in a version that cannot be read, the app's framework is ${RC} — install it in that version`,
        fix: `pnpm add -E @marmeon/storage@${RC}`,
      }),
    ]);
  });

  /** The finding about a folder that a package resolves, `path` from the app. */
  const unreadableAt = (path: string, name: string) =>
    expect.objectContaining({
      severity: 'error',
      message: `Node takes ${path} for ${name}, which has no package.json that can be read`,
      fix: 'remove that folder, then run pnpm install --force',
    });

  it.each([
    ['a dependency of a package of someone else', 'some-plugin', { dependencies: { '@marmeon/storage': RC } }],
    ['a peer the app does not list', 'some-plugin', { peerDependencies: { '@marmeon/storage': RC } }],
    ['a dependency of a framework package', '@marmeon/mail', { dependencies: { '@marmeon/storage': RC } }],
  ])('is one error for a copy that a package resolves: %s', (_label, holder, declared) => {
    const root = nested({ '@marmeon/core': { version: RC }, [holder]: { version: RC, ...declared } }, {});
    const folder = `node_modules/${holder}/node_modules/@marmeon/storage`;

    mkdirSync(join(root, folder), { recursive: true });

    expect(packageProblems(root)).toEqual([unreadableAt(folder, '@marmeon/storage')]);
  });

  it('is a warning about the copy for a peer the app lists', () => {
    const root = nested(
      {
        '@marmeon/core': { version: RC },
        '@marmeon/storage': { version: RC },
        'some-plugin': { version: '2.0.0', peerDependencies: { '@marmeon/storage': RC } },
      },
      {},
    );

    mkdirSync(join(root, 'node_modules/some-plugin/node_modules/@marmeon/storage'), { recursive: true });

    expect(packageProblems(root)).toEqual([
      expect.objectContaining({
        severity: 'warning',
        message: expect.stringContaining('resolves its own copy of @marmeon/storage in a version that cannot be read'),
      }),
    ]);
  });

  it('is one error for a folder that four packages resolve and the app does not list', () => {
    const http = { dependencies: { '@marmeon/http': RC } };
    const root = nested(
      {
        '@marmeon/core': { version: RC },
        '@marmeon/mail': { version: RC, ...http },
        '@marmeon/queue': { version: RC, ...http },
        'some-plugin': { version: '2.0.0', ...http },
        'other-plugin': { version: '2.0.0', peerDependencies: { '@marmeon/http': RC } },
      },
      {},
    );

    mkdirSync(join(root, 'node_modules/@marmeon/http'), { recursive: true });

    expect(packageProblems(root)).toEqual([unreadableAt('node_modules/@marmeon/http', '@marmeon/http')]);
  });

  it('is one finding in a pnpm layout, where two links name one empty folder of the store', () => {
    const root = nested({ '@marmeon/core': { version: RC } }, {});
    const store = join(root, 'node_modules/.pnpm');
    const storage = join(store, 'storage/node_modules/@marmeon/storage');
    const mail = join(store, 'mail/node_modules/@marmeon/mail');

    write(join(root, 'package.json'), {
      name: 'shop',
      dependencies: { '@marmeon/core': RC, '@marmeon/mail': RC, '@marmeon/storage': RC },
    });
    mkdirSync(storage, { recursive: true });
    write(join(mail, 'package.json'), { name: '@marmeon/mail', version: RC, dependencies: { '@marmeon/storage': RC } });
    link(mail, join(root, 'node_modules/@marmeon/mail'));
    link(storage, join(root, 'node_modules/@marmeon/storage'));
    link(storage, join(store, 'mail/node_modules/@marmeon/storage'));

    expect(packageProblems(root)).toEqual([unreadable('@marmeon/storage')]);
  });

  it('warns about a package of someone else whose own folder is empty, and does not judge the copy further up', () => {
    const root = nested(
      { '@marmeon/core': { version: RC }, 'some-plugin': { version: '2.0.0' } },
      {
        'some-plugin': {
          version: '2.0.0',
          dependencies: { '@marmeon/core': '0.4.0' },
          nested: { '@marmeon/core': { version: '0.4.0' } },
        },
      },
    );

    empty(join(root, 'node_modules/some-plugin'));

    expect(packageProblems(root)).toEqual([
      expect.objectContaining({
        severity: 'warning',
        message:
          'Node takes node_modules/some-plugin for some-plugin, which has no package.json that can be read, so its copies of @marmeon packages are not judged',
        fix: 'remove that folder, then run pnpm install --force',
      }),
    ]);
    expect(packagesCheck(root).report.status).toBe('warning');
  });

  describe.skipIf(process.getuid?.() === 0)('without permission', () => {
    function lock(folder: string): void {
      chmodSync(folder, 0o000);
      onTestFinished(() => chmodSync(folder, 0o755));
    }

    it('passes over a folder it cannot stat, as import does', () => {
      const root = nested(
        {
          '@marmeon/core': { version: RC },
          'some-plugin': { version: '2.0.0', peerDependencies: { '@marmeon/storage': RC } },
        },
        { other: { version: '1.0.0' } },
      );

      lock(join(root, '../node_modules'));

      expect(packageProblems(root)).toEqual([]);
    });

    it('refuses a folder it cannot stat when strict, though a good copy lies further up', () => {
      const outer = realpathSync(tempDir('marmeon-packages-outer-'));
      const root = join(outer, 'mid/app');

      write(join(root, 'package.json'), { name: 'shop', dependencies: { '@marmeon/core': RC, lib: '1.0.0' } });
      install(join(root, 'node_modules'), { '@marmeon/core': { version: RC } });
      install(join(outer, 'node_modules'), { lib: { version: '1.0.0' } });
      mkdirSync(join(outer, 'mid/node_modules'));
      lock(join(outer, 'mid/node_modules'));

      expect(() => secondCopies(root, '@marmeon/core')).toThrow(
        new UnreadableTree('../node_modules/lib has no package.json that can be read'),
      );
    });

    it('is an error for a folder whose package.json it cannot look at', () => {
      const root = nested({ '@marmeon/core': { version: RC }, '@marmeon/storage': { version: RC } }, {});

      lock(join(root, 'node_modules/@marmeon/storage'));

      expect(packageProblems(root)).toEqual([unreadable('@marmeon/storage')]);
    });
  });

  it('does not look past a manifest without a version for one further up', () => {
    const root = nested(
      { '@marmeon/core': { version: RC }, '@marmeon/storage': { version: RC } },
      { '@marmeon/storage': { version: '0.4.0' } },
    );

    write(join(root, 'node_modules/@marmeon/storage/package.json'), { name: '@marmeon/storage' });

    expect(packageProblems(root)).toEqual([]);
  });

  it('passes over a plain file of the name and judges the copy further up', () => {
    const root = nested(
      { '@marmeon/core': { version: RC }, '@marmeon/storage': { version: RC } },
      { '@marmeon/storage': { version: '0.4.0' } },
    );

    rmSync(join(root, 'node_modules/@marmeon/storage'), { recursive: true, force: true });
    writeFileSync(join(root, 'node_modules/@marmeon/storage'), '');

    expect(packageProblems(root)).toEqual([
      expect.objectContaining({ message: expect.stringContaining('@marmeon/storage is 0.4.0') }),
    ]);
  });
});
