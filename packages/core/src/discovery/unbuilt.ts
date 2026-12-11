import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { DiscoveryError } from './error.ts';
import { belongsTo } from './contain.ts';
import { inNodeModules, installedPathText, NOT_SHOWN, shownForeignPath } from './resolve.ts';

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
 * of the app's workspace the command that builds it. The file of a package outside the workspace's own folders (installed, or linked from
 * elsewhere) shows only when it is path-shaped. `limit` is the workspace root; with `undefined` only a package below `node_modules`
 * counts as someone else's. See `docs/package-workspace.md#build-packages-before-the-app`.
 */
export function missingEntryError(
  pkg: { readonly name: string; readonly dir: string },
  file: string,
  what: string,
  root: string,
  limit: string | undefined,
): DiscoveryError {
  const realRoot = real(root);
  const realDir = realOrUndefined(pkg.dir);
  // The file as the package names it, under the directory the package really lives in: a link in `node_modules` shows the workspace path.
  const below = relative(pkg.dir, file);
  const realFile = below === '' || below.startsWith('..') || isAbsolute(below) ? real(file) : join(realDir ?? pkg.dir, below);
  // A directory that cannot be resolved counts as an installed copy: no command is named for a package that cannot be found.
  const copy = realDir === undefined || inNodeModules(realDir);
  // Someone else's folder: an installed copy, or (with the workspace `limit`) a package that lies outside the workspace's own folders.
  const foreign = copy || (limit !== undefined && !belongsTo(limit, realDir));
  const path = fromRoot(realRoot, realFile);
  // The path of someone else's package is shown only when path-shaped. A package of the workspace shows its own.
  const shownAs = (text: string, dir: string | undefined) =>
    limit === undefined ? shownFile(text) : shownForeignPath(limit, dir, text);
  const named = `${pkg.name} has no file ${foreign ? shownAs(path, realFile) : path}, which its package.json names for ${what}.`;

  if (copy) return new DiscoveryError(installed(named));

  const link = 'docs/package-workspace.md#build-packages-before-the-app';

  if (!existsSync(join(realDir, 'tsconfig.json')))
    return new DiscoveryError(`${named} Build the package before the app (${link}).`);

  const folder = fromRoot(realRoot, realDir);

  // A folder outside the workspace that is not path-shaped is not named: the package is built from where its author keeps it.
  if (foreign && shownAs(folder, realDir) === NOT_SHOWN)
    return new DiscoveryError(`${named} Build the package before the app (${link}).`);

  return new DiscoveryError(`${named} Build the package before the app: marmeon package:build ${quote(folder)} (${link}).`);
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
  return installedPathText(path);
}

/** Written as is when safe to paste into a shell, otherwise in single quotes. */
function quote(dir: string): string {
  return /^[A-Za-z0-9_./@+-]+$/.test(dir) ? dir : `'${dir.replaceAll("'", "'\\''")}'`;
}
