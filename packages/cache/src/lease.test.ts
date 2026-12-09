import { setTimeout as sleep } from 'node:timers/promises';
import { SystemClock } from '@marmeon/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StoreCache, takeLock, type CacheStore, type LockStore } from './cache.ts';
import { freshTarget, openStore, storeKinds, type StoreKind } from './__fixtures__/stores.ts';
import { holdLock } from './lease.ts';
import { MemoryStore } from './stores/memory.ts';

// The lease runs on real time, so every store here is opened with the system clock. Postgres runs with `pnpm test:pgsql`, MySQL
// (MARMEON_TEST_MYSQL_URL) with `pnpm test:mysql`, Redis with `pnpm test:redis`.

const realSet = globalThis.setTimeout;
const realClear = globalThis.clearTimeout;
const lockName = () => `lease-${crypto.randomUUID()}`;

/** The store with some of its lock operations replaced; everything else is the store's own. */
function wrapped<S extends CacheStore & LockStore>(store: S, overrides: Partial<LockStore>): CacheStore & LockStore {
  return new Proxy(store, {
    get(target, property) {
      if (Object.hasOwn(overrides, property)) return (overrides as Record<PropertyKey, unknown>)[property];
      const value = Reflect.get(target, property, target) as unknown;

      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const cacheOf = (store: CacheStore & LockStore) => new StoreCache({ store, locks: store }, '', new SystemClock());

describe.each(storeKinds)('a lock lease on the %s store', { timeout: 20_000 }, (kind: StoreKind) => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  const open = async (overrides?: (store: CacheStore & LockStore) => Partial<LockStore>) => {
    const { target, drop } = await freshTarget(kind);
    const { store, close } = openStore(target, new SystemClock());

    cleanups.push(async () => {
      await close();
      await drop();
    });

    // Connected before the first attempt: a slow first call would use up the span the lease counts from before it.
    await store.lockOwner('warm-up');

    const used = overrides ? wrapped(store, overrides(store)) : store;

    return { store, cache: cacheOf(used) };
  };

  it('keeps the lock past its span while held: another owner never gets it, and gets it at once after release', async () => {
    const { cache } = await open();
    const name = lockName();
    // A span of 4 s renews every 1.3 s and ends the lease 2.7 s after the last renewal: a timer that fires a second late does not lose it.
    const lease = (await holdLock(cache.lock(name, 4), 1))!;
    const contender = cache.lock(name, 10);
    const begin = performance.now();

    expect(lease).toBeDefined();
    while (performance.now() - begin < 4600) {
      expect(await contender.get()).toBe(false);
      await sleep(100);
    }

    expect(lease.held()).toBe(true);
    expect(await lease.release()).toBe(true);
    expect(await contender.get()).toBe(true);
  });

  /**
   * Polls `held()` until it is false. The lock lasts 9 s: the renewal at 3 s finds it gone, the clock would end the lease at 6 s.
   * A lease that is not lost by 5.5 s was not lost because the store said so — it would only show the clock — so the test fails.
   */
  const lostBeforeClockEnd = async (lease: { held(): boolean }) => {
    const begin = performance.now();

    while (lease.held()) {
      if (performance.now() - begin > 5500) return false;
      await sleep(100);
    }

    return true;
  };

  it('is lost when another owner took the lock: held() turns false at the next renewal, and nothing re-takes it', async () => {
    const { cache } = await open();
    const name = lockName();
    const lease = (await holdLock(cache.lock(name, 9), 1))!;
    const contender = cache.lock(name, 20);

    await lease.lock.forceRelease();
    expect(await contender.get()).toBe(true);
    expect(lease.held()).toBe(true);

    expect(await lostBeforeClockEnd(lease)).toBe(true);
    expect(await lease.lock.owned()).toBe(false);
    expect(await contender.owned()).toBe(true);
    // The other owner's lock is not freed by the lease, whatever the lease answers.
    expect(await lease.release()).toBe(false);
    expect(await contender.owned()).toBe(true);
  });

  it('is lost when its lock was freed under it, and leaves it free', async () => {
    const { cache, store } = await open();
    const name = lockName();
    const lease = (await holdLock(cache.lock(name, 9), 1))!;

    await lease.lock.forceRelease();
    expect(lease.held()).toBe(true);

    expect(await lostBeforeClockEnd(lease)).toBe(true);
    expect(await store.lockOwner(name)).toBeUndefined();
    await lease.release();
  });

  it('confirm() asks the store: false at once for a lock that was taken away, while held() has not noticed yet', async () => {
    const { cache } = await open();
    const lease = (await holdLock(cache.lock(lockName(), 3), 1))!;

    expect(await lease.confirm()).toBe(true);
    await lease.lock.forceRelease();
    expect(lease.held()).toBe(true);
    expect(await lease.confirm()).toBe(false);
    expect(lease.held()).toBe(false);
    await lease.release();
  });

  it('renews nothing after release', async () => {
    const owners: string[] = [];
    const { cache } = await open((store) => ({
      lock: (name, owner, expires) => {
        owners.push(owner);

        return store.lock(name, owner, expires);
      },
    }));
    const name = lockName();
    const lease = (await holdLock(cache.lock(name, 3), 1))!;

    await lease.release();
    const before = owners.filter((owner) => owner === lease.lock.owner).length;

    await sleep(3000);
    expect(owners.filter((owner) => owner === lease.lock.owner).length).toBe(before);
    expect(await cache.lock(name, 10).get()).toBe(true);
  });
});

describe('a lock lease on the memory store', () => {
  const memory = () => new MemoryStore(new SystemClock());

  it('counts its end from the start of the attempt that took the lock, not from after it', async () => {
    const store = memory();
    let refused = 0;
    let entered = Number.NaN;
    const cache = cacheOf(
      wrapped(store, {
        async lock(name, owner, expires) {
          if (refused < 2) {
            refused++;

            return false;
          }

          entered = performance.now();
          await sleep(50);

          return store.lock(name, owner, expires);
        },
      }),
    );

    const since = await takeLock(cache.lock(lockName(), 0.6), 5);

    expect(since).toBeDefined();
    expect(since!).toBeLessThanOrEqual(entered);
  });

  // The tests below run on fake timers (and a fake `performance.now`): what they prove is the order of events inside the lease,
  // so a loaded machine, whose timers fire late, cannot tip them.
  describe('on fake timers', () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it('a store that keeps throwing loses the lease at its end, and a recovered store does not revive it', async () => {
      vi.useFakeTimers();
      const store = memory();
      let broken = false;
      let calls = 0;
      const cache = cacheOf(
        wrapped(store, {
          lock(name, owner, expires) {
            if (broken) {
              calls++;
              throw new Error('store down');
            }

            return store.lock(name, owner, expires);
          },
          lockOwner(name) {
            if (broken) {
              calls++;
              throw new Error('store down');
            }

            return store.lockOwner(name);
          },
        }),
      );
      const lease = (await holdLock(cache.lock(lockName(), 0.6), 1))!;

      broken = true;
      await vi.advanceTimersByTimeAsync(100);
      expect(lease.held()).toBe(true);
      await vi.advanceTimersByTimeAsync(350);
      expect(lease.held()).toBe(false);

      const atEnd = calls;

      broken = false;
      await vi.advanceTimersByTimeAsync(450);
      expect(lease.held()).toBe(false);
      expect(calls).toBe(atEnd);
      await lease.release();
    });

    it('release() waits for a renewal under way, so the lock stays free afterwards', async () => {
      vi.useFakeTimers();
      const store = memory();
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      let gated = false;
      const cache = cacheOf(
        wrapped(store, {
          async lock(name, owner, expires) {
            if (gated) {
              entered.resolve();
              await gate.promise;
            }

            return store.lock(name, owner, expires);
          },
        }),
      );
      const name = lockName();
      const lease = (await holdLock(cache.lock(name, 1), 1))!;

      gated = true;
      await vi.advanceTimersByTimeAsync(340);
      await entered.promise;
      const released = lease.release();

      gate.resolve();
      await released;

      const contender = cache.lock(name, 10);

      gated = false;
      expect(await contender.get()).toBe(true);
      expect(await contender.owned()).toBe(true);
    });

    it("release() does not wait for a hanging renewal past the lease's end", async () => {
      vi.useFakeTimers();
      const store = memory();
      const entered = Promise.withResolvers<void>();
      let hang = false;
      const cache = cacheOf(
        wrapped(store, {
          lock(name, owner, expires) {
            if (hang) {
              entered.resolve();

              return new Promise<boolean>(() => {});
            }

            return store.lock(name, owner, expires);
          },
        }),
      );
      const lease = (await holdLock(cache.lock(lockName(), 0.6), 1))!;

      hang = true;
      await vi.advanceTimersByTimeAsync(210);
      await entered.promise;
      const released = lease.release();

      // The lease could have stood until 400 ms: the clock gets there, and release() answers with the store's answer.
      await vi.advanceTimersByTimeAsync(300);

      expect(await released).toBe(true);
    });

    it('a store that throws once is tried again, and the lease holds on', async () => {
      vi.useFakeTimers();
      const store = memory();
      let failures = 1;
      const cache = cacheOf(
        wrapped(store, {
          lockOwner(name) {
            if (failures-- > 0) throw new Error('store blip');

            return store.lockOwner(name);
          },
        }),
      );
      const name = lockName();
      const lease = (await holdLock(cache.lock(name, 3), 1))!;
      const contender = cache.lock(name, 10);

      // The renewal at 1 s throws, the next one 0.5 s later lands; the lease outlives its first span of 2 s.
      await vi.advanceTimersByTimeAsync(2600);
      expect(lease.held()).toBe(true);
      expect(await contender.get()).toBe(false);
      expect(await lease.release()).toBe(true);
    });

    it('a renewal that answers after the deadline does not count', async () => {
      vi.useFakeTimers();
      const store = memory();
      let slow = false;
      const cache = cacheOf(
        wrapped(store, {
          async lock(name, owner, expires) {
            if (!slow) return store.lock(name, owner, expires);
            // The clock jumps 1.2 s while the renewal is out: it answers `true`, but after the end of the first span (2 s).
            vi.advanceTimersByTime(1200);

            return store.lock(name, owner, expires);
          },
        }),
      );
      const lease = (await holdLock(cache.lock(lockName(), 3), 1))!;

      slow = true;
      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(0);

      // A confirmation at 1 s would have moved the end to 3 s; as it came late, the lease is lost.
      expect(lease.held()).toBe(false);
      await lease.release();
    });

    it('is lost when another owner takes the lock between the ownership check and the renewal', async () => {
      vi.useFakeTimers();
      const store = memory();
      let calls = 0;
      let refuse = false;
      const cache = cacheOf(
        wrapped(store, {
          async lock(name, owner, expires) {
            calls++;

            // `owned()` said yes a moment ago; now the lock is another owner's.
            return refuse ? false : store.lock(name, owner, expires);
          },
        }),
      );
      const lease = (await holdLock(cache.lock(lockName(), 3), 1))!;

      refuse = true;
      await vi.advanceTimersByTimeAsync(1100);
      expect(lease.held()).toBe(false);

      const atLoss = calls;

      await vi.advanceTimersByTimeAsync(2000);
      expect(calls).toBe(atLoss);
      await lease.release();
    });
  });

  it('is lost when the event loop was blocked past its span, although no timer ran', async () => {
    const cache = cacheOf(memory());
    const lease = (await holdLock(cache.lock(lockName(), 0.6), 1))!;

    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);

    expect(lease.held()).toBe(false);
    await lease.release();
  });

  it('release() twice gives the first answer, from the same call', async () => {
    const cache = cacheOf(memory());
    const lease = (await holdLock(cache.lock(lockName(), 1), 1))!;
    const first = lease.release();

    expect(lease.release()).toBe(first);
    expect(await first).toBe(true);
    expect(await lease.release()).toBe(true);
  });

  it('never arms a timer longer than a timer can take, however long the lock lasts', async () => {
    const store = memory();
    const delays: number[] = [];
    let locks = 0;
    const cache = cacheOf(
      wrapped(store, {
        lock(name, owner, expires) {
          locks++;

          return store.lock(name, owner, expires);
        },
      }),
    );
    const setSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((...args: Parameters<typeof setTimeout>) => {
      delays.push(Number(args[1]));

      return realSet(...args);
    }) as typeof setTimeout);

    try {
      const lease = (await holdLock(cache.lock(lockName(), 2 ** 31), 1))!;

      await sleep(100);
      expect(delays.length).toBeGreaterThan(0);
      expect(Math.max(...delays)).toBeLessThanOrEqual(2 ** 31 - 1);
      expect(locks).toBe(1); // taken once, never renewed in a tight loop
      await lease.release();
    } finally {
      setSpy.mockRestore();
    }
  });

  // The store answers the renewal only after `release()` stopped waiting for it (a lock of 1 s: after 0.67 s). Whatever the renewal
  // does then, the lock must stay free.
  describe.each(['owned', 'taken', 'threw'] as const)('a renewal that lands after release() gave up (%s)', (late) => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('leaves the lock free', async () => {
      vi.useFakeTimers();
      const store = memory();
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      let armed = false;
      const cache = cacheOf(
        wrapped(
          store,
          late === 'owned'
            ? {
                async lockOwner(name) {
                  // The answer is the store's from before the release; it only arrives after it.
                  const answer = await store.lockOwner(name);

                  if (armed) {
                    entered.resolve();
                    await gate.promise;
                  }

                  return answer;
                },
              }
            : {
                async lock(name, owner, expires) {
                  if (!armed) return store.lock(name, owner, expires);
                  entered.resolve();
                  await gate.promise;
                  const taken = await store.lock(name, owner, expires);

                  // The store took the lock, the answer is lost.
                  if (late === 'threw') throw new Error('timeout, answer lost');

                  return taken;
                },
              },
        ),
      );
      const name = lockName();
      const lease = (await holdLock(cache.lock(name, 1), 1))!;

      armed = true;
      await vi.advanceTimersByTimeAsync(340);
      await entered.promise;
      const released = lease.release();

      await vi.advanceTimersByTimeAsync(400); // past the end of the span: release() gives up on the renewal
      await released;
      armed = false;
      expect(await store.lockOwner(name)).toBeUndefined();
      gate.resolve();
      await vi.advanceTimersByTimeAsync(10);

      expect(await store.lockOwner(name)).toBeUndefined();
    });
  });

  it('confirm() is false when the store throws, and the lease is lost for good', async () => {
    const store = memory();
    let down = false;
    const cache = cacheOf(
      wrapped(store, {
        lockOwner(name) {
          if (down) throw new Error('store down');

          return store.lockOwner(name);
        },
      }),
    );
    const lease = (await holdLock(cache.lock(lockName(), 3), 1))!;

    down = true;
    expect(await lease.confirm()).toBe(false);
    down = false;
    expect(lease.held()).toBe(false);
    expect(await lease.confirm()).toBe(false);
    await lease.release();
  });

  it('leaves no timer behind', async () => {
    const cache = cacheOf(memory());
    const made: unknown[] = [];
    const cleared: unknown[] = [];
    const setSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((...args: Parameters<typeof setTimeout>) => {
      const timer = realSet(...args);

      made.push(timer);

      return timer;
    }) as typeof setTimeout);
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((timer: Parameters<typeof clearTimeout>[0]) => {
      cleared.push(timer);
      realClear(timer);
    }) as typeof clearTimeout);

    try {
      const lease = (await holdLock(cache.lock(lockName(), 1), 1))!;

      expect(made.length).toBeGreaterThan(0);
      await lease.release();
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }

    for (const timer of made) expect(cleared).toContain(timer);
  });
});
