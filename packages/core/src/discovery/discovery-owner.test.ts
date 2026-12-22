import { chmodSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { tempDir } from '../../../../scripts/test/temp-dir.js';
import { generateManifest, loadDiscoveredPackages, manifestPath } from './discover.ts';
import { runtimeConditions } from './resolve.ts';

// The owner of a folder can be told apart from the owner of the app only for a user the test cannot become, so `stat` of the folders in
// `owners` reports another user. Everything else is the real file system.
const owners = vi.hoisted(() => new Map<string, number>());
const unreadable = vi.hoisted(() => new Set<string>());

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();

  const faked =
    (read: unknown) =>
    (path: string, ...rest: unknown[]) => {
      if (unreadable.has(String(path))) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      const stat = (read as (...args: unknown[]) => import('node:fs').Stats)(path, ...rest);
      const uid = owners.get(String(path));

      return uid === undefined ? stat : Object.create(stat, { uid: { value: uid } });
    };

  return {
    ...actual,
    statSync: faked(actual.statSync) as typeof actual.statSync,
    lstatSync: faked(actual.lstatSync) as typeof actual.lstatSync,
  };
});

const PROD = runtimeConditions([], '');
const STRANGER = 4242;

const write = (dir: string, json: object, files: Record<string, string> = {}) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify(json));
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
};

/** Makes `stat` of `dir` fail with EACCES, until the test ends. */
function unreadableFolder(dir: string) {
  unreadable.add(dir);
  onTestFinished(() => void unreadable.delete(dir));
}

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

/** The `json` of {@link injecting} for a package without a `marmeon` field: discovery walks it for its dependencies but does not load it. */
const PLAIN = { marmeon: undefined };

