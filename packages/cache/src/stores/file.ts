import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { lstat, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SystemClock, type Clock } from '@marmeon/core';
import { withFileGuard, type FileGuardHold } from '@marmeon/core/internal';
import type { CacheEntry, CacheStore, LockStore } from '../cache.ts';
import { encodeValue } from '../values.ts';

/** A guard older than this belongs to a process that died or stands still inside its few-microsecond critical section: a waiter takes it over. */
const STALE_GUARD_MS = 2_000;
/** A call that has not got one key's guard after this long (queue included) fails — overload or a dead disk, not a wait for ever. */
const GUARD_TIMEOUT_MS = 10_000;

const ENTRY = /^[0-9a-f]{64}$/;
/** What a crash leaves of a guard: a folder half built, before it was put in place. */
const GUARD_LEFTOVER = /^[0-9a-f]{64}\.guard\.[0-9a-f-]{36}\.new$/;

/** What a guarded section finds: no file at all, or a file that holds an entry — or none that is valid. */
interface Found {
  readonly exists: boolean;
  readonly entry?: CacheEntry;
}

/** A file written for `undefined` by an earlier version has no `value`: it counts as absent (never a falsy test — 0, false, '' and null are values). */
function hasValue(entry: CacheEntry): boolean {
  return typeof entry === 'object' && entry !== null && Object.hasOwn(entry, 'value');
}

/**
 * One JSON file per key (named by its hash) with its expiry inside, written atomically (temporary file + rename).
 * Survives restarts; shared by the processes of one machine.
 *
 * What decides on the stored value — `add`, `increment`, locks — runs under a per-key guard: a `<hash>.guard` folder that
 * the file system grants to one process at a time. The section reads and decides, and changes the file only through the guard
 * (a rename or hard link through the holder's own folder inside it): a process that stands still inside its section until another
 * took the guard over loses its move — the change fails and the section runs again on the new state, so it never writes on a
 * stale read. The file system must support hard links. Locks live in `locks/`.
 *
 * A file it cannot read (anything but a missing one) makes the call throw, as an unreachable database or Redis does; a file
 * that reads but holds no valid entry counts as absent.
 */
export class FileStore implements CacheStore, LockStore {
  readonly #directory: string;
  readonly #locks: string;
  readonly #clock: Clock;

