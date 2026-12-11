import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TestClock } from '@marmeon/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tempDir } from '../../../../scripts/test/temp-dir.js';
import { FileStore } from './file.ts';

/** Path → the one read that waits: it reads for real, says it arrived, and returns once the test lets it. */
const gates = vi.hoisted(() => new Map<string, { arrive: () => void; released: Promise<void> }>());
/** Paths `rm` refuses to remove (EACCES). */
const removeFails = vi.hoisted(() => new Set<string>());
/** Error code the next `link` throws (once). */
const linkFails = vi.hoisted(() => ({ code: undefined as string | undefined }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();

  return {
    ...fs,
    readFile: (async (path: Parameters<typeof fs.readFile>[0], ...rest: unknown[]) => {
      const gate = gates.get(String(path));
      let outcome: { value: unknown } | { error: unknown };

      try {
        outcome = { value: await (fs.readFile as (...args: unknown[]) => unknown)(path, ...rest) };
      } catch (error) {
        outcome = { error };
      }

      if (gate) {
        gates.delete(String(path));
        gate.arrive();
        await gate.released;
      }

      if ('error' in outcome) throw outcome.error;

      return outcome.value;
    }) as typeof fs.readFile,
    rm: (async (path: Parameters<typeof fs.rm>[0], ...rest: unknown[]) => {
      if (removeFails.has(String(path))) throw Object.assign(new Error('EACCES: injected, rm'), { code: 'EACCES' });

      return (fs.rm as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof fs.rm,
    link: (async (...args: Parameters<typeof fs.link>) => {
      const code = linkFails.code;

      linkFails.code = undefined;
      if (code) throw Object.assign(new Error(`${code}: injected, link`), { code });

      return fs.link(...args);
    }) as typeof fs.link,
  };
});

afterEach(() => {
  gates.clear();
  removeFails.clear();
  linkFails.code = undefined;
});

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const PAST = new Date(Date.now() - 60_000);

function open() {
  const directory = tempDir('marmeon-cache-stall-');
  const clock = new TestClock();
  const first = new FileStore(directory, clock);
  const second = new FileStore(directory, clock);
  const entry = (key: string) => join(directory, hash(key));
  const lock = (name: string) => join(directory, 'locks', hash(name));

  /** The next read of `path` waits after reading; `release` lets it go on. */
  const stallNextRead = (path: string) => {
    const arrived = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();

    gates.set(path, { arrive: arrived.resolve, released: released.promise });

    return { arrived: arrived.promise, release: released.resolve };
  };
  /** The guard of `path` looks as if its holder stood still for a minute: the next caller takes it over. */
  const staleGuard = (path: string) => utimesSync(`${path}.guard`, PAST, PAST);

  return { directory, clock, first, second, entry, lock, stallNextRead, staleGuard };
}

describe('a process that stands still inside its guard until another took it over', () => {
  it('lock(): loses the lock to the one that took the guard, instead of taking it a second time', async () => {
    const { clock, first, second, lock, stallNextRead, staleGuard } = open();
    const stall = stallNextRead(lock('x'));
    const slow = first.lock('x', 'a', clock.now() + 60_000);

    await stall.arrived;
    staleGuard(lock('x'));
    const quick = await second.lock('x', 'b', clock.now() + 60_000);

    stall.release();
    expect([await slow, quick].toSorted()).toEqual([false, true]);
    expect(await second.lockOwner('x')).toBe('b');
  });

  it('add(): lets exactly one of two calls win, and keeps the value of the one that took the guard', async () => {
    const { first, second, entry, stallNextRead, staleGuard } = open();
    const stall = stallNextRead(entry('once'));
    const slow = first.add('once', { value: 'slow', expires: null });

    await stall.arrived;
    staleGuard(entry('once'));
    const quick = await second.add('once', { value: 'quick', expires: null });

    stall.release();
    expect([await slow, quick].toSorted()).toEqual([false, true]);
    expect((await first.read('once'))?.value).toBe('quick');
  });

  it('increment(): loses no step — the one that stood still counts again on the new count', async () => {
    const { clock, first, second, entry, stallNextRead, staleGuard } = open();

    expect(await first.increment('n', 5, clock.now() + 60_000)).toBe(5);
    const stall = stallNextRead(entry('n'));
    const slow = first.increment('n', 1, clock.now() + 60_000);

    await stall.arrived;
    staleGuard(entry('n'));
    const quick = await second.increment('n', 1, clock.now() + 60_000);

    stall.release();
    expect([await slow, quick].toSorted()).toEqual([6, 7]);
    expect((await first.read('n'))?.value).toBe(7);
  });

  it('unlock(): does not delete the lock the one that took the guard set after the first was released', async () => {
    const { clock, first, second, lock, stallNextRead, staleGuard } = open();

    expect(await first.lock('x', 'a', clock.now() + 60_000)).toBe(true);
    const stall = stallNextRead(lock('x'));
    const slow = first.unlock('x', 'a');

    await stall.arrived;
    staleGuard(lock('x'));
    expect(await second.unlock('x', 'a')).toBe(true);
    expect(await second.lock('x', 'b', clock.now() + 60_000)).toBe(true);
    stall.release();
    expect(await slow).toBe(false);
    expect(await second.lockOwner('x')).toBe('b');
  });

  it('prune(): does not delete the lock that replaced the expired one it had read', async () => {
    const { clock, first, second, lock, stallNextRead, staleGuard } = open();

    expect(await first.lock('x', 'a', clock.now() + 1_000)).toBe(true);
    clock.travel(5);
    const stall = stallNextRead(lock('x'));
    const pruned = first.prune();

    await stall.arrived;
    staleGuard(lock('x'));
    expect(await second.lock('x', 'b', clock.now() + 60_000)).toBe(true);
    stall.release();
    expect(await pruned).toBe(0);
    expect(await second.lockOwner('x')).toBe('b');
  });
});

describe('an entry file that holds no entry', () => {
  it.each(['', '{"value":'])('is taken by add() — the key is not blocked for ever by a file holding %j', async (text) => {
    const { first, entry } = open();

    writeFileSync(entry('k'), text);
    expect(await first.add('k', { value: 'v', expires: null })).toBe(true);
    expect((await first.read('k'))?.value).toBe('v');
  });
});

describe('a lock file that holds no entry', () => {
  it('is taken by lock(), not mistaken for a file that is held', async () => {
    const { clock, first, lock } = open();

    writeFileSync(lock('broken'), '');
    expect(await first.lock('broken', 'a', clock.now() + 60_000)).toBe(true);
    expect(await first.lockOwner('broken')).toBe('a');
    expect(readFileSync(lock('broken'), 'utf8')).toContain('"a"');
  });
});

describe('a file system without hard links', () => {
  it.each(['add', 'lock'] as const)(
    'makes %s() on a missing file fail with a clear error, and writes nothing',
    async (method) => {
      const { directory, clock, first, entry, lock } = open();
      const file = method === 'add' ? entry('k') : lock('k');

      linkFails.code = 'EPERM';
      const call = method === 'add' ? first.add('k', { value: 1, expires: null }) : first.lock('k', 'a', clock.now() + 60_000);

      await expect(call).rejects.toThrow(/hard links/);
      await expect(call).rejects.toMatchObject({ cause: { code: 'EPERM' } });
      expect(existsSync(file)).toBe(false);
      expect(readdirSync(directory).filter((name) => name.includes('.guard'))).toEqual([]);
      expect(readdirSync(join(directory, 'locks')).filter((name) => name.includes('.guard'))).toEqual([]);
    },
  );
});

describe('prune() and the leftovers of a crash', () => {
  const leftover = (parent: string, label: string, age: 'old' | 'fresh') => {
    const name = `${hash(label)}.guard.${randomUUID()}.new`;

    mkdirSync(join(parent, name, 'inside'), { recursive: true });
    if (age === 'old') utimesSync(join(parent, name), PAST, PAST);

    return name;
  };

  it('sweeps old half-built guards in both folders, and leaves a fresh one and a held guard', async () => {
    const { directory, first } = open();

    for (const parent of [directory, join(directory, 'locks')]) {
      const old = leftover(parent, 'old', 'old');
      const fresh = leftover(parent, 'fresh', 'fresh');
      const held = `${hash('held')}.guard`;

      mkdirSync(join(parent, held, 'token'), { recursive: true });
      utimesSync(join(parent, held), PAST, PAST);
      expect(await first.prune()).toBe(0);
      const left = readdirSync(parent);

      expect(left).not.toContain(old);
      expect(left).toContain(fresh);
      expect(left).toContain(held);
    }
  });

  it('sweeps the rest and then throws when one leftover cannot be removed', async () => {
    const { directory, first } = open();
    const stuck = leftover(directory, 'stuck', 'old');
    const other = leftover(directory, 'other', 'old');

    removeFails.add(join(directory, stuck));
    await expect(first.prune()).rejects.toMatchObject({ code: 'EACCES' });
    expect(readdirSync(directory)).not.toContain(other);
    expect(readdirSync(directory)).toContain(stuck);
  });
});
