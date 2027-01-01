import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../../scripts/test/temp-dir.js';
import { problemsAgainst, secondCopies, UnreadableTree } from './packages.ts';

const CORE = '@marmeon/core';
const ALIAS = `npm:${CORE}@1.0.0`;
const ENDLESS = new UnreadableTree('the dependencies of the app could not be followed to an end');

const installed = (dir: string, name: string) => join(dir, 'node_modules', name);

/** Writes the package.json of `dir`: an object as JSON, a string as it is. */
function put(dir: string, manifest: object | string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));

  return dir;
}

function link(target: string, at: string): void {
  mkdirSync(dirname(at), { recursive: true });
  symlinkSync(target, at, 'dir');
}

/** An app on core 1.1.0. */
function shop(root: string, { dependencies = {}, ...groups }: Record<string, Record<string, string>>): void {
  put(root, { name: 'shop', version: '3.0.0', dependencies: { [CORE]: '1.1.0', ...dependencies }, ...groups });
  put(installed(root, CORE), { name: CORE, version: '1.1.0' });
}

/** `name` in version 2.0.0, installed in the `node_modules` of `dir`. */
const pack = (dir: string, name: string, manifest: object) => put(installed(dir, name), { name, version: '2.0.0', ...manifest });

/** A copy of core 1.0.0 that `holder` resolves as `key`. */
const oldCore = (holder: string, key = CORE) => put(installed(holder, key), { name: CORE, version: '1.0.0' });

/** The finding of the version check for a copy of core 1.0.0. */
const second = (holder: string, label: string, key: string) => ({
  severity: 'error',
  message: `${holder} uses ${label} 1.0.0, a second copy next to the app's 1.1.0 — install it in the app's version`,
  file: 'package.json',
  fix: `pnpm add -E ${key}@1.1.0`,
  docs: 'docs/check.md#the-packages-check',
  rule: 'marmeon(packages)',
});
const aliased = (holder: string, key: string) => second(holder, `${key} (${CORE})`, key);

/** The advice for a copy of core 1.0.0. */
const own = (holder: string, fix: string) => `${holder} resolves its own copy of ${CORE} 1.0.0, the app has 1.1.0: ${fix}`;
const pinned = (holder: string) =>
  own(holder, `use a version of ${holder} that depends on the app's, or override ${CORE} to 1.1.0`);
const ranged = (holder: string) => own(holder, "align the peers' versions, then pnpm dedupe");
const twice = (holder: string, key: string) => `${holder} lists ${CORE} a second time as "${key}" — list it once`;

/** An app whose `a` and `b` need each other, and `b` the app. */
function cycle(root: string): void {
  shop(root, { dependencies: { a: '2.0.0', legacy: ALIAS }, devDependencies: { tool: ALIAS } });
  oldCore(root, 'legacy');
  oldCore(root, 'tool');
  pack(root, 'a', { dependencies: { b: '2.0.0' } });
  pack(root, 'b', { dependencies: { a: '2.0.0' }, peerDependencies: { shop: '3.0.0' } });
  link(root, installed(root, 'shop'));
}

/** An app with two packages no one can read, one level down. */
function unreadable(root: string): void {
  shop(root, { dependencies: { acme: '2.0.0' } });
  pack(root, 'acme', { optionalDependencies: { left: '1.0.0' }, peerDependencies: { right: '1.0.0' } });
  put(installed(root, 'left'), '{ not json');
  put(installed(root, 'right'), '[]');
}

/** The app at `root`, entered through a symlink. */
function current(root: string): string {
  link(root, join(root, '../current'));

  return join(root, '../current');
}

const versions = (root: string, maxWalk?: number) =>
  problemsAgainst(root, CORE, { transitive: true, strict: true, ...(maxWalk === undefined ? {} : { maxWalk }) });
const copies = (root: string, maxWalk?: number) => secondCopies(root, CORE, maxWalk);

/** `build` lays the app out in an empty directory of its own and may give the root to enter it by. */
const layout = (build: (root: string) => string | void) => {
  const root = join(realpathSync(tempDir('marmeon-walk-')), 'app');

  return build(root) ?? root;
};

