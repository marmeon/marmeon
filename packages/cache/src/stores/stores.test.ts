import { createHash } from 'node:crypto';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { err, errorCodeOf, ok } from '@marmeon/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StoreCache, type CacheStore, type LockStore } from '../cache.ts';
import { RateLimiter } from '../rate-limiter.ts';
import { FileStore } from './file.ts';
import { MemoryStore } from './memory.ts';
import { storeKinds, storeUnderTest, type StoreUnderTest } from '../__fixtures__/stores.ts';

/** `JSON.rawJSON` (Node 22+), which the TypeScript library of the repository does not know yet. */
const rawJSON = (JSON as unknown as { rawJSON?: (text: string) => object }).rawJSON;

const both = <S extends CacheStore & LockStore>(store: S) => ({ store, locks: store });

// ONE suite for every store: memory, file, database on SQLite — and on Postgres (`pnpm test:pgsql`), MySQL
// (MARMEON_TEST_MYSQL_URL, `pnpm test:mysql`) and Redis (`pnpm test:redis`). What a store decides — add, increment, locks — must behave the same everywhere.
describe.each(storeKinds)('the %s store', (kind) => {
  let current: StoreUnderTest | undefined;

  afterEach(async () => {
    await current?.close();
    current = undefined;
  });
  const open = async () => {
    current = await storeUnderTest(kind);

    return { ...current, cache: new StoreCache({ store: current.store, locks: current.store }, '', current.clock) };
  };

  it('stores, reads, expires and forgets values', async () => {
    const { cache, pass } = await open();

    await cache.put('user', { id: 1, name: 'Ada' });
    await cache.put('short', 'x', 1);
    await cache.put('gone', 'x', -1);
    expect(await cache.get('user')).toEqual({ id: 1, name: 'Ada' });
    expect(await cache.get('short')).toBe('x');
    expect(await cache.get('gone')).toBeUndefined();
    expect(await cache.has('missing')).toBe(false);
    await pass(1_100);
    expect(await cache.get('short')).toBeUndefined();
    await cache.forget('user');
    expect(await cache.get('user')).toBeUndefined();
  });

  it('takes a time to live as seconds or as a duration object, on the test clock', async () => {
    const { cache, pass } = await open();

    await cache.put('object', 1, { seconds: 1 });
    await cache.put('number', 2, 1);
    await cache.put('long', 3, { minutes: 1 });
    expect(await cache.remember('remembered', { milliseconds: 1500 }, () => 4)).toBe(4);
    expect(await cache.get('object')).toBe(1);
    await pass(1_100);
    expect(await cache.get('object')).toBeUndefined();
    expect(await cache.get('number')).toBeUndefined();
    expect(await cache.get('remembered')).toBe(4);
    expect(await cache.get('long')).toBe(3);
    await expect(cache.put('text', 1, '5m' as never)).rejects.toThrow('write `{ minutes: 5 }`');
  });

  it('adds only absent (or expired) keys — and says whether it did', async () => {
    const { cache, pass } = await open();

    expect(await cache.add('welcome-sent:7', true, 1)).toBe(true);
    expect(await cache.add('welcome-sent:7', 'again', 1)).toBe(false);
    expect(await cache.get('welcome-sent:7')).toBe(true);
    await pass(1_100);
    expect(await cache.add('welcome-sent:7', 'after expiry', 60)).toBe(true);
    expect(await cache.get('welcome-sent:7')).toBe('after expiry');
  });

  it('lets exactly one of many concurrent adds win', async () => {
    const { cache } = await open();
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) => cache.add('first', i, 60)));

    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('increments within one window — a hit does not restart the expiry', async () => {
    const { cache } = await open();

    expect(await cache.increment('hits', 1, 60)).toBe(1);
    expect(await cache.increment('hits', 2, 3600)).toBe(3);
    expect(await cache.increment('hits', -1)).toBe(2);
    expect(await cache.get('hits')).toBe(2);
    expect(await cache.ttlSeconds('hits')).toBeLessThanOrEqual(60);
    expect(await cache.ttlSeconds('hits')).toBeGreaterThan(55);
  });

  it('starts a counter over once its window passed, or when the key held no integer', async () => {
    const { cache, pass } = await open();

    await cache.increment('window', 5, 1);
    await pass(1_100);
    expect(await cache.increment('window', 1, 60)).toBe(1);
    await cache.put('text', 'not a number', 60);
    expect(await cache.increment('text', 4, 60)).toBe(4);
    await expect(cache.increment('hits', 1.5)).rejects.toThrow(/integers/);
  });

  it('counts every one of 100 concurrent increments', async () => {
    const { cache } = await open();
    const values = await Promise.all(Array.from({ length: 100 }, () => cache.increment('busy', 1, 60)));

    expect(await cache.get('busy')).toBe(100);
    expect(new Set(values).size).toBe(100); // every caller saw its own count
  });

  it('lets exactly 10 of 100 concurrent attempts through a limit of 10 (RateLimiter)', async () => {
    const { cache } = await open();
    const limiter = new RateLimiter(cache);
    const allowed = await Promise.all(
      Array.from({ length: 100 }, () => limiter.attempt('login:ada', { maxAttempts: 10, decay: 60 })),
    );

    expect(allowed.filter(Boolean)).toHaveLength(10);
    expect(await limiter.tooManyAttempts('login:ada', 10)).toBe(true);
  });

  it('refuses an attempt() whose limit is not named, positive and finite, and counts nothing', async () => {
    const { cache } = await open();
    const limiter = new RateLimiter(cache);
    const attempt = limiter.attempt.bind(limiter) as (...args: unknown[]) => Promise<boolean>;
    const refused: unknown[][] = [
      ['guarded', 5, 60],
      ['guarded', 60, 5],
      ['guarded'],
      ['guarded', undefined],
      ['guarded', null],
      ['guarded', [5, 60]],
      ['guarded', { maxAttempts: 5 }],
      ['guarded', { decay: 60 }],
      ['guarded', { maxAttempts: 0, decay: 60 }],
      ['guarded', { maxAttempts: -1, decay: 60 }],
      ['guarded', { maxAttempts: Number.NaN, decay: 60 }],
      ['guarded', { maxAttempts: Number.POSITIVE_INFINITY, decay: 60 }],
      ['guarded', { maxAttempts: '5', decay: 60 }],
      ['guarded', { maxAttempts: 5, decay: 0 }],
      ['guarded', { maxAttempts: 5, decay: -60 }],
      ['guarded', { maxAttempts: 5, decay: Number.NaN }],
      ['guarded', { maxAttempts: 5, decay: '60' }],
      ['guarded', { maxAttempts: 5, decay: null }],
    ];

    for (const args of refused)
      await expect(attempt(...args), JSON.stringify(args)).rejects.toThrow(
        /^RateLimiter\.attempt\(\)[^]*attempt\(key, \{ maxAttempts: 5, decay: 60 \}\)/,
      );
    for (const args of refused) await expect(attempt(...args)).rejects.toBeInstanceOf(TypeError);
    expect(await limiter.attempts('guarded')).toBe(0);
    expect(await limiter.attempt('guarded', { maxAttempts: 1, decay: 60 })).toBe(true);
    expect(await limiter.attempts('guarded')).toBe(1);
  });

  it('keeps apps sharing a store apart with a prefix, and flushes entries but never locks', async () => {
    const { store, clock } = await open();

    await new StoreCache({ store, locks: store }, 'a:', clock).put('k', 'from a');
    expect(await new StoreCache({ store, locks: store }, 'b:', clock).get('k')).toBeUndefined();
    const lock = new StoreCache({ store, locks: store }, 'a:', clock).lock('report', 60);

    expect(await lock.get()).toBe(true);
    await new StoreCache({ store, locks: store }, '', clock).flush();
    expect(await new StoreCache({ store, locks: store }, 'a:', clock).get('k')).toBeUndefined();
    expect(await lock.owned()).toBe(true);
  });

  it('prunes expired entries and locks — and nothing that is still live (cache:prune)', async () => {
    const { cache, pass } = await open();

    await cache.put('forever', 1);
    await cache.put('long', 2, 3600);
    await cache.put('short', 3, 1);
    await cache.increment('hits', 1, 1);
    const held = cache.lock('held', 3600);
    const brief = cache.lock('brief', 1);

    expect([await held.get(), await brief.get()]).toEqual([true, true]);
    await pass(1_100);
    const removed = await cache.prune();

    if (kind === 'redis') {
      expect(removed).toBeUndefined(); // Redis expires keys itself

      return;
    }

    expect(removed).toBe(3); // short, hits, brief
    expect(await cache.get('forever')).toBe(1);
    expect(await cache.get('long')).toBe(2);
    expect(await held.owned()).toBe(true);
    expect(await cache.prune()).toBe(0);
  });

  it('remembers computed values', async () => {
    const { cache } = await open();
    const compute = vi.fn(() => 42);

    expect(await cache.remember('answer', 60, compute)).toBe(42);
    expect(await cache.remember('answer', 60, compute)).toBe(42);
    expect(compute).toHaveBeenCalledTimes(1);
  });

  describe('locks', () => {
    it('hands a lock to one owner at a time, and frees it on release', async () => {
      const { cache } = await open();
      const a = cache.lock('avatar:7', 10);
      const b = cache.lock('avatar:7', 10);

      expect(await a.get()).toBe(true);
      expect(await b.get()).toBe(false);
      expect(await a.get()).toBe(true); // the owner may take it again (extends it)
      expect(await b.release()).toBe(false); // not b's to release
      expect(await a.owned()).toBe(true);
      expect(await a.release()).toBe(true);
      expect(await b.get()).toBe(true);
    });

    it('lets exactly one of many concurrent takers win', async () => {
      const { cache } = await open();
      const results = await Promise.all(Array.from({ length: 50 }, () => cache.lock('report', 10).get()));

      expect(results.filter(Boolean)).toHaveLength(1);
    });

    it("never releases a lock that expired and was taken over — B's lock stays when A releases", async () => {
      const { cache, pass } = await open();
      const a = cache.lock('import', 1);

      expect(await a.get()).toBe(true);
      await pass(1_100); // A's lock expired (A is slow, or hung)
      const b = cache.lock('import', 10);

      expect(await b.get()).toBe(true);
      expect(await a.release()).toBe(false); // A finishes and releases "its" lock
      expect(await b.owned()).toBe(true); // … which is B's now, and stays
      expect(await cache.lock('import', 10).get()).toBe(false);
    });

    it('restores a lock by its owner token (another request, a job) to release it', async () => {
      const { cache } = await open();
      const taken = cache.lock('unique:job-7', 60);

      expect(await taken.get()).toBe(true);
      expect(await cache.lock('unique:job-7', 60, 'someone else').release()).toBe(false);
      expect(await cache.lock('unique:job-7', 60, taken.owner).release()).toBe(true);
      expect(await cache.lock('unique:job-7', 60).get()).toBe(true);
    });

    it('runs a callback while holding the lock and releases it afterwards — also when it throws', async () => {
      const { cache } = await open();

      expect(await cache.lock('task', 10).get(() => 'done')).toStrictEqual(ok('done'));
      await expect(cache.lock('task', 10).get(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
      expect(await cache.lock('task', 10).get()).toBe(true);
      const never = vi.fn(() => 'never');

      expect(await cache.lock('task', 10).get(never)).toStrictEqual(err({ kind: 'locked' }));
      expect(never).not.toHaveBeenCalled();
    });

    it('tells a callback that returns false from a lock that was taken', async () => {
      const { cache } = await open();

      expect(await cache.lock('flag', 10).get(() => false)).toStrictEqual(ok(false));
    });

    it('waits with block() until the lock is free and returns ok, or err timeout', async () => {
      const { cache } = await open();
      const holder = cache.lock('report', 10);

      await holder.get();
      setTimeout(() => void holder.release(), 300);
      expect(await cache.lock('report', 10).block(2, () => 'waited')).toStrictEqual(ok('waited'));
      await holder.get();
      expect(await cache.lock('report', 10).block(0.3, () => 'waited')).toStrictEqual(err({ kind: 'timeout' }));
      await holder.forceRelease();
      expect(await cache.lock('report', 10).block(1, () => 'free')).toStrictEqual(ok('free'));
      expect(await cache.lock('report', 10).get()).toBe(true);
    });

    it('never runs the callback of block() while the lock is held by someone else', async () => {
      const { cache } = await open();

      await cache.lock('held', 10).get();
      const callback = vi.fn(() => 'ran');

      expect(await cache.lock('held', 10).block(0.3, callback)).toStrictEqual(err({ kind: 'timeout' }));
      expect(await cache.lock('held', { milliseconds: 10_000 }).block({ milliseconds: 300 }, callback)).toStrictEqual(
        err({ kind: 'timeout' }),
      );
      expect(callback).not.toHaveBeenCalled();
    });

    it('throws a TypeError from block() without a callback, pointing to get(), and takes no lock', async () => {
      const { cache } = await open();
      const lock = cache.lock('no-callback', 10);

      await expect((lock.block as (wait: number) => Promise<unknown>)(1)).rejects.toThrow(
        new TypeError('block() takes a callback — to try once, use get() (lock "no-callback").'),
      );
      expect(await cache.lock('no-callback', 10).get()).toBe(true);
    });

    it('releases the lock after a callback of block() that throws', async () => {
      const { cache } = await open();

      await expect(
        cache.lock('throws', 10).block(1, () => {
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      expect(await cache.lock('throws', 10).get()).toBe(true);
    });

    it('refuses a lock that never expires', async () => {
      const { cache } = await open();

      expect(() => cache.lock('forever', 0)).toThrow(/positive number of seconds/);
      expect(() => cache.lock('forever', { minutes: 0 })).toThrow(/positive number of seconds/);
      expect(() => cache.lock('text', '30s' as never)).toThrow('write `{ seconds: 30 }`');
    });

    it('holds a lock for a duration object', async () => {
      const { cache, pass } = await open();

      expect(await cache.lock('timed', { seconds: 1 }).get()).toBe(true);
      expect(await cache.lock('timed', { seconds: 1 }).get()).toBe(false);
      await pass(1_100);
      expect(await cache.lock('timed', { seconds: 1 }).get()).toBe(true);
      expect(await cache.lock('waits', 10).block({ milliseconds: 500 }, () => true)).toStrictEqual(ok(true));
    });
  });

  describe('counters', () => {
    const MAX = Number.MAX_SAFE_INTEGER;
    const refusal = async (work: Promise<unknown>) => {
      const error = await work.catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(RangeError);
      expect(errorCodeOf(error)).toBe('S11');
    };

    it('refuses a step past the top of the range, keeps the count and its expiry, and still counts down', async () => {
      const { cache } = await open();

      expect(await cache.increment('k', MAX, 60)).toBe(MAX);
      await refusal(cache.increment('k', 1, 3600));
      expect(await cache.get('k')).toBe(MAX);
      expect(await cache.ttlSeconds('k')).toBeLessThanOrEqual(60);
      expect(await cache.increment('k', -1)).toBe(MAX - 1);
    });

    it('refuses a step past the bottom of the range and keeps the count', async () => {
      const { cache } = await open();

      expect(await cache.increment('k', -MAX, 60)).toBe(-MAX);
      await refusal(cache.increment('k', -1, 3600));
      expect(await cache.get('k')).toBe(-MAX);
      expect(await cache.ttlSeconds('k')).toBeLessThanOrEqual(60);
    });

    describe.skipIf(rawJSON === undefined)('a number written in another notation', () => {
      it('counts on 5.0 as on 5, keeping the expiry', async () => {
        const { cache } = await open();

        await cache.put('k', rawJSON!('5.0'), 100);
        expect(await cache.increment('k', 1, 5000)).toBe(6);
        expect(await cache.ttlSeconds('k')).toBeLessThanOrEqual(100);
      });

      it('reads -0 as a counter at 0', async () => {
        const { cache } = await open();

        await cache.put('k', rawJSON!('-0'), 100);
        expect(await cache.increment('k', 1, 5000)).toBe(1);
        expect(await cache.ttlSeconds('k')).toBeLessThanOrEqual(100);
      });

      it('refuses a step past the range on MAX written as 9007199254740991.0', async () => {
        const { cache } = await open();

        await cache.put('k', rawJSON!('9007199254740991.0'), 100);
        await refusal(cache.increment('k', 1));
        expect(await cache.get('k')).toBe(MAX);
      });
    });

    it('keeps the expiry of a counter that sits at 0', async () => {
      const { cache } = await open();

      expect(await cache.increment('z', 1, 60)).toBe(1);
      expect(await cache.increment('z', -1, 3600)).toBe(0);
      expect(await cache.increment('z', 1, 3600)).toBe(1);
      expect(await cache.ttlSeconds('z')).toBeLessThanOrEqual(60);
    });

    it.each([
      ['top', Number.MAX_SAFE_INTEGER],
      ['bottom', -Number.MAX_SAFE_INTEGER],
    ])('restarts an expired counter at the %s of the range at the step', async (_name, edge) => {
      const { cache, pass } = await open();

      expect(await cache.increment('k', edge, 1)).toBe(edge);
      await pass(1_100);
      expect(await cache.increment('k', 5, 60)).toBe(5);
    });

    it('refuses large steps at the edges, whole or by an odd amount, and keeps the count', async () => {
      const { cache } = await open();

      expect(await cache.increment('a', MAX, 60)).toBe(MAX);
      await refusal(cache.increment('a', MAX));
      await refusal(cache.increment('a', MAX));
      expect(await cache.get('a')).toBe(MAX);
      expect(await cache.increment('b', -MAX, 60)).toBe(-MAX);
      await refusal(cache.increment('b', -MAX));
      await refusal(cache.increment('b', -MAX));
      expect(await cache.get('b')).toBe(-MAX);
      expect(await cache.increment('b', 1)).toBe(-MAX + 1);
      await cache.put('c', MAX - 3, 60);
      await refusal(cache.increment('c', 2 ** 31 + 7));
      expect(await cache.get('c')).toBe(MAX - 3);
      expect(await cache.increment('c', 3)).toBe(MAX);
    });

    it('starts over on an expired text row without ever casting it', async () => {
      const { cache, pass } = await open();

      await cache.put('t', 'abc', 1);
      await pass(1_100);
      expect(await cache.increment('t', 2, 60)).toBe(2);
      await cache.put('u', 'abc', 60);
      expect(await cache.increment('u', 3, 60)).toBe(3);
    });

    it('counts the last step inside the range', async () => {
      const { cache } = await open();

      await cache.put('k', MAX - 1, 60);
      expect(await cache.increment('k', 1)).toBe(MAX);
      await cache.put('low', -MAX + 1, 60);
      expect(await cache.increment('low', -1)).toBe(-MAX);
    });

    it('lets exactly the steps inside the range through when 100 arrive at the bound at once', async () => {
      const { cache } = await open();

      await cache.increment('k', MAX - 50, 60);
      const results = await Promise.allSettled(Array.from({ length: 100 }, () => cache.increment('k', 1)));
      const fulfilled = results.filter((result): result is PromiseFulfilledResult<number> => result.status === 'fulfilled');
      const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');

      expect(fulfilled.map((result) => result.value).sort((a, b) => a - b)).toEqual(
        Array.from({ length: 50 }, (_, i) => MAX - 49 + i),
      );
      expect(rejected).toHaveLength(50);
      for (const result of rejected) expect(errorCodeOf(result.reason)).toBe('S11');
      expect(await cache.get('k')).toBe(MAX);
    });

    it.each([
      ['2 ** 53 (16 digits, out by range)', 2 ** 53],
      ['1e17 (18 digits, out by form)', 1e17],
      ['-(2 ** 53)', -(2 ** 53)],
      ['1e16 (17 digits, out by range)', 1e16],
      ['-1e16', -1e16],
      ['9.3e18 (past 64 bits)', 9.3e18],
      ['1e19', 1e19],
      ['-1e19', -1e19],
    ])('starts a counter over when the stored integer is %s, with the new expiry', async (_name, stored) => {
      const { cache } = await open();

      await cache.put('k', stored, 60);
      expect(await cache.increment('k', 2, 3600)).toBe(2);
      expect(await cache.ttlSeconds('k')).toBeGreaterThan(60);
    });

    it.each([
      ['a fraction', 1.5],
      ['a string', '5'],
      ['an object', { n: 1 }],
      ['a boolean', true],
      ['null', null],
    ])('starts over when the key holds %s', async (_name, stored) => {
      const { cache } = await open();

      await cache.put('k', stored, 60);
      expect(await cache.increment('k', 4, 60)).toBe(4);
    });

    it('counts on a stored whole number and keeps the expiry of its put', async () => {
      const { cache } = await open();

      await cache.put('k', 5, 60);
      expect(await cache.increment('k', 1, 3600)).toBe(6);
      expect(await cache.ttlSeconds('k')).toBeLessThanOrEqual(60);
    });

    it('refuses a step past the range on a put number at the edge, and keeps it', async () => {
      const { cache } = await open();

      await cache.put('k', MAX);
      await refusal(cache.increment('k', 1));
      expect(await cache.get('k')).toBe(MAX);
    });
  });

  describe('values', () => {
    const cyclic = (): unknown => {
      const loop: Record<string, unknown> = {};

      loop.self = loop;

      return loop;
    };

    class Point {
      x = 1;
      area() {
        return 0;
      }
    }
    const refused: [string, () => unknown][] = [
      ['a function', () => () => 1],
      ['a symbol', () => Symbol('s')],
      ['a BigInt', () => 10n],
      ['a BigInt inside an object', () => ({ a: [1n] })],
      ['a cycle', cyclic],
      [
        'a toJSON() that throws',
        () => ({
          toJSON: () => {
            throw new Error('x');
          },
        }),
      ],
      ['a toJSON() that returns nothing', () => ({ toJSON: () => undefined })],
    ];

    it('refuses put() of undefined with S11 and keeps the old value', async () => {
      const { cache } = await open();
      const first = await cache.put('k', undefined).catch((caught: unknown) => caught);

      expect(errorCodeOf(first)).toBe('S11');
      expect(await cache.has('k')).toBe(false);
      await cache.put('k', 'old');
      const second = await cache.put('k', undefined).catch((caught: unknown) => caught);

      expect(errorCodeOf(second)).toBe('S11');
      expect(await cache.get('k')).toBe('old');
    });

    it('returns an undefined result of remember() without storing it', async () => {
      const { cache } = await open();
      const compute = vi.fn(() => undefined);

      expect(await cache.remember('k', 60, compute)).toBeUndefined();
      expect(await cache.remember('k', 60, compute)).toBeUndefined();
      expect(compute).toHaveBeenCalledTimes(2);
      expect(await cache.has('k')).toBe(false);
    });

    it('refuses add() of undefined with S11 and writes nothing', async () => {
      const { cache } = await open();
      const error = await cache.add('k', undefined).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(TypeError);
      expect(errorCodeOf(error)).toBe('S11');
      expect(await cache.has('k')).toBe(false);
    });

    it.each(refused)('refuses put() of %s with S11 and keeps the old value', async (_name, make) => {
      const { cache } = await open();

      await cache.put('k', 'old');
      const error = await cache.put('k', make()).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(TypeError);
      expect(errorCodeOf(error)).toBe('S11');
      expect(await cache.get('k')).toBe('old');
    });

    it.each(refused)('refuses add() of %s with S11, also on a held key, and writes nothing', async (_name, make) => {
      const { cache } = await open();
      const free = await cache.add('free', make()).catch((caught: unknown) => caught);

      expect(errorCodeOf(free)).toBe('S11');
      expect(await cache.has('free')).toBe(false);
      await cache.put('held', 'old');
      const held = await cache.add('held', make()).catch((caught: unknown) => caught);

      expect(errorCodeOf(held)).toBe('S11');
      expect(await cache.get('held')).toBe('old');
    });

    it('refuses a remember() result without a JSON form with S11 and stores nothing', async () => {
      const { cache } = await open();
      const error = await cache.remember('k', 60, () => 10n).catch((caught: unknown) => caught);

      expect(errorCodeOf(error)).toBe('S11');
      expect(await cache.has('k')).toBe(false);
    });

    it('gives the same JSON form to a value on every store', async () => {
      const { cache } = await open();
      const cases: [unknown, unknown][] = [
        [Number.NaN, null],
        [Number.POSITIVE_INFINITY, null],
        [{ a: Number.NaN, b: undefined, f() {} }, { a: null }],
        [
          [undefined, () => 1, Symbol('s')],
          [null, null, null],
        ],
        [new Date(0), '1970-01-01T00:00:00.000Z'],
        [new Map([[1, 2]]), {}],
        [new Point(), { x: 1 }],
      ];

      for (const [value, expected] of cases) {
        await cache.put('k', value);
        const read = await cache.get('k');

        expect(read).toStrictEqual(expected);
        if (value instanceof Point) expect(Object.getPrototypeOf(read)).toBe(Object.prototype);
      }

      await cache.put('k', -0);
      expect(Object.is(await cache.get('k'), 0)).toBe(true);
    });

    it('lets remember() keep what compute() itself stored when it returns undefined', async () => {
      const { cache } = await open();
      const result = await cache.remember('k', 60, async () => {
        await cache.put('k', 'other');

        return undefined;
      });

      expect(result).toBeUndefined();
      expect(await cache.get('k')).toBe('other');
    });

    it('stores null as a real value', async () => {
      const { cache } = await open();

      await cache.put('k', null);
      expect(await cache.has('k')).toBe(true);
      expect(await cache.get('k')).toBeNull();
      expect(await cache.add('k2', null)).toBe(true);
      expect(await cache.has('k2')).toBe(true);
      const compute = vi.fn(() => null);

      expect(await cache.remember('k3', 60, compute)).toBeNull();
      expect(await cache.remember('k3', 60, compute)).toBeNull();
      expect(compute).toHaveBeenCalledTimes(1);
    });

    it('refuses a value over an expired entry, and add() of one on an expired key, without writing', async () => {
      const { cache, pass } = await open();

      await cache.put('k', 'old', 1);
      await pass(1_100);
      expect(errorCodeOf(await cache.put('k', 10n).catch((caught: unknown) => caught))).toBe('S11');
      expect(await cache.has('k')).toBe(false);
      expect(errorCodeOf(await cache.add('k', 10n).catch((caught: unknown) => caught))).toBe('S11');
      expect(await cache.has('k')).toBe(false);
      expect(await cache.add('k', 'fresh')).toBe(true);
    });

    it('refuses a lock owner that is no text or empty, before any lock is taken', async () => {
      const { cache } = await open();

      expect(() => cache.lock('n', 60, Symbol('o') as never)).toThrow(/non-empty string/);
      expect(() => cache.lock('n', 60, '')).toThrow(/non-empty string/);
      expect(() => cache.lock('n', 60, 7 as never)).toThrow(/non-empty string/);
      // No lock was taken, and a probe lock is not shared with a refused one.
      const first = cache.lock('n', 60);

      expect(await first.get()).toBe(true);
      expect(await cache.lock('n', 60).get()).toBe(false);
    });

    it('never puts the text of a thrown error or a property name into the S11 message', async () => {
      const { cache } = await open();
      const throwing = await cache
        .put('k', {
          toJSON: () => {
            throw new Error('secret-123');
          },
        })
        .catch((caught: unknown) => caught);

      expect(errorCodeOf(throwing)).toBe('S11');
      expect((throwing as Error).message).not.toContain('secret-123');
      expect(((throwing as Error).cause as Error).message).toBe('secret-123');
      const loop: Record<string, unknown> = {};

      loop['alice@example.com'] = loop;
      const cycle = await cache.put('k', loop).catch((caught: unknown) => caught);

      expect(errorCodeOf(cycle)).toBe('S11');
      expect((cycle as Error).message).not.toContain('alice@example.com');
      expect((cycle as Error).cause).toBeInstanceOf(Error);
    });
  });

  if (kind === 'file') {
    it('names files by the key hash and keeps locks (and guards) out of the entries', async () => {
      const { cache, target } = await open();

      await cache.put('k', 'v', 60);
      await cache.lock('l', 60).get();
      await cache.increment('n');
      const directory = (target as { directory: string }).directory;

      expect(readdirSync(directory).sort()).toEqual(
        [...readdirSync(directory).filter((name) => /^[0-9a-f]{64}$/.test(name)), 'locks'].sort(),
      );
      expect(readdirSync(directory).filter((name) => /^[0-9a-f]{64}$/.test(name))).toHaveLength(2);
      await cache.flush();
      expect(readdirSync(directory)).toEqual(['locks']);
    });

    describe('files an earlier version wrote for undefined', () => {
      const entryFile = (directory: string, key: string, locks = false) =>
        join(directory, ...(locks ? ['locks'] : []), createHash('sha256').update(key).digest('hex'));

      it.each([
        ['with an expiry', true],
        ['without one', false],
      ])('counts a file without a value as absent (%s)', async (_name, withExpiry) => {
        const { cache, target, clock } = await open();
        const directory = (target as { directory: string }).directory;
        const body = withExpiry ? JSON.stringify({ expires: clock.now() + 60_000 }) : JSON.stringify({ expires: null });

        writeFileSync(entryFile(directory, 'legacy'), body);
        expect(await cache.has('legacy')).toBe(false);
        expect(await cache.get('legacy')).toBeUndefined();
        const compute = vi.fn(() => 'computed');

        expect(await cache.remember('legacy', 60, compute)).toBe('computed');
        expect(compute).toHaveBeenCalledTimes(1);
        writeFileSync(entryFile(directory, 'legacy2'), body);
        expect(await cache.add('legacy2', 'fresh')).toBe(true);
        expect(await cache.get('legacy2')).toBe('fresh');
      });

      it('keeps a live lock file without a value held', async () => {
        const { cache, target, clock } = await open();
        const directory = (target as { directory: string }).directory;

        writeFileSync(entryFile(directory, 'busy', true), JSON.stringify({ expires: clock.now() + 60_000 }));
        expect(await cache.lock('busy', 60).get()).toBe(false);
      });
    });

    it('survives a restart: a second store on the same directory reads what the first wrote', async () => {
      const { cache, target, clock } = await open();

      await cache.put('k', 'v', 60);
      expect(
        await new StoreCache(both(new FileStore((target as { directory: string }).directory, clock)), '', clock).get('k'),
      ).toBe('v');
    });
  }
});

describe('a lock whose store cannot free it', () => {
  const failures = {
    rejects: () => Promise.reject(new Error('store down')),
    'throws at once': (): Promise<boolean> => {
      throw new Error('store down');
    },
  };

  function cacheWithBrokenUnlock(fail: () => Promise<boolean>) {
    const memory = new MemoryStore();
    const unlock = vi.fn(fail);
    const locks: LockStore = {
      lock: (name, owner, expires) => memory.lock(name, owner, expires),
      unlock,
      forceUnlock: (name) => memory.forceUnlock(name),
      lockOwner: (name) => memory.lockOwner(name),
    };

    return { cache: new StoreCache({ store: memory, locks }), unlock };
  }

  const throwing = () => {
    throw new Error('boom');
  };

  describe.each(Object.entries(failures))('when unlock %s', (_how, fail) => {
    it('keeps the error of a callback that throws in get(), after trying to free the lock', async () => {
      const { cache, unlock } = cacheWithBrokenUnlock(fail);

      await expect(cache.lock('job', 60).get(throwing)).rejects.toThrow('boom');
      expect(unlock).toHaveBeenCalledTimes(1);
    });

    it('keeps the error of a callback that throws in block(), after trying to free the lock', async () => {
      const { cache, unlock } = cacheWithBrokenUnlock(fail);

      await expect(cache.lock('job', 60).block(1, throwing)).rejects.toThrow('boom');
      expect(unlock).toHaveBeenCalledTimes(1);
    });
  });

  it('rejects get() with the error of the store after a callback that returned, which ran once', async () => {
    const callback = vi.fn(() => 'done');

    await expect(cacheWithBrokenUnlock(failures.rejects).cache.lock('job', 60).get(callback)).rejects.toThrow('store down');
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it('rejects block() with the error of the store after a callback that returned, which ran once', async () => {
    const callback = vi.fn(() => 'done');

    await expect(cacheWithBrokenUnlock(failures.rejects).cache.lock('job', 60).block(1, callback)).rejects.toThrow('store down');
    expect(callback).toHaveBeenCalledTimes(1);
  });
});
