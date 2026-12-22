import { existsSync, lstatSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Why a folder is not trusted: everyone can write to it, another user owns it, or it cannot be judged (its owner and permissions cannot
 * be read, or it is no folder itself). `sticky` marks an open folder of a trusted owner that carries the sticky bit, so only that owner,
 * root or an entry's owner can rename or delete an entry.
 */
export type Distrust =
  | { readonly kind: 'open'; readonly sticky?: true }
  | { readonly kind: 'owner'; readonly uid: number }
  | { readonly kind: 'unreadable'; readonly code: string };

/**
 * Why `dir` may not be a root above the app, or `undefined` when it may: not writable by everyone (so not `/tmp`, where anyone can plant a
 * marker), and owned by the user of the process, by root or by `owner` (the owner of the app: a deploy user owns the code, another user
 * runs the service). A directory a group may write counts as trusted: its members work on the repository and could change it anyway.
 * Windows has no `getuid`, and its `mode` says nothing about who may write, so there the check passes. `dir` is a real path: anything
 * that is no folder itself, a link above all, is `unreadable` with `ENOTDIR`.
 */
export function distrust(dir: string, owner?: number): Distrust | undefined {
  if (process.platform === 'win32') return undefined;
  try {
    // Not `stat`: whoever owns a link can point it elsewhere later, so what it points at now says nothing.
    const stat = lstatSync(dir);

    if (!stat.isDirectory()) return { kind: 'unreadable', code: 'ENOTDIR' };
    const { mode, uid } = stat;
    const me = process.getuid?.();
    const trusted = uid === me || uid === 0 || uid === owner;

    // The owner of a sticky folder can rename any entry in it, so the bit says nothing in a folder of anyone else.
    if (mode & 0o002) return mode & 0o1000 && me !== undefined && trusted ? { kind: 'open', sticky: true } : { kind: 'open' };

    if (me === undefined || trusted) return undefined;

    return { kind: 'owner', uid };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;

    return { kind: 'unreadable', code: typeof code === 'string' ? code : 'unknown' };
  }
}

/** The user that owns the app folder: a folder of that user is as trusted as one of the process's user. */
export function appOwner(app: string): number | undefined {
  try {
    return statSync(app).uid;
  } catch {
    return undefined;
  }
}

/**
 * The last folder of the way up from the app that can be trusted: the way ends below the first folder above the app that {@link distrust}
 * refuses, so markers and lockfiles are looked for only up to here. The app folder itself is always accepted. `refused` is that first
 * folder and the reason, from the same stat; it is absent when the way reaches the root of the file system.
 */
export function trustedWay(app: string): { top: string; refused?: { at: string; because: Distrust } } {
  const owner = appOwner(app);
  let top = app;

  for (let dir = dirname(app); dir !== top; dir = dirname(dir)) {
    const because = distrust(dir, owner);

    if (because) return { top, refused: { at: dir, because } };
    top = dir;
  }

  return { top };
}

/** The last trusted folder of the way up from the app ({@link trustedWay}). */
export function trustedTop(app: string): string {
  return trustedWay(app).top;
}

/**
 * The nearest of the lockfiles `names`, from `root` (a real path) up to the last trusted folder ({@link trustedTop}), the folder at the
 * bound included; `undefined` when none lies within the bound.
 */
export function findLockfile(root: string, names: readonly [string, ...string[]]): string | undefined {
  const top = trustedTop(root);

  for (let dir = root; ; dir = dirname(dir)) {
    for (const name of names) {
      if (existsSync(join(dir, name))) return join(dir, name);
    }

    if (dir === top || dirname(dir) === dir) return undefined;
  }
}
