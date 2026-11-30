import { createApplication, Logger } from '@marmeon/core';
import { DatabaseServiceProvider } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import { RedisServiceProvider, type RedisConnection } from '@marmeon/redis';
import { CliServiceProvider } from 'marmeon';
import { TestClock } from '@marmeon/core/testing';
import { describe, expect, it, vi } from 'vitest';
import * as v from 'valibot';
import { Queue, QueueError, QueueServiceProvider, QueueSetupError } from '../index.ts';
import { queueUnderTest, redisConnections, REDIS_URL, silent, targetEnv } from '../__fixtures__/targets.ts';
import { RedisQueueDriver } from './redis.ts';
import { tempDir } from '../../../../scripts/test/temp-dir.js';

// A connection that records what is asked of it: a refused name never reaches Redis.
function untouched(): { connection: RedisConnection; calls: unknown[] } {
  const calls: unknown[] = [];
  const connection = new Proxy({} as RedisConnection, {
    get: (_, property) => {
      calls.push(property);
      throw new Error(`Redis was used (${String(property)})`);
    },
  });
  return { connection, calls };
}

describe('the names of redis queues', () => {
  it.each([':delayed', ':reserved'])('refuses a name ending in %s, whose keys belong to another queue', async (ending) => {
    const { connection, calls } = untouched();
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    const queue = `a${ending}`;
    const job = { id: 'x', queue, payload: 'p', attempts: 1, reservedAt: 0 };
    const message = new RegExp(`queue "${queue}".*ends in "${ending}".*queue "a"`);
    await expect(driver.push(queue, 'p', 0)).rejects.toThrow(message);
    await expect(driver.pushMany([{ queue: 'a', payload: 'p', delaySeconds: 0 }, { queue, payload: 'p', delaySeconds: 0 }])).rejects.toThrow(message);
    await expect(driver.reserve(['default', queue])).rejects.toThrow(message);
    await expect(driver.size(queue)).rejects.toThrow(message);
    await expect(driver.counts(queue)).rejects.toThrow(message);
    await expect(driver.ack(job)).rejects.toThrow(message);
    await expect(driver.ack({ ...job, queue: 'a' }, [{ queue, payload: 'p', delaySeconds: 0 }])).rejects.toThrow(message);
    await expect(driver.release(job, 0)).rejects.toThrow(message);
    await expect(driver.fail(job)).rejects.toThrow(message);
    await expect(driver.extend(job)).rejects.toThrow(message);
    await expect(driver.wait!(['default', queue], { seconds: 30 })).rejects.toThrow(message);
    expect(calls).toEqual([]);
  });

  it('accepts a name that only contains the words', async () => {
    const { connection } = untouched();
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    // Past the name check, the stub connection is what fails.
    await expect(driver.push('delayed', 'p', 0)).rejects.toThrow('Redis was used');
    await expect(driver.push('a:delayed:x', 'p', 0)).rejects.toThrow('Redis was used');
  });

  it('lists and round-robins only the queues it accepts', async () => {
    const touched: string[] = [];
    const connection = {
      key: (name: string) => name,
      command: async (command: string[]) => {
        touched.push(...command);
        return command[0] === 'SMEMBERS' ? ['a:delayed', 'b', 'c:reserved'] : null;
      },
      run: async (_script: unknown, keys: string[]) => {
        touched.push(...keys);
        return null;
      },
    } as unknown as RedisConnection;
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    expect(await driver.queues()).toEqual(['b']);
    expect(await driver.reserveAny()).toBeUndefined();
    expect(touched.filter((part) => part.includes('a:delayed') || part.includes('c:reserved'))).toEqual([]);
    expect(touched.some((part) => part.includes('queues:b'))).toBe(true);
  });

  it('stops the app at its start when the default queue of the redis connection has a refused name', async () => {
    const start = createApplication(
      { root: tempDir('marmeon-queue-redis-'), discover: false, providers: [CliServiceProvider, DatabaseServiceProvider, RedisServiceProvider, EncryptionServiceProvider, QueueServiceProvider] },
      {
        env: { DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', APP_KEY: 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=', NODE_ENV: 'test', QUEUE_DRIVER: 'redis', REDIS_URL: 'redis://127.0.0.1:1', REDIS_PREFIX: 'refused:', QUEUE_REDIS_QUEUE: 'jobs:delayed' },
        override: (container) => container.instance(Logger, silent),
      },
    );
    await expect(start).rejects.toBeInstanceOf(QueueSetupError);
    await expect(start).rejects.toThrow(/"jobs:delayed".*Set QUEUE_REDIS_QUEUE to another name/);
  });

  // Needs Redis (`pnpm test:redis`).
  it.skipIf(!REDIS_URL)('keeps the jobs of `a` apart from a queue named `a:delayed`', async () => {
    const { driver, target, close } = await queueUnderTest('redis');
    try {
      await driver.push('a', 'later', 60);
      await expect(driver.push('a:delayed', 'x', 0)).rejects.toThrow('ends in ":delayed"');
      expect(await driver.size('a')).toBe(1);
      expect(await driver.queues()).toEqual(['a']);
      // A name from before the rule is in the registry: neither listed nor taken.
      const redis = redisConnections(REDIS_URL!, target.kind === 'redis' ? target.prefix : '');
      await redis.get().command(['SADD', redis.get().key('queues'), 'x:delayed']);
      await redis.close();
      expect(await driver.queues()).toEqual(['a']);
      expect(await driver.reserveAny!()).toBeUndefined();
    } finally {
      await close();
    }
  });
});

describe('the identity of a claimed redis member', () => {
  // Needs Redis (`pnpm test:redis`).
  it.skipIf(!REDIS_URL)('does not renew a member with another payload of the same id', async () => {
    const { driver, clock, close } = await queueUnderTest('redis', { retryAfterSeconds: 60 });
    try {
      clock.freeze();
      await driver.push('default', 'a', 0);
      const job = (await driver.reserve(['default']))!;
      expect(await driver.extend!({ ...job, payload: 'changed' })).toBe(false);
      // No member was added, and the real one's expiry did not move.
      expect(await driver.size('default')).toBe(1);
      clock.travel({ seconds: 60 });
      expect((await driver.reserve(['default']))?.attempts).toBe(2);
    } finally {
      await close();
    }
  });
});

