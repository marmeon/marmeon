import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { tempDir } from '../../../../scripts/test/temp-dir.js';
import { generateManifest, loadDiscoveredPackages, manifestPath } from './discover.ts';
import { runtimeConditions } from './resolve.ts';

// The owner of a folder can be told apart from the owner of the app only for a user the test cannot become, so `stat` of the folders in
// `owners` reports another user. Everything else is the real file system.
const owners = vi.hoisted(() => new Map<string, number>());

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();

  return {
    ...actual,
    statSync: ((path: string, ...rest: unknown[]) => {
      const stat = (actual.statSync as (...args: unknown[]) => import('node:fs').Stats)(path, ...rest);
      const uid = owners.get(String(path));

      return uid === undefined ? stat : Object.create(stat, { uid: { value: uid } });
    }) as typeof actual.statSync,
  };
});

const PROD = runtimeConditions([], '');
const STRANGER = 4242;

const write = (dir: string, json: object, files: Record<string, string> = {}) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify(json));
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
};

/** Makes `dir` look as if another user owned it, until the test ends. */
function ownedByStranger(dir: string, uid = STRANGER) {
  owners.set(dir, uid);
  onTestFinished(() => void owners.delete(dir));
}

function dependency(dir: string, name: string) {
  write(
    dir,
    { name, version: '1.0.0', type: 'module', main: 'index.js', types: 'index.d.ts' },
    { 'index.js': 'export class Dep {}\n', 'index.d.ts': 'export declare class Dep {}\n' },
  );
}

/** A "marmeon" package `name` whose class `Svc` takes a `Dep` of the package `dep` that it lists in its `dependencies`. */
function injecting(dir: string, name: string, dep: string) {
  write(
    dir,
    {
      name,
      version: '1.0.0',
      type: 'module',
      main: 'index.js',
      types: 'index.d.ts',
      dependencies: { [dep]: '1.0.0' },
      marmeon: {},
    },
    {
      'index.js': 'export class Svc {}\n',
      'index.d.ts': `import { Dep } from '${dep}';\nexport declare class Svc {\n    constructor(d: Dep);\n}\n`,
    },
  );
}

const reason = (uid: number) => `which user ${uid} owns, not the user of the process, root or the owner of the app`;

describe.skipIf(process.platform === 'win32')('a folder that another user owns', () => {
  it('is named, with the user, where the search for a dependency of a dependency stopped', () => {
    const top = realpathSync(tempDir('marmeon-owner-'));
    const root = join(top, 'app');

    write(root, { name: 'app', type: 'module', dependencies: { pa: '1.0.0' } });
    writeFileSync(join(root, 'pnpm-lock.yaml'), '');
    injecting(join(top, 'store/a/node_modules/pa'), 'pa', 'pb');
    dependency(join(top, 'store/a/node_modules/pb'), 'pb');
    mkdirSync(join(root, 'node_modules'), { recursive: true });
    symlinkSync(join(top, 'store/a/node_modules/pa'), join(root, 'node_modules/pa'), 'dir');
    ownedByStranger(join(top, 'store/a'));
    expect(generateManifest({ root, conditions: PROD }).manifest.dropped).toEqual([
      `pa depends on pb (the search stopped at ../store/a, ${reason(STRANGER)}): installed, but out of reach of discovery, so not listed.`,
    ]);
  });

  it('is named, with the user, where the way up from an app without a workspace ended', () => {
    const top = realpathSync(tempDir('marmeon-owner-'));

    write(join(top, 'node_modules/@acme/hoisted'), { name: '@acme/hoisted', version: '1.0.0', marmeon: {} });
    const root = join(top, 'apps/app');

    write(root, { name: 'app', type: 'module', dependencies: { '@acme/hoisted': '*' } });
    ownedByStranger(top);
    expect(generateManifest({ root, conditions: PROD }).manifest.dropped).toEqual([
      `the app depends on @acme/hoisted (the search stopped at ../.., ${reason(STRANGER)}): installed, but out of reach of discovery, so not listed.`,
    ]);
  });

  it('is named, with the user, in the message of an injection that finds no package', () => {
    const top = realpathSync(tempDir('marmeon-owner-'));
    const root = join(top, 'app');

    write(root, { name: 'app', type: 'module', dependencies: { '@acme/svc': '1.0.0' } });
    writeFileSync(join(root, 'pnpm-lock.yaml'), '');
    injecting(join(top, 'store/a/node_modules/@acme/svc'), '@acme/svc', '@acme/dep');
    mkdirSync(join(root, 'node_modules/@acme'), { recursive: true });
    symlinkSync(join(top, 'store/a/node_modules/@acme/svc'), join(root, 'node_modules/@acme/svc'), 'dir');
    ownedByStranger(join(top, 'store/a'));
    expect(
      generateManifest({ root, conditions: PROD }).manifest.injections.map((entry) =>
        'unresolvable' in entry ? entry.unresolvable : undefined,
      ),
    ).toEqual([
      `Cannot inject @acme/svc/index.d.ts:3 — Svc, parameter "d: Dep": package "@acme/dep" is not found: the lookup stopped at ../store/a, ${reason(STRANGER)}.`,
    ]);
  });

  it('makes the manifest stale when the user of the refused folder changes, though the folder does not', async () => {
    const top = realpathSync(tempDir('marmeon-owner-'));

    write(join(top, 'node_modules/@acme/hoisted'), { name: '@acme/hoisted', version: '1.0.0', marmeon: {} });
    const root = join(top, 'apps/app');

    write(root, { name: 'app', type: 'module', dependencies: { '@acme/hoisted': '*' } });
    const load = async () => {
      const { regenerated } = await loadDiscoveredPackages({ root, conditions: PROD });

      return {
        regenerated,
        dropped: (JSON.parse(readFileSync(manifestPath(root, PROD), 'utf8')) as { dropped?: string[] }).dropped ?? [],
      };
    };

    ownedByStranger(top);
    expect((await load()).dropped.join()).toContain(reason(STRANGER));
    expect((await load()).regenerated).toBe(false);
    ownedByStranger(top, STRANGER + 1);
    const after = await load();

    expect(after.regenerated).toBe(true);
    expect(after.dropped.join()).toContain(reason(STRANGER + 1));
  });
});
