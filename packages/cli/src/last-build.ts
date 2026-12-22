import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, cp, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { refuseLeavingProject } from '@marmeon/core/internal';

const FOLDERS = ['client', 'server'] as const;
/** In the copy: which of the folders there were. Only this says that one of them may be deleted. */
const RECORD = 'folders.json';

type Folders = Record<(typeof FOLDERS)[number], boolean>;

/** The copy of the last build, taken before Vite rewrites `dist/client` and `dist/server`. */
export interface LastBuild {
  /** The copy was there already, so it may not match the present `dist/`. */
  readonly reused: boolean;
  /** Makes both folders what the copy says, and keeps the copy. `false`: there is no whole copy, and nothing was touched. */
  putBack(): Promise<boolean>;
  /** `false`: the copy was not there anymore. */
  discard(): Promise<boolean>;
}

/**
 * Copies `dist/client` and `dist/server` to `.marmeon/last-build`, filled under another name and renamed, and renamed away
 * before it is removed. A whole copy that is already there is kept instead: a build that was stopped or could not clean up
 * left it, so `dist/` may be mixed, or another build is running in this folder.
 */
export async function keepLastBuild(root: string): Promise<LastBuild> {
  const home = join(root, '.marmeon');
  const copy = join(home, 'last-build');

  refuseLeavingProject(root, copy, 'written');
  await mkdir(home, { recursive: true });
  await removeLeftovers(home);
  const reused = (await readCopy(copy)) !== undefined || !(await makeCopy(root, home, copy));

  return {
    reused,
    discard: () => remove(home, copy),
    async putBack() {
      const folders = await readCopy(copy);

      if (folders === undefined) return false;
      for (const folder of FOLDERS) await restore(join(copy, folder), join(root, 'dist', folder), folders[folder]);

      return true;
    },
  };
}

/** `false`: another build was faster, and its copy stands. */
async function makeCopy(root: string, home: string, copy: string): Promise<boolean> {
  const own = ownName(home);

  await mkdir(own);
  try {
    const folders: Folders = { client: false, server: false };

    for (const folder of FOLDERS) folders[folder] = await copyFolder(join(root, 'dist', folder), join(own, folder));
    await writeFile(join(own, RECORD), JSON.stringify(folders));
    if ((await readCopy(own)) === undefined) throw new Error('The copy of the last build is not whole.');
    // What is left under the name is no copy, and would block the rename.
    if ((await readCopy(copy)) === undefined) await remove(home, copy);
    try {
      await rename(own, copy);
    } catch (error) {
      if ((await readCopy(copy)) === undefined) throw error;

      return false;
    }

    return true;
  } finally {
    await rm(own, { recursive: true, force: true }).catch(() => {});
  }
}

/** A name of this build's own: a process id alone repeats between containers that share the folder. */
const ownName = (home: string) => join(home, `last-build-${process.pid}-${randomBytes(4).toString('hex')}`);

/** Renamed away first, so a kill never leaves half a copy under the name. What `rm` leaves is a later build's to remove. */
async function remove(home: string, copy: string): Promise<boolean> {
  const trash = ownName(home);

  try {
    await rename(copy, trash);
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }

  await rm(trash, { recursive: true, force: true }).catch(() => {});

  return true;
}

/** What the copy at `path` holds; `undefined` when there is none, or it is not whole. */
async function readCopy(path: string): Promise<Folders | undefined> {
  const found = await entry(path, lstat);

  if (found === undefined) return undefined;
  if (!found.isDirectory()) throw new Error(`${path} is not a directory.`);
  let record: Partial<Folders> | null;

  try {
    record = JSON.parse(await readFile(join(path, RECORD), 'utf8')) as Partial<Folders> | null;
  } catch (error) {
    if (isMissing(error) || error instanceof SyntaxError) return undefined;
    throw error;
  }

  for (const folder of FOLDERS) {
    if (typeof record?.[folder] !== 'boolean') return undefined;
    if (record[folder] && (await entry(join(path, folder), lstat))?.isDirectory() !== true) return undefined;
  }

  return record as Folders;
}

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** `undefined` only for what is not there: any other failure must not read as "there was no build". */
async function entry(path: string, read: typeof stat | typeof lstat) {
  try {
    return await read(path);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

/** What builds that no longer run left behind, half filled or half removed. Best effort: it must not cost this build its copy. */
async function removeLeftovers(home: string): Promise<void> {
  for (const name of await readdir(home)) {
    const pid = /^last-build-(\d+)-[\da-f]+$/.exec(name)?.[1];

    if (pid === undefined || isRunning(Number(pid))) continue;
    await remove(home, join(home, name)).catch(() => {});
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

const copying = {
  recursive: true,
  verbatimSymlinks: true,
  preserveTimestamps: true,
  mode: constants.COPYFILE_FICLONE,
} as const;

/** `false`: there is no such folder. */
async function copyFolder(from: string, to: string): Promise<boolean> {
  const found = await entry(from, stat);

  if (found === undefined) return false;
  if (!found.isDirectory()) throw new Error(`${from} is not a directory.`);
  // `cp` would copy a link at the top as a link.
  const source = await realpath(from);
  const git = join(source, '.git');

  await cp(source, to, { ...copying, filter: (path) => path !== git });

  return true;
}

/** Never empties first, so a file that did not change is never missing for a server that runs from this folder. */
async function restore(from: string, to: string, existed: boolean): Promise<void> {
  if (!existed) return removeFolder(to);
  const created = await mkdir(to, { recursive: true });

  await restoreContent(from, to, '.git');
  if (created !== undefined) await copyMode(from, to);
}

/** A link at the top is the app's own, and a mount cannot be removed: of both only the content goes. */
async function removeFolder(dir: string): Promise<void> {
  const found = await entry(dir, lstat);

  if (found === undefined) return;
  if (!found.isSymbolicLink()) {
    if (!found.isDirectory()) return rm(dir);
    for (const name of await readdir(dir)) await rm(join(dir, name), { recursive: true, force: true });
    await rmdir(dir).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'EBUSY') throw error;
    });
  } else if ((await entry(dir, stat)) !== undefined) {
    for (const name of await readdir(dir)) if (name !== '.git') await rm(join(dir, name), { recursive: true, force: true });
  }
}

async function copyMode(from: string, to: string): Promise<void> {
  const mode = (await lstat(from)).mode & 0o7777;

  if (((await lstat(to)).mode & 0o7777) !== mode) await chmod(to, mode);
}

async function restoreContent(from: string, to: string, skip?: string): Promise<void> {
  const kept = new Map((await readdir(from, { withFileTypes: true })).map((item) => [item.name, item.isDirectory()]));

  for (const item of await readdir(to, { withFileTypes: true })) {
    if (item.name !== skip && kept.get(item.name) !== item.isDirectory())
      await rm(join(to, item.name), { recursive: true, force: true });
  }

  for (const [name, directory] of kept) {
    const source = join(from, name);
    const target = join(to, name);

    if (directory) {
      await mkdir(target, { recursive: true });
      await restoreContent(source, target);
      // Also on one that is there: Vite may have created it anew before the build failed.
      await copyMode(source, target);
      continue;
    }

    // Cloned beside the target and renamed over it: atomic on any mount, and the copy stays whole if a later file fails.
    const next = `${target}.${process.pid}.tmp`;

    try {
      await cp(source, next, copying);
      await rename(next, target);
    } finally {
      await rm(next, { force: true });
    }
  }
}
