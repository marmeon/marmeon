import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, readdir, rename, rm, rmdir, unlink, utimes, writeFile } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export interface FileGuardOptions {
  /** A guard older than this (ms) belongs to a holder that died or stands still inside its section — a waiter takes it over. How long a holder may take is a matter of liveness only: a change made through `hold` by one that was taken over fails (see `withFileGuard`); work that writes in another way is only excluded from others while its guard is not taken over. */
  readonly staleMs?: number;
  /** A call that has not got the guard after this long (ms, counted from the call, its place in the queue included) gives up: the error says `busy`. Overload or a dead disk fails the call instead of waiting for ever. Infinite (or beyond what a timer holds, 2**31-1) means no limit while queued — and at the guard itself only infinite does. */
  readonly timeoutMs?: number;
  /** What the timeout's error says: `The session file … stayed busy for 10 s.` */
  readonly busy?: (seconds: number) => string;
}

// The last queued call of each guard of this process, settled once that call holds the guard or gave up; gone with the last one — which, if it gave up in the queue, is once its predecessor is settled.
const queues = new Map<string, Promise<void>>();

/**
 * How a guarded section changes its file — the only way it may: each call is one system call whose source or target lies in
 * the holder's own folder inside the guard. A holder whose guard was taken over meanwhile has no such folder any more, so its
 * change fails and `work` runs again, on the state the new holder left. A section changes its file once.
 */
export interface FileGuardHold {
  /** Puts `text` in place of the file: a file in the holder's own folder, renamed over it. */
  replace(text: string, options?: { mtime?: Date }): Promise<void>;
  /** Creates the file with `text` only while none exists (a hard link): false when one does. Throws where the file system has no hard links. */
  create(text: string): Promise<boolean>;
  /** Moves the file into the holder's own folder and deletes it: false when there was none. */
  remove(): Promise<boolean>;
}

/** The holder's own folder is gone: its guard was taken over. Only `withFileGuard` catches it, and only for its own `hold`. */
class TakenOver extends Error {
  readonly hold: FileGuardHold;

  constructor(hold: FileGuardHold) {
    super('The guard was taken over.');
    this.hold = hold;
  }
}

const BUSY_CODES = new Set(['EEXIST', 'ENOTEMPTY', 'ENOTDIR']);
const NO_LINK_CODES = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

const codeOf = (error: unknown) => (error as { code?: string }).code;

/**
 * Runs `work` while holding `<file>.guard` — one writer at a time per file, across processes (the file stores of the session
 * and the cache). The guard is a folder holding one folder of the holder, named by its token; it is put in place by renaming a
 * folder built beforehand onto it, which the file system grants only while there is no guard or an empty one.
 *
 * `work` reads and decides, and changes the file only through `hold`, once. A holder whose guard was taken over cannot change
 * the file that way: every change goes through its own folder inside the guard, which the takeover deleted — the change fails,
 * and `work` runs again on the file as the new holder left it, so it may run more than once. `staleMs` only says when a waiter
 * tries a takeover (so a dead holder does not block for ever); it never decides whether two can write. Work that changes
 * anything in another way gets mutual exclusion only: after a takeover nothing stops it.
 *
 * Calls of one process for one guard queue up in the order they came, and only the first of them polls for the guard: the next
 * starts when its predecessor holds the guard or has given up — not when it lets go — so a holder that never returns (its stale
 * guard is taken over, as for any other process) blocks nobody, and many waiters do not poll the disk all at once.
 * The time in the queue, and every run of `work` after a takeover, counts towards `timeoutMs`.
 */
