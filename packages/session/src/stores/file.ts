import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { link, lstat, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SystemClock, type Clock } from '@marmeon/core';
import { withFileGuard, type FileGuardHold } from '@marmeon/core/internal';
import { SESSION_KEY, SessionStore, type SessionWrite, type SessionWriteResult, type StoredSession } from '../store.ts';

interface Stored {
  /** A digest of the other fields, first in the line — absent in files written before it existed, which are read unchecked. */
  check?: string;
  expires: number;
  version: number;
  data: string;
}

/** A guard older than this belongs to a process that died or stands still inside its critical section: a waiter takes it over, and a holder that stood still has its swap fail and runs again (see `withFileGuard`). */
const STALE_GUARD_MS = 2_000;

/** What `#create` leaves behind when the process dies between its write and its cleanup: `<key>.<uuid>.tmp`. */
const OWN_TEMPORARY = new RegExp(`${SESSION_KEY.source.slice(0, -1)}\\.[0-9a-f-]{36}\\.tmp$`);

/** What a crash leaves of a guard: a folder half built, before it was put in place: `<key>.guard.<uuid>.new`. */
const GUARD_LEFTOVER = new RegExp(`${SESSION_KEY.source.slice(0, -1)}\\.guard\\.[0-9a-f-]{36}\\.new$`);

/** A session's guard: `<key>.guard`. A folder of this form that outlives the lifetime holds what a crash left of a holder. */
const GUARD = new RegExp(`${SESSION_KEY.source.slice(0, -1)}\\.guard$`);

/** `gc` does not wait for a busy session as a request does: one that is not free within this is an error of the run, and the run goes on. */
const GC_GUARD_TIMEOUT_MS = 1_000;

/** A call that has not got one session's guard after this long (queue included) fails — overload or a dead disk, not a wait for ever. */
const GUARD_TIMEOUT_MS = 10_000;

/**
 * One file per session, named by the session's key (the SHA-256 of its id). A new key is written to a temporary file and
 * hard-linked into place, so it never replaces a session. Writing back compares the version under a per-session guard
 * (`<key>.guard`, granted to one process at a time) and swaps the file for a whole new one: written inside the holder's own
 * folder in the guard and renamed over the session. A process that stood still for longer than `STALE_GUARD_MS` loses its guard
 * to another, and its swap then fails instead of overwriting what the other wrote: its write starts again on the new state.
 * `destroy` takes the guard too, so a write that decided before it cannot bring the session back. The record is ONE line of
 * JSON. A reader that meets a torn line — which only a process of an older version writes, in place — or one whose `check` does
 * not match its fields (new head, old tail: still valid JSON) reads once more under the guard, which every writer holds.
 * A file the process cannot open or read (anything but a missing one) makes `read` throw; a record that is broken for good reads as no session.
 */
export class FileSessionStore extends SessionStore {
  readonly #directory: string;
  readonly #clock: Clock;

  constructor(directory: string, clock: Clock = new SystemClock()) {
    super();
    this.#directory = directory;
    this.#clock = clock;
    mkdirSync(directory, { recursive: true });
  }

  async read(key: string): Promise<StoredSession | undefined> {
    const file = this.#path(key);
    let text: string;

    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') return undefined; // missing: a new session starts
      // Unreadable is not missing: a new session would replace the cookie and sign the user out.
      throw error;
    }

    let stored = parse(text);

    if (!stored) {
      // Torn by a write of an older version, in place — or broken for good, then a new session starts. Never guess: wait for the writer.
      try {
        stored = await this.#guarded(file, async () => parse(await readFile(file, 'utf8')));
      } catch (error) {
        if ((error as { code?: unknown }).code === 'ENOENT') return undefined; // destroyed meanwhile
        throw error;
      }
    }

