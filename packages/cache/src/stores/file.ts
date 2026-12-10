import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SystemClock, type Clock } from '@marmeon/core';
import { withFileGuard } from '@marmeon/core/internal';
import type { CacheEntry, CacheStore, LockStore } from '../cache.ts';
import { encodeValue } from '../values.ts';

/** A guard older than this was left by a process that died inside its few-microsecond critical section. */
const STALE_GUARD_MS = 2_000;
/** A call that has not got one key's guard after this long (queue included) fails — overload or a dead disk, not a wait for ever. */
const GUARD_TIMEOUT_MS = 10_000;

const ENTRY = /^[0-9a-f]{64}$/;

/** A file written for `undefined` by an earlier version has no `value`: it counts as absent (never a falsy test — 0, false, '' and null are values). */
function hasValue(entry: CacheEntry): boolean {
  return typeof entry === 'object' && entry !== null && Object.hasOwn(entry, 'value');
}

/**
 * One JSON file per key (named by its hash) with its expiry inside, written atomically (temporary file + rename).
 * Survives restarts; shared by the processes of one machine.
 *
 * What decides on the stored value — `add`, `increment`, locks — runs under a per-key guard: a `<hash>.guard` file
 * created with `open(…, 'wx')`, which the file system grants to one process at a time. Locks live in `locks/`.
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

    return this.#guarded(file, async () => {
      const current = await this.#readFile(file);

      if (current && hasValue(current) && this.#isAlive(current)) return false;
      await this.#writeFile(file, text, entry.expires);

      return true;
    });
  }

  increment(key: string, by: number, expires: number | null): Promise<number> {
    const file = this.#path(key);

    return this.#guarded(file, async () => {
      const current = await this.#readFile(file);
      const counting = current && this.#isAlive(current) && Number.isSafeInteger(current.value);
      const next = counting ? (current.value as number) + by : by;

      if (!Number.isSafeInteger(next)) return next; // refused: nothing written
      await this.#writeFile(file, JSON.stringify(next), counting ? current.expires : expires);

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

    return this.#guarded(file, async () => {
      const current = await this.#readFile(file);

      if (current && this.#isAlive(current) && current.value !== owner) return false;
      await this.#writeFile(file, JSON.stringify(owner), expires);

      return true;
    });
  }

  unlock(name: string, owner: string): Promise<boolean> {
    const file = this.#lockPath(name);

    return this.#guarded(file, async () => {
      const current = await this.#readFile(file);

      if (!current || !this.#isAlive(current) || current.value !== owner) return false;
      await rm(file, { force: true });

      return true;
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
   * such error is thrown at the end.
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
          const gone = await this.#guarded(file, async () => {
            const entry = await this.#readFile(file);

            if (!entry || this.#isAlive(entry)) return false;
            await rm(file, { force: true });

            return true;
          });

          if (gone) removed++;
        } catch (error) {
          failure ??= error;
        }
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

  /** `text`: the value as JSON, written as it is — the same bytes as `JSON.stringify({ value, expires })`. */
  async #writeFile(file: string, text: string, expires: number | null): Promise<void> {
    if (typeof text !== 'string') throw new TypeError('A cache file holds JSON text.');
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;

    await writeFile(temporary, `{"value":${text},"expires":${JSON.stringify(expires)}}`, { mode: 0o600 });
    await rename(temporary, file);
  }

  /** Runs `work` while holding the guard of `file` — one process (and one call) at a time per key. */
  async #guarded<T>(file: string, work: () => Promise<T>): Promise<T> {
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
