import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TestClock } from '@marmeon/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tempDir } from '../../../../scripts/test/temp-dir.js';
import { StoreCache } from '../cache.ts';
import { holdLock } from '../lease.ts';
import { FileStore } from './file.ts';

/** `<operation>:<absolute path>` → the error code that operation throws for that path. */
const failing = vi.hoisted(() => new Map<string, string>());
/** Directory → the file name `readdir` lists first. */
const listedFirst = vi.hoisted(() => new Map<string, string>());

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const fail = (operation: string, path: unknown) => {
    const code = failing.get(`${operation}:${String(path)}`);

    if (code) throw Object.assign(new Error(`${code}: injected, ${operation} '${String(path)}'`), { code });
  };

  return {
    ...fs,
    readFile: (async (path: Parameters<typeof fs.readFile>[0], ...rest: unknown[]) => {
      fail('readFile', path);

      return (fs.readFile as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof fs.readFile,
    // The names of a directory that must come first, so a test does not depend on the order the file system lists.
    readdir: (async (path: Parameters<typeof fs.readdir>[0], ...rest: unknown[]) => {
      const names = (await (fs.readdir as (...args: unknown[]) => Promise<string[]>)(path, ...rest)) as string[];
      const first = listedFirst.get(String(path));

      return first === undefined ? names : [first, ...names.filter((name) => name !== first)];
    }) as typeof fs.readdir,
  };
});

afterEach(() => {
  failing.clear();
  listedFirst.clear();
});

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

function open() {
  const directory = tempDir('marmeon-cache-file-');
  const clock = new TestClock();
  const store = new FileStore(directory, clock);
  const entry = (key: string) => join(directory, hash(key));
  const lock = (name: string) => join(directory, 'locks', hash(name));
  const unreadable = (file: string, code: string) => failing.set(`readFile:${file}`, code);

  return { directory, clock, store, entry, lock, unreadable };
}

describe.each(['EACCES', 'EIO', 'EMFILE'])('a file the cache cannot read (%s)', (code) => {
  it('never hands a held lock to a second owner, and keeps it with the first', async () => {
    const { clock, store, lock, unreadable } = open();

    expect(await store.lock('session:z', 'a', clock.now() + 60_000)).toBe(true);
    unreadable(lock('session:z'), code);
    await expect(store.lock('session:z', 'b', clock.now() + 60_000)).rejects.toMatchObject({ code });
    expect(existsSync(`${lock('session:z')}.guard`)).toBe(false);
    failing.clear();
    expect(await store.lockOwner('session:z')).toBe('a');
  });

  it('makes cache.lock() throw rather than answer "taken" or "not mine"', async () => {
    const { clock, store, lock, unreadable } = open();
    const cache = new StoreCache({ store, locks: store }, '', clock);
    const first = cache.lock('session:z', 60);

    expect(await first.get()).toBe(true);
    unreadable(lock('session:z'), code);
    await expect(cache.lock('session:z', 60).get()).rejects.toMatchObject({ code });
    await expect(first.owned()).rejects.toMatchObject({ code });
    failing.clear();
    expect(await first.owned()).toBe(true);
  });

  it('keeps holdLock() from taking a lock another owner holds', async () => {
    const { clock, store, lock, unreadable } = open();
    const cache = new StoreCache({ store, locks: store }, '', clock);
    const first = cache.lock('session:z', 60);

    expect(await first.get()).toBe(true);
    unreadable(lock('session:z'), code);
    await expect(holdLock(cache.lock('session:z', 60), 0)).rejects.toMatchObject({ code });
    failing.clear();
    expect(await first.owned()).toBe(true);
  });

  it('keeps unlock() from answering, and leaves the lock with its owner', async () => {
    const { clock, store, lock, unreadable } = open();

    expect(await store.lock('session:z', 'a', clock.now() + 60_000)).toBe(true);
    unreadable(lock('session:z'), code);
    await expect(store.unlock('session:z', 'a')).rejects.toMatchObject({ code });
    expect(existsSync(`${lock('session:z')}.guard`)).toBe(false);
    await expect(store.lockOwner('session:z')).rejects.toMatchObject({ code });
    failing.clear();
    expect(await store.lockOwner('session:z')).toBe('a');
  });

  it('does not let add() win over an entry it could not read', async () => {
    const { clock, store, entry, unreadable } = open();

    await store.write('k', { value: 'old', expires: clock.now() + 60_000 });
    unreadable(entry('k'), code);
    await expect(store.add('k', { value: 'new', expires: null })).rejects.toMatchObject({ code });
    expect(existsSync(`${entry('k')}.guard`)).toBe(false);
    failing.clear();
    expect((await store.read('k'))?.value).toBe('old');
    expect(await store.add('k', { value: 'new', expires: null })).toBe(false);
  });

  it('does not start a counter over when it could not read it', async () => {
    const { clock, store, entry, unreadable } = open();

    expect(await store.increment('n', 5, clock.now() + 60_000)).toBe(5);
    unreadable(entry('n'), code);
    await expect(store.increment('n', 1, clock.now() + 60_000)).rejects.toMatchObject({ code });
    expect(existsSync(`${entry('n')}.guard`)).toBe(false);
    failing.clear();
    expect((await store.read('n'))?.value).toBe(5);
    expect(await store.increment('n', 1, clock.now() + 60_000)).toBe(6);
  });

  it('does not answer "absent" for read() and has()', async () => {
    const { clock, store, entry, unreadable } = open();
    const cache = new StoreCache({ store, locks: store }, '', clock);

    await cache.put('k', 'v');
    unreadable(entry('k'), code);
    await expect(store.read('k')).rejects.toMatchObject({ code });
    await expect(cache.has('k')).rejects.toMatchObject({ code });
    await expect(cache.get('k')).rejects.toMatchObject({ code });
  });

  it('prunes the other expired files and then throws, and keeps the file it cannot read', async () => {
    const { directory, clock, store, entry, lock, unreadable } = open();

    await store.write('stuck', { value: 1, expires: clock.now() + 1_000 });
    await store.write('other', { value: 2, expires: clock.now() + 1_000 });
    await store.write('live', { value: 3, expires: null });
    expect(await store.lock('lapsed', 'a', clock.now() + 1_000)).toBe(true);
    clock.travel(5);
    unreadable(entry('stuck'), code);
    listedFirst.set(directory, hash('stuck'));
    await expect(store.prune()).rejects.toMatchObject({ code });
    expect(existsSync(entry('stuck'))).toBe(true);
    expect(existsSync(entry('other'))).toBe(false);
    expect(existsSync(lock('lapsed'))).toBe(false);
    expect((await store.read('live'))?.value).toBe(3);
  });
});

describe('a file that is missing or holds no JSON', () => {
  // A missing file and a file with no valid entry stay absent: only a read error throws.
  it('counts a missing lock file as free', async () => {
    const { clock, store } = open();

    expect(await store.lockOwner('free')).toBeUndefined();
    expect(await store.unlock('free', 'a')).toBe(false);
    expect(await store.lock('free', 'a', clock.now() + 60_000)).toBe(true);
  });

  it.each(['', '{"value":'])('counts a lock file holding %j as absent, and takes it', async (text) => {
    const { clock, store, lock } = open();

    writeFileSync(lock('broken'), text);
    expect(await store.lockOwner('broken')).toBeUndefined();
    expect(await store.lock('broken', 'a', clock.now() + 60_000)).toBe(true);
    expect(await store.lockOwner('broken')).toBe('a');
  });

  it('reads an empty entry file as undefined', async () => {
    const { store, entry } = open();

    writeFileSync(entry('k'), '');
    expect(await store.read('k')).toBeUndefined();
  });
});