    return stored && stored.expires > this.#clock.now() ? { data: stored.data, version: stored.version } : undefined;
  }

  async write(key: string, data: string, { expectedVersion, lifetimeSeconds }: SessionWrite): Promise<SessionWriteResult> {
    const file = this.#path(key);

    if (expectedVersion === undefined) return this.#create(file, data, lifetimeSeconds);

    return this.#guarded(file, async (hold) => {
      let text: string;

      try {
        text = await readFile(file, 'utf8');
      } catch (error) {
        if ((error as { code?: unknown }).code === 'ENOENT') return 'gone'; // destroyed meanwhile
        throw error;
      }

      const current = parse(text);

      if (!current || current.expires <= this.#clock.now()) return 'gone'; // expired (or broken): not brought back
      if (current.version !== expectedVersion) return 'conflict';
      // One swap, on the store's clock for the last activity (what `gc` goes by). A holder that lost its guard fails here and runs again.
      await hold.replace(this.#record(data, current.version + 1, lifetimeSeconds), { mtime: new Date(this.#clock.now()) });

      return 'written';
    });
  }

  /**
   * Under the guard, like a write: `replace` creates the file when it is missing, so a `rm` between a writer's read and its swap
   * would bring the session back. With the guard, the writer's swap fails (or `destroy` comes after it).
   */
  async destroy(key: string): Promise<void> {
    await this.#guarded(this.#path(key), (hold) => hold.remove());
  }

  /**
   * By modification time (the last write, on the store's clock): no file is read. An expired session is deleted under its guard
   * (`hold.remove()`), like `destroy`: a write-back that decided before cannot bring it back. Only what that removes is counted.
   * A guard folder that outlives the lifetime (`<key>.guard`, judged by real time: the guard writes it) is taken over like a stale
   * one, which deletes what a crashed holder left in it; the guard is let go again. The leftovers of a crash that need no guard
   * (`#create`'s temporary files, a guard folder half built) are deleted directly and not counted: the number is that of the sessions deleted. A file
   * the process cannot inspect or delete, or a guard that stays busy, does not stop the run: the rest is cleaned, then one of those
   * errors is thrown.
   */
  async gc(lifetimeSeconds: number): Promise<number> {
    let removed = 0;
    let failure: unknown;

    for (const name of await readdir(this.#directory)) {
      // Only what this store writes: a session file, its guard or a crash's leftover. The folder may be shared, and the kit tracks a .gitignore in it.
      const session = SESSION_KEY.test(name);
      const guard = GUARD.test(name);
      const folder = GUARD_LEFTOVER.test(name);

      if (!session && !guard && !folder && !OWN_TEMPORARY.test(name)) continue;
      const path = join(this.#directory, name);

      try {
        if (session || guard) {
          const file = guard ? path.slice(0, -'.guard'.length) : path;

          if (guard) {
            const info = await lstat(path);

            // A file at the guard's name is a guard of an earlier version: not ours to remove.
            if (!info.isDirectory() || Date.now() - info.mtimeMs <= lifetimeSeconds * 1000) continue;
          } else if (!(await this.#expired(file, lifetimeSeconds))) {
            continue;
          }

          // Under the guard: the expiry is judged again there, and a write-back that read the session before cannot bring it back.
          const gone = await this.#guarded(
            file,
            async (hold) => (await this.#expired(file, lifetimeSeconds)) && hold.remove(),
            GC_GUARD_TIMEOUT_MS,
          );

          if (gone) removed++;
        } else if (folder) {
          if (Date.now() - (await lstat(path)).mtimeMs > lifetimeSeconds * 1000) await rm(path, { recursive: true, force: true });
        } else if (await this.#expired(path, lifetimeSeconds)) {
          await rm(path, { force: true }); // a leftover of `#create`, perhaps a second link to a session that is counted itself
        }
      } catch (error) {
        // ENOENT: removed concurrently. Anything else is kept for after the loop, so one bad file does not leave the rest behind.
        if ((error as { code?: unknown }).code !== 'ENOENT') failure ??= error;
      }
    }

    if (failure !== undefined) throw failure;

    return removed;
  }

  /** Whether `file` was last written longer ago than the lifetime, on the store's clock — false when it is gone. */
  async #expired(file: string, lifetimeSeconds: number): Promise<boolean> {
    try {
      return (await stat(file)).mtimeMs + lifetimeSeconds * 1000 < this.#clock.now();
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') return false;
      throw error;
    }
  }

  /** A new key: written whole to a temporary file, then linked into place — never over an existing session. */
  async #create(file: string, data: string, lifetimeSeconds: number): Promise<SessionWriteResult> {
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;

    await writeFile(temporary, this.#record(data, 1, lifetimeSeconds), { mode: 0o600 });
    try {
      const now = new Date(this.#clock.now());

      await utimes(temporary, now, now);
      await link(temporary, file);

      return 'written';
    } catch (error) {
      if ((error as { code?: unknown }).code === 'EEXIST') return 'conflict';
      throw error;
    } finally {
      await rm(temporary, { force: true });
    }
  }

  /** Runs `work` while holding the guard of `file` — one writer (process or call) at a time per session; it may run again after a takeover. */
  async #guarded<T>(file: string, work: (hold: FileGuardHold) => Promise<T>, timeoutMs = GUARD_TIMEOUT_MS): Promise<T> {
    return withFileGuard(file, work, {
      staleMs: STALE_GUARD_MS,
      timeoutMs,
      busy: (seconds) => `The session file ${file} stayed busy for ${seconds} s.`,
    });
  }

  #record(data: string, version: number, lifetimeSeconds: number): string {
    // JSON.stringify never writes a raw line break: the record is exactly the first line.
    const expires = this.#clock.now() + lifetimeSeconds * 1000;

    return `${JSON.stringify({ check: digest(expires, version, data), expires, version, data } satisfies Stored)}\n`;
  }

  #path(key: string): string {
    if (!SESSION_KEY.test(key)) throw new Error(`Invalid session key "${key}".`);

    return join(this.#directory, key);
  }
}

function digest(expires: number, version: number, data: string): string {
  return createHash('sha256').update(`${expires}\n${version}\n${data}`).digest('hex').slice(0, 32);
}

/** The record in the first line — undefined when it is torn, mixed from two writes (the `check` fails) or broken. */
function parse(text: string): Stored | undefined {
  const end = text.indexOf('\n');

  try {
    const stored = JSON.parse(end === -1 ? text : text.slice(0, end)) as Stored;

    return typeof stored?.expires === 'number' &&
      typeof stored.version === 'number' &&
      typeof stored.data === 'string' &&
      (stored.check === undefined || stored.check === digest(stored.expires, stored.version, stored.data))
      ? stored
      : undefined;
  } catch {
    return undefined;
  }
}