export async function withFileGuard<T>(
  file: string,
  work: (hold: FileGuardHold) => Promise<T>,
  { staleMs = 2_000, timeoutMs = 10_000, busy }: FileGuardOptions = {},
): Promise<T> {
  const guard = `${file}.guard`;
  const started = performance.now();
  const ahead = queues.get(guard);
  let leave!: () => void;
  const place = new Promise<void>((resolve) => (leave = resolve));
  const busyError = () => new Error(busy?.(timeoutMs / 1000) ?? `The file ${file} stayed busy for ${timeoutMs / 1000} s.`);
  const claim = () => claimGuard(guard, started, staleMs, timeoutMs, busyError);
  let own!: string;
  let polling = false;

  queues.set(guard, place);
  try {
    if (ahead) {
      const stop = new AbortController();
      // A timer holds at most 2**31-1 ms (above it fires at once): no timer then, only the turn.
      const timer =
        Number.isFinite(timeoutMs) && timeoutMs <= 2 ** 31 - 1
          ? sleep(timeoutMs, 'busy', { signal: stop.signal }).catch(() => 'turn')
          : new Promise<string>(() => {});
      const outcome = await Promise.race([ahead.then(() => 'turn'), timer]);

      stop.abort();
      if (outcome === 'busy') throw busyError();
    }

    polling = true;
    own = await claim();
  } finally {
    // Done polling (the guard is ours, or this call failed): the next one is up. Given up while still in the queue: the next one
    // takes this call's place behind its predecessor — the front one polls, not the next in line.
    if (polling || !ahead) leave();
    else void ahead.then(leave);
    // Not before the place is settled: given up in the queue, it still stands for the predecessor, whom a later call must not pass.
    void place.then(() => {
      if (queues.get(guard) === place) queues.delete(guard);
    });
  }

  for (;;) {
    const hold = holdOf(file, own);

    try {
      return await work(hold);
    } catch (error) {
      if (!(error instanceof TakenOver && error.hold === hold)) throw error;
    } finally {
      // Our own folder only: one taken over meanwhile is gone with its guard, and the new holder's is not ours to touch. A guard
      // left behind by a failure here is taken over after `staleMs`; nothing depends on it.
      await rm(own, { recursive: true, force: true }).catch(() => undefined);
      await rmdir(guard).catch(() => undefined); // not empty: another holds it
    }

    // Taken over: work again on the new state, within the time that is left.
    if (performance.now() - started > timeoutMs) throw busyError();
    own = await claim();
  }
}