/** A connection that answers what `wait` asks of it, for the cases a real server cannot make happen on cue. */
function waitingStub(options: { unblock?: (release: (reply: unknown) => void) => unknown; pop?: (args: string[]) => Promise<unknown>; ping?: () => unknown; nextDue?: () => Promise<unknown>; registry?: string[]; clientId?: () => Promise<number> } = {}) {
  const calls = { duplicates: 0, closed: 0, runs: 0, unblocks: 0, pops: [] as string[][], wakes: [] as { keys: readonly string[]; args: readonly (string | number)[] }[] };
  let release!: (reply: unknown) => void;
  const popped = new Promise<unknown>((resolve) => (release = resolve));
  const blocking = {
    command: async (args: string[]) => {
      if (args[0] === 'CLIENT') return options.clientId ? options.clientId() : 7;
      if (args[0] === 'PING') return options.ping ? options.ping() : 'PONG';
      calls.pops.push(args);
      return options.pop ? options.pop(args) : popped;
    },
    destroy: async () => void calls.closed++,
  };
  const connection = {
    key: (name: string) => name,
    command: async (args: string[]) => (args[0] === 'SMEMBERS' ? (options.registry ?? []) : args[1] === 'UNBLOCK' ? (calls.unblocks++, options.unblock ? options.unblock(release) : (release(null), 1)) : null),
    run: async (script: { name: string }, keys: string[], args: (string | number)[]) => {
      calls.runs++;
      if (script.name === 'queue.wake') calls.wakes.push({ keys, args });
      if (script.name === 'queue.next-due' && options.nextDue) return options.nextDue();
      return null;
    },
    duplicate: () => (calls.duplicates++, blocking),
  } as unknown as RedisConnection;
  return { connection, calls, release };
}

