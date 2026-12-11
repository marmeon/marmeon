import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { DiscoveryError } from './error.ts';
import { inNodeModules, NOT_SHOWN, shownPath } from './resolve.ts';

/**
 * Whether `file` is not there: only a missing entry (`ENOENT`) counts, any other failure is left to the read that follows.
 * See `docs/package-workspace.md#build-packages-before-the-app`.
 */
export function isMissingFile(file: string): boolean {
  try {
    statSync(file);

    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/**
 * The refusal for a package whose `package.json` names a file that is missing: it names the package and the file, and for a package
 * of the app's workspace the command that builds it. The file of an installed package shows only when it is path-shaped. See `docs/package-workspace.md#build-packages-before-the-app`.
 */
export function missingEntryError(
  pkg: { readonly name: string; readonly dir: string },
  file: string,
  what: string,
  root: string,
): DiscoveryError {
  const realRoot = real(root);
  const realDir = realOrUndefined(pkg.dir);
  // The file as the package names it, under the directory the package really lives in: a link in `node_modules` shows the workspace path.
  const below = relative(pkg.dir, file);
  const realFile = below === '' || below.startsWith('..') || isAbsolute(below) ? real(file) : join(realDir ?? pkg.dir, below);
  // A directory that cannot be resolved counts as an installed copy: no command is named for a package that cannot be found.
  const copy = realDir === undefined || inNodeModules(realDir);
  const path = fromRoot(realRoot, realFile);
  // The path of an installed copy is someone else's: shown only when path-shaped. A package of the workspace shows its own.
  const named = `${pkg.name} has no file ${copy ? shownFile(path) : path}, which its package.json names for ${what}.`;

  if (copy) return new DiscoveryError(installed(named));

  const link = 'docs/package-workspace.md#build-packages-before-the-app';

  if (!existsSync(join(realDir, 'tsconfig.json')))
    return new DiscoveryError(`${named} Build the package before the app (${link}).`);

  return new DiscoveryError(
    `${named} Build the package before the app: marmeon package:build ${quote(fromRoot(realRoot, realDir))} (${link}).`,
  );
}

function installed(named: string): string {
  return `${named} Its installed copy is incomplete: install the package again.`;
}

function realOrUndefined(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

function real(path: string): string {
  return realOrUndefined(path) ?? path;
}

/** `path` relative to the app, with `/`; the absolute path where none exists (another drive on Windows). */
function fromRoot(root: string, path: string): string {
  const inside = relative(root, path);

  if (isAbsolute(inside)) return path.split(sep).join('/');

  return inside.split(sep).join('/') || '.';
}

/** The path as written when it is path-shaped; the path of a package is foreign text. */
function shownFile(path: string): string {
  return shownPath(path) === NOT_SHOWN ? NOT_SHOWN : path;
}

/** Written as is when safe to paste into a shell, otherwise in single quotes. */
function quote(dir: string): string {
  return /^[A-Za-z0-9_./@+-]+$/.test(dir) ? dir : `'${dir.replaceAll("'", "'\\''")}'`;
}