/** Gets the guard (waiting for it, taking over a stale one) and returns the holder's own folder inside it. */
async function claimGuard(
  guard: string,
  started: number,
  staleMs: number,
  timeoutMs: number,
  busyError: () => Error,
): Promise<string> {
  const token = randomUUID();
  const build = `${guard}.${token}.new`;
  let built = false;
  let sweptMkdir = false;

  try {
    for (;;) {
      let building = false;

      try {
        if (!built) {
          building = true;
          await mkdir(join(build, token), { recursive: true, mode: 0o700 });
          building = false;
          sweptMkdir = false;
          built = true;
        }

        // A fresh time for the guard that arrives by the rename: after a long wait it must not look stale at once.
        const now = new Date();

        await utimes(join(build, token), now, now);
        await utimes(build, now, now);
        await rename(build, guard);
        built = false;

        return join(guard, token);
      } catch (error) {
        const code = codeOf(error);

        // A lasting ENOENT of `mkdir` (not a sweep) is thrown on its second round in a row.
        if (code === 'ENOENT' && (built || (building && !sweptMkdir))) {
          // Someone swept our half-built folder (also while it is made, once): build it again.
          if (building) sweptMkdir = true;
          built = false;
          if (performance.now() - started > timeoutMs) throw busyError();
          continue;
        }

        if (!BUSY_CODES.has(code ?? '')) throw error;
      }

      // Held by another: wait a moment — or take over a guard a crashed or stalled process left behind. Every round counts towards
      // the timeout, whatever the takeover did.
      if (performance.now() - started > timeoutMs) throw busyError();
      const held = await lstat(guard).catch((error: unknown) => {
        if (codeOf(error) === 'ENOENT') return undefined;
        throw error;
      });

      if (!held) continue; // let go meanwhile
      if (Date.now() - held.mtimeMs > staleMs && (await takeOver(guard, held, staleMs))) continue;
      await sleep(1 + Math.random() * 4);
    }
  } finally {
    if (built) await rm(build, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Frees the stale guard `seen` (the result of its `lstat`) by deleting the folder of its holder, in place — only the one the
 * waiter saw (by its name and its age): a fresh holder has another name and stays. The guard counts as free once that folder is
 * gone, and until then it is held, so no new holder reads before the old one's last change is either made or impossible: its
 * path no longer resolves. Of several waiters at one stale folder, each deletes it or finds it gone.
 *
 * Only a real folder is looked into. Whatever else sits at the guard (a file of an earlier version, a link) is unlinked itself,
 * never followed; `unlink` fails on a folder (`EISDIR`, `EPERM`), so a fresh guard of this version is not removed that way. The
 * file is compared with what was seen just before (not tested: no deterministic hook reaches that window), which narrows the window in which a fresh guard of an earlier version could
 * take its place, but cannot close it: that version has no fencing. Anything unexpected inside the guard (several entries, no
 * real folder, a holder that is not stale) is not ours to judge: the guard counts as held.
 *
 * Returns whether to look again at once; false means "look again after a pause".
 */
async function takeOver(guard: string, seen: Stats, staleMs: number): Promise<boolean> {
  const same = (now: Stats) => now.dev === seen.dev && now.ino === seen.ino && now.isDirectory() === seen.isDirectory();
  const current = () =>
    lstat(guard).catch((error: unknown) => {
      if (codeOf(error) === 'ENOENT') return undefined;
      throw error;
    });

  if (!seen.isDirectory()) {
    const now = await current();

    if (!now || !same(now) || now.mtimeMs !== seen.mtimeMs) return true; // gone or replaced meanwhile: look again
    try {
      await unlink(guard);
    } catch (error) {
      const code = codeOf(error);

      if (code === 'ENOENT') return true;
      if (code === 'EISDIR' || code === 'EPERM') return false; // a folder took its place, or the file may not be removed
      throw error;
    }

    return true;
  }

  let names: string[];

  try {
    names = await readdir(guard);
  } catch (error) {
    const code = codeOf(error);

    if (code === 'ENOENT' || code === 'ENOTDIR') return true; // gone or replaced meanwhile
    throw error;
  }

  if (names.length === 0) return true; // an empty guard is free
  if (names.length > 1) return false;
  const holder = join(guard, names[0]!);
  const info = await lstat(holder).catch((error: unknown) => {
    if (codeOf(error) === 'ENOENT') return undefined;
    throw error;
  });

  if (!info) return true;
  if (!info.isDirectory() || Date.now() - info.mtimeMs <= staleMs) return false;
  // Still the folder that was read (not swapped for a link in the meantime).
  const now = await current();

  if (!now || !same(now)) return true;
  try {
    await rm(holder, { recursive: true, force: true });
  } catch (error) {
    // The old holder is still writing into it: look again after a pause.
    if (codeOf(error) === 'ENOTEMPTY' || codeOf(error) === 'ENOENT') return false;
    throw error;
  }

  return true;
}

/** The holder's way to change the file: each call one system call with `own` in its path. */
function holdOf(file: string, own: string): FileGuardHold {
  let changed = false;
  let active = false;
  const hold: FileGuardHold = {
    async replace(text, options) {
      begin();
      const temporary = join(own, randomUUID());

      try {
        await writeFile(temporary, text, { mode: 0o600 });
        if (options?.mtime) await utimes(temporary, options.mtime, options.mtime);
        await rename(temporary, file);
      } catch (error) {
        throw await missed(error, temporary);
      } finally {
        active = false;
      }

      changed = true;
    },

    async create(text) {
      begin();
      const temporary = join(own, randomUUID());

      try {
        await writeFile(temporary, text, { mode: 0o600 });
        await link(temporary, file);
      } catch (error) {
        if (codeOf(error) === 'EEXIST') {
          const failure = await missed(error, temporary);

          if (failure === error) return false;
          throw failure;
        }

        if (NO_LINK_CODES.has(codeOf(error) ?? ''))
          throw new Error(
            `The file system under ${dirname(file)} does not support hard links, which a file store needs to create a file exclusively: put the store on one that does, or use another driver.`,
            { cause: error },
          );
        throw await missed(error, temporary);
      } finally {
        active = false;
      }

      changed = true;

      return true;
    },

    async remove() {
      begin();
      const away = join(own, randomUUID());

      try {
        await rename(file, away);
      } catch (error) {
        const failure = await missed(error);

        // The file was not there (our folder is): nothing to remove.
        if (failure === error && codeOf(error) === 'ENOENT') return false;
        throw failure;
      } finally {
        active = false;
      }

      changed = true;
      await rm(away, { force: true }).catch(() => undefined); // goes with the folder at the latest

      return true;
    },
  };

  function begin(): void {
    if (changed || active) throw new Error('A guarded section changes its file once.');
    active = true;
  }

  // A failed change says little through its code (on APFS one that runs while the takeover deletes the folder often fails with
  // EINVAL, one of an earlier version that writes into the gone guard with ENOTDIR): the state decides. Our own folder gone —
  // or, for a missing path, our temporary file, when the takeover is half through deleting the folder — means the guard was
  // taken over, and that never comes back; the failed call wrote nothing. Our folder there: the error is not about the guard.
  async function missed(error: unknown, temporary = own): Promise<unknown> {
    const gone = async (path: string) => {
      try {
        await lstat(path);

        return false;
      } catch (failure) {
        if (codeOf(failure) === 'ENOENT' || codeOf(failure) === 'ENOTDIR') return true;
        throw failure;
      }
    };

    try {
      if (await gone(own)) return new TakenOver(hold);
      if (codeOf(error) === 'ENOENT' && temporary !== own && (await gone(temporary))) return new TakenOver(hold);
    } catch (failure) {
      // The state cannot be read: never the original error itself, so that no caller reads its code (ENOENT, EEXIST) as a result.
      return new Error(`The state of the guard of ${file} cannot be read.`, { cause: failure });
    }

    return error;
  }

  return hold;
}