describe('the version check and the copy advice over one installed tree', () => {
  it.each<{
    tree: string;
    build: (root: string) => string | void;
    problems: object[];
    lines: string[];
    /** The packages each walk follows: the version check, then the copy advice. */
    followed: [number, number];
  }>([
    {
      tree: 'a copy under an alias',
      build: (root) => {
        shop(root, { devDependencies: { plugin: '2.0.0' } });
        oldCore(pack(root, 'plugin', { dependencies: { legacy: ALIAS } }), 'legacy');
      },
      problems: [aliased('plugin 2.0.0', 'legacy')],
      lines: [twice('plugin', 'legacy')],
      followed: [4, 4],
    },
    {
      // Only the copy advice follows the devDependencies of a package installed in place; no walk those of one from a registry.
      tree: 'devDependencies of a linked package',
      build: (root) => {
        shop(root, { dependencies: { ui: 'workspace:*', acme: '2.0.0' } });
        oldCore(put(join(root, 'packages/ui'), { name: 'ui', version: '2.0.0', devDependencies: { [CORE]: '1.0.0' } }));
        link(join(root, 'packages/ui'), installed(root, 'ui'));
        oldCore(pack(root, 'acme', { devDependencies: { [CORE]: '1.0.0' } }));
      },
      problems: [],
      lines: [ranged('ui')],
      followed: [4, 5],
    },
    {
      // The app is followed a second time: still the app to the version check, a package to the copy advice.
      tree: 'a cycle back to the app',
      build: cycle,
      problems: [],
      lines: [twice('the app', 'legacy'), twice('the app', 'tool'), twice('shop', 'legacy'), twice('shop', 'tool')],
      followed: [7, 7],
    },
    {
      // The cycle reaches the real path of the app, which is not the root the version check was given.
      tree: 'a cycle back to a symlinked app',
      build: (root) => {
        cycle(root);

        return current(root);
      },
      problems: [aliased('shop 3.0.0', 'legacy')],
      lines: [twice('the app', 'legacy'), twice('the app', 'tool'), twice('shop', 'legacy'), twice('shop', 'tool')],
      followed: [7, 7],
    },
    {
      // Breadth first, and each in the order of its own groups: peers before optionals, optionals before peers.
      tree: 'copies in every group, on two levels',
      build: (root) => {
        shop(root, { dependencies: { x: '2.0.0', m: '2.0.0', y: '2.0.0' } });

        for (const name of ['x', 'y']) {
          pack(root, name, { dependencies: { [`${name}1`]: '2.0.0' } });
          oldCore(pack(root, `${name}1`, { dependencies: { [CORE]: '1.0.0' } }));
        }

        const holder = pack(root, 'm', {
          name: 'real-m',
          peerDependencies: { k3: ALIAS },
          optionalDependencies: { k2: ALIAS },
          dependencies: { k1: ALIAS },
        });

        for (const key of ['k1', 'k2', 'k3']) oldCore(holder, key);
      },
      problems: [
        aliased('m 2.0.0', 'k1'),
        aliased('m 2.0.0', 'k3'),
        aliased('m 2.0.0', 'k2'),
        second('x1 2.0.0', CORE, CORE),
        second('y1 2.0.0', CORE, CORE),
      ],
      lines: [twice('real-m', 'k1'), twice('real-m', 'k2'), twice('real-m', 'k3'), pinned('x1'), pinned('y1')],
      followed: [12, 12],
    },
    {
      // The version check follows a key that is a path, and the letters of a group that is a string; the copy advice follows a range that is no string.
      tree: 'declarations no package manager writes',
      build: (root) => {
        shop(root, { dependencies: { acme: '2.0.0', text: '2.0.0' } });
        oldCore(pack(root, 'acme', { dependencies: { '../../elsewhere': '1.0.0' }, peerDependencies: { [CORE]: 1 } }));
        oldCore(pack(root, 'elsewhere', { dependencies: { legacy: ALIAS } }), 'legacy');
        oldCore(pack(root, 'text', { dependencies: 'x' }), '0');
      },
      problems: [aliased('text 2.0.0', '0'), aliased('../../elsewhere 2.0.0', 'legacy')],
      lines: [ranged('acme')],
      followed: [7, 5],
    },
  ])('judges $tree', ({ build, problems, lines, followed: [byVersions, byCopies] }) => {
    const root = layout(build);

    expect(versions(root)).toEqual(problems);
    expect(copies(root)).toEqual(lines);
    // Exactly as many packages as the limit allows, and one more than it does.
    expect(versions(root, byVersions)).toEqual(problems);
    expect(() => versions(root, byVersions - 1)).toThrow(ENDLESS);
    expect(copies(root, byCopies)).toEqual(lines);
    expect(() => copies(root, byCopies - 1)).toThrow(ENDLESS);
  });

  it('refuses the first package it cannot read, named from the root each of them starts at', () => {
    const root = layout(unreadable);

    expect(() => versions(root)).toThrow(new UnreadableTree('node_modules/right has no package.json that can be read'));
    expect(() => copies(root)).toThrow(new UnreadableTree('node_modules/left has no package.json that can be read'));
    const linked = current(root);

    expect(() => versions(linked)).toThrow(new UnreadableTree('../app/node_modules/right has no package.json that can be read'));
    expect(() => copies(linked)).toThrow(new UnreadableTree('node_modules/left has no package.json that can be read'));
  });

  it('follows a package installed above the app, except in a strict version check', () => {
    const root = layout((app) => {
      shop(app, { dependencies: { plugin: '2.0.0' } });
      pack(join(app, '..'), 'plugin', { dependencies: { inner: '2.0.0' } });
      oldCore(pack(join(app, '..'), 'inner', { dependencies: { [CORE]: '1.0.0' } }));
    });

    expect(versions(root)).toEqual([]);
    expect(problemsAgainst(root, CORE, { transitive: true })).toEqual([second('inner 2.0.0', CORE, CORE)]);
    expect(copies(root)).toEqual([pinned('inner')]);
  });
});