  constructor(directory: string, clock: Clock = new SystemClock()) {
    this.#directory = directory;
    this.#locks = join(directory, 'locks');
    this.#clock = clock;
    mkdirSync(this.#locks, { recursive: true });
  }

  async read(key: string): Promise<CacheEntry | undefined> {
    const entry = await this.#readFile(this.#path(key));

    return entry && hasValue(entry) && this.#isAlive(entry) ? entry : undefined;
  }

  async write(key: string, entry: CacheEntry): Promise<void> {
    await this.#writeFile(this.#path(key), encodeValue(entry.value, key), entry.expires);
  }

  add(key: string, entry: CacheEntry): Promise<boolean> {
    const text = encodeValue(entry.value, key);
    const file = this.#path(key);

    return this.#guarded(file, async (hold) => {
      const found = await this.#load(file);

      if (found.entry && hasValue(found.entry) && this.#isAlive(found.entry)) return false;
      if (!found.exists) return hold.create(this.#record(text, entry.expires));
      await hold.replace(this.#record(text, entry.expires));

      return true;
    });
  }

  increment(key: string, by: number, expires: number | null): Promise<number> {
    const file = this.#path(key);

    return this.#guarded(file, async (hold) => {
      const { entry: current } = await this.#load(file);
      const counting = current && this.#isAlive(current) && Number.isSafeInteger(current.value);
      const next = counting ? (current.value as number) + by : by;

      if (!Number.isSafeInteger(next)) return next; // refused: nothing written
      await hold.replace(this.#record(JSON.stringify(next), counting ? current.expires : expires));

      return next;
    });
  }

  async delete(key: string): Promise<void> {
    await rm(this.#path(key), { force: true });
  }

  async clear(): Promise<void> {
    // Entries (and temporary files left by a crash) — never the locks, never a guard someone holds right now.
    for (const name of await readdir(this.#directory)) {
      if (ENTRY.test(name) || name.endsWith('.tmp')) await rm(join(this.#directory, name), { force: true });
    }
  }

  lock(name: string, owner: string, expires: number): Promise<boolean> {
    const file = this.#lockPath(name);

    return this.#guarded(file, async (hold) => {
      const found = await this.#load(file);
      const record = this.#record(JSON.stringify(owner), expires);

      if (found.entry && this.#isAlive(found.entry) && found.entry.value !== owner) return false;
      if (!found.exists) return hold.create(record);
      await hold.replace(record);

      return true;
    });
  }

  unlock(name: string, owner: string): Promise<boolean> {
    const file = this.#lockPath(name);

    return this.#guarded(file, async (hold) => {
      const { entry: current } = await this.#load(file);

      if (!current || !this.#isAlive(current) || current.value !== owner) return false;

      return hold.remove();
    });
  }

  async forceUnlock(name: string): Promise<void> {
    await rm(this.#lockPath(name), { force: true });
  }

  async lockOwner(name: string): Promise<string | undefined> {
    const current = await this.#readFile(this.#lockPath(name));

    return current && this.#isAlive(current) ? (current.value as string) : undefined;
  }

  /**
   * Removes expired entry and lock files, each under its guard (an `add`, `increment` or lock at the same moment waits).
   * A plain `put` that replaces an entry right while it is checked can lose that new value — a cache miss, nothing worse.
   * A file it cannot read or remove, or whose guard stays busy, stays; the other expired files are still pruned, and the first
   * such error is thrown at the end. It also removes the leftovers a crashed process left of its guard (not the guards held).
   */
  async prune(): Promise<number> {
    let removed = 0;
    let failure: unknown;

    for (const [directory, test] of [
      [this.#directory, ENTRY],
      [this.#locks, ENTRY],
    ] as const) {
      for (const name of await readdir(directory)) {
        if (!test.test(name)) continue;
        const file = join(directory, name);

        try {
          const gone = await this.#guarded(file, async (hold) => {
            const { entry } = await this.#load(file);

            if (!entry || this.#isAlive(entry)) return false;

            return hold.remove();
          });

          if (gone) removed++;
        } catch (error) {
          failure ??= error;
        }
      }
    }

    for (const directory of [this.#directory, this.#locks]) {
      try {
        await this.#sweepGuards(directory);
      } catch (error) {
        failure ??= error;
      }
    }

    if (failure !== undefined) throw failure;

    return removed;
  }

  #isAlive(entry: CacheEntry): boolean {
    return entry.expires === null || entry.expires > this.#clock.now();
  }

  async #readFile(file: string): Promise<CacheEntry | undefined> {
    let text: string;

    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') return undefined; // A missing file is a free key or lock.
      // Unreadable (no permission, a failing disk, too many open files) is not absent: a held lock would go to a second owner.
      throw error;
    }

    try {
      return JSON.parse(text) as CacheEntry;
    } catch {
      // Not JSON (an empty file after a power loss, say): absent, and the next write replaces it.
      return undefined;
    }
  }

  /** Like `#readFile`, but tells a missing file from one that holds no valid entry — the guard creates the first, replaces the second. */
  async #load(file: string): Promise<Found> {
    let text: string;

    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') return { exists: false };
      throw error;
    }

    try {
      return { exists: true, entry: JSON.parse(text) as CacheEntry };
    } catch {
      return { exists: true };
    }
  }

  /** `text`: the value as JSON, written as it is — the same bytes as `JSON.stringify({ value, expires })`. */
  #record(text: string, expires: number | null): string {
    if (typeof text !== 'string') throw new TypeError('A cache file holds JSON text.');

    return `{"value":${text},"expires":${JSON.stringify(expires)}}`;
  }

  /** Removes the guard leftovers of a crash older than a guard may be — courtesy, nothing relies on it. Every one is tried; the first error is thrown at the end. */
  async #sweepGuards(directory: string): Promise<void> {
    let failure: unknown;

    for (const name of await readdir(directory)) {
      if (!GUARD_LEFTOVER.test(name)) continue;
      const path = join(directory, name);

      try {
        const info = await lstat(path).catch((error: unknown) => {
          if ((error as { code?: unknown }).code === 'ENOENT') return undefined; // swept by someone else
          throw error;
        });

        if (info && Date.now() - info.mtimeMs > STALE_GUARD_MS) await rm(path, { recursive: true, force: true });
      } catch (error) {
        failure ??= error;
      }
    }

    if (failure !== undefined) throw failure;
  }

  async #writeFile(file: string, text: string, expires: number | null): Promise<void> {
    const record = this.#record(text, expires);
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;

    await writeFile(temporary, record, { mode: 0o600 });
    await rename(temporary, file);
  }

  /** Runs `work` while holding the guard of `file` — one process (and one call) at a time per key; it may run again if its guard was taken over. */
  async #guarded<T>(file: string, work: (hold: FileGuardHold) => Promise<T>): Promise<T> {
    return withFileGuard(file, work, {
      staleMs: STALE_GUARD_MS,
      timeoutMs: GUARD_TIMEOUT_MS,
      busy: (seconds) => `The cache file ${file} stayed busy for ${seconds} s.`,
    });
  }

  #path(key: string): string {
    return join(this.#directory, createHash('sha256').update(key).digest('hex'));
  }

  #lockPath(name: string): string {
    return join(this.#locks, createHash('sha256').update(name).digest('hex'));
  }
}
