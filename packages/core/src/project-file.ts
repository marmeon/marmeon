import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  type Stats,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { ConfigError } from './environment.ts';
import { escapesRoot } from './paths.ts';

/**
 * Writes a generated file, creating its folders. A file that is not there yet is created with `wx` (`O_CREAT|O_EXCL`), which
 * fails with `EEXIST` at any link on its name — also one that appeared after the path was checked. An existing file is
 * opened with `O_NOFOLLOW`, so a link at its name is refused, and one with other hard links is refused: a link there has no
 * path to check. A link in a folder on the way is {@link escapesRoot}'s to find, before the write. Throws instead of writing
 * through anything it refuses.
 */
export function writeProjectFile(file: string, contents: string): void {
  mkdirSync(dirname(file), { recursive: true });
  if (!existsSync(file)) {
    writeFileSync(file, contents, { flag: 'wx' });

    return;
  }

  // O_TRUNC only after the checks: a hard link to a file elsewhere would lose its content before we looked.
  let fd: number;

  try {
    fd = openSync(file, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new Error('A link at the name of the file, and the command would write through it.', { cause: error });
    }

    throw error;
  }

  try {
    const entry = fstatSync(fd);

    if (!entry.isFile() || entry.nlink > 1)
      throw new Error('A hard link or no regular file at the name of the file, and the command would write through it.');
    ftruncateSync(fd);
    writeFileSync(fd, contents); // writes to the end on the checked descriptor, also after a short write
  } finally {
    closeSync(fd);
  }
}

/**
 * Throws a `ConfigError` when `file` leads out of the project through a link: such a file is neither written nor read (it could be
 * a device or a FIFO). `action` is `'written'` or `'read'`, for the message.
 */
export function refuseLeavingProject(root: string, file: string, action: 'written' | 'read'): void {
  const link = escapesRoot(root, file);

  if (link === undefined) return;
  const name = relative(root, file).split(/[\\/]/).join('/');

  throw new ConfigError(
    `${link.split(/[\\/]/).join('/')} leads out of the project, and ${name} would be ${action} through it. Replace the link with a real file or directory.${action === 'written' ? ' Nothing was written.' : ''}`,
  );
}

/**
 * Writes a committed generated file (`bootstrap/routes.ts`, `bootstrap/database.d.ts`) under `root` the way the `make:*` generators
 * write theirs: a path that leads out of the project through a link is refused before anything is written, and
 * {@link writeProjectFile} refuses a link or hard link at the name. Throws a `ConfigError` naming the file relative to the project.
 */
export function writeGeneratedFile(root: string, file: string, contents: string): void {
  const name = relative(root, file).split(/[\\/]/).join('/');

  refuseLeavingProject(root, file, 'written');
  try {
    writeProjectFile(file, contents);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;

    if (code === 'EEXIST')
      throw new ConfigError(
        `${name} is a link to nothing, and writing it would create what it points at. Remove the link. Nothing was written.`,
        { cause: error },
      );
    if (code === undefined)
      throw new ConfigError(`${name}: ${(error as Error).message} Remove it, then run the command again. Nothing was written.`, {
        cause: error,
      });
    throw error;
  }
}

/**
 * Why a generator may not write `files` (absolute paths) under `root`: one of them leads out of the project through a link (a
 * cloned repository can carry one) or is a link to nothing. `undefined` when all may be written. Check all of them before the
 * first write.
 */
export function refusedWrite(root: string, files: readonly string[]): string | undefined {
  for (const file of files) {
    const link = escapesRoot(root, file);

    if (link !== undefined)
      return `${link.split(/[\\/]/).join('/')} leads out of the project, and the command would write through it. Replace the link with a real file or directory. Nothing was written.`;
    if (isLinkToNothing(file))
      return `${relative(root, file)
        .split(/[\\/]/)
        .join('/')} is a link to nothing, and the command would create what it points at. Remove the link. Nothing was written.`;
  }

  return undefined;
}

/**
 * Why `--force` may not overwrite one of `files` under `root`: it exists and is a link, has other hard links or is no regular file.
 * A link at the name is not followed, and a hard link has no path to check. `undefined` when all may be overwritten.
 */
export function refusedOverwrite(root: string, files: readonly string[]): string | undefined {
  for (const file of files) {
    let entry: Stats | undefined;

    try {
      entry = lstatSync(file, { throwIfNoEntry: false });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') continue;
      throw error;
    }

    if (entry === undefined || (entry.isFile() && entry.nlink <= 1)) continue;

    return `${relative(root, file)
      .split(/[\\/]/)
      .join(
        '/',
      )} is a link, a hard link or no regular file, and --force would write through it. Remove it, then run the command again. Nothing was written.`;
  }

  return undefined;
}

/**
 * The first symbolic link on the way from `base` (not looked at itself) down to `file` (included), as an absolute path, wherever it
 * leads: for a generator that refuses links even inside the project. Throws a `TypeError` when `file` is not below `base`.
 */
export function linkBelow(base: string, file: string): string | undefined {
  const below = relative(base, file);

  if (below === '' || below === '..' || below.startsWith(`..${sep}`) || isAbsolute(below))
    throw new TypeError(`${file} is not below ${base}.`);
  let path = base;

  for (const part of below.split(sep)) {
    path = join(path, part);

    try {
      if (lstatSync(path).isSymbolicLink()) return path;
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
      throw error;
    }
  }

  return undefined;
}

/**
 * Why `command` may not write `files` (absolute paths below `root`): a symbolic link is at the name of one or in a folder on the
 * way, wherever it leads. For a generator that refuses links inside the project too; {@link refusedWrite} allows those. A hard link
 * is {@link refusedOverwrite}'s to find. Call it with every path before the first write.
 */
export function refusedLink(root: string, files: readonly string[], command: string): string | undefined {
  const refused = (link: string, how: string) =>
    `${link.split(sep).join('/')} ${how}, and ${command} would write through it. Replace the link with a real file or directory, then run marmeon ${command} again. Nothing was written.`;

  // A pass of its own: a link out of the project is named even when an earlier path has a link inside it.
  for (const file of files) {
    let link: string | undefined;

    try {
      link = escapesRoot(root, file);
    } catch (error) {
      // Below a folder that is a link to itself: the second pass names that link.
      if ((error as NodeJS.ErrnoException).code !== 'ELOOP') throw error;
    }

    if (link !== undefined) return refused(link, 'leads out of the project');
  }

  for (const file of files) {
    const link = linkBelow(root, file);

    if (link !== undefined) return refused(relative(root, link), 'is a link');
  }

  return undefined;
}

function isLinkToNothing(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink() && !existsSync(file);
  } catch (error) {
    // Nothing there, or a file where a directory should be: no link.
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}