/** A "marmeon" package `name` whose class `Svc` takes a `Dep` of the package `dep` that it lists in its `dependencies`. */
function injecting(dir: string, name: string, dep: string, json: object = {}) {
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
      ...json,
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
    injecting(join(top, 'store/a/node_modules/pa'), 'pa', 'pb', PLAIN);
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

  it('is named, with the user, in the refusal of a listed package that lies in it', () => {
    const top = realpathSync(tempDir('marmeon-owner-'));
    const root = join(top, 'app');

    write(root, { name: 'app', type: 'module', dependencies: { '@acme/svc': '1.0.0' } });
    writeFileSync(join(root, 'pnpm-lock.yaml'), '');
    injecting(join(top, 'store/a/node_modules/@acme/svc'), '@acme/svc', '@acme/dep');
    mkdirSync(join(root, 'node_modules/@acme'), { recursive: true });
    symlinkSync(join(top, 'store/a/node_modules/@acme/svc'), join(root, 'node_modules/@acme/svc'), 'dir');
    ownedByStranger(join(top, 'store/a'));
    expect(() => generateManifest({ root, conditions: PROD })).toThrow(
      new RegExp(`^\\[marmeon:K7\\] @acme/svc lies in \\.\\./store/a, ${reason(STRANGER).replaceAll('.', '\\.')}: `),
    );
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
  /** An app linked to `store/a/node_modules/pa` (no `marmeon` field), which depends on `pb` from `store/a/node_modules/pb`: the way to `pb` passes `store/a`. */
  function stored() {
    const top = realpathSync(tempDir('marmeon-folders-'));
    const root = join(top, 'app');

    write(root, { name: 'app', type: 'module', dependencies: { pa: '1.0.0' } });
    writeFileSync(join(root, 'pnpm-lock.yaml'), '');
    injecting(join(top, 'store/a/node_modules/pa'), 'pa', 'pb', PLAIN);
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

  /**
   * `libs/foo` of the workspace injects `@acme/dep`, which it lists in its `dependencies`: the way to it leads through a link in
   * `libs/foo/node_modules` to `store/d`, a folder the walk does not judge, so only the injection does.
   */
  function peerStored() {
    const top = realpathSync(tempDir('marmeon-folders-'));
    const root = join(top, 'apps/app');

    write(root, { name: 'app', type: 'module', dependencies: { '@acme/foo': '*' } });
    writeFileSync(join(top, 'pnpm-lock.yaml'), '');
    injecting(join(top, 'libs/foo'), '@acme/foo', '@acme/dep');
    dependency(join(top, 'store/d/node_modules/@acme/dep'), '@acme/dep');
    mkdirSync(join(top, 'libs/foo/node_modules/@acme'), { recursive: true });
    symlinkSync(join(top, 'store/d/node_modules/@acme/dep'), join(top, 'libs/foo/node_modules/@acme/dep'), 'dir');
    mkdirSync(join(root, 'node_modules/@acme'), { recursive: true });
    symlinkSync(join(top, 'libs/foo'), join(root, 'node_modules/@acme/foo'), 'dir');

    return { root, folder: join(top, 'store/d') };
  }

  it('write the manifest again when only the lookup of an injection passed the folder', async () => {
    const { root, folder } = peerStored();
    const manifestFile = () =>
      JSON.parse(readFileSync(manifestPath(root, PROD), 'utf8')) as { modules: string[]; injections: object[] };

    await load(root);
    expect(manifestFile().modules.join()).toContain('store/d/node_modules/@acme/dep/index.js');
    ownedByStranger(folder);
    const after = await load(root);

    expect(after.regenerated).toBe(true);
    expect(after.unresolvable).toBe(1);
    expect(JSON.stringify(manifestFile().injections)).toContain(reason(STRANGER));
    expect(manifestFile().modules.join()).not.toContain('store/d/node_modules/@acme/dep/index.js');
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

describe.skipIf(process.platform === 'win32')('the folder of a package that discovery loads', () => {
  /** An app listing `pa`, a package with a `marmeon` field linked from `store/a/node_modules/pa`. */
  function listedStore() {
    const top = realpathSync(tempDir('marmeon-listed-'));
    const root = join(top, 'app');

    write(root, { name: 'app', type: 'module', dependencies: { pa: '1.0.0' } });
    writeFileSync(join(root, 'pnpm-lock.yaml'), '');
    injecting(join(top, 'store/a/node_modules/pa'), 'pa', 'pb');
    dependency(join(top, 'store/a/node_modules/pb'), 'pb');
    mkdirSync(join(root, 'node_modules'), { recursive: true });
    symlinkSync(join(top, 'store/a/node_modules/pa'), join(root, 'node_modules/pa'), 'dir');

    return { root, folder: join(top, 'store/a') };
  }

  it('stops the start when another user owns the store a listed package is linked from', () => {
    const { root, folder } = listedStore();

    ownedByStranger(folder);
    expect(() => generateManifest({ root, conditions: PROD })).toThrow(
      /pa lies in \.\.\/store\/a, which user 4242 owns, not the user of the process, root or the owner of the app/,
    );
  });

  it('stops the start when another user owns the folder of the package itself', () => {
    const { root, folder } = listedStore();

    ownedByStranger(join(folder, 'node_modules/pa'));
    expect(() => generateManifest({ root, conditions: PROD })).toThrow(
      /pa lies in \.\.\/store\/a\/node_modules\/pa, which user 4242 owns/,
    );
  });

  describe.skipIf(process.getuid?.() === 0)('with an install root that carries the sticky bit', () => {
    function stickyStore() {
      const store = listedStore();

      onTestFinished(() => chmodSync(store.folder, 0o755));
      chmodSync(store.folder, 0o1777);

      return store;
    }

    const refusal = /^\[marmeon:K7\] pa lies in \.\.\/store\/a, which everyone can write to: /;

    it('stops the start when another user owns it', () => {
      const { root, folder } = stickyStore();

      ownedByStranger(folder);
      expect(() => generateManifest({ root, conditions: PROD })).toThrow(refusal);
    });

    it('stops the next start when another user comes to own it', async () => {
      const { root, folder } = stickyStore();

      expect((await loadDiscoveredPackages({ root, conditions: PROD })).regenerated).toBe(true);
      ownedByStranger(folder);
      await expect(loadDiscoveredPackages({ root, conditions: PROD })).rejects.toThrow(refusal);
    });
  });

  it.each([
    ['store/a', '../store/a'],
    ['store/a/node_modules/pa', '../store/a/node_modules/pa'],
  ])('stops the start when %s cannot be read, naming the folder and the reason', (folder, shown) => {
    const { root } = listedStore();
    const top = join(root, '..');

    unreadableFolder(join(top, folder));
    expect(() => generateManifest({ root, conditions: PROD })).toThrow(
      new RegExp(
        `^\\[marmeon:K7\\] pa lies in ${shown.replaceAll('.', '\\.')}, whose owner and permissions cannot be read \\(EACCES\\): `,
      ),
    );
  });

  it('stops the next start when another user comes to own the folder', async () => {
    const { root, folder } = listedStore();

    expect((await loadDiscoveredPackages({ root, conditions: PROD })).regenerated).toBe(true);
    ownedByStranger(folder);
    await expect(loadDiscoveredPackages({ root, conditions: PROD })).rejects.toThrow(
      /^\[marmeon:K7\] pa lies in \.\.\/store\/a, /,
    );
  });
});
