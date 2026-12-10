import { chmodSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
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

describe.skipIf(process.platform === 'win32')('the folders the package lookup judged', () => {
  /** An app linked to `store/a/node_modules/pa`, which injects `pb` from `store/a/node_modules/pb`: the way to `pb` passes `store/a`. */
  function stored() {
    const top = realpathSync(tempDir('marmeon-folders-'));
    const root = join(top, 'app');

    write(root, { name: 'app', type: 'module', dependencies: { pa: '1.0.0' } });
    writeFileSync(join(root, 'pnpm-lock.yaml'), '');
    injecting(join(top, 'store/a/node_modules/pa'), 'pa', 'pb');
    dependency(join(top, 'store/a/node_modules/pb'), 'pb');
    mkdirSync(join(root, 'node_modules'), { recursive: true });
    symlinkSync(join(top, 'store/a/node_modules/pa'), join(root, 'node_modules/pa'), 'dir');

    return { root, folder: join(top, 'store/a') };
  }

  // The manifest file, not the warning: the app says a dropped line once per process.
  const load = async (root: string) => {
    const { regenerated } = await loadDiscoveredPackages({ root, conditions: PROD });
    const manifest = JSON.parse(readFileSync(manifestPath(root, PROD), 'utf8')) as {
      dropped?: string[];
      injections: object[];
    };

    return {
      regenerated,
      dropped: manifest.dropped ?? [],
      unresolvable: manifest.injections.filter((entry) => 'unresolvable' in entry).length,
    };
  };

  it('write the manifest again when a folder the way passed is now owned by another user', async () => {
    const { root, folder } = stored();
    const before = await load(root);

    expect(before.dropped).toEqual([]);
    expect(before.unresolvable).toBe(0);
    ownedByStranger(folder);
    const after = await load(root);

    expect(after.regenerated).toBe(true);
    expect(after.dropped.join()).toContain(reason(STRANGER));
  });

  it('write the manifest again when a folder the search stopped at is trusted again', async () => {
    const { root, folder } = stored();

    owners.set(folder, STRANGER);
    const stopped = await load(root);

    expect(stopped.dropped.join()).toContain(reason(STRANGER));
    owners.delete(folder);
    const after = await load(root);

    expect(after.regenerated).toBe(true);
    expect(after.dropped).toEqual([]);
    expect(after.unresolvable).toBe(0);
    expect((await load(root)).regenerated).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)(
    'write the manifest again when the reason a folder is refused changes from open to owner',
    async () => {
      const { root, folder } = stored();

      chmodSync(folder, 0o777);
      onTestFinished(() => chmodSync(folder, 0o755));
      expect((await load(root)).dropped.join()).toContain('which everyone can write to');
      chmodSync(folder, 0o755);
      ownedByStranger(folder);
      const after = await load(root);

      expect(after.regenerated).toBe(true);
      expect(after.dropped.join()).toContain(reason(STRANGER));
    },
  );

  it('write the manifest again when the user of an owning stranger changes, the kind of refusal staying the same', async () => {
    const { root, folder } = stored();

    ownedByStranger(folder);
    expect((await load(root)).dropped.join()).toContain(reason(STRANGER));
    ownedByStranger(folder, STRANGER + 1);
    const after = await load(root);

    expect(after.regenerated).toBe(true);
    expect(after.dropped.join()).toContain(reason(STRANGER + 1));
  });

  /** `pa` lists `pb` as a peer and injects it, with no `dependencies`: only the lookup of the injection reaches `pb`. */
  function peerStored() {
    const { root, folder } = stored();

    write(
      join(folder, 'node_modules/pa'),
      {
        name: 'pa',
        version: '1.0.0',
        type: 'module',
        main: 'index.js',
        types: 'index.d.ts',
        marmeon: {},
        peerDependencies: { pb: '1.0.0' },
      },
      {
        'index.js': 'export class Svc {}\n',
        'index.d.ts': "import { Dep } from 'pb';\nexport declare class Svc {\n    constructor(d: Dep);\n}\n",
      },
    );

    return { root, folder };
  }

  it('write the manifest again when only the lookup of an injection passed the folder', async () => {
    const { root, folder } = peerStored();
    const manifestFile = () =>
      JSON.parse(readFileSync(manifestPath(root, PROD), 'utf8')) as { modules: string[]; injections: object[] };

    await load(root);
    expect(manifestFile().modules.join()).toContain('store/a/node_modules/pb/index.js');
    ownedByStranger(folder);
    const after = await load(root);

    expect(after.regenerated).toBe(true);
    expect(after.unresolvable).toBe(1);
    expect(JSON.stringify(manifestFile().injections)).toContain(reason(STRANGER));
    expect(manifestFile().modules.join()).not.toContain('store/a/node_modules/pb/index.js');
  });

  it('write the manifest again when only the walk passed the folder', async () => {
    const { root, folder } = stored();

    write(
      join(folder, 'node_modules/pa'),
      {
        name: 'pa',
        version: '1.0.0',
        type: 'module',
        main: 'index.js',
        types: 'index.d.ts',
        marmeon: {},
        dependencies: { pb: '1.0.0' },
      },
      { 'index.js': 'export class Svc {}\n', 'index.d.ts': 'export declare class Svc {}\n' },
    );
    expect((await load(root)).dropped).toEqual([]);
    ownedByStranger(folder);
    const after = await load(root);

    expect(after.regenerated).toBe(true);
    expect(after.dropped.join()).toContain(`pa depends on pb (the search stopped at ../store/a, ${reason(STRANGER)})`);
  });
});