describe('waiting on a redis queue without a server', () => {
  it('puts a marker back that the blocked pop took while the wait was aborted', async () => {
    // The unblock arrives after the pop took the marker: nobody waits for it any more.
    const { connection, calls } = waitingStub({ unblock: (release) => (release(['queues-wake:a', 'w', 123]), 1) });
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    const abort = new AbortController();
    const waited = driver.wait!(['a'], { seconds: 30, signal: abort.signal });
    await vi.waitFor(() => expect(calls.duplicates).toBe(1));
    abort.abort();
    await waited;
    await vi.waitFor(() => expect(calls.wakes).toEqual([{ keys: ['queues-wake:a'], args: [123] }]));
  });

  it('puts a marker back when the abort comes while it asks what is due after the pop took one', async () => {
    let asked = 0;
    let answer!: (reply: unknown) => void;
    const { connection, calls } = waitingStub({
      pop: () => Promise.resolve(['queues-wake:a', 'w', 5]),
      nextDue: () => (asked++ === 0 ? Promise.resolve(null) : new Promise((resolve) => (answer = resolve))),
    });
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    const abort = new AbortController();
    const waited = driver.wait!(['a'], { seconds: 30, signal: abort.signal });
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    abort.abort();
    await waited;
    answer(null);
    await vi.waitFor(() => expect(calls.wakes).toEqual([{ keys: ['queues-wake:a'], args: [5] }]));
  });

  it('treats a due time that is not finite as nothing due', async () => {
    const { connection, calls } = waitingStub({ nextDue: () => Promise.resolve('inf'), pop: () => new Promise(() => {}) });
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    const abort = new AbortController();
    let done = false;
    void driver.wait!(['a'], { seconds: 30, signal: abort.signal }).then(() => (done = true));
    await vi.waitFor(() => expect(calls.pops).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(done).toBe(false);
    abort.abort();
  });

  it('reads an earliest score of -inf as due now', async () => {
    const { connection, calls } = waitingStub({ nextDue: () => Promise.resolve('-inf') });
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    await driver.wait!(['a'], { seconds: 30 });
    expect(calls.pops).toHaveLength(0);
  });

  it('puts a marker back when it fails asking what is due after the pop took one', async () => {
    let asked = 0;
    const { connection, calls } = waitingStub({
      pop: () => Promise.resolve(['queues-wake:a', 'w', 5]),
      nextDue: () => (asked++ === 0 ? Promise.resolve(null) : Promise.reject(new Error('LOADING'))),
    });
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    await expect(driver.wait!(['a'], { seconds: 30 })).rejects.toThrow('LOADING');
    expect(calls.wakes).toEqual([{ keys: ['queues-wake:a'], args: [5] }]);
  });

  it('puts nothing back when it returns because a job is claimable: the caller claims, and the claim goes on with the chain', async () => {
    let asked = 0;
    const { connection, calls } = waitingStub({
      pop: () => Promise.resolve(['queues-wake:a', 'w', 5]),
      nextDue: () => Promise.resolve(asked++ === 0 ? null : '0'),
    });
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    await driver.wait!(['a'], { seconds: 30 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls.wakes).toEqual([]);
  });

  /** Starts a wait and tells, without a long wait of the test itself, whether it ended. */
  const startWait = (driver: RedisQueueDriver, queues: string[] | undefined, options: { seconds: number; signal?: AbortSignal }) => {
    const state = { done: false };
    void driver.wait!(queues, options).then(() => (state.done = true));
    return state;
  };

  it('puts a marker back that told of a job due later when the wait ends before it is due', async () => {
    // Another waiter on the same queue would otherwise not hear of the job before its own time ran out.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const later = Date.now() + 60_000;
      let pops = 0;
      const { connection, calls } = waitingStub({
        pop: (args) => (pops++ === 0 ? Promise.resolve(['queues-wake:a', 'w', later]) : new Promise((resolve) => setTimeout(() => resolve(null), Number(args.at(-1)) * 1000))),
        nextDue: () => Promise.resolve(String(later)),
      });
      const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
      const waited = startWait(driver, ['a'], { seconds: 0.2 });
      await vi.advanceTimersByTimeAsync(500);
      expect(waited.done).toBe(true);
      expect(calls.wakes).toEqual([{ keys: ['queues-wake:a'], args: [later] }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends at its time although the connection never comes', async () => {
    const driver = new RedisQueueDriver(() => new Promise<RedisConnection>(() => {}), { retryAfterSeconds: 90 });
    const waited = startWait(driver, ['a'], { seconds: 0.1 });
    await vi.waitFor(() => expect(waited.done).toBe(true), { timeout: 3000 });
  });

  it('ends at its time although the question what is due never answers, and then sends nothing more', async () => {
    let answer!: (reply: unknown) => void;
    const { connection, calls } = waitingStub({ nextDue: () => new Promise((resolve) => (answer = resolve)) });
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    const waited = startWait(driver, ['a'], { seconds: 0.1 });
    await vi.waitFor(() => expect(waited.done).toBe(true), { timeout: 3000 });
    answer(null);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls.duplicates).toBe(0);
    expect(calls.pops).toHaveLength(0);
  });

  it('ends at its time although a blocking connection never tells its id, and drops that connection', async () => {
    let asked = 0;
    const { connection, calls } = waitingStub({ clientId: () => (asked++ === 0 ? new Promise<number>(() => {}) : Promise.resolve(7)) });
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    const first = startWait(driver, ['a'], { seconds: 0.1 });
    await vi.waitFor(() => expect(first.done).toBe(true), { timeout: 3000 });
    await vi.waitFor(() => expect(calls.closed).toBe(1));
    // Not pooled: the next wait opens another one.
    const second = startWait(driver, ['a'], { seconds: 0.1 });
    await vi.waitFor(() => expect(second.done).toBe(true), { timeout: 3000 });
    expect(calls.duplicates).toBe(2);
  });

  it('blocks only for the time that is left after it asked what is due', async () => {
    const { connection, calls } = waitingStub({ nextDue: () => new Promise((resolve) => setTimeout(() => resolve(null), 150)) });
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    const waited = startWait(driver, ['a'], { seconds: 0.5 });
    await vi.waitFor(() => expect(waited.done).toBe(true), { timeout: 3000 });
    expect(calls.pops).toHaveLength(1);
    // 0.5 seconds minus the 0.15 the question took; the whole 0.5 would be the time worked out before it.
    expect(Number(calls.pops[0]!.at(-1))).toBeLessThanOrEqual(0.4);
  });

  it('blocks only for the time that is left after a slow connection told its id', async () => {
    const { connection, calls } = waitingStub({ clientId: () => new Promise((resolve) => setTimeout(() => resolve(7), 150)) });
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    const waited = startWait(driver, ['a'], { seconds: 0.5 });
    await vi.waitFor(() => expect(waited.done).toBe(true), { timeout: 3000 });
    expect(calls.pops).toHaveLength(1);
    expect(Number(calls.pops[0]!.at(-1))).toBeLessThanOrEqual(0.4);
  });

  // The pop ends this long after its timeout; the grace of the driver is 5000 ms.
  const popEndingAfterTimeout = (extra: number) => (args: string[]) => new Promise((resolve) => setTimeout(() => resolve(null), Number(args.at(-1)) * 1000 + extra));
  const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

  it('does not unblock a pop at the end of its time: it ends on the server, and the connection goes back to the pool', async () => {
    // No `CLIENT UNBLOCK` permission: an unblock at every end of time would destroy the connection each round.
    fakeTimers();
    try {
      const { connection, calls } = waitingStub({
        pop: popEndingAfterTimeout(50),
        unblock: () => {
          throw new Error('NOPERM');
        },
      });
      const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
      const first = startWait(driver, ['a'], { seconds: 0.1 });
      await vi.advanceTimersByTimeAsync(500);
      expect(first.done).toBe(true);
      const second = startWait(driver, ['a'], { seconds: 0.1 });
      await vi.advanceTimersByTimeAsync(500);
      expect(second.done).toBe(true);
      expect(calls.unblocks).toBe(0);
      expect(calls.closed).toBe(0);
      expect(calls.duplicates).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a connection whose pop ends a little before the grace after its time is over', async () => {
    fakeTimers();
    try {
      const { connection, calls } = waitingStub({ pop: popEndingAfterTimeout(4900) });
      const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
      startWait(driver, ['a'], { seconds: 0.1 });
      await vi.advanceTimersByTimeAsync(6000);
      const second = startWait(driver, ['a'], { seconds: 0.1 });
      await vi.advanceTimersByTimeAsync(10);
      expect(second.done).toBe(false);
      expect(calls.closed).toBe(0);
      // The second wait took the pooled connection.
      expect(calls.duplicates).toBe(1);
      await vi.advanceTimersByTimeAsync(10_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops a connection whose pop is still blocked past the grace after its time, without unblocking it', async () => {
    fakeTimers();
    try {
      const { connection, calls } = waitingStub({ pop: popEndingAfterTimeout(5100) });
      const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
      const waited = startWait(driver, ['a'], { seconds: 0.1 });
      await vi.advanceTimersByTimeAsync(5150);
      expect(waited.done).toBe(true);
      // The pop is not over yet (it ends 100 ms after the grace): the backstop dropped the connection.
      expect(calls.closed).toBe(1);
      expect(calls.unblocks).toBe(0);
      await vi.advanceTimersByTimeAsync(1000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not pool a connection whose id question fails after the stop', async () => {
    let fail!: (error: Error) => void;
    let asked = 0;
    const { connection, calls } = waitingStub({ clientId: () => (asked++ === 0 ? new Promise<number>((_, reject) => (fail = reject)) : Promise.resolve(7)) });
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    const abort = new AbortController();
    const first = startWait(driver, ['a'], { seconds: 30, signal: abort.signal });
    await vi.waitFor(() => expect(asked).toBe(1));
    abort.abort();
    await vi.waitFor(() => expect(first.done).toBe(true));
    fail(new Error('The client is closed'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = startWait(driver, ['a'], { seconds: 0.1 });
    await vi.waitFor(() => expect(second.done).toBe(true), { timeout: 3000 });
    expect(calls.duplicates).toBe(2);
  });

  it('puts back, per marker key, the earliest score it took', async () => {
    const base = Date.now() + 60_000;
    const scores = [['queues-wake:a', base + 5], ['queues-wake:a', base + 10], ['queues-wake:b', base + 7]] as const;
    let pops = 0;
    let releaseLast!: (reply: unknown) => void;
    const { connection, calls } = waitingStub({
      pop: () => (pops < 3 ? Promise.resolve([scores[pops]![0], 'w', scores[pops++]![1]]) : (pops++, new Promise((resolve) => (releaseLast = resolve)))),
      unblock: () => (releaseLast(null), 1),
    });
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    const abort = new AbortController();
    const waited = startWait(driver, ['a', 'b'], { seconds: 30, signal: abort.signal });
    await vi.waitFor(() => expect(pops).toBe(4));
    abort.abort();
    await vi.waitFor(() => expect(waited.done).toBe(true));
    await vi.waitFor(() => expect(calls.wakes).toHaveLength(2));
    expect(calls.wakes).toEqual(expect.arrayContaining([{ keys: ['queues-wake:a'], args: [base + 5] }, { keys: ['queues-wake:b'], args: [base + 7] }]));
  });

  it('does not put back a marker that is past once it looked at what is due: it would have been claimable', async () => {
    let pops = 0;
    let releaseSecond!: (reply: unknown) => void;
    const { connection, calls } = waitingStub({
      pop: () => (pops++ === 0 ? Promise.resolve(['queues-wake:a', 'w', Date.now() - 1000]) : new Promise((resolve) => (releaseSecond = resolve))),
      unblock: () => (releaseSecond(null), 1),
    });
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    const abort = new AbortController();
    const waited = startWait(driver, ['a'], { seconds: 30, signal: abort.signal });
    await vi.waitFor(() => expect(pops).toBe(2));
    abort.abort();
    await vi.waitFor(() => expect(waited.done).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(calls.wakes).toEqual([]);
  });

  it('puts back a marker of a job due later, also when it returns because a job of another queue is claimable', async () => {
    const later = Date.now() + 60_000;
    let asked = 0;
    const { connection, calls } = waitingStub({
      pop: () => Promise.resolve(['queues-wake:b', 'w', later]),
      nextDue: () => Promise.resolve(asked++ === 0 ? null : '0'),
    });
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    await driver.wait!(['a', 'b'], { seconds: 30 });
    await vi.waitFor(() => expect(calls.wakes).toEqual([{ keys: ['queues-wake:b'], args: [later] }]));
  });

  it('asks Redis and the timer for no more than they take', async () => {
    const blocked = waitingStub({ pop: () => new Promise(() => {}) });
    const abort = new AbortController();
    void new RedisQueueDriver(blocked.connection, { retryAfterSeconds: 90 }).wait!(['a'], { seconds: 1e12, signal: abort.signal });
    await vi.waitFor(() => expect(blocked.calls.pops).toHaveLength(1));
    const timeout = Number(blocked.calls.pops[0]!.at(-1));
    expect(timeout).toBeGreaterThan(0);
    expect(timeout).toBeLessThanOrEqual(2147483.647);
    // Nothing to watch: the wait sleeps, and a timer that is too large would fire at once.
    let done = false;
    void new RedisQueueDriver(waitingStub().connection, { retryAfterSeconds: 90 }).wait!(undefined, { seconds: 1e12, signal: abort.signal }).then(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(done).toBe(false);
    abort.abort();
  });

  it('keeps the guard of a pop within the timer bound and leaves the connection open during a long wait', async () => {
    const maxTimer = 2 ** 31 - 1;
    const spy = vi.spyOn(globalThis, 'setTimeout');
    const { connection, calls } = waitingStub({ pop: () => new Promise(() => {}) });
    const abort = new AbortController();
    try {
      const waited = new RedisQueueDriver(connection, { retryAfterSeconds: 90 }).wait!(['a'], { seconds: 30 * 24 * 3600, signal: abort.signal });
      await vi.waitFor(() => expect(calls.pops).toHaveLength(1));
      const delays = spy.mock.calls.map(([, delay]) => Number(delay ?? 0));
      const seen = delays.filter((delay) => delay > maxTimer);
      expect(seen).toEqual([]);
      // The server ends the pop a grace before the guard fires.
      expect(Number(calls.pops[0]!.at(-1)) * 1000 + 5000).toBeLessThanOrEqual(maxTimer);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(calls.closed).toBe(0);
      abort.abort();
      await waited;
    } finally {
      abort.abort();
      spy.mockRestore();
    }
  });

  it('ends every pop with the wait when the wait is longer than a timer runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      let pending = 0;
      const { connection, calls } = waitingStub({
        pop: (args) => (pending++, new Promise((resolve) => setTimeout(() => (pending--, resolve(null)), Number(args.at(-1)) * 1000))),
      });
      const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
      const waited = { done: false };
      void driver.wait!(['a'], { seconds: 30 * 24 * 3600 }).then(() => (waited.done = true));
      await vi.advanceTimersByTimeAsync(2 ** 31);
      expect(waited.done).toBe(true);
      // One pop up to the timer bound less the grace, one for the rest of the wait.
      expect(calls.pops).toHaveLength(2);
      // Together the pops stay within the time to the halt; none is left blocked on the server to take a later marker.
      const asked = calls.pops.reduce((sum, args) => sum + Number(args.at(-1)) * 1000, 0);
      expect(asked).toBeLessThanOrEqual(2 ** 31 - 1 + 1000);
      expect(pending).toBe(0);
      const next = { done: false };
      void driver.wait!(['a'], { seconds: 1 }).then(() => (next.done = true));
      await vi.advanceTimersByTimeAsync(2000);
      expect(next.done).toBe(true);
      expect(calls.duplicates).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])('refuses a delay of %s before anything is written', async (delaySeconds) => {
    const { connection, calls } = waitingStub();
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    const job = { id: 'x', queue: 'a', payload: 'p', attempts: 1, reservedAt: 0 };
    const push = { queue: 'a', payload: 'p', delaySeconds };
    await expect(driver.push('a', 'p', delaySeconds)).rejects.toThrow(QueueError);
    await expect(driver.pushMany([{ queue: 'a', payload: 'p', delaySeconds: 0 }, push])).rejects.toThrow(QueueError);
    await expect(driver.ack(job, [push])).rejects.toThrow(QueueError);
    await expect(driver.release(job, delaySeconds)).rejects.toThrow(QueueError);
    expect(calls.runs).toBe(0);
  });

  it('ends at once on abort while it still connects', async () => {
    const driver = new RedisQueueDriver(() => new Promise<RedisConnection>(() => {}), { retryAfterSeconds: 90 });
    const abort = new AbortController();
    const waited = driver.wait!(['a'], { seconds: 30, signal: abort.signal });
    abort.abort();
    await waited;
  });

  it('ends on abort even when the unblock fails, and closes the connection instead of pooling it', async () => {
    const { connection, calls, release } = waitingStub({
      unblock: () => {
        throw new Error('NOPERM this user has no permissions to run the client|unblock command');
      },
    });
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    const abort = new AbortController();
    const waited = driver.wait!(['a'], { seconds: 30, signal: abort.signal });
    await vi.waitFor(() => expect(calls.duplicates).toBe(1));
    abort.abort();
    await waited;
    // The pop stays blocked until the test releases it.
    await vi.waitFor(() => expect(calls.closed).toBe(1));
    release(null);
  });

  it('rejects with the server\'s error and keeps its connection, instead of opening a new one per call', async () => {
    const { connection, calls } = waitingStub({ pop: () => Promise.reject(new Error('ERR unknown command')) });
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    await expect(driver.wait!(['a'], { seconds: 30 })).rejects.toThrow('ERR unknown command');
    await expect(driver.wait!(['a'], { seconds: 30 })).rejects.toThrow('ERR unknown command');
    expect(calls.duplicates).toBe(1);
    expect(calls.closed).toBe(0);
  });

  it('closes a connection that is gone, and takes a new one for the next wait', async () => {
    const { connection, calls } = waitingStub({
      pop: () => Promise.reject(new Error('The client is closed')),
      ping: () => {
        throw new Error('The client is closed');
      },
    });
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    await expect(driver.wait!(['a'], { seconds: 30 })).rejects.toThrow('The client is closed');
    await expect(driver.wait!(['a'], { seconds: 30 })).rejects.toThrow('The client is closed');
    expect(calls.closed).toBe(2);
    expect(calls.duplicates).toBe(2);
  });

  it('opens no connection after an abort that came while it asked what is due', async () => {
    let answer!: (reply: unknown) => void;
    const { connection, calls } = waitingStub({ nextDue: () => new Promise((resolve) => (answer = resolve)) });
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    const abort = new AbortController();
    const waited = driver.wait!(['a'], { seconds: 30, signal: abort.signal });
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    abort.abort();
    await waited;
    answer(null);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls.duplicates).toBe(0);
  });

  it('keeps a connection in the pool when the unblock fails after its pop settled', async () => {
    let releaseFirst!: (reply: unknown) => void;
    const first = new Promise<unknown>((resolve) => (releaseFirst = resolve));
    let pops = 0;
    const { connection, calls } = waitingStub({
      pop: () => (pops++ === 0 ? first : new Promise(() => {})),
      unblock: async () => {
        releaseFirst(null);
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw new Error('NOPERM');
      },
    });
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    const abort = new AbortController();
    const waited = driver.wait!(['a'], { seconds: 30, signal: abort.signal });
    await vi.waitFor(() => expect(pops).toBe(1));
    abort.abort();
    await waited;
    await new Promise((resolve) => setTimeout(resolve, 100));
    // The next wait takes the pooled connection: no second duplicate, nothing closed.
    void driver.wait!(['a'], { seconds: 30, signal: new AbortController().signal });
    await vi.waitFor(() => expect(pops).toBe(2));
    expect(calls.duplicates).toBe(1);
    expect(calls.closed).toBe(0);
  });

  it('returns at once for no time at all or an aborted signal, without touching Redis', async () => {
    const { connection } = untouched();
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    await driver.wait!(['a'], { seconds: 0 });
    await driver.wait!(['a'], { seconds: -1 });
    await driver.wait!(['a'], { seconds: 30, signal: AbortSignal.abort() });
  });
});

/** The driver's blocking connections, with their client ids recorded — to look at them on the server. */
function recordingIds(connection: RedisConnection, ids: number[]): RedisConnection {
  const wrap = (target: RedisConnection): RedisConnection =>
    new Proxy(target, {
      get: (_, property) => {
        const value = Reflect.get(target, property, target) as unknown;
        if (property === 'duplicate') return () => wrap(target.duplicate());
        if (property === 'command') {
          return async (args: readonly string[]) => {
            const reply = await target.command(args);
            if (args[0] === 'CLIENT' && args[1] === 'ID') ids.push(Number(reply));
            return reply;
          };
        }
        return typeof value === 'function' ? (value as (...parts: unknown[]) => unknown).bind(target) : value;
      },
    });
  return wrap(connection);
}

describe('waiting on a redis queue', () => {
  // Needs Redis (`pnpm test:redis`). A wait of 30 seconds that does not wake ends far past the test timeout of the tests below.
  const settled = (promise: Promise<void>) => {
    let done = false;
    void promise.then(() => (done = true));
    return () => done;
  };
  const pause = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
  const until = (done: () => boolean) => vi.waitFor(() => expect(done()).toBe(true), { timeout: 8000, interval: 5 });
  const markerOf = async (target: { prefix: string }, queue: string) => {
    const redis = redisConnections(REDIS_URL!, target.prefix);
    try {
      const rows = await redis.get().command<[string, number | string][]>(['ZRANGE', redis.get().key(`queues-wake:${queue}`), 0, -1, 'WITHSCORES']);
      return rows.map(([member, score]) => ({ member, score: Number(score) }));
    } finally {
      await redis.close();
    }
  };

  it.skipIf(!REDIS_URL)('wakes a waiting caller when a job is pushed', async () => {
    const { driver, close } = await queueUnderTest('redis');
    try {
      const waited = settled(driver.wait!(['default'], { seconds: 30 }));
      await pause(100);
      expect(waited()).toBe(false);
      await driver.push('default', 'a', 0);
      await until(waited);
      expect((await driver.reserve(['default']))?.payload).toBe('a');
    } finally {
      await close();
    }
  }, 10_000);

  it.skipIf(!REDIS_URL)('wakes a caller that waits on every queue', async () => {
    const { driver, close } = await queueUnderTest('redis');
    try {
      await driver.push('first', 'x', 0);
      await driver.reserve(['first']);
      const waited = settled(driver.wait!(undefined, { seconds: 30 }));
      await pause(100);
      expect(waited()).toBe(false);
      await driver.push('first', 'b', 0);
      await until(waited);
    } finally {
      await close();
    }
  }, 10_000);

  it.skipIf(!REDIS_URL)('returns at once when a job already waits', async () => {
    const { driver, close } = await queueUnderTest('redis');
    try {
      await driver.push('default', 'a', 0);
      await driver.wait!(['default'], { seconds: 30 });
    } finally {
      await close();
    }
  }, 10_000);

  // A property of the wake: it does not depend on the clock of the pusher. It does not single out one way of breaking it.
  it.skipIf(!REDIS_URL)('wakes when a push comes from a process whose clock is ahead', async () => {
    const { driver, target, close } = await queueUnderTest('redis');
    const redis = redisConnections(REDIS_URL!, target.kind === 'redis' ? target.prefix : '');
    try {
      const ahead = new TestClock();
      ahead.travel({ seconds: 1 });
      const other = new RedisQueueDriver(redis.get(), { retryAfterSeconds: 90, clock: ahead });
      const waited = settled(driver.wait!(['default'], { seconds: 30 }));
      await pause(100);
      await other.push('default', 'a', 0);
      await until(waited);
      expect((await driver.reserve(['default']))?.payload).toBe('a');
    } finally {
      await redis.close();
      await close();
    }
  }, 10_000);

  it.skipIf(!REDIS_URL)('wakes at the time a delayed job comes due, not at the end of the wait', async () => {
    const { driver, close } = await queueUnderTest('redis');
    try {
      await driver.push('default', 'later', 1);
      await driver.wait!(['default'], { seconds: 30 });
      // Due now: a claim finds it (a wake that came too early would find nothing).
      expect((await driver.reserve(['default']))?.payload).toBe('later');
    } finally {
      await close();
    }
  }, 10_000);

  it.skipIf(!REDIS_URL)('wakes at the expiry of a claim whose worker died', async () => {
    const { driver, close } = await queueUnderTest('redis', { retryAfterSeconds: 1 });
    try {
      await driver.push('default', 'a', 0);
      await driver.reserve(['default']);
      await driver.wait!(['default'], { seconds: 30 });
      expect((await driver.reserve(['default']))?.attempts).toBe(2);
    } finally {
      await close();
    }
  }, 10_000);

  it.skipIf(!REDIS_URL)('wakes when a claim is released for an immediate retry', async () => {
    const { driver, close } = await queueUnderTest('redis');
    try {
      await driver.push('default', 'a', 0);
      const job = (await driver.reserve(['default']))!;
      const waited = settled(driver.wait!(['default'], { seconds: 30 }));
      await pause(100);
      expect(waited()).toBe(false);
      expect(await driver.release(job, 0)).toBe(true);
      await until(waited);
    } finally {
      await close();
    }
  }, 10_000);

  it.skipIf(!REDIS_URL)('wakes when an acknowledged job hands on its successor', async () => {
    const { driver, close } = await queueUnderTest('redis');
    try {
      await driver.push('default', 'a', 0);
      const job = (await driver.reserve(['default']))!;
      const waited = settled(driver.wait!(['other'], { seconds: 30 }));
      await pause(100);
      expect(waited()).toBe(false);
      expect(await driver.ack(job, [{ queue: 'other', payload: 'next', delaySeconds: 0 }])).toBe(true);
      await until(waited);
    } finally {
      await close();
    }
  }, 10_000);

  it.skipIf(!REDIS_URL)('wakes every waiting caller for a bulk push of two jobs (the claim sets the marker again)', async () => {
    const { driver, close } = await queueUnderTest('redis');
    try {
      const first = settled(driver.wait!(['default'], { seconds: 30 }));
      const second = settled(driver.wait!(['default'], { seconds: 30 }));
      await pause(100);
      await driver.pushMany!([
        { queue: 'default', payload: 'a', delaySeconds: 0 },
        { queue: 'default', payload: 'b', delaySeconds: 0 },
      ]);
      // One marker wakes one of them; its claim leaves a job behind and so sets the marker for the other.
      await until(() => first() || second());
      expect((await driver.reserve(['default']))?.payload).toBe('a');
      await until(() => first() && second());
    } finally {
      await close();
    }
  }, 10_000);

  // The second queue of the list: a mistake in the stride over the keys of the pop or of the due script shows only there.
  it.skipIf(!REDIS_URL)('wakes for a push on the second of two watched queues', async () => {
    const { driver, close } = await queueUnderTest('redis');
    try {
      const waited = settled(driver.wait!(['a', 'b'], { seconds: 30 }));
      await pause(100);
      expect(waited()).toBe(false);
      await driver.push('b', 'x', 0);
      await until(waited);
      expect((await driver.reserve(['b']))?.payload).toBe('x');
    } finally {
      await close();
    }
  }, 10_000);

  it.skipIf(!REDIS_URL)('wakes for a delayed job that comes due on the second of two watched queues', async () => {
    const { driver, close } = await queueUnderTest('redis');
    try {
      await driver.push('b', 'later', 1);
      await driver.wait!(['a', 'b'], { seconds: 30 });
      expect((await driver.reserve(['b']))?.payload).toBe('later');
    } finally {
      await close();
    }
  }, 10_000);

  it.skipIf(!REDIS_URL)('wakes for a claim that expires on the second of two watched queues', async () => {
    const { driver, close } = await queueUnderTest('redis', { retryAfterSeconds: 1 });
    try {
      await driver.push('b', 'x', 0);
      await driver.reserve(['b']);
      await driver.wait!(['a', 'b'], { seconds: 30 });
      expect((await driver.reserve(['b']))?.attempts).toBe(2);
    } finally {
      await close();
    }
  }, 10_000);

  it.skipIf(!REDIS_URL)('does not wake for a job on another queue', async () => {
    const { driver, close } = await queueUnderTest('redis');
    try {
      const waited = settled(driver.wait!(['x'], { seconds: 30 }));
      await pause(100);
      await driver.push('y', 'a', 0);
      await pause(300);
      expect(waited()).toBe(false);
      await driver.push('x', 'b', 0);
      await until(waited);
    } finally {
      await close();
    }
  }, 10_000);

  it.skipIf(!REDIS_URL)('renews a claim while a wait of the same driver blocks: the wait holds a connection of its own', async () => {
    const { target, close } = await queueUnderTest('redis');
    const redis = redisConnections(REDIS_URL!, target.kind === 'redis' ? target.prefix : '');
    const abort = new AbortController();
    const ids: number[] = [];
    try {
      const driver = new RedisQueueDriver(recordingIds(redis.get(), ids), { retryAfterSeconds: 90 });
      await driver.push('work', 'a', 0);
      const job = await driver.reserve(['work']);
      expect(job?.payload).toBe('a');
      const waited = settled(driver.wait!(['idle'], { seconds: 30, signal: abort.signal }));
      await vi.waitFor(() => expect(ids).toHaveLength(1), { timeout: 5000 });
      // Only once the pop blocks on the server does a renewal queued behind it on one socket hang. Asked on a connection of its own.
      const control = redisConnections(REDIS_URL!, '');
      try {
        await vi.waitFor(async () => expect(await control.get().command<string>(['CLIENT', 'LIST', 'ID', ids[0]!])).toMatch(/flags=\S*b/), { timeout: 5000 });
      } finally {
        await control.close();
      }
      const answer = await Promise.race([driver.extend!(job!), pause(3000).then(() => 'blocked' as const)]);
      expect(answer, 'the renewal answers while the wait blocks').toBe(true);
      expect(waited(), 'the wait still blocks').toBe(false);
      abort.abort();
      await until(waited);
    } finally {
      // Ends a wait still blocking after a failed assertion, so the connections can close: a pop that blocks the shared
      // connection is freed from another one.
      abort.abort();
      const rescue = redisConnections(REDIS_URL!, '');
      for (const id of ids) await rescue.get().command(['CLIENT', 'UNBLOCK', String(id), 'ERROR']).catch(() => {});
      await rescue.close();
      await redis.close();
      await close();
    }
  }, 10_000);

  it.skipIf(!REDIS_URL)('ends at once on abort, leaves nothing blocked on the server, and lets the connections close', async () => {
    const { target, close } = await queueUnderTest('redis');
    const redis = redisConnections(REDIS_URL!, target.kind === 'redis' ? target.prefix : '');
    try {
      const ids: number[] = [];
      const driver = new RedisQueueDriver(recordingIds(redis.get(), ids), { retryAfterSeconds: 90 });
      const abort = new AbortController();
      const waited = settled(driver.wait!(['default'], { seconds: 30, signal: abort.signal }));
      await vi.waitFor(() => expect(ids).toHaveLength(1));
      const flags = async () => (await redis.get().command<string>(['CLIENT', 'LIST', 'ID', ids[0]!])).match(/flags=(\S*)/)?.[1];
      // The client is blocked in the pop, and no longer once the wait ended.
      await vi.waitFor(async () => expect(await flags()).toContain('b'));
      expect(waited()).toBe(false);
      abort.abort();
      await until(waited);
      expect(await flags()).not.toContain('b');
      // An abort before the wait starts returns at once, too; a job pushed afterwards wakes the next wait on the pooled connection.
      await driver.wait!(['default'], { seconds: 30, signal: AbortSignal.abort() });
      const next = settled(driver.wait!(['default'], { seconds: 30 }));
      await pause(100);
      await driver.push('default', 'a', 0);
      await until(next);
      expect(ids).toHaveLength(2);
    } finally {
      // Closing the connections hangs (the test times out) if a blocked pop were left on one.
      await redis.close();
      await close();
    }
  }, 15_000);

  it.skipIf(!REDIS_URL)('lets the connections shut down while a wait blocks, without waiting for its pop', async () => {
    const { target, close } = await queueUnderTest('redis');
    const redis = redisConnections(REDIS_URL!, target.kind === 'redis' ? target.prefix : '');
    const control = redisConnections(REDIS_URL!, target.kind === 'redis' ? target.prefix : '');
    try {
      const ids: number[] = [];
      const driver = new RedisQueueDriver(recordingIds(redis.get(), ids), { retryAfterSeconds: 90 });
      const waited = settled(driver.wait!(['default'], { seconds: 30 }).catch(() => {}));
      await vi.waitFor(() => expect(ids).toHaveLength(1));
      // The pop is on the server before the shutdown starts.
      await vi.waitFor(async () => expect(await control.get().command<string>(['CLIENT', 'LIST', 'ID', ids[0]!])).toMatch(/flags=\S*b/));
      // A graceful close would wait for the pop: the test times out long before its 30 seconds.
      await redis.close();
      await until(waited);
    } finally {
      await control.close();
      await close();
    }
  }, 10_000);

  it.skipIf(!REDIS_URL)('runs out of its time without an unblock: the connection is free and the next wait takes it again', async () => {
    const { target, close } = await queueUnderTest('redis');
    const redis = redisConnections(REDIS_URL!, target.kind === 'redis' ? target.prefix : '');
    try {
      const ids: number[] = [];
      const driver = new RedisQueueDriver(recordingIds(redis.get(), ids), { retryAfterSeconds: 90 });
      await driver.wait!(['default'], { seconds: 1 });
      const flags = async () => (await redis.get().command<string>(['CLIENT', 'LIST', 'ID', ids[0]!])).match(/flags=(\S*)/)?.[1] ?? '';
      // The pop ended on the server, so the client is no longer blocked.
      await vi.waitFor(async () => expect(await flags()).not.toContain('b'), { interval: 5 });
      await pause(100);
      await driver.wait!(['default'], { seconds: 1 });
      // The same connection answered both times: it was not dropped and opened again.
      expect(ids).toHaveLength(2);
      expect(ids[1]).toBe(ids[0]);
    } finally {
      await redis.close();
      await close();
    }
  }, 10_000);

  it.skipIf(!REDIS_URL)('does not block the connection of the other commands', async () => {
    const { driver, close } = await queueUnderTest('redis');
    const abort = new AbortController();
    try {
      const waited = settled(driver.wait!(['default'], { seconds: 30, signal: abort.signal }));
      await pause(100);
      // These share the driver's normal connection: they answer while a wait blocks.
      await driver.push('elsewhere', 'a', 0);
      expect(await driver.size('elsewhere')).toBe(1);
      expect(waited()).toBe(false);
      abort.abort();
      await until(waited);
    } finally {
      abort.abort();
      await close();
    }
  }, 10_000);

  it.skipIf(!REDIS_URL)('does not see a job pushed without a marker (an older process) while the wait blocks', async () => {
    const { driver, target, close } = await queueUnderTest('redis');
    const abort = new AbortController();
    try {
      const waited = settled(driver.wait!(['default'], { seconds: 30, signal: abort.signal }));
      await pause(100);
      const redis = redisConnections(REDIS_URL!, target.kind === 'redis' ? target.prefix : '');
      await redis.get().command(['RPUSH', redis.get().key('queues:default'), `${crypto.randomUUID()}:0:raw`]);
      await redis.close();
      await pause(300);
      // Still blocked with the job in the list; it is found by the next call, or after `seconds`.
      expect(waited()).toBe(false);
      expect(await driver.counts!('default')).toEqual({ ready: 1, delayed: 0, reserved: 0 });
      abort.abort();
      await until(waited);
      expect((await driver.reserve(['default']))?.payload).toBe('raw');
    } finally {
      abort.abort();
      await close();
    }
  }, 10_000);

  it.skipIf(!REDIS_URL)('does not watch a queue that is new after the wait started', async () => {
    const { driver, close } = await queueUnderTest('redis');
    const abort = new AbortController();
    try {
      // The registry is empty as the wait starts.
      const waited = settled(driver.wait!(undefined, { seconds: 30, signal: abort.signal }));
      await pause(100);
      await driver.push('late', 'a', 0);
      await pause(300);
      expect(waited()).toBe(false);
      abort.abort();
      await until(waited);
    } finally {
      abort.abort();
      await close();
    }
  }, 10_000);

  it.skipIf(!REDIS_URL)('keeps the markers out of queues(), size() and counts()', async () => {
    const { driver, target, close } = await queueUnderTest('redis');
    try {
      await driver.push('a', 'x', 0);
      await driver.push('a', 'later', 60);
      expect((await markerOf(target as { prefix: string }, 'a')).map(({ member }) => member)).toEqual(['w']);
      expect(await driver.queues()).toEqual(['a']);
      expect(await driver.size('a')).toBe(2);
      expect(await driver.counts!('a')).toEqual({ ready: 1, delayed: 1, reserved: 0 });
    } finally {
      await close();
    }
  });

  it.skipIf(!REDIS_URL)('sets the marker again after a claim through reserveAny that leaves a job behind', async () => {
    const { driver, clock, target, close } = await queueUnderTest('redis');
    try {
      clock.freeze();
      await driver.push('a', 'one', 0);
      await driver.push('a', 'two', 0);
      const redis = redisConnections(REDIS_URL!, target.kind === 'redis' ? target.prefix : '');
      // Spend the markers of the pushes, as a waiter does.
      await redis.get().command(['DEL', redis.get().key('queues-wake:a')]);
      await redis.close();
      expect((await driver.reserveAny!())?.payload).toBe('one');
      const [marker] = await markerOf(target as { prefix: string }, 'a');
      expect(marker?.member).toBe('w');
      expect(marker!.score).toBeLessThanOrEqual(clock.now());
    } finally {
      await close();
    }
  });

  it.skipIf(!REDIS_URL)('writes the earliest time to the marker and does not move it for a later job', async () => {
    const { driver, clock, target, close } = await queueUnderTest('redis');
    try {
      clock.freeze();
      const now = clock.now();
      const score = async () => (await markerOf(target as { prefix: string }, 'a'))[0]?.score;
      await driver.push('a', 'later', 60);
      expect(await score()).toBe(now + 60_000);
      await driver.push('a', 'soon', 10);
      expect(await score()).toBe(now + 10_000);
      await driver.push('a', 'much later', 600);
      expect(await score()).toBe(now + 10_000);
    } finally {
      await close();
    }
  });
});

describe('the renewal of a redis claim', () => {
  it('runs on the connection that runs every other command, never on a duplicate made for what blocks a socket', async () => {
    const used: string[] = [];
    const connection = {
      key: (name: string) => name,
      command: async (command: string[]) => void used.push(`command ${command[0]}`),
      run: async () => {
        used.push('run');
        return 1;
      },
      duplicate: () => {
        used.push('duplicate');
        throw new Error('a renewal must not open a second connection');
      },
    } as unknown as RedisConnection;
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    expect(await driver.extend({ id: 'x', queue: 'default', payload: 'p', attempts: 1, reservedAt: 0 })).toBe(true);
    expect(used).toEqual(['run']);
  });
});

class PriorityNoteJob {
  static readonly job = 'test.redis-priority-note';
  static readonly schema = v.object({});
  handle(): void {}
}

describe('a dispatch with a priority on redis', () => {
  // Needs Redis (`pnpm test:redis`): the queue's own prefix, dropped when the test ends.
  it.skipIf(!REDIS_URL)('is refused, and the queue stays empty', async () => {
    const { driver, target, close } = await queueUnderTest('redis');
    try {
      if (target.kind !== 'redis') throw new Error('expected a redis target');
      const app = await createApplication(
        { root: tempDir('marmeon-queue-redis-'), discover: false, providers: [CliServiceProvider, DatabaseServiceProvider, RedisServiceProvider, EncryptionServiceProvider, QueueServiceProvider], modules: [{ name: 'test', jobs: [PriorityNoteJob] }] },
        {
          env: { ...targetEnv(target), NODE_ENV: 'test', APP_KEY: 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=' },
          override: (container) => container.instance(Logger, silent),
        },
      );
      try {
        const queue = app.container.make(Queue);
        const refused = await queue.dispatch(PriorityNoteJob, {}, { priority: 1 }).catch((error: unknown) => error);
        expect(refused).toBeInstanceOf(QueueError);
        expect((refused as Error).message).toMatch(/^The redis queue connection "[^"]+" does not order jobs by priority\.$/);
        expect(await driver.size('default')).toBe(0);
        await queue.dispatch(PriorityNoteJob, {});
        expect(await driver.size('default')).toBe(1);
      } finally {
        await app[Symbol.asyncDispose]();
      }
    } finally {
      await close();
    }
  });
});
