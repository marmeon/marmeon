import { existsSync, readdirSync, utimesSync } from 'node:fs';
import { open, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { withFileGuard } from '@marmeon/core/internal';
import { TestClock } from '@marmeon/core/testing';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { tempDir } from '../../../../scripts/test/temp-dir.js';
import { plainSessionCodec } from '../codec.ts';
import type { SessionConfig } from '../config.ts';
import { Session } from '../session.ts';
import { sessionKey, type SessionWrite } from '../store.ts';
import { wrapped } from '../test-helpers/wrapped-store.ts';
import { FileSessionStore } from './file.ts';

/** The one read that waits: it reads for real, says it arrived, and returns once the test lets it go. */
const stall = vi.hoisted(() => ({
  current: undefined as { path: string; arrive: () => void; released: Promise<void> } | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();

  return {
    ...fs,
    stat: (async (path: Parameters<typeof fs.stat>[0], ...rest: unknown[]) => {
      const value = await (fs.stat as (...args: unknown[]) => unknown)(path, ...rest);

      if (statSeen.current?.path === String(path)) {
        const { arrive } = statSeen.current;

        statSeen.current = undefined;
        arrive();
      }

      return value;
    }) as typeof fs.stat,
    readFile: (async (path: Parameters<typeof fs.readFile>[0], ...rest: unknown[]) => {
      const value = await (fs.readFile as (...args: unknown[]) => unknown)(path, ...rest);
      const gate = stall.current?.path === String(path) ? stall.current : undefined;

      if (gate) {
        stall.current = undefined;
        gate.arrive();
        await gate.released;
      }

      return value;
    }) as typeof fs.readFile,
  };
});

/** Resolves when the first `stat` of this path has returned. */
const statSeen = vi.hoisted(() => ({ current: undefined as { path: string; arrive: () => void } | undefined }));

afterEach(() => {
  stall.current = undefined;
  statSeen.current = undefined;
  vi.restoreAllMocks();
});

const NEW = { expectedVersion: undefined, lifetimeSeconds: 60 } satisfies SessionWrite;
const over = (version: number): SessionWrite => ({ expectedVersion: version, lifetimeSeconds: 60 });
const KEY = sessionKey('a'.repeat(43));
const config = { lifetimeMinutes: 1 } as SessionConfig;

/**
 * A writer in the middle of its in-place write: it holds the guard and leaves `torn` in the file, then finishes with `whole`
 * after `ms` and lets go. Resolves once the torn state is in place; `done` once the writer has finished. (A real in-place
 * write tears for microseconds and not on every filesystem, so the tests stage it.)
 */
async function tearing(file: string, torn: string, whole: string, ms = 50): Promise<{ done: Promise<void> }> {
  let inPlace!: () => void;
  const ready = new Promise<void>((resolve) => (inPlace = resolve));
  const done = withFileGuard(file, async () => {
    await writeFile(file, torn);
    inPlace();
    await sleep(ms);
    await writeFile(file, whole);
  });

  await ready;

  return { done };
}

/** A store holding `data` at version 1; the bytes of that record and of the record a write of `next` leaves in its place. */
async function records(
  data: string,
  next: string,
): Promise<{ store: FileSessionStore; file: string; old: string; whole: string }> {
  const clock = new TestClock();
  const scratch = tempDir('marmeon-session-file-');
  const scratchStore = new FileSessionStore(scratch, clock);

  await scratchStore.write(KEY, data, NEW);
  const old = await readFile(join(scratch, KEY), 'utf8');

  await scratchStore.write(KEY, next, over(1));
  const whole = await readFile(join(scratch, KEY), 'utf8');

  const directory = tempDir('marmeon-session-file-');
  const store = new FileSessionStore(directory, clock);

  await store.write(KEY, data, NEW);

  return { store, file: join(directory, KEY), old, whole };
}

describe('the file session store meets a write in progress', () => {
  it('waits for a half-written record instead of treating the session as unknown', async () => {
    const { store, file, whole } = await records('{"a":1}', '{"a":2,"b":3}');
    const writer = await tearing(file, whole.slice(0, whole.length >> 1), whole);

    expect(await store.read(KEY)).toEqual({ data: '{"a":2,"b":3}', version: 2 });
    await writer.done;
  });

  it('never returns the mix of two records that happens to be valid JSON', async () => {
    const { store, file, old, whole } = await records('x'.repeat(40), 'y'.repeat(40));

    expect(whole).toHaveLength(old.length);
    const cut = whole.indexOf('y') + 20; // new head, old tail: the line parses, the data is half and half
    const torn = whole.slice(0, cut) + old.slice(cut);

    expect((JSON.parse(torn) as { data: string }).data).toBe('y'.repeat(20) + 'x'.repeat(20));

    const writer = await tearing(file, torn, whole);

    expect(await store.read(KEY)).toEqual({ data: 'y'.repeat(40), version: 2 });
    await writer.done;
  });

  it('still reads a record written without a check, and a file broken for good is a new session', async () => {
    const directory = tempDir('marmeon-session-file-');
    const store = new FileSessionStore(directory, new TestClock());
    const file = join(directory, KEY);

    await writeFile(file, `${JSON.stringify({ expires: Date.now() + 60_000, version: 3, data: 'legacy' })}\n`);
    expect(await store.read(KEY)).toEqual({ data: 'legacy', version: 3 });
    await writeFile(file, '{"expires":');
    expect(await store.read(KEY)).toBeUndefined();
  });

  it("keeps a request's changes when the session it merges into is mid-write", async () => {
    const directory = tempDir('marmeon-session-file-');
    const files = new FileSessionStore(directory, new TestClock());
    let writer: { done: Promise<void> } | undefined;
    // After the first conflict the file is torn until a writer finishes: the retry's read has to wait for it.
    const store = wrapped(files, {
      write: async (key, data, options) => {
        const result = await files.write(key, data, options);

        if (result === 'conflict' && !writer) {
          const file = join(directory, key);
          const whole = await readFile(file, 'utf8');

          writer = await tearing(file, whole.slice(0, whole.length >> 1), whole);
        }

        return result;
      },
    });
    const first = new Session(store, config, plainSessionCodec);

    await first.start();
    first.put('base', 1);
    await first.save();
    const slow = new Session(store, config, plainSessionCodec);

    await slow.start(first.id);
    const fast = new Session(store, config, plainSessionCodec);

    await fast.start(first.id);
    fast.put('fast', 1);
    expect(await fast.save()).toBe(true);
    slow.put('slow', 1);
    expect(await slow.save()).toBe(true);
    await writer!.done;

    const merged = new Session(files, config, plainSessionCodec);

    await merged.start(first.id);
    expect([merged.get('base'), merged.get('fast'), merged.get('slow')]).toEqual([1, 1, 1]);
  });
});

/**
 * The next read of `file` returns only once `release` is called, after it has read: a process that stood still between its read
 * and its write. The store reads by path; the read through a file handle is gated too, only so that these tests also run (and
 * fail) against the earlier store, which read through a handle. A test that fails still lets the read go (`onTestFinished`).
 */
async function stallNextRead(file: string): Promise<{ arrived: Promise<void>; release: () => void }> {
  const arrived = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const gate = { path: file, arrive: arrived.resolve, released: released.promise };
  const handle = await open(file);
  const prototype = Object.getPrototypeOf(handle) as { readFile: (...args: unknown[]) => Promise<unknown> };

  await handle.close();
  const original = prototype.readFile;

  stall.current = gate;
  vi.spyOn(prototype, 'readFile').mockImplementation(async function (this: unknown, ...args: unknown[]) {
    const value = await original.apply(this, args);

    if (stall.current === gate) {
      stall.current = undefined;
      gate.arrive();
      await gate.released;
    }

    return value;
  });

  onTestFinished(() => released.resolve());

  return { arrived: arrived.promise, release: released.resolve };
}

/** Makes the guard of `file` look as if its holder had stood still for a minute. */
function ageGuard(file: string): void {
  const guard = `${file}.guard`;
  const old = new Date(Date.now() - 60_000);

  for (const name of readdirSync(guard)) utimesSync(join(guard, name), old, old);
  utimesSync(guard, old, old);
}

describe('the file session store when a process stands still inside its guard', () => {
  it('does not overwrite what another process wrote after it took the guard over — the stalled write runs again and conflicts', async () => {
    const directory = tempDir('marmeon-session-file-');
    const clock = new TestClock();
    const stalled = new FileSessionStore(directory, clock);
    const other = new FileSessionStore(directory, clock);
    const file = join(directory, KEY);

    await stalled.write(KEY, 'start', NEW);
    const gate = await stallNextRead(file);
    const first = stalled.write(KEY, 'stalled', over(1));

    await gate.arrived;
    ageGuard(file);
    const second = await other.write(KEY, 'other', over(1));

    gate.release();

    expect(await first).toBe('conflict');
    expect(second).toBe('written');
    expect(await other.read(KEY)).toEqual({ data: 'other', version: 2 });
  });

  it('does not bring a destroyed session back when the stalled write finishes after the destroy', async () => {
    const directory = tempDir('marmeon-session-file-');
    const clock = new TestClock();
    const stalled = new FileSessionStore(directory, clock);
    const other = new FileSessionStore(directory, clock);
    const file = join(directory, KEY);

    await stalled.write(KEY, 'start', NEW);
    const gate = await stallNextRead(file);
    const first = stalled.write(KEY, 'stalled', over(1));

    await gate.arrived;
    ageGuard(file);
    await other.destroy(KEY);
    gate.release();

    expect(await first).toBe('gone');
    expect(await other.read(KEY)).toBeUndefined();
    expect(existsSync(file)).toBe(false);
  });
});

describe('the file session store cleans up under the guard', () => {
  it('does not bring back, by a write-back that decided earlier, a session that gc deleted: the write-back comes after and finds it gone', async () => {
    const directory = tempDir('marmeon-session-file-');
    const clock = new TestClock();
    const stalled = new FileSessionStore(directory, clock);
    const other = new FileSessionStore(directory, clock);
    const file = join(directory, KEY);

    await stalled.write(KEY, 'start', NEW);
    clock.travel({ seconds: 2 });
    const gate = await stallNextRead(file);
    const first = stalled.write(KEY, 'stalled', over(1));

    await gate.arrived;
    ageGuard(file);
    expect(await other.gc(1)).toBe(1);
    gate.release();

    expect(await first).toBe('gone');
    expect(existsSync(file)).toBe(false);
    expect(await other.read(KEY)).toBeUndefined();
  });

  it('leaves a session alone that a write-back holding the guard has just written, and does not count it', async () => {
    const directory = tempDir('marmeon-session-file-');
    const clock = new TestClock();
    const writer = new FileSessionStore(directory, clock);
    const cleaner = new FileSessionStore(directory, clock);
    const file = join(directory, KEY);

    await writer.write(KEY, 'start', NEW);
    clock.travel({ seconds: 2 });
    const gate = await stallNextRead(file);
    const writing = writer.write(KEY, 'next', over(1));

    await gate.arrived;
    const looked = Promise.withResolvers<void>();

    statSeen.current = { path: file, arrive: looked.resolve };
    const cleaning = cleaner.gc(1);

    // The cleaner has seen the session expired; only now may the writer finish.
    await looked.promise;
    gate.release();
    expect(await writing).toBe('written');
    expect(await cleaning).toBe(0);
    expect(await cleaner.read(KEY)).toEqual({ data: 'next', version: 2 });
  });
});
