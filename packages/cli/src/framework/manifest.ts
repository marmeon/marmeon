import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { nodeModulesSlot, packageJsonText } from '@marmeon/core/internal';

/** A version a registry serves, not a range or a tag: `1.0.0`, `1.0.0-rc.1`. */
export const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** An exact version with well-formed prerelease and build identifiers, the only form that joins an install command (`EXACT` is the looser form `check` has always used). */
export const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** The names of the framework's packages, as a package manager may be told them. */
export const FRAMEWORK_NAME = /^(?:marmeon|@marmeon\/[a-z][a-z0-9]*(?:-[a-z0-9]+)*)$/;

/** `workspace:*`, `file:…`, `link:…`, `catalog:`, `npm:…`: a package that is not looked up by version. */
export const PROTOCOL = /^[a-z]+:/;

export interface Manifest {
  readonly name?: unknown;
  readonly version?: unknown;
  readonly packageManager?: unknown;
  readonly workspaces?: unknown;
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
}

export const isFramework = (name: string): boolean => name === 'marmeon' || name.startsWith('@marmeon/');

/** The manifest in `file`, or `undefined` when it cannot be read or is not JSON (anything else, a stack overflow included, is thrown). */
export function readManifest(file: string): Manifest | undefined {
  try {
    const manifest = JSON.parse(packageJsonText(readFileSync(file))) as unknown;

    return typeof manifest === 'object' && manifest !== null ? (manifest as Manifest) : undefined;
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && 'code' in error)) return undefined;
    throw error;
  }
}

/**
 * The installed package `name` as `from` (the app's root or a package's real directory) resolves it for `check`: the folder
 * {@link resolveFirst} takes, except that one that cannot be statted is passed over, as Node's `import` does. `manifest` is `undefined` when that folder has no `package.json` that can be read and parsed.
 * A manifest without a `version` gives `undefined`: that package is not judged, and no copy further up is judged in its place.
 */
export function resolveInstalled(
  from: string,
  name: string,
): { readonly dir: string; readonly manifest: Manifest | undefined } | undefined {
  const first = firstFolder(from, name, { asImport: true });

  return first?.manifest && first.manifest.version === undefined ? undefined : first;
}

/**
 * The first folder `node_modules/<name>` that `name` resolves to from `from`, which is the one Node's `import` takes, whatever it holds.
 * One that cannot be looked into (EACCES, ELOOP) ends the search too, though `import` may pass over it, and so does one without a
 * `package.json`, which `require` may pass over: which copy is then loaded is not guessed. Not judged here: `require` also loads a file
 * at `node_modules/<name>` or `<name>.js` beside it, and skips `node_modules/node_modules`.
 * `manifest` is `undefined` when the folder has no `package.json` that can be read and parsed (or cannot be looked into), and its
 * `version` is whatever it says. The caller refuses what it cannot judge.
 * With `within`, the search ends at that directory. With `cache`, a manifest is read once per real directory.
 */
export function resolveFirst(
  from: string,
  name: string,
  within?: string,
  cache?: Map<string, Manifest | undefined>,
): { readonly dir: string; readonly manifest: Manifest | undefined } | undefined {
  return firstFolder(from, name, { within, cache });
}

/** Whether `stat` fails on `folder` (EACCES on a parent, ELOOP). */
function cannotStat(folder: string): boolean {
  try {
    statSync(folder);

    return false;
  } catch {
    return true;
  }
}

/** The walk of {@link resolveFirst}; with `asImport`, a folder that cannot be statted does not end it. */
function firstFolder(
  from: string,
  name: string,
  {
    within,
    cache,
    asImport = false,
  }: {
    readonly within?: string | undefined;
    readonly cache?: Map<string, Manifest | undefined> | undefined;
    readonly asImport?: boolean;
  },
): { readonly dir: string; readonly manifest: Manifest | undefined } | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    // pnpm keeps the dependencies of a package beside it (`…/node_modules/@marmeon/core` next to `…/node_modules/@marmeon/storage`).
    for (const parent of [dir, ...(basename(dir) === 'node_modules' ? [dirname(dir)] : [])]) {
      const slot = nodeModulesSlot(parent, name);

      if (slot.kind === 'none') continue;
      if (slot.kind === 'shadowed') {
        if (asImport && slot.code !== undefined && cannotStat(slot.at)) continue;

        return { dir: slot.at, manifest: undefined };
      }

      const real = realpathSync.native(dirname(slot.file));

      if (cache?.has(real)) return { dir: real, manifest: cache.get(real) };
      const manifest = readManifest(join(real, 'package.json'));

      cache?.set(real, manifest);

      return { dir: real, manifest };
    }

    if (dir === within || dirname(dir) === dir) return undefined;
  }
}
