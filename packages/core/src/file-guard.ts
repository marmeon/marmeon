import { randomUUID } from 'node:crypto';
import { open, readFile, rm, stat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

export interface FileGuardOptions {
  /** A guard older than this (ms) was left by a process that died inside its critical section — it is taken over. */
  readonly staleMs?: number;
  /** A call that has not got the guard after this long (ms, counted from the call, its place in the queue included) gives up: the error says `busy`. Overload or a dead disk fails the call instead of waiting for ever. Infinite (or beyond what a timer holds, 2**31-1) means no limit while queued — and at the guard itself only infinite does. */
  readonly timeoutMs?: number;
  /** What the timeout's error says: `The session file … stayed busy for 10 s.` */
  readonly busy?: (seconds: number) => string;
}

// The last queued call of each guard of this process, settled once that call holds the guard or gave up; gone with the last one — which, if it gave up in the queue, is once its predecessor is settled.
const queues = new Map<string, Promise<void>>();

/**
 * Runs `work` while holding `<file>.guard` — one writer at a time per file, across processes (the file stores of the session
 * and the cache). The guard is a file created exclusively (`wx`); a holder removes only its own (by the token it wrote into it — inode numbers are reused at once by some filesystems). A guard older than
 * `staleMs` is broken by one waiter at a time, and only while it is still the file found stale (same inode) — removing it by
 * name would let two waiters that both saw it stale delete each other's fresh guards: two writers at once.
 *
 * Calls of one process for one guard queue up in the order they came, and only the first of them polls for the file: the next
 * starts when its predecessor holds the guard or has given up — not when it lets go — so a holder that never returns (its stale
 * guard is taken over by the file, as for any other process) blocks nobody, and many waiters do not poll the disk all at once.
 * The time in the queue counts towards `timeoutMs`.
 */
export async function withFileGuard<T>(
  file: string,
  work: () => Promise<T>,
  { staleMs = 2_000, timeoutMs = 10_000, busy }: FileGuardOptions = {},
): Promise<T> {
  const guard = `${file}.guard`;
  const started = performance.now();
  const token = randomUUID();
  const ahead = queues.get(guard);
  let leave!: () => void;
  const place = new Promise<void>((resolve) => (leave = resolve));
  const busyError = () => new Error(busy?.(timeoutMs / 1000) ?? `The file ${file} stayed busy for ${timeoutMs / 1000} s.`);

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

    for (;;) {
      try {
        const handle = await open(guard, 'wx', 0o600);

        try {
          await handle.writeFile(token);
          await handle.close();
        } catch (error) {
          // We just created it exclusively: leave no empty, ownerless guard that would block writers until `staleMs`.
          await handle.close().catch(() => undefined);
          await rm(guard, { force: true }).catch(() => undefined);
          throw error;
        }

        break;
      } catch (error) {
        if ((error as { code?: string }).code !== 'EEXIST') throw error;
      }

      // Held by another: wait a moment — or take over a guard a crashed process left behind.
      const held = await stat(guard).catch(() => undefined);

      if (held && Date.now() - held.mtimeMs > staleMs) await takeOver(guard, held, staleMs);
      else if (performance.now() - started > timeoutMs) throw busyError();
      else await sleep(1 + Math.random() * 4);
    }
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

  try {
    return await work();
  } finally {
    // Only our own guard: one taken over meanwhile (we were slower than `staleMs`) belongs to its new holder.
    const current = await readFile(guard, 'utf8').catch(() => undefined);

    if (current === token) await rm(guard, { force: true });
  }
}

/**
 * Removes the stale guard `seen` — and only it. Breaking a stale guard is itself guarded (`<guard>.break`, exclusive): its holder
 * looks again and removes the guard only while it is still the very file found stale (same inode, still old) — a fresh guard
 * is never stale, so no waiter can remove another's. A break guard left by a crash goes after `staleMs` too.
 */
async function takeOver(guard: string, seen: { dev: number; ino: number }, staleMs: number): Promise<void> {
  const breaker = `${guard}.break`;

  try {
    await (await open(breaker, 'wx', 0o600)).close();
  } catch (error) {
    if ((error as { code?: string }).code !== 'EEXIST') throw error;
    const held = await stat(breaker).catch(() => undefined);

    if (held && Date.now() - held.mtimeMs > staleMs) await rm(breaker, { force: true });

    return; // another waiter breaks it — try again in a moment
  }

  try {
    const now = await stat(guard).catch(() => undefined);

    if (now && now.dev === seen.dev && now.ino === seen.ino && Date.now() - now.mtimeMs > staleMs)
      await rm(guard, { force: true });
  } finally {
    await rm(breaker, { force: true });
  }
}
