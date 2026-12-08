import { readdirSync, readFileSync } from 'node:fs';
import { createApplication, Logger } from '@marmeon/core';
import { DatabaseServiceProvider } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import { RedisServiceProvider, type RedisConnection } from '@marmeon/redis';
import { CliServiceProvider } from 'marmeon';
import { TestClock } from '@marmeon/core/testing';
import { describe, expect, it, vi } from 'vitest';
import * as v from 'valibot';
import { BatchRefusedError, Queue, QueueError, QueueServiceProvider, QueueSetupError } from '../index.ts';
import { queueUnderTest, redisConnections, REDIS_URL, silent, targetEnv } from '../__fixtures__/targets.ts';
import { parseRecord, storedPriority } from '../runner.ts';
import type { NewBatch, QueueComposition, ReservedJob } from '../driver.ts';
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

describe('the results of a flow that a parent reads', () => {
  const [flow, first, second, third] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const entry = (id: string, text: string) => [id, `1 ${text}`];
  const good = (id: string) =>
    JSON.stringify({ v: 1, id, job: 'test.child', value: '{"v":1,"data":1}', expiresAt: 5, batch: flow });

  // The script answers what Redis keeps; the driver is what turns it into results.
  async function read(entries: string[]): Promise<Awaited<ReturnType<QueueComposition['results']>>> {
    const connection = {
      key: (name: string) => name,
      run: async () => [[first, second, third], entries],
    } as unknown as RedisConnection;

    return (await new RedisQueueDriver(connection, { retryAfterSeconds: 90 }).composition())!.results(flow);
  }

  it.each([
    ['broken JSON', '{"v":1,"id":'],
    ['an unknown version', JSON.stringify({ v: 99, id: second, job: 'test.child', value: '{}', expiresAt: 5, batch: flow })],
    [
      'another batch',
      JSON.stringify({ v: 1, id: second, job: 'test.child', value: '{}', expiresAt: 5, batch: crypto.randomUUID() }),
    ],
  ])(
    'keeps the entry of a member whose stored result is %s, with no job, and in the order of the members',
    async (_what, broken) => {
      const found = await read([...entry(third, good(third)), ...entry(second, broken), ...entry(first, good(first))]);

      expect(found.map((result) => result.id)).toEqual([first, second, third]);
      expect(found[0]).toMatchObject({ job: 'test.child' });
      expect(found[1]).toMatchObject({ id: second, job: '', batch: flow });
    },
  );

  it('leaves out an entry that is no member of the flow', async () => {
    const stranger = crypto.randomUUID();

    expect((await read([...entry(stranger, '{"v":1'), ...entry(first, good(first))])).map((result) => result.id)).toEqual([
      first,
    ]);
  });
});

describe('the names of redis queues', () => {
  it.each([':delayed', ':reserved'])('refuses a name ending in %s, whose keys belong to another queue', async (ending) => {
    const { connection, calls } = untouched();
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    const queue = `a${ending}`;
    const job = { id: 'x', queue, payload: 'p', attempts: 1, reservedAt: 0 };
    const message = new RegExp(`queue "${queue}".*ends in "${ending}".*queue "a"`);

    await expect(driver.push(queue, 'p', 0)).rejects.toThrow(message);
    await expect(
      driver.pushMany([
        { queue: 'a', payload: 'p', delaySeconds: 0 },
        { queue, payload: 'p', delaySeconds: 0 },
      ]),
    ).rejects.toThrow(message);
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
      {
        root: tempDir('marmeon-queue-redis-'),
        discover: false,
        providers: [
          CliServiceProvider,
          DatabaseServiceProvider,
          RedisServiceProvider,
          EncryptionServiceProvider,
          QueueServiceProvider,
        ],
      },
      {
        env: {
          DB_DRIVER: 'sqlite',
          DB_DATABASE: ':memory:',
          APP_KEY: 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=',
          NODE_ENV: 'test',
          QUEUE_DRIVER: 'redis',
          REDIS_URL: 'redis://127.0.0.1:1',
          REDIS_PREFIX: 'refused:',
          QUEUE_REDIS_QUEUE: 'jobs:delayed',
        },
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
function waitingStub(
  options: {
    unblock?: (release: (reply: unknown) => void) => unknown;
    pop?: (args: string[]) => Promise<unknown>;
    ping?: () => unknown;
    nextDue?: () => Promise<unknown>;
    registry?: string[];
    clientId?: () => Promise<number>;
  } = {},
) {
  const calls = {
    duplicates: 0,
    closed: 0,
    runs: 0,
    unblocks: 0,
    pops: [] as string[][],
    wakes: [] as { keys: readonly string[]; args: readonly (string | number)[] }[],
  };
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
    command: async (args: string[]) =>
      args[0] === 'SMEMBERS'
        ? (options.registry ?? [])
        : args[1] === 'UNBLOCK'
          ? (calls.unblocks++, options.unblock ? options.unblock(release) : (release(null), 1))
          : null,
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
  const startWait = (
    driver: RedisQueueDriver,
    queues: string[] | undefined,
    options: { seconds: number; signal?: AbortSignal },
  ) => {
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
        pop: (args) =>
          pops++ === 0
            ? Promise.resolve(['queues-wake:a', 'w', later])
            : new Promise((resolve) => setTimeout(() => resolve(null), Number(args.at(-1)) * 1000)),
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
    const { connection, calls } = waitingStub({
      clientId: () => (asked++ === 0 ? new Promise<number>(() => {}) : Promise.resolve(7)),
    });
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
  const popEndingAfterTimeout = (extra: number) => (args: string[]) =>
    new Promise((resolve) => setTimeout(() => resolve(null), Number(args.at(-1)) * 1000 + extra));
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
    const { connection, calls } = waitingStub({
      clientId: () => (asked++ === 0 ? new Promise<number>((_, reject) => (fail = reject)) : Promise.resolve(7)),
    });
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
    const scores = [
      ['queues-wake:a', base + 5],
      ['queues-wake:a', base + 10],
      ['queues-wake:b', base + 7],
    ] as const;
    let pops = 0;
    let releaseLast!: (reply: unknown) => void;
    const { connection, calls } = waitingStub({
      pop: () =>
        pops < 3
          ? Promise.resolve([scores[pops]![0], 'w', scores[pops++]![1]])
          : (pops++, new Promise((resolve) => (releaseLast = resolve))),
      unblock: () => (releaseLast(null), 1),
    });
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    const abort = new AbortController();
    const waited = startWait(driver, ['a', 'b'], { seconds: 30, signal: abort.signal });

    await vi.waitFor(() => expect(pops).toBe(4));
    abort.abort();
    await vi.waitFor(() => expect(waited.done).toBe(true));
    await vi.waitFor(() => expect(calls.wakes).toHaveLength(2));
    expect(calls.wakes).toEqual(
      expect.arrayContaining([
        { keys: ['queues-wake:a'], args: [base + 5] },
        { keys: ['queues-wake:b'], args: [base + 7] },
      ]),
    );
  });

  it('does not put back a marker that is past once it looked at what is due: it would have been claimable', async () => {
    let pops = 0;
    let releaseSecond!: (reply: unknown) => void;
    const { connection, calls } = waitingStub({
      pop: () =>
        pops++ === 0
          ? Promise.resolve(['queues-wake:a', 'w', Date.now() - 1000])
          : new Promise((resolve) => (releaseSecond = resolve)),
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

    void new RedisQueueDriver(blocked.connection, { retryAfterSeconds: 90 }).wait!(['a'], {
      seconds: 1e12,
      signal: abort.signal,
    });
    await vi.waitFor(() => expect(blocked.calls.pops).toHaveLength(1));
    const timeout = Number(blocked.calls.pops[0]!.at(-1));

    expect(timeout).toBeGreaterThan(0);
    expect(timeout).toBeLessThanOrEqual(2147483.647);
    // Nothing to watch: the wait sleeps, and a timer that is too large would fire at once.
    let done = false;

    void new RedisQueueDriver(waitingStub().connection, { retryAfterSeconds: 90 }).wait!(undefined, {
      seconds: 1e12,
      signal: abort.signal,
    }).then(() => (done = true));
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
      const waited = new RedisQueueDriver(connection, { retryAfterSeconds: 90 }).wait!(['a'], {
        seconds: 30 * 24 * 3600,
        signal: abort.signal,
      });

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
        pop: (args) => (
          pending++,
          new Promise((resolve) => setTimeout(() => (pending--, resolve(null)), Number(args.at(-1)) * 1000))
        ),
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

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'refuses a delay of %s before anything is written',
    async (delaySeconds) => {
      const { connection, calls } = waitingStub();
      const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
      const job = { id: 'x', queue: 'a', payload: 'p', attempts: 1, reservedAt: 0 };
      const push = { queue: 'a', payload: 'p', delaySeconds };

      await expect(driver.push('a', 'p', delaySeconds)).rejects.toThrow(QueueError);
      await expect(driver.pushMany([{ queue: 'a', payload: 'p', delaySeconds: 0 }, push])).rejects.toThrow(QueueError);
      await expect(driver.ack(job, [push])).rejects.toThrow(QueueError);
      await expect(driver.release(job, delaySeconds)).rejects.toThrow(QueueError);
      expect(calls.runs).toBe(0);
    },
  );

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

  it("rejects with the server's error and keeps its connection, instead of opening a new one per call", async () => {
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
      const rows = await redis
        .get()
        .command<[string, number | string][]>(['ZRANGE', redis.get().key(`queues-wake:${queue}`), 0, -1, 'WITHSCORES']);

      return rows.map(([member, score]) => ({ member, score: Number(score) }));
    } finally {
      await redis.close();
    }
  };

  it.skipIf(!REDIS_URL)(
    'wakes a waiting caller when a job is pushed',
    async () => {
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
    },
    10_000,
  );

  it.skipIf(!REDIS_URL)(
    'wakes a caller that waits on every queue',
    async () => {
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
    },
    10_000,
  );

  it.skipIf(!REDIS_URL)(
    'returns at once when a job already waits',
    async () => {
      const { driver, close } = await queueUnderTest('redis');

      try {
        await driver.push('default', 'a', 0);
        await driver.wait!(['default'], { seconds: 30 });
      } finally {
        await close();
      }
    },
    10_000,
  );

  // A property of the wake: it does not depend on the clock of the pusher. It does not single out one way of breaking it.
  it.skipIf(!REDIS_URL)(
    'wakes when a push comes from a process whose clock is ahead',
    async () => {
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
    },
    10_000,
  );

  it.skipIf(!REDIS_URL)(
    'wakes at the time a delayed job comes due, not at the end of the wait',
    async () => {
      const { driver, close } = await queueUnderTest('redis');

      try {
        await driver.push('default', 'later', 1);
        await driver.wait!(['default'], { seconds: 30 });
        // Due now: a claim finds it (a wake that came too early would find nothing).
        expect((await driver.reserve(['default']))?.payload).toBe('later');
      } finally {
        await close();
      }
    },
    10_000,
  );

  it.skipIf(!REDIS_URL)(
    'wakes at the expiry of a claim whose worker died',
    async () => {
      const { driver, close } = await queueUnderTest('redis', { retryAfterSeconds: 1 });

      try {
        await driver.push('default', 'a', 0);
        await driver.reserve(['default']);
        await driver.wait!(['default'], { seconds: 30 });
        expect((await driver.reserve(['default']))?.attempts).toBe(2);
      } finally {
        await close();
      }
    },
    10_000,
  );

  it.skipIf(!REDIS_URL)(
    'wakes when a claim is released for an immediate retry',
    async () => {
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
    },
    10_000,
  );

  it.skipIf(!REDIS_URL)(
    'wakes when an acknowledged job hands on its successor',
    async () => {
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
    },
    10_000,
  );

  it.skipIf(!REDIS_URL)(
    'wakes every waiting caller for a bulk push of two jobs (the claim sets the marker again)',
    async () => {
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
    },
    10_000,
  );

  // The second queue of the list: a mistake in the stride over the keys of the pop or of the due script shows only there.
  it.skipIf(!REDIS_URL)(
    'wakes for a push on the second of two watched queues',
    async () => {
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
    },
    10_000,
  );

  it.skipIf(!REDIS_URL)(
    'wakes for a delayed job that comes due on the second of two watched queues',
    async () => {
      const { driver, close } = await queueUnderTest('redis');

      try {
        await driver.push('b', 'later', 1);
        await driver.wait!(['a', 'b'], { seconds: 30 });
        expect((await driver.reserve(['b']))?.payload).toBe('later');
      } finally {
        await close();
      }
    },
    10_000,
  );

  it.skipIf(!REDIS_URL)(
    'wakes for a claim that expires on the second of two watched queues',
    async () => {
      const { driver, close } = await queueUnderTest('redis', { retryAfterSeconds: 1 });

      try {
        await driver.push('b', 'x', 0);
        await driver.reserve(['b']);
        await driver.wait!(['a', 'b'], { seconds: 30 });
        expect((await driver.reserve(['b']))?.attempts).toBe(2);
      } finally {
        await close();
      }
    },
    10_000,
  );

  it.skipIf(!REDIS_URL)(
    'does not wake for a job on another queue',
    async () => {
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
    },
    10_000,
  );

  it.skipIf(!REDIS_URL)(
    'renews a claim while a wait of the same driver blocks: the wait holds a connection of its own',
    async () => {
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
          await vi.waitFor(
            async () => expect(await control.get().command<string>(['CLIENT', 'LIST', 'ID', ids[0]!])).toMatch(/flags=\S*b/),
            { timeout: 5000 },
          );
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

        for (const id of ids)
          await rescue
            .get()
            .command(['CLIENT', 'UNBLOCK', String(id), 'ERROR'])
            .catch(() => {});
        await rescue.close();
        await redis.close();
        await close();
      }
    },
    10_000,
  );

  it.skipIf(!REDIS_URL)(
    'ends at once on abort, leaves nothing blocked on the server, and lets the connections close',
    async () => {
      const { target, close } = await queueUnderTest('redis');
      const redis = redisConnections(REDIS_URL!, target.kind === 'redis' ? target.prefix : '');

      try {
        const ids: number[] = [];
        const driver = new RedisQueueDriver(recordingIds(redis.get(), ids), { retryAfterSeconds: 90 });
        const abort = new AbortController();
        const waited = settled(driver.wait!(['default'], { seconds: 30, signal: abort.signal }));

        await vi.waitFor(() => expect(ids).toHaveLength(1));
        const flags = async () =>
          (await redis.get().command<string>(['CLIENT', 'LIST', 'ID', ids[0]!])).match(/flags=(\S*)/)?.[1];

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
    },
    15_000,
  );

  it.skipIf(!REDIS_URL)(
    'lets the connections shut down while a wait blocks, without waiting for its pop',
    async () => {
      const { target, close } = await queueUnderTest('redis');
      const redis = redisConnections(REDIS_URL!, target.kind === 'redis' ? target.prefix : '');
      const control = redisConnections(REDIS_URL!, target.kind === 'redis' ? target.prefix : '');

      try {
        const ids: number[] = [];
        const driver = new RedisQueueDriver(recordingIds(redis.get(), ids), { retryAfterSeconds: 90 });
        const waited = settled(driver.wait!(['default'], { seconds: 30 }).catch(() => {}));

        await vi.waitFor(() => expect(ids).toHaveLength(1));
        // The pop is on the server before the shutdown starts.
        await vi.waitFor(async () =>
          expect(await control.get().command<string>(['CLIENT', 'LIST', 'ID', ids[0]!])).toMatch(/flags=\S*b/),
        );
        // A graceful close would wait for the pop: the test times out long before its 30 seconds.
        await redis.close();
        await until(waited);
      } finally {
        await control.close();
        await close();
      }
    },
    10_000,
  );

  it.skipIf(!REDIS_URL)(
    'runs out of its time without an unblock: the connection is free and the next wait takes it again',
    async () => {
      const { target, close } = await queueUnderTest('redis');
      const redis = redisConnections(REDIS_URL!, target.kind === 'redis' ? target.prefix : '');

      try {
        const ids: number[] = [];
        const driver = new RedisQueueDriver(recordingIds(redis.get(), ids), { retryAfterSeconds: 90 });

        await driver.wait!(['default'], { seconds: 1 });
        const flags = async () =>
          (await redis.get().command<string>(['CLIENT', 'LIST', 'ID', ids[0]!])).match(/flags=(\S*)/)?.[1] ?? '';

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
    },
    10_000,
  );

  it.skipIf(!REDIS_URL)(
    'does not block the connection of the other commands',
    async () => {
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
    },
    10_000,
  );

  it.skipIf(!REDIS_URL)(
    'does not see a job pushed without a marker (an older process) while the wait blocks',
    async () => {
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
    },
    10_000,
  );

  it.skipIf(!REDIS_URL)(
    'does not watch a queue that is new after the wait started',
    async () => {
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
    },
    10_000,
  );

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
  it.skipIf(!REDIS_URL)('queues the job in the priority set, and a dispatch without one in the list', async () => {
    const { driver, target, close } = await queueUnderTest('redis');
    const raw = redisConnections(REDIS_URL!, target.kind === 'redis' ? target.prefix : '');

    try {
      if (target.kind !== 'redis') throw new Error('expected a redis target');
      const app = await createApplication(
        {
          root: tempDir('marmeon-queue-redis-'),
          discover: false,
          providers: [
            CliServiceProvider,
            DatabaseServiceProvider,
            RedisServiceProvider,
            EncryptionServiceProvider,
            QueueServiceProvider,
          ],
          modules: [{ name: 'test', jobs: [PriorityNoteJob] }],
        },
        {
          env: { ...targetEnv(target), NODE_ENV: 'test', APP_KEY: 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=' },
          override: (container) => container.instance(Logger, silent),
        },
      );

      try {
        const queue = app.container.make(Queue);

        await queue.dispatch(PriorityNoteJob, {}, { priority: 1 });
        expect(await driver.size('default')).toBe(1);
        expect(await raw.get().command(['ZCARD', raw.get().key('queues-priority:default')])).toBe(1);
        expect(await raw.get().command(['LLEN', raw.get().key('queues:default')])).toBe(0);
        await queue.dispatch(PriorityNoteJob, {});
        expect(await raw.get().command(['LLEN', raw.get().key('queues:default')])).toBe(1);
        expect(JSON.parse((await driver.reserve(['default']))!.payload).priority).toBeUndefined();
        expect(JSON.parse((await driver.reserve(['default']))!.payload).priority).toBe(1);
      } finally {
        await app[Symbol.asyncDispose]();
      }
    } finally {
      await raw.close();
      await close();
    }
  });
});

describe('the priority set of a redis queue', () => {
  // Needs Redis (`pnpm test:redis`). Every test has the keys of its own queue under test (a prefix of its own, dropped at the end).
  const SCALE = 2 ** 42;
  const record = (extra: Record<string, unknown> = {}, label = 'x') =>
    JSON.stringify({ v: 1, job: 'test.redis-priority-note', label, data: {}, ...extra });
  const labelOf = (job: { payload: string } | undefined) =>
    job === undefined ? undefined : (JSON.parse(job.payload) as { label: string }).label;

  /** The members of a sorted set with their scores, lowest first (a score is exact: below 2^53). */
  async function scored(command: <T>(...command: (string | number)[]) => Promise<T>, name: string): Promise<[string, number][]> {
    return (await command<[string, number | string][]>('ZRANGE', name, 0, -1, 'WITHSCORES')).map(([member, score]) => [
      member,
      Number(score),
    ]);
  }

  async function withRedis(
    test: (
      context: Awaited<ReturnType<typeof queueUnderTest>> & {
        command: <T>(...command: (string | number)[]) => Promise<T>;
        key: (name: string) => string;
      },
    ) => Promise<void>,
    options: { retryAfterSeconds?: number } = {},
  ): Promise<void> {
    const queue = await queueUnderTest('redis', options);

    if (queue.target.kind !== 'redis') throw new Error('expected a redis target');
    const raw = redisConnections(REDIS_URL!, queue.target.prefix);

    try {
      await test({
        ...queue,
        command: <T>(...command: (string | number)[]) => raw.get().command<T>(command.map(String)),
        key: (name) => raw.get().key(name),
      });
    } finally {
      await raw.close();
      await queue.close();
    }
  }

  it.skipIf(!REDIS_URL)('says it orders by priority', async () => {
    await withRedis(async ({ driver }) => {
      expect(await driver.priorities?.()).toBe(true);
    });
  });

  it.skipIf(!REDIS_URL)('takes a negative priority, then the list, then a positive priority', async () => {
    await withRedis(async ({ driver, command, key }) => {
      await driver.push('default', record({ priority: 5 }, 'five'), 0, { priority: 5 });
      await driver.push('default', record({}, 'zero'), 0);
      await driver.push('default', record({ priority: -5 }, 'minus five'), 0, { priority: -5 });
      expect(await command('LLEN', key('queues:default'))).toBe(1);
      expect(await command('ZCARD', key('queues-priority:default'))).toBe(2);
      const order = [
        labelOf(await driver.reserve(['default'])),
        labelOf(await driver.reserve(['default'])),
        labelOf(await driver.reserve(['default'])),
        labelOf(await driver.reserve(['default'])),
      ];

      expect(order).toEqual(['minus five', 'zero', 'five', undefined]);
    });
  });

  it.skipIf(!REDIS_URL)(
    'scores a job by priority and the millisecond it became due, and takes equal priorities in that order',
    async () => {
      await withRedis(async ({ driver, clock, command, key }) => {
        clock.freeze();
        const now = clock.now();

        await driver.push('default', record({ priority: 3 }, 'first'), 0, { priority: 3 });
        clock.travel({ milliseconds: 1 });
        await driver.push('default', record({ priority: 3 }, 'second'), 0, { priority: 3 });
        await driver.push('default', record({ priority: -1000 }, 'lowest'), 0, { priority: -1000 });
        expect((await scored(command, key('queues-priority:default'))).map(([, score]) => score)).toEqual([
          -1000 * SCALE + now + 1,
          3 * SCALE + now,
          3 * SCALE + now + 1,
        ]);
        expect([
          labelOf(await driver.reserve(['default'])),
          labelOf(await driver.reserve(['default'])),
          labelOf(await driver.reserve(['default'])),
        ]).toEqual(['lowest', 'first', 'second']);
      });
    },
  );

  it.skipIf(!REDIS_URL)('takes jobs that became due in the same millisecond in the order of their member', async () => {
    await withRedis(async ({ driver, clock }) => {
      clock.freeze();
      const ids = [
        await driver.push('default', record({ priority: 3 }), 0, { priority: 3 }),
        await driver.push('default', record({ priority: 3 }), 0, { priority: 3 }),
        await driver.push('default', record({ priority: 3 }), 0, { priority: 3 }),
      ];
      const claimed = [
        (await driver.reserve(['default']))!.id,
        (await driver.reserve(['default']))!.id,
        (await driver.reserve(['default']))!.id,
      ];

      expect(claimed).toEqual(ids.toSorted());
    });
  });

  it.skipIf(!REDIS_URL)('refuses a priority a job cannot have, and queues none of the jobs of pushMany or ack', async () => {
    await withRedis(async ({ driver }) => {
      await expect(driver.push('default', record(), 0, { priority: 1001 })).rejects.toBeInstanceOf(QueueError);
      await expect(driver.push('default', record(), 0, { priority: 1.5 })).rejects.toBeInstanceOf(QueueError);
      await expect(
        driver.pushMany!([
          { queue: 'default', payload: record(), delaySeconds: 0, priority: 2 },
          { queue: 'default', payload: record(), delaySeconds: 0, priority: -1001 },
        ]),
      ).rejects.toBeInstanceOf(QueueError);
      expect(await driver.size('default')).toBe(0);
      await driver.push('default', record(), 0);
      const seed = (await driver.reserve(['default']))!;

      await expect(
        driver.ack(seed, [{ queue: 'default', payload: record(), delaySeconds: 0, priority: 5000 }]),
      ).rejects.toBeInstanceOf(QueueError);
      expect(await driver.ack(seed)).toBe(true);
    });
  });

  it.skipIf(!REDIS_URL)(
    'moves a delayed job with a priority into the priority set when it is due, scored by its due time',
    async () => {
      await withRedis(async ({ driver, clock, command, key }) => {
        clock.freeze();
        const due = clock.now() + 5000;

        await driver.push('default', record({ priority: 7 }, 'delayed'), 5, { priority: 7 });
        await driver.push('default', record({}, 'waiting'), 0);
        expect(await command('ZCARD', key('queues-priority:default'))).toBe(0);
        expect(await command('ZCARD', key('queues:default:delayed'))).toBe(1);
        clock.travel({ seconds: 6 });
        expect(labelOf(await driver.reserve(['default']))).toBe('waiting');
        expect(await command('ZCARD', key('queues:default:delayed'))).toBe(0);
        expect(await scored(command, key('queues-priority:default'))).toEqual([
          [expect.stringContaining('"delayed"'), 7 * SCALE + due],
        ]);
        expect(labelOf(await driver.reserve(['default']))).toBe('delayed');
      });
    },
  );

  it.skipIf(!REDIS_URL)(
    'puts a job released by its worker back into the priority set, and one retried through push',
    async () => {
      await withRedis(async ({ driver, command, key }) => {
        await driver.push('default', record({ priority: 4 }, 'released'), 0, { priority: 4 });
        const job = (await driver.reserve(['default']))!;

        expect(await command('ZCARD', key('queues-priority:default'))).toBe(0);
        expect(await driver.release(job, 0)).toBe(true);
        await driver.push('default', record({}, 'plain'), 0);
        expect(labelOf(await driver.reserve(['default']))).toBe('plain');
        expect(await command('ZCARD', key('queues-priority:default'))).toBe(1);
        // What `queue:retry` does for a failed job: its record carries the priority, and the push passes it.
        await driver.push('default', record({ priority: -2 }, 'retried'), 0, { priority: -2 });
        expect(labelOf(await driver.reserve(['default']))).toBe('retried');
        expect(labelOf(await driver.reserve(['default']))).toBe('released');
      });
    },
  );

  it.skipIf(!REDIS_URL)(
    'puts the expired claim of a job with a priority back into the priority set, scored by the time of the claim after it',
    async () => {
      await withRedis(
        async ({ driver, clock, command, key }) => {
          clock.freeze();
          await driver.push('default', record({ priority: 7 }, 'lapsed'), 0, { priority: 7 });
          expect(labelOf(await driver.reserve(['default']))).toBe('lapsed');
          clock.travel({ seconds: 11 });
          await driver.push('default', record({}, 'plain'), 0);
          expect(labelOf(await driver.reserve(['default']))).toBe('plain');
          expect(await command('ZCARD', key('queues:default:reserved'))).toBe(1);
          expect(await scored(command, key('queues-priority:default'))).toEqual([
            [expect.stringContaining('"lapsed"'), 7 * SCALE + clock.now()],
          ]);
          expect(labelOf(await driver.reserve(['default']))).toBe('lapsed');
        },
        { retryAfterSeconds: 10 },
      );
    },
  );

  // The rule of `storedPriority` (runner.ts), applied by the script to the record of a delayed job or an expired claim. `where` is what a claim
  // shows when a sentinel waits in the list and the job in question came due: 'list' — behind the sentinel; 'high' — in the set, after the
  // list; 'low' — in the set, before the list.
  // A backslash, built here: the escapes below are text that reaches Redis, never characters of this file.
  const B = String.fromCharCode(92);
  const lone = (hex: string) => `${B}u${hex}`;
  // A row with a fourth element is an exception to that oracle. 'unread': `JSON.parse` reads a priority that the script does not (a key written with
  // escapes). 'invalid': `JSON.parse` refuses the whole record while cjson reads some number forms that are no JSON; no worker runs such a job, it
  // fails as invalid wherever it waits (reliability.test.ts proves that), so the row only asserts that it stays claimable.
  const nested = (levels: number) => `{"v":1,"job":"x","data":${'['.repeat(levels - 1)}${']'.repeat(levels - 1)},"priority":5}`;
  const CASES: [string, string, 'list' | 'high' | 'low', ('unread' | 'invalid')?][] = [
    ['a priority in the record', record({ priority: 5 }), 'high'],
    ['a negative priority', record({ priority: -5 }), 'low'],
    ['the highest priority', record({ priority: 1000 }), 'high'],
    ['the lowest priority', record({ priority: -1000 }), 'low'],
    ['a whole number written with a fraction part', '{"v":1,"job":"x","data":{},"priority":5.0}', 'high'],
    // The script decodes only a member that holds the text `"priority":` and a digit, the form JSON.stringify writes: a hand-written space is not read.
    ['a priority with spaces around the colon', '{"v":1,"job":"x","data":{},"priority" : 3}', 'list', 'unread'],
    [
      'a data field priority that is a string does not trigger a decode: the spaced top-level key stays unread',
      '{"v":1,"job":"x","data":{"priority":"high"},"priority" : 5}',
      'list',
      'unread',
    ],
    [
      'a data field priority that is a string, and a top-level number that is read',
      '{"v":1,"job":"x","data":{"priority":"high"},"priority":5}',
      'high',
    ],
    ['a top-level priority after user data that has one too', '{"v":1,"job":"x","data":{"priority":-9},"priority":4}', 'high'],
    ['a top-level priority before user data that has one too', '{"v":1,"job":"x","priority":4,"data":{"priority":-9}}', 'high'],
    ['no priority but one in the data', record({ data: { priority: -5 } }), 'list'],
    ['no priority but one in a nested chain link', record({ chain: [{ priority: -5 }] }), 'list'],
    ['a priority of 0', record({ priority: 0 }), 'list'],
    ['a priority above the limit', record({ priority: 1001 }), 'list'],
    ['a priority below the limit', record({ priority: -1001 }), 'list'],
    ['a priority that is no whole number', record({ priority: 1.5 }), 'list'],
    ['a priority that is a string', record({ priority: '5' }), 'list'],
    ['a priority that is null', record({ priority: null }), 'list'],
    ['a priority that is true', record({ priority: true }), 'list'],
    ['a priority that is an array', record({ priority: [5] }), 'list'],
    ['a priority beyond any number', '{"v":1,"job":"x","data":{},"priority":1e999}', 'list'],
    ['a negative zero', '{"v":1,"job":"x","data":{},"priority":-0}', 'list'],
    ['a broken JSON that holds the word', '{"v":1,"priority":5,"data":{', 'list'],
    ['a text that holds the word and is no JSON', 'a "priority" of five', 'list'],
    ['an array whose element has a priority', '[{"priority":5}]', 'list'],
    ['a string that holds the word', '"priority"', 'list'],
    ['a lone high surrogate in the data', `{"v":1,"job":"x","data":{"t":"${lone('d83d')}"},"priority":5}`, 'high'],
    ['a lone surrogate with capital hex digits', `{"v":1,"job":"x","data":{"t":"${lone('D83D')}"},"priority":5}`, 'high'],
    ['a lone low surrogate in the data', `{"v":1,"job":"x","data":{"t":"${lone('dc00')}"},"priority":-5}`, 'low'],
    ['a lone surrogate after the priority key', `{"v":1,"job":"x","priority":5,"data":{"t":"${lone('d83d')}"}}`, 'high'],
    ['an escaped backslash before the text ud83d', `{"v":1,"job":"x","data":{"t":"${B}${B}ud83d"},"priority":4}`, 'high'],
    [
      'a valid pair of escaped surrogates',
      `{"v":1,"job":"x","data":{"t":"${lone('d83d')}${lone('de00')}"},"priority":4}`,
      'high',
    ],
    ['a lone surrogate and a priority only in the data', `{"v":1,"job":"x","data":{"t":"${lone('d83d')}","priority":5}}`, 'list'],
    [
      'a key written with escapes (JSON.stringify never writes one)',
      `{"v":1,"job":"x","data":{},"${B}u0070riority":5}`,
      'list',
      'unread',
    ],
    ['a negative hexadecimal number', '{"v":1,"job":"x","data":{},"priority":-0x10}', 'list', 'invalid'],
    ['a record nested 1000 levels deep', nested(1000), 'high'],
    ['a record nested 1001 levels deep (the script stops where JSON.parse does not)', nested(1001), 'list', 'unread'],
    ['a hexadecimal number', '{"v":1,"job":"x","data":{},"priority":0x10}', 'list', 'invalid'],
    ['NaN', '{"v":1,"job":"x","data":{},"priority":NaN}', 'list'],
    ['Infinity', '{"v":1,"job":"x","data":{},"priority":Infinity}', 'list'],
    ['-Infinity', '{"v":1,"job":"x","data":{},"priority":-Infinity}', 'list'],
    ['a number with a leading zero', '{"v":1,"job":"x","data":{},"priority":05}', 'list', 'invalid'],
    ['a number with a plus sign', '{"v":1,"job":"x","data":{},"priority":+5}', 'list', 'invalid'],
    ['a number that ends in a dot', '{"v":1,"job":"x","data":{},"priority":5.}', 'list', 'invalid'],
  ];

  async function placeAfterClaim(
    payload: string,
    viaClaimExpiry: boolean,
  ): Promise<{ claimed: string | undefined; next: string | undefined; list: number; set: number }> {
    let result: { claimed: string | undefined; next: string | undefined; list: number; set: number } | undefined;

    await withRedis(
      async ({ driver, clock, command, key }) => {
        clock.freeze();
        if (viaClaimExpiry) {
          await driver.push('default', payload, 0);
          await driver.reserve(['default']);
          clock.travel({ seconds: 11 });
        } else {
          await driver.push('default', payload, 5);
          clock.travel({ seconds: 6 });
        }

        await driver.push('default', 'sentinel', 0);
        const claimed = (await driver.reserve(['default']))?.payload;
        const waiting = {
          list: await command<number>('LLEN', key('queues:default')),
          set: await command<number>('ZCARD', key('queues-priority:default')),
        };

        result = { claimed, next: (await driver.reserve(['default']))?.payload, ...waiting };
      },
      { retryAfterSeconds: 10 },
    );

    return result!;
  }

  it.skipIf(!REDIS_URL).each(CASES)(
    'reads the priority of %s like the worker does: %s',
    async (_name, payload, where, exception) => {
      // The expectation is the worker's own rule, not a second opinion: what `storedPriority` makes of the record is where the script puts it.
      let stored: number | undefined;

      try {
        stored = storedPriority((JSON.parse(payload) as { priority?: unknown } | null)?.priority);
      } catch {
        stored = undefined;
      }

      const oracle = stored === undefined ? 'list' : stored < 0 ? 'low' : 'high';

      // The exception is explicit: the worker reads a priority there, and the script leaves the job in the list.
      if (exception === 'unread') expect([oracle, where]).toEqual(['high', 'list']);
      else if (exception === 'invalid') expect(oracle).toBe('list');
      else expect(oracle).toBe(where);
      for (const viaClaimExpiry of [false, true]) {
        const { next, ...placed } = await placeAfterClaim(payload, viaClaimExpiry);

        if (exception === 'invalid') {
          // Wherever cjson put it, the job waits in the list or the set, and the next claim returns it: nothing is lost.
          expect(placed.list + placed.set).toBe(1);
          expect([placed.claimed, next].toSorted()).toEqual([payload, 'sentinel'].toSorted());
          continue;
        }

        // A negative priority is claimed before the sentinel; the others wait behind it, in the list or in the set.
        if (where === 'low') expect(placed).toEqual({ claimed: payload, list: 1, set: 0 });
        else expect(placed).toEqual({ claimed: 'sentinel', list: where === 'list' ? 1 : 0, set: where === 'high' ? 1 : 0 });
      }
    },
  );

  it.skipIf(!REDIS_URL)('counts the priority set in size and counts', async () => {
    await withRedis(async ({ driver, command, key }) => {
      await driver.push('default', record({ priority: 7 }), 0, { priority: 7 });
      await driver.push('default', record({}), 0);
      await driver.push('default', record({ priority: 7 }), 30, { priority: 7 });
      expect(await command('ZCARD', key('queues-priority:default'))).toBe(1);
      expect(await command('LLEN', key('queues:default'))).toBe(1);
      expect(await driver.size('default')).toBe(3);
      expect(await driver.counts!('default')).toEqual({ ready: 2, delayed: 1, reserved: 0 });
      await driver.reserve(['default']);
      expect(await driver.counts!('default')).toEqual({ ready: 1, delayed: 1, reserved: 1 });
      expect(await driver.size('default')).toBe(3);
    });
  });

  // Without the priority set in what `wait` asks for, a job only there is not seen as claimable, and the wait lasts its time (the test times out).
  it.skipIf(!REDIS_URL)(
    'returns from a wait at once when only the priority set holds a job',
    async () => {
      await withRedis(async ({ driver, command, key }) => {
        await driver.push('default', record({ priority: 7 }), 0, { priority: 7 });
        // The marker the push wrote is not what tells: take it away.
        await command('DEL', key('queues-wake:default'));
        const abort = new AbortController();
        let done = false;
        const waited = driver.wait!(['default'], { seconds: 30, signal: abort.signal }).then(() => (done = true));

        try {
          await vi.waitFor(() => expect(done).toBe(true), { timeout: 8000, interval: 5 });
        } finally {
          abort.abort();
          await waited;
        }

        expect(labelOf(await driver.reserve(['default']))).toBe('x');
      });
    },
    10_000,
  );

  it.skipIf(!REDIS_URL)(
    'writes the wake marker when a job is pushed into the priority set, and wakes a waiting caller',
    async () => {
      await withRedis(async ({ driver, clock, command, key }) => {
        clock.freeze();
        await driver.push('default', record({ priority: 7 }), 0, { priority: 7 });
        expect(await scored(command, key('queues-wake:default'))).toEqual([['w', clock.now()]]);
        expect(await command('ZCARD', key('queues-priority:default'))).toBe(1);
        expect(await command('LLEN', key('queues:default'))).toBe(0);
      });
      await withRedis(async ({ driver, command, key }) => {
        let done = false;
        const abort = new AbortController();
        const waited = driver.wait!(['default'], { seconds: 30, signal: abort.signal }).then(() => (done = true));

        try {
          await new Promise((resolve) => setTimeout(resolve, 100));
          expect(done).toBe(false);
          await driver.push('default', record({ priority: -7 }), 0, { priority: -7 });
          expect(await command('ZCARD', key('queues-priority:default'))).toBe(1);
          expect(await command('LLEN', key('queues:default'))).toBe(0);
          await vi.waitFor(() => expect(done).toBe(true), { timeout: 8000, interval: 5 });
        } finally {
          abort.abort();
          await waited;
        }
      });
    },
    15_000,
  );

  it.skipIf(!REDIS_URL)('sets the wake marker again when a claim leaves a job in the priority set', async () => {
    await withRedis(async ({ driver, command, key }) => {
      await driver.push('default', record({ priority: 7 }), 0, { priority: 7 });
      await driver.push('default', record({ priority: 7 }), 0, { priority: 7 });
      await command('DEL', key('queues-wake:default'));
      await driver.reserve(['default']);
      expect(await command('EXISTS', key('queues-wake:default'))).toBe(1);
      await command('DEL', key('queues-wake:default'));
      await driver.reserve(['default']);
      expect(await command('EXISTS', key('queues-wake:default'))).toBe(0);
    });
  });

  // Redis does not roll back a script that fails partway: every script checks its keys before it writes.
  describe.skipIf(!REDIS_URL)('with a key of another type', () => {
    const refused = /another type/;
    const wrong = (queue: string) => ({
      'the list': `queues:${queue}`,
      'the priority set': `queues-priority:${queue}`,
      'the delayed set': `queues:${queue}:delayed`,
      'the claimed set': `queues:${queue}:reserved`,
      'the wake marker': `queues-wake:${queue}`,
      'the queue index': 'queues',
    });

    type Kind = keyof ReturnType<typeof wrong>;
    const forClaim: Kind[] = ['the list', 'the priority set', 'the delayed set', 'the claimed set', 'the wake marker'];
    const forPush: Kind[] = ['the list', 'the priority set', 'the delayed set', 'the wake marker', 'the queue index'];
    const forRelease: Kind[] = ['the delayed set', 'the wake marker'];

    type Context = Parameters<Parameters<typeof withRedis>[0]>[0];

    /** Every key of the queues `a` and `b` with its type and content: a refused script must leave all of it as it was. */
    async function dump({ command, key }: Context): Promise<unknown[]> {
      const names = [
        'queues',
        ...['a', 'b'].flatMap((queue) => [
          `queues:${queue}`,
          `queues-priority:${queue}`,
          `queues:${queue}:delayed`,
          `queues:${queue}:reserved`,
          `queues-wake:${queue}`,
        ]),
      ];

      return Promise.all(
        names.map(async (name) => {
          const type = await command<string>('TYPE', key(name));
          const content =
            type === 'list'
              ? await command('LRANGE', key(name), 0, -1)
              : type === 'zset'
                ? await command('ZRANGE', key(name), 0, -1, 'WITHSCORES')
                : type === 'set'
                  ? (await command<string[]>('SMEMBERS', key(name))).toSorted()
                  : type === 'string'
                    ? await command('GET', key(name))
                    : null;

          return [name, type, content];
        }),
      );
    }

    const ruin = (context: Context, name: string) => context.command('SET', context.key(name), 'not a collection');

    it.each(forClaim)('changes nothing, in any queue, when a claim finds %s of another type', async (kind) => {
      await withRedis(async (context) => {
        const { driver, clock } = context;

        clock.freeze();
        await driver.push('a', record({}, 'a plain'), 0);
        await driver.push('b', record({}, 'b plain'), 0);
        await driver.push('b', record({ priority: 7 }, 'b high'), 0, { priority: 7 });
        await driver.push('b', record({}, 'b delayed'), 5);
        clock.travel({ seconds: 6 });
        await ruin(context, wrong('b')[kind]);
        const before = await dump(context);

        await expect(driver.reserve(['b'])).rejects.toThrow(refused);
        // The queue `a` comes first in the round: it is not claimed or migrated before `b` refuses.
        await expect(driver.reserveAny!()).rejects.toThrow(refused);
        expect(await dump(context)).toEqual(before);
        await context.command('DEL', context.key(wrong('b')[kind]));
        expect(labelOf(await driver.reserve(['a']))).toBe('a plain');
      });
    });

    it.each(forPush)('writes nothing when push finds %s of another type', async (kind) => {
      await withRedis(async (context) => {
        await context.driver.push('a', record({}, 'a plain'), 0);
        await ruin(context, wrong('b')[kind]);
        const before = await dump(context);

        await expect(context.driver.push('b', record({ priority: 3 }, 'b'), 0, { priority: 3 })).rejects.toThrow(refused);
        expect(await dump(context)).toEqual(before);
      });
    });

    it.each(forPush)('queues none of the entries of pushMany when one finds %s of another type', async (kind) => {
      await withRedis(async (context) => {
        await ruin(context, wrong('b')[kind]);
        const before = await dump(context);
        const entries = [
          { queue: 'a', payload: record({}, 'plain'), delaySeconds: 0 },
          { queue: 'b', payload: record({ priority: 4 }, 'four'), delaySeconds: 0, priority: 4 },
        ];

        await expect(context.driver.pushMany!(entries)).rejects.toThrow(refused);
        expect(await dump(context)).toEqual(before);
      });
    });

    it.each(forPush)('keeps the claim and queues no successor when an acknowledgement finds %s of another type', async (kind) => {
      await withRedis(async (context) => {
        await context.driver.push('a', record({}, 'seed'), 0);
        const seed = (await context.driver.reserve(['a']))!;

        await ruin(context, wrong('b')[kind]);
        const before = await dump(context);
        const successors = [
          { queue: 'a', payload: record({}, 'one'), delaySeconds: 0 },
          { queue: 'b', payload: record({ priority: 3 }, 'two'), delaySeconds: 0, priority: 3 },
        ];

        await expect(context.driver.ack(seed, successors)).rejects.toThrow(refused);
        expect(await dump(context)).toEqual(before);
        expect(await context.command('ZCARD', context.key('queues:a:reserved'))).toBe(1);
        await context.command('DEL', context.key(wrong('b')[kind]));
        expect(await context.driver.ack(seed)).toBe(true);
      });
    });

    it.each(['the list', 'the priority set', 'the delayed set'] as Kind[])(
      'removes nothing when clear finds %s of another type',
      async (kind) => {
        await withRedis(async (context) => {
          const { driver, clock } = context;

          clock.freeze();
          await driver.push('b', record({}, 'b plain'), 0);
          await driver.push('b', record({ priority: 7 }, 'b high'), 0, { priority: 7 });
          await driver.push('b', record({}, 'b delayed'), 5);
          await ruin(context, wrong('b')[kind]);
          const before = await dump(context);

          await expect(driver.clear!('b')).rejects.toThrow(refused);
          expect(await dump(context)).toEqual(before);
        });
      },
    );

    it.each(forRelease)('keeps the claim when a release finds %s of another type', async (kind) => {
      await withRedis(async (context) => {
        await context.driver.push('a', record({}, 'seed'), 0);
        const seed = (await context.driver.reserve(['a']))!;

        await ruin(context, wrong('a')[kind]);
        const before = await dump(context);

        await expect(context.driver.release(seed, 0)).rejects.toThrow(refused);
        expect(await dump(context)).toEqual(before);
        await context.command('DEL', context.key(wrong('a')[kind]));
        expect(await context.driver.release(seed, 0)).toBe(true);
      });
    });
  });

  it.skipIf(!REDIS_URL)('clear empties the priority set and leaves the claimed set as it was', async () => {
    await withRedis(async ({ driver, command, key }) => {
      await driver.push('c', record({ priority: -4 }, 'claimed'), 0, { priority: -4 });
      const claimed = (await driver.reserve(['c']))!;

      await driver.push('c', record({ priority: -4 }, 'urgent'), 0, { priority: -4 });
      await driver.push('c', record({ priority: 6 }, 'late'), 0, { priority: 6 });
      await driver.push('c', record({}, 'plain'), 0);
      const reserved = await command('ZRANGE', key('queues:c:reserved'), 0, -1, 'WITHSCORES');
      const marker = await command('ZRANGE', key('queues-wake:c'), 0, -1, 'WITHSCORES');

      expect(await driver.clear!('c')).toBe(3);
      expect(await command('EXISTS', key('queues-priority:c'), key('queues:c'), key('queues:c:delayed'))).toBe(0);
      expect(await command('ZRANGE', key('queues:c:reserved'), 0, -1, 'WITHSCORES')).toEqual(reserved);
      // The index entry and the wake marker stay.
      expect(await command('SISMEMBER', key('queues'), 'c')).toBe(1);
      expect(await command('ZRANGE', key('queues-wake:c'), 0, -1, 'WITHSCORES')).toEqual(marker);
      expect(await driver.ack(claimed)).toBe(true);
    });
  });

  it.skipIf(!REDIS_URL)('lists a queue that holds priority jobs only, and takes it in reserveAny', async () => {
    await withRedis(async ({ driver, command, key }) => {
      await driver.push('only-priority', record({ priority: 2 }, 'p'), 0, { priority: 2 });
      expect(await command('ZCARD', key('queues-priority:only-priority'))).toBe(1);
      expect(await command('LLEN', key('queues:only-priority'))).toBe(0);
      expect(await driver.queues()).toEqual(['only-priority']);
      expect(labelOf(await driver.reserveAny!())).toBe('p');
    });
  });

  // What a worker of the release before does: it knows the list and the delayed set, and a member of the format that did not change.
  it.skipIf(!REDIS_URL)(
    'runs a job that another process queued with a plain RPUSH of a member of the stored format',
    async () => {
      await withRedis(async ({ driver, command, key }) => {
        const member = readFileSync(new URL('../__fixtures__/formats/redis-member/v1.txt', import.meta.url), 'utf8').trim();

        await command('RPUSH', key('queues:default'), member);
        await command('SADD', key('queues'), 'default');
        const job = await driver.reserve(['default']);

        expect(job).toMatchObject({ id: '5b0e1c2a-7d3f-4e9b-8a61-2c4d6e8f0a13', queue: 'default', attempts: 2 });
        expect(await driver.size('default')).toBe(1);
        expect(await driver.ack(job!)).toBe(true);
        expect(await driver.size('default')).toBe(0);
      });
    },
  );

  it.skipIf(!REDIS_URL)('still refuses a queue named like the keys of another, and creates none of its keys', async () => {
    await withRedis(async ({ driver, command, key }) => {
      await expect(driver.push('a:reserved', record({ priority: 1 }), 0, { priority: 1 })).rejects.toThrow(/ends in ":reserved"/);
      await expect(driver.reserve(['a:reserved'])).rejects.toThrow(/ends in ":reserved"/);
      expect(await command<string[]>('KEYS', key('*'))).toEqual([]);
    });
  });
});

describe('the batches and results of a redis queue', () => {
  // Needs Redis (`pnpm test:redis`). Every test has the keys of its own prefix, dropped at the end.
  const FORMAT = JSON.parse(readFileSync(new URL('../__fixtures__/formats/redis-batch/v1.json', import.meta.url), 'utf8')) as {
    batch: string;
    members: string[];
    failedJob: string;
    afterCreate: { hash: Record<string, string>; members: Record<string, string>; order: string[] };
    midway: { hash: Record<string, string>; failed: Record<string, string>; members: Record<string, string>; order: string[] };
    result: { id: string; value: string; expiresAt: number; stored: string };
  };

  type Command = <T>(...command: (string | number)[]) => Promise<T>;
  interface Context {
    readonly queue: Awaited<ReturnType<typeof queueUnderTest>>;
    readonly driver: RedisQueueDriver;
    readonly composition: QueueComposition;
    readonly command: Command;
    readonly key: (name: string) => string;
    readonly prefix: string;
  }

  async function withBatches(test: (context: Context) => Promise<void>): Promise<void> {
    const queue = await queueUnderTest('redis');

    if (queue.target.kind !== 'redis') throw new Error('expected a redis target');
    const raw = redisConnections(REDIS_URL!, queue.target.prefix);

    try {
      queue.clock.freeze(1_790_000_000_000);
      const composition = (await queue.driver.composition!())!;

      await test({
        queue,
        driver: queue.driver as RedisQueueDriver,
        composition,
        command: <T>(...command: (string | number)[]) => raw.get().command<T>(command.map(String)),
        key: (name) => raw.get().key(name),
        prefix: queue.target.prefix,
      });
    } finally {
      await raw.close();
      await queue.close();
    }
  }

  const record = (label: string, data: unknown = { label }) =>
    JSON.stringify({
      v: 1,
      uuid: crypto.randomUUID(),
      job: 'test.welcome',
      data,
      tries: 1,
      backoff: [],
      dispatchedAt: 1_790_000_000_000,
      label,
    });
  const continuation = (label: string, data?: unknown) => ({ queue: 'follow', payload: record(label, data) });
  const queueOf = (member: string) => `member:${member}`;
  const settle = (batch: string, member: string, outcome: 'succeeded' | 'skipped' | 'failed') => ({
    batch: { id: batch, member, outcome, job: member },
  });

  /** A batch of `total` jobs, each on a queue of its own; `then`, `catch` and `finally` (or the parent of a flow) wait on the queue `follow`. */
  async function createBatch(
    context: Context,
    options: { kind?: 'batch' | 'flow'; total: number; allowFailures?: boolean; name?: string; data?: unknown },
  ): Promise<{ id: string; members: string[] }> {
    const id = crypto.randomUUID();
    const members = Array.from({ length: options.total }, () => crypto.randomUUID());
    const shared = {
      id,
      total: options.total,
      allowFailures: options.allowFailures ?? false,
      ...(options.name === undefined ? {} : { name: options.name }),
    };
    const batch: NewBatch =
      options.kind === 'flow'
        ? {
            ...shared,
            kind: 'flow',
            members: members.map((member) => ({ id: member, job: 'test.child' })),
            parent: continuation('parent', options.data),
          }
        : {
            ...shared,
            kind: 'batch',
            // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded
            then: continuation('then', options.data),
            catch: continuation('catch', options.data),
            finally: continuation('finally', options.data),
          };

    await context.composition.create(
      [batch],
      members.map((member) => ({ queue: queueOf(member), payload: JSON.stringify({ member }), delaySeconds: 0 })),
    );

    return { id, members };
  }

  async function claim(context: Context, member: string): Promise<ReservedJob> {
    const job = await context.driver.reserve([queueOf(member)]);

    if (!job) throw new Error(`No job of member ${member}.`);

    return job;
  }

  /** The records waiting on `follow`, taken off the queue. */
  async function followed(context: Context): Promise<string[]> {
    const payloads: string[] = [];

    for (let job = await context.driver.reserve(['follow']); job; job = await context.driver.reserve(['follow'])) {
      payloads.push(job.payload);
      await context.driver.ack(job);
    }

    return payloads;
  }

  const labels = (payloads: readonly string[]) => payloads.map((payload) => (JSON.parse(payload) as { label: string }).label);

  it.skipIf(!REDIS_URL)(
    'returns the results of a flow in the order of its members although another worker prunes the flow right after they were read',
    async () => {
      await withBatches(async (context) => {
        const { id, members } = await createBatch(context, { kind: 'flow', total: 8 });
        const expiresAt = context.queue.clock.now() + 60_000;

        // A fixed shuffle: a hash that was written in this order returns it, and the member list is the only thing that says better.
        for (const index of [5, 2, 7, 0, 3, 6, 1, 4]) {
          const member = members[index]!;
          const result = { id: member, job: 'test.child', value: JSON.stringify({ v: 1, data: member }), expiresAt, batch: id };

          expect(await context.driver.ack(await claim(context, member), [], { ...settle(id, member, 'succeeded'), result })).toBe(
            true,
          );
        }

        // The same queue through a connection that prunes the finished flow as soon as the script that reads its results has answered.
        const raw = redisConnections(REDIS_URL!, context.prefix);

        try {
          const real = raw.get();
          let pruned = 0;
          const connection = new Proxy(real, {
            get(target, property) {
              if (property === 'run') {
                return async (script: { name: string }, keys: readonly string[], args?: readonly (string | number)[]) => {
                  const answer = await (target.run as (...given: unknown[]) => Promise<unknown>)(script, keys, args);

                  if (script.name === 'queue.batch-results') {
                    pruned += (
                      await context.composition.prune({
                        now: context.queue.clock.now(),
                        unfinishedBefore: context.queue.clock.now() + 1,
                      })
                    ).batches;
                  }

                  return answer;
                };
              }

              const value = Reflect.get(target, property, target) as unknown;

              return typeof value === 'function' ? (value as (...given: unknown[]) => unknown).bind(target) : value;
            },
          });
          const store = (await new RedisQueueDriver(connection, {
            retryAfterSeconds: 90,
            clock: context.queue.clock,
          }).composition())!;

          expect((await store.results(id)).map((result) => result.id)).toEqual(members);
          // The flow was gone by the time the call returned: the pruning did happen between the reading and the end of the call.
          expect(pruned).toBe(1);
          expect(await context.composition.find(id)).toBeUndefined();
        } finally {
          await raw.close();
        }
      });
    },
  );

  /** Every key of the prefix with its type and content: what a refused script must leave as it was. */
  async function snapshot({ command, prefix }: Context): Promise<unknown[]> {
    const keys = (await command<string[]>('KEYS', `${prefix}*`)).toSorted();

    return Promise.all(
      keys.map(async (name) => {
        const type = await command<string>('TYPE', name);

        if (type === 'string') return [name, type, await command('GET', name)];
        if (type === 'list') return [name, type, await command('LRANGE', name, 0, -1)];
        if (type === 'set') return [name, type, (await command<string[]>('SMEMBERS', name)).toSorted()];
        if (type === 'zset') return [name, type, await command('ZRANGE', name, 0, -1, 'WITHSCORES')];
        const fields = (await command<string[]>('HKEYS', name)).toSorted();

        return [name, type, await Promise.all(fields.map(async (field) => [field, await command('HGET', name, field)]))];
      }),
    );
  }

  async function hash(context: Context, name: string): Promise<Record<string, string>> {
    const fields = await context.command<string[]>('HKEYS', context.key(name));

    return Object.fromEntries(
      await Promise.all(
        fields.map(async (field) => [field, await context.command<string>('HGET', context.key(name), field)] as const),
      ),
    );
  }

  it.skipIf(!REDIS_URL)('queues then and finally exactly once when twenty jobs end at the same time', async () => {
    await withBatches(async (context) => {
      const { id, members } = await createBatch(context, { total: 20 });
      const jobs = await Promise.all(members.map((member) => claim(context, member)));
      const outcomes = await Promise.all(
        jobs.map((job, n) => context.driver.ack(job, undefined, settle(id, members[n]!, 'succeeded'))),
      );

      expect(outcomes.every(Boolean)).toBe(true);
      expect(await context.driver.size('follow')).toBe(2);
      expect(labels(await followed(context))).toEqual(['then', 'finally']);
      expect(await context.composition.find(id)).toMatchObject({
        pendingJobs: 0,
        failedJobs: 0,
        finishedAt: context.queue.clock.now(),
      });
    });
  });

  it.skipIf(!REDIS_URL)('queues catch and finally exactly once when twenty jobs fail at the same time', async () => {
    await withBatches(async (context) => {
      const { id, members } = await createBatch(context, { total: 20, allowFailures: true });
      const jobs = await Promise.all(members.map((member) => claim(context, member)));

      await Promise.all(jobs.map((job, n) => context.driver.fail(job, settle(id, members[n]!, 'failed'))));
      expect(labels(await followed(context)).toSorted()).toEqual(['catch', 'finally']);
      expect(await context.composition.find(id)).toMatchObject({ pendingJobs: 20, failedJobs: 20 });
    });
  });

  it.skipIf(!REDIS_URL)('queues the parent of a flow exactly once when its children end at the same time', async () => {
    await withBatches(async (context) => {
      const { id, members } = await createBatch(context, { kind: 'flow', total: 20 });
      const jobs = await Promise.all(members.map((member) => claim(context, member)));

      await Promise.all(jobs.map((job, n) => context.driver.ack(job, undefined, settle(id, members[n]!, 'succeeded'))));
      expect(labels(await followed(context))).toEqual(['parent']);
    });
  });

  it.skipIf(!REDIS_URL)(
    'writes availableAt in front of a continuation and leaves an availableAt inside its data alone',
    async () => {
      await withBatches(async (context) => {
        const data = { availableAt: 5, note: '"availableAt":9', nested: { availableAt: [1] } };
        const { id, members } = await createBatch(context, { total: 1, data });

        await context.driver.ack(await claim(context, members[0]!), undefined, settle(id, members[0]!, 'succeeded'));
        const [payload] = await followed(context);
        const now = context.queue.clock.now();

        expect(payload!.startsWith(`{"availableAt":${now},"v":1,`)).toBe(true);
        const parsed = parseRecord(payload!);

        expect(parsed.kind).toBe('record');
        expect(parsed.kind === 'record' && parsed.record).toMatchObject({ availableAt: now, data });
        // The rest of the text is what the batch was given, byte for byte.
        expect(payload!.slice(`{"availableAt":${now},`.length)).toBe(
          record('then', data)
            .replace(/"uuid":"[^"]+"/, `"uuid":"${(JSON.parse(payload!) as { uuid: string }).uuid}"`)
            .slice(1),
        );
      });
    },
  );

  it.skipIf(!REDIS_URL)(
    'refuses a continuation whose payload the script could not give an availableAt, and writes nothing',
    async () => {
      await withBatches(async (context) => {
        const refused = [
          '[{"v":1}]',
          ' {"v":1}',
          '{}',
          '{ }',
          '',
          'not json',
          '{"v":1,"availableAt":5}',
          '{"availableAt":5}',
          '{"v":1,"\\u0061vailableAt":5}',
          '{"v":1,"data":{}, "availableAt":null}',
          '"{"',
          '{"v":1',
        ];

        for (const payload of refused) {
          const batch: NewBatch = {
            id: crypto.randomUUID(),
            kind: 'batch',
            total: 0,
            allowFailures: false,
            finally: { queue: 'follow', payload },
          };

          await expect(context.composition.create([batch], []), JSON.stringify(payload)).rejects.toThrow(
            /payload of a continuation/,
          );
        }

        expect(await context.command<string[]>('KEYS', `${context.prefix}*`)).toEqual([]);
        const ok: NewBatch = {
          id: crypto.randomUUID(),
          kind: 'batch',
          total: 0,
          allowFailures: false,
          finally: { queue: 'follow', payload: '{"v":1,"data":{"availableAt":5}}' },
        };

        await context.composition.create([ok], []);
        expect(JSON.parse((await followed(context))[0]!)).toEqual({
          availableAt: context.queue.clock.now(),
          v: 1,
          data: { availableAt: 5 },
        });
      });
    },
  );

  it.skipIf(!REDIS_URL)('keeps a result for as long as it lives, and writes no key for one that expired already', async () => {
    await withBatches(async (context) => {
      const loose = async (id: string, expiresAt: number) => {
        await context.driver.push('loose', '{}', 0);
        await context.driver.ack((await context.driver.reserve(['loose']))!, undefined, {
          result: { id, job: 'test.child', value: '{"v":1,"data":1}', expiresAt },
        });
      };
      const now = context.queue.clock.now();
      const living = crypto.randomUUID();
      const lapsed = crypto.randomUUID();

      await loose(living, now + 60_000);
      await loose(lapsed, now);
      const life = await context.command<number>('PTTL', context.key(`queues-result:${living}`));

      expect(life).toBeGreaterThan(0);
      expect(life).toBeLessThanOrEqual(60_000 + 1000);
      expect(await context.composition.result(living)).toMatchObject({ id: living, expiresAt: now + 60_000 });
      // A time of 0 or less is no valid PX: the result is listed so that a prune counts it, and no key exists.
      expect(await context.command<number>('EXISTS', context.key(`queues-result:${lapsed}`))).toBe(0);
      expect(Number(await context.command<string>('ZSCORE', context.key('queues-results'), lapsed))).toBe(now);
      expect(await context.composition.result(lapsed)).toBeUndefined();
      expect(await context.composition.prune({ now })).toEqual({ batches: 0, results: 1 });
      expect(await context.command<number>('EXISTS', context.key(`queues-result:${living}`))).toBe(1);
    });
  });

  it.skipIf(!REDIS_URL)(
    'keeps the result of a flow member in the flow, and every other result in the index of results',
    async () => {
      await withBatches(async (context) => {
        const flow = await createBatch(context, { kind: 'flow', total: 1 });
        const plain = await createBatch(context, { total: 1 });
        const expiresAt = context.queue.clock.now() + 1000;
        const result = (id: string) => ({ id, job: 'test.child', value: '{"v":1,"data":1}', expiresAt });

        await context.driver.ack(await claim(context, flow.members[0]!), undefined, {
          ...settle(flow.id, flow.members[0]!, 'succeeded'),
          result: result(flow.members[0]!),
        });
        await context.driver.ack(await claim(context, plain.members[0]!), undefined, {
          ...settle(plain.id, plain.members[0]!, 'succeeded'),
          result: result(plain.members[0]!),
        });
        expect(await context.command<number>('HEXISTS', context.key(`queues-batch:${flow.id}:results`), flow.members[0]!)).toBe(
          1,
        );
        expect(await context.command<string | null>('ZSCORE', context.key('queues-results'), flow.members[0]!)).toBeNull();
        expect(await context.command<number>('EXISTS', context.key(`queues-batch:${plain.id}:results`))).toBe(0);
        expect(Number(await context.command<string>('ZSCORE', context.key('queues-results'), plain.members[0]!))).toBe(expiresAt);
        // The flow's result outlives its expiry until the flow is pruned; then it goes with it.
        context.queue.clock.travel({ seconds: 3600 });
        const now = context.queue.clock.now();

        expect(await context.composition.prune({ now })).toEqual({ batches: 0, results: 1 });
        expect(await context.composition.results(flow.id)).toHaveLength(1);
        expect(await context.composition.prune({ now, unfinishedBefore: now + 1, finishedBefore: now + 1 })).toEqual({
          batches: 2,
          results: 1,
        });
        expect(await context.command<string[]>('KEYS', `${context.prefix}queues-batch*`)).toEqual([]);
        expect(await context.command<string[]>('KEYS', `${context.prefix}queues-result:*`)).toEqual([]);
      });
    },
  );

  it.skipIf(!REDIS_URL)('writes the form of the stored batch of the fixture', async () => {
    await withBatches(async (context) => {
      const { batch, members, afterCreate } = FORMAT;
      const parent = afterCreate.hash['parent.payload']!;

      await context.composition.create(
        [
          {
            id: batch,
            kind: 'flow',
            name: afterCreate.hash.name!,
            total: 3,
            allowFailures: true,
            members: members.map((id) => ({ id, job: 'test.child' })),
            parent: { queue: 'default', payload: parent, priority: -5 },
          },
        ],
        [],
      );
      expect(await hash(context, `queues-batch:${batch}`)).toEqual(afterCreate.hash);
      expect(await hash(context, `queues-batch-members:${batch}`)).toEqual(afterCreate.members);
      expect(await context.command<string[]>('LRANGE', context.key(`queues-batch:${batch}:order`), 0, -1)).toEqual(
        afterCreate.order,
      );
      expect(Number(await context.command<string>('ZSCORE', context.key('queues-batches'), batch))).toBe(
        Number(afterCreate.hash.created),
      );
      // A first failure and a success change the counters, the member states and the failed hash, and nothing else.
      await context.driver.fail(
        await (async () => {
          await context.driver.push(queueOf(members[1]!), '{}', 0);

          return (await context.driver.reserve([queueOf(members[1]!)]))!;
        })(),
        settle(batch, members[1]!, 'failed'),
      );
      await context.driver.push(queueOf(members[2]!), '{}', 0);
      await context.driver.ack(
        (await context.driver.reserve([queueOf(members[2]!)]))!,
        undefined,
        settle(batch, members[2]!, 'succeeded'),
      );
      expect(await hash(context, `queues-batch:${batch}`)).toEqual({ ...FORMAT.midway.hash, failed: '1', pending: '2' });
      expect(await hash(context, `queues-batch-members:${batch}`)).toEqual({
        ...FORMAT.midway.members,
        [members[1]!]: `failed:${members[1]}`,
      });
      expect(await hash(context, `queues-batch:${batch}:failed`)).toEqual({ [members[1]!]: members[1]! });
    });
  });

  it.skipIf(!REDIS_URL)(
    'reads the stored batch of the fixture, counts on from it and refuses another format version',
    async () => {
      await withBatches(async (context) => {
        const { batch, members, midway, failedJob } = FORMAT;
        const { command, key } = context;

        await command('HSET', key(`queues-batch:${batch}`), ...Object.entries(midway.hash).flat());
        await command('HSET', key(`queues-batch:${batch}:failed`), ...Object.entries(midway.failed).flat());
        await command('HSET', key(`queues-batch-members:${batch}`), ...Object.entries(midway.members).flat());
        await command('RPUSH', key(`queues-batch:${batch}:order`), ...midway.order);
        await command('ZADD', key('queues-batches'), midway.hash.created!, batch);
        expect(await context.composition.find(batch)).toEqual({
          v: 1,
          id: batch,
          kind: 'flow',
          name: 'import:customers 日本',
          totalJobs: 3,
          pendingJobs: 2,
          failedJobs: 1,
          failedJobIds: [failedJob],
          allowFailures: true,
          members: members.map((id) => ({
            id,
            job: 'test.child',
            state: midway.members[id] === 'done' ? 'done' : midway.members[id]?.startsWith('failed:') ? 'failed' : 'pending',
          })),
          createdAt: 1_790_000_000_000,
        });
        // The pending member succeeds: every job that is left has failed, so the flow, which goes on after a failure, queues its parent with the priority it was stored with.
        await context.driver.push(queueOf(members[0]!), '{}', 0);
        await context.driver.ack(
          (await context.driver.reserve([queueOf(members[0]!)]))!,
          undefined,
          settle(batch, members[0]!, 'succeeded'),
        );
        expect(await context.driver.size('default')).toBe(1);
        expect(await command<number>('ZCARD', key('queues-priority:default'))).toBe(1);
        const [queuedEntry] = await command<[string, number | string][]>(
          'ZRANGE',
          key('queues-priority:default'),
          0,
          -1,
          'WITHSCORES',
        );
        const [queued, score] = queuedEntry!;
        const at = context.queue.clock.now();

        expect(Number(score)).toBe(-5 * 2 ** 42 + at);
        expect(queued!).toMatch(new RegExp(`^[0-9a-f-]{36}:0:\\{"availableAt":${at},"v":1,`));
        expect(await command<number>('HEXISTS', key(`queues-batch:${batch}`), 'parent.queue')).toBe(0);
        // The failed one was retried and succeeds: its failure is taken back, and the parent is not queued again.
        await context.driver.push(queueOf(members[1]!), '{}', 0);
        await context.driver.ack(
          (await context.driver.reserve([queueOf(members[1]!)]))!,
          undefined,
          settle(batch, members[1]!, 'succeeded'),
        );
        expect(await context.driver.size('default')).toBe(1);
        expect(await context.composition.find(batch)).toMatchObject({ pendingJobs: 0, failedJobs: 0, failedJobIds: [] });

        await command('HSET', key(`queues-batch:${batch}`), 'v', '2');
        await expect(context.composition.find(batch)).rejects.toThrow(/format version is 2/);
      });
    },
  );

  it.skipIf(!REDIS_URL)('reads and writes the result under the key of the fixture', async () => {
    await withBatches(async (context) => {
      const { batch, members, result } = FORMAT;

      await context.composition.create(
        [
          {
            id: batch,
            kind: 'flow',
            total: 3,
            allowFailures: true,
            members: members.map((id) => ({ id, job: 'test.child' })),
            parent: { queue: 'default', payload: FORMAT.afterCreate.hash['parent.payload']! },
          },
        ],
        [],
      );
      await context.driver.push(queueOf(result.id), '{}', 0);
      await context.driver.ack((await context.driver.reserve([queueOf(result.id)]))!, undefined, {
        ...settle(batch, result.id, 'succeeded'),
        result: { id: result.id, job: 'test.child', value: result.value, expiresAt: result.expiresAt },
      });
      expect(await context.command<string>('GET', context.key(`queues-result:${result.id}`))).toBe(result.stored);
      expect(await context.command<string>('HGET', context.key(`queues-batch:${batch}:results`), result.id)).toBe(
        `${result.expiresAt} ${result.stored}`,
      );
      expect(await context.composition.result(result.id)).toEqual({
        id: result.id,
        job: 'test.child',
        value: result.value,
        expiresAt: result.expiresAt,
        batch,
      });
      // Another version of the stored result is never read.
      await context.command('SET', context.key(`queues-result:${result.id}`), result.stored.replace('{"v":1,', '{"v":2,'));
      expect(await context.composition.result(result.id)).toBeUndefined();
    });
  });

  it.skipIf(!REDIS_URL)('keeps the name of a batch as it was given', async () => {
    await withBatches(async (context) => {
      for (const name of [
        'import:customers 日本 ☃',
        'a "quoted"\\name\nwith a line',
        'x:delayed',
        ' leading and trailing ',
        'queues:x',
      ]) {
        const { id } = await createBatch(context, { total: 1, name });

        expect((await context.composition.find(id))?.name).toBe(name);
        expect(await context.command<string>('HGET', context.key(`queues-batch:${id}`), 'name')).toBe(name);
      }
    });
  });

  it.skipIf(!REDIS_URL)(
    'shares no key with a queue: a queue called x, batch or batches and a batch live side by side',
    async () => {
      await withBatches(async (context) => {
        const { id, members } = await createBatch(context, { total: 2 });
        const names = [
          'x',
          'batch',
          'batches',
          'result',
          `batch:${id}`,
          `-batch:${id}`,
          `result:${members[0]}`,
          `batch-members:${id}`,
        ];

        for (const name of names) await context.driver.push(name, '{}', 0);
        const everyQueue = [...names, ...members.map(queueOf)].toSorted();

        expect(await context.driver.queues()).toEqual(everyQueue);
        for (const name of names) expect(await context.driver.size(name)).toBe(1);
        expect(await context.composition.find(id)).toMatchObject({ totalJobs: 2, pendingJobs: 2 });
        const keysOf = async () =>
          (await context.command<string[]>('KEYS', `${context.prefix}*`)).map((name) => name.slice(context.prefix.length));

        // The batch wrote under names that are no queue's: the lists of the queues are the lists of the queues alone.
        expect((await keysOf()).filter((name) => name.startsWith('queues-batch')).toSorted()).toEqual([
          `queues-batch:${id}`,
          'queues-batches',
        ]);
        for (const member of members)
          await context.driver.ack(await claim(context, member), undefined, settle(id, member, 'succeeded'));
        expect((await keysOf()).filter((name) => name.startsWith('queues-batch')).toSorted()).toEqual([
          `queues-batch-members:${id}`,
          `queues-batch:${id}`,
          'queues-batches',
        ]);
        const lists = (await keysOf()).filter(
          (name) => name.startsWith('queues:') && !name.endsWith(':reserved') && !name.endsWith(':delayed'),
        );

        expect(lists.toSorted()).toEqual([...names, 'follow'].map((name) => `queues:${name}`).toSorted());
        expect(labels(await followed(context))).toEqual(['then', 'finally']);
        for (const name of names) expect(await context.driver.size(name)).toBe(1);
      });
    },
  );

  it.skipIf(!REDIS_URL)(
    'refuses a stored batch of another format version and a member state it does not know, and writes nothing',
    async () => {
      await withBatches(async (context) => {
        const plants: [string, 'batch' | 'flow', (id: string, member: string) => Promise<unknown>][] = [
          ['another version', 'flow', (id) => context.command('HSET', context.key(`queues-batch:${id}`), 'v', '2')],
          ['no version', 'batch', (id) => context.command('HDEL', context.key(`queues-batch:${id}`), 'v')],
          ['a version written as text', 'batch', (id) => context.command('HSET', context.key(`queues-batch:${id}`), 'v', '"1"')],
          [
            'more failed jobs than pending',
            'batch',
            (id) => context.command('HSET', context.key(`queues-batch:${id}`), 'pending', '1', 'failed', '2'),
          ],
          [
            'a count that is no number',
            'flow',
            (id) => context.command('HSET', context.key(`queues-batch:${id}`), 'pending', '1e3'),
          ],
          [
            'a state of a flow member that no release writes',
            'flow',
            (id, member) => context.command('HSET', context.key(`queues-batch-members:${id}`), member, 'running'),
          ],
          [
            'a state of a batch member that no release writes',
            'batch',
            (id, member) => context.command('HSET', context.key(`queues-batch-members:${id}`), member, 'running'),
          ],
          [
            'a failed member without a job id',
            'batch',
            (id, member) => context.command('HSET', context.key(`queues-batch-members:${id}`), member, 'failed:'),
          ],
          [
            'a failed member with a job that is no id',
            'flow',
            (id, member) => context.command('HSET', context.key(`queues-batch-members:${id}`), member, 'failed:../x'),
          ],
        ];

        for (const [what, kind, plant] of plants) {
          const { id, members } = await createBatch(context, { kind, total: 2, allowFailures: true });

          await plant(id, members[0]!);
          const job = await claim(context, members[0]!);
          const before = await snapshot(context);
          const result = { id: members[0]!, job: 'test.child', value: '{}', expiresAt: context.queue.clock.now() + 1000 };

          await expect(
            context.driver.ack(job, [{ queue: 'chained', payload: '{}', delaySeconds: 0 }], {
              ...settle(id, members[0]!, 'succeeded'),
              result,
            }),
            what,
          ).rejects.toThrow(BatchRefusedError);
          await expect(context.driver.fail(job, { ...settle(id, members[0]!, 'failed'), result }), what).rejects.toThrow(
            BatchRefusedError,
          );
          expect(await snapshot(context), what).toEqual(before);
          expect(await context.driver.size('chained'), what).toBe(0);
        }
      });
    },
  );

  it.skipIf(!REDIS_URL)(
    'refuses a cancel, an add and a read of a batch of another format version, and writes nothing',
    async () => {
      await withBatches(async (context) => {
        const flow = await createBatch(context, { kind: 'flow', total: 1 });

        await context.command('HSET', context.key(`queues-batch:${flow.id}`), 'v', '2');
        const before = await snapshot(context);

        await expect(context.composition.cancel(flow.id)).rejects.toThrow(QueueError);
        await expect(context.composition.add(flow.id, [{ queue: 'late', payload: '{}', delaySeconds: 0 }])).rejects.toThrow(
          QueueError,
        );
        await expect(context.composition.results(flow.id)).rejects.toThrow(QueueError);
        await expect(context.composition.find(flow.id)).rejects.toThrow(QueueError);
        expect(await snapshot(context)).toEqual(before);
      });
    },
  );

  it.skipIf(!REDIS_URL)(
    'refuses a settlement when a key of the batch holds a value of another type, and leaves the claim',
    async () => {
      await withBatches(async (context) => {
        const { id, members } = await createBatch(context, { total: 1 });
        const job = await claim(context, members[0]!);

        await context.command('DEL', context.key(`queues-batch-members:${id}`));
        await context.command('SET', context.key(`queues-batch-members:${id}`), 'text');
        const before = await snapshot(context);

        await expect(context.driver.ack(job, undefined, settle(id, members[0]!, 'succeeded'))).rejects.toThrow(/another type/);
        await expect(context.driver.fail(job, settle(id, members[0]!, 'failed'))).rejects.toThrow(/another type/);
        expect(await snapshot(context)).toEqual(before);
        expect(await context.command<number>('ZCARD', context.key(`queues:${queueOf(members[0]!)}:reserved`))).toBe(1);
      });
    },
  );

  it.skipIf(!REDIS_URL)('prunes in pages: batches that stay do not hide the ones behind them', async () => {
    await withBatches(async (context) => {
      const { clock } = context.queue;
      const kept = Array.from({ length: 150 }, () => ({
        id: crypto.randomUUID(),
        kind: 'batch' as const,
        total: 1,
        allowFailures: false,
      }));

      await context.composition.create(kept, []);
      clock.travel({ seconds: 1 });
      const due = Array.from({ length: 120 }, () => ({
        id: crypto.randomUUID(),
        kind: 'batch' as const,
        total: 0,
        allowFailures: false,
      }));

      await context.composition.create(due, []);
      await followed(context);
      clock.travel({ seconds: 10 });
      const now = clock.now();

      expect(await context.composition.prune({ now, finishedBefore: now })).toEqual({ batches: 120, results: 0 });
      expect(await context.command<number>('ZCARD', context.key('queues-batches'))).toBe(150);
      expect(await context.command<string[]>('KEYS', context.key(`queues-batch:${due[0]!.id}*`))).toEqual([]);
      expect(await context.composition.prune({ now, unfinishedBefore: now })).toEqual({ batches: 150, results: 0 });
      expect(await context.command<string[]>('KEYS', context.key('queues-batch*'))).toEqual([]);
    });
  });

  it.skipIf(!REDIS_URL)(
    'leaves the batch index entry of a batch that is gone out of the index, and a batch of another format version in it',
    async () => {
      await withBatches(async (context) => {
        const gone = crypto.randomUUID();

        await context.command('ZADD', context.key('queues-batches'), context.queue.clock.now(), gone);
        await context.command('ZADD', context.key('queues-batches'), context.queue.clock.now(), 'not an id');
        const foreign = await createBatch(context, { total: 1 });

        await context.command('HSET', context.key(`queues-batch:${foreign.id}`), 'v', '3');
        const now = context.queue.clock.now() + 1000;

        expect(
          await context.composition.prune({ now, unfinishedBefore: now, finishedBefore: now, cancelledBefore: now }),
        ).toEqual({ batches: 0, results: 0 });
        expect((await context.command<string[]>('ZRANGE', context.key('queues-batches'), 0, -1)).toSorted()).toEqual(
          [foreign.id, 'not an id'].toSorted(),
        );
      });
    },
  );

  it.skipIf(!REDIS_URL)(
    'counts every job once when twenty acknowledgements come from two drivers on separate connections',
    async () => {
      await withBatches(async (context) => {
        const other = redisConnections(REDIS_URL!, context.prefix);

        try {
          const second = new RedisQueueDriver(other.get(), { retryAfterSeconds: 90, clock: context.queue.clock });
          const { id, members } = await createBatch(context, { total: 20 });
          const jobs = await Promise.all(members.map((member) => claim(context, member)));

          await Promise.all(
            jobs.map((job, n) =>
              (n % 2 === 0 ? context.driver : second).ack(job, undefined, settle(id, members[n]!, 'succeeded')),
            ),
          );
          expect(labels(await followed(context))).toEqual(['then', 'finally']);
          expect(await context.composition.find(id)).toMatchObject({ pendingJobs: 0 });
        } finally {
          await other.close();
        }
      });
    },
  );

  it.skipIf(!REDIS_URL)(
    'settles with a chain, a result and the continuations in one call, and writes none of it for a stale claim',
    async () => {
      await withBatches(async (context) => {
        const { id, members } = await createBatch(context, { total: 2 });
        const chained = [{ queue: 'chained', payload: '{}', priority: 5, delaySeconds: 0 }];
        const result = (member: string) => ({
          id: member,
          job: 'test.child',
          value: '{"v":1,"data":1}',
          expiresAt: context.queue.clock.now() + 60_000,
        });

        await context.driver.ack(await claim(context, members[0]!), undefined, settle(id, members[0]!, 'succeeded'));
        const stale = await claim(context, members[1]!);

        context.queue.clock.travel({ seconds: 91 });
        const holder = (await context.driver.reserve([queueOf(members[1]!)]))!;
        const before = await snapshot(context);

        expect(
          await context.driver.ack(stale, chained, { ...settle(id, members[1]!, 'succeeded'), result: result(members[1]!) }),
        ).toBe(false);
        expect(await context.driver.size('chained')).toBe(0);
        expect(await snapshot(context)).toEqual(before);
        expect(
          await context.driver.ack(holder, chained, { ...settle(id, members[1]!, 'succeeded'), result: result(members[1]!) }),
        ).toBe(true);
        expect(await context.command<number>('ZCARD', context.key('queues-priority:chained'))).toBe(1);
        expect(await context.command<number>('EXISTS', context.key(`queues-result:${members[1]}`))).toBe(1);
        expect(await context.composition.find(id)).toMatchObject({ pendingJobs: 0, finishedAt: context.queue.clock.now() });
        expect(labels(await followed(context))).toEqual(['then', 'finally']);
      });
    },
  );

  it.skipIf(!REDIS_URL)('wakes the queue of a job that a continuation, a create and an add queued', async () => {
    await withBatches(async (context) => {
      const woke = async (queue: string) =>
        Number(await context.command<string>('ZSCORE', context.key(`queues-wake:${queue}`), 'w'));
      const now = context.queue.clock.now();
      const { id, members } = await createBatch(context, { total: 1 });

      expect(await woke(queueOf(members[0]!))).toBe(now);
      expect(await context.composition.add(id, [{ queue: 'added', payload: '{}', delaySeconds: 0 }])).toBe(true);
      expect(await woke('added')).toBe(now);
      await context.driver.ack(await claim(context, members[0]!), undefined, settle(id, members[0]!, 'succeeded'));
      await context.driver.ack(
        (await context.driver.reserve(['added']))!,
        undefined,
        settle(id, crypto.randomUUID(), 'succeeded'),
      );
      expect(await woke('follow')).toBe(now);
    });
  });

  it.skipIf(!REDIS_URL)('refuses a continuation it cannot queue, and writes nothing', async () => {
    await withBatches(async (context) => {
      // A continuation this release cannot read or queue is a batch it cannot count: a newer release may own it, so every case is a `BatchRefusedError`.
      const cases: [string, (id: string) => Promise<unknown>, RegExp][] = [
        [
          'a priority that is no number',
          (id) => context.command('HSET', context.key(`queues-batch:${id}`), 'then.priority', 'x'),
          /whole number/,
        ],
        [
          'a priority with a fraction',
          (id) => context.command('HSET', context.key(`queues-batch:${id}`), 'then.priority', '1.5'),
          /whole number/,
        ],
        [
          'a queue named like the keys of another',
          (id) => context.command('HSET', context.key(`queues-batch:${id}`), 'then.queue', 'a:delayed'),
          /ends in ":delayed"/,
        ],
        [
          'a payload that is an empty object',
          (id) => context.command('HSET', context.key(`queues-batch:${id}`), 'then.payload', '{}'),
          /cannot be read/,
        ],
        [
          'a payload that is no object',
          (id) => context.command('HSET', context.key(`queues-batch:${id}`), 'then.payload', '[1]'),
          /cannot be read/,
        ],
      ];

      for (const [what, plant, message] of cases) {
        const { id, members } = await createBatch(context, { total: 1 });

        await plant(id);
        const job = await claim(context, members[0]!);
        const before = await snapshot(context);
        const refusal = context.driver.ack(job, undefined, settle(id, members[0]!, 'succeeded'));

        await expect(refusal, what).rejects.toThrow(BatchRefusedError);
        await expect(refusal, what).rejects.not.toThrow(QueueError);
        await expect(refusal, what).rejects.toThrow(message);
        expect(await snapshot(context), what).toEqual(before);
        expect(await context.command<number>('ZCARD', context.key(`queues:${queueOf(members[0]!)}:reserved`)), what).toBe(1);
      }
    });
  });

  it.skipIf(!REDIS_URL)(
    'refuses a continuation that changed between the reading and the script, and leaves the claim',
    async () => {
      await withBatches(async (context) => {
        const { id, members } = await createBatch(context, { total: 1 });
        const raw = redisConnections(REDIS_URL!, context.prefix);

        try {
          const real = raw.get();
          const hash = real.key(`queues-batch:${id}`);
          // Right after the driver read the continuations, another process changes the priority of `then`.
          const racing = new Proxy(real, {
            get: (target, property) =>
              property === 'command'
                ? async (args: string[]) => {
                    const reply = await target.command(args);

                    if (args[0] === 'HMGET' && args[1] === hash) await target.command(['HSET', hash, 'then.priority', '7']);

                    return reply;
                  }
                : (target as unknown as Record<string | symbol, unknown>)[property] instanceof Function
                  ? (
                      (target as unknown as Record<string | symbol, (...args: unknown[]) => unknown>)[property] as (
                        ...args: unknown[]
                      ) => unknown
                    ).bind(target)
                  : (target as unknown as Record<string | symbol, unknown>)[property],
          });
          const driver = new RedisQueueDriver(racing, { retryAfterSeconds: 90, clock: context.queue.clock });
          const job = await claim(context, members[0]!);
          const before = await snapshot(context);

          await expect(driver.ack(job, undefined, settle(id, members[0]!, 'succeeded'))).rejects.toThrow(/cannot be read/);
          // The change of the other process is the one difference.
          await context.command('HDEL', hash, 'then.priority');
          expect(await snapshot(context)).toEqual(before);
          expect(await context.command<number>('ZCARD', context.key(`queues:${queueOf(members[0]!)}:reserved`))).toBe(1);
        } finally {
          await raw.close();
        }
      });
    },
  );

  it.skipIf(!REDIS_URL)(
    'refuses a settlement when any key it writes holds a value of another type, and leaves the claim',
    async () => {
      await withBatches(async (context) => {
        const { id, members } = await createBatch(context, { total: 1 });
        const member = members[0]!;
        const job = await claim(context, member);
        const keys = [
          `queues-batch-members:${id}`,
          `queues-batch:${id}:failed`,
          `queues-batch:${id}:results`,
          `queues-result:${member}`,
          'queues-results',
          'queues:follow',
          'queues:follow:delayed',
          'queues-priority:follow',
          'queues-wake:follow',
          'queues:chained',
          'queues:chained:delayed',
          'queues-priority:chained',
          'queues-wake:chained',
        ];
        const next = [{ queue: 'chained', payload: '{}', delaySeconds: 0 }];
        const result = { id: member, job: 'test.child', value: '{}', expiresAt: context.queue.clock.now() + 1000 };

        for (const name of keys) {
          await context.command('DEL', context.key(name));
          // The result key is a string, so it is refused as a hash.
          if (name.startsWith('queues-result:')) await context.command('HSET', context.key(name), 'a', 'b');
          else await context.command('SET', context.key(name), 'text');
          const before = await snapshot(context);

          await expect(context.driver.ack(job, next, { ...settle(id, member, 'succeeded'), result }), name).rejects.toThrow(
            /another type/,
          );
          expect(await snapshot(context), name).toEqual(before);
          expect(await context.command<number>('ZCARD', context.key(`queues:${queueOf(member)}:reserved`)), name).toBe(1);
          await context.command('DEL', context.key(name));
        }
      });
    },
  );

  it.skipIf(!REDIS_URL)(
    'refuses to create and to prune when a key of the batch holds a value of another type, and writes nothing',
    async () => {
      await withBatches(async (context) => {
        const id = crypto.randomUUID();
        const batch: NewBatch = {
          id,
          kind: 'flow',
          total: 1,
          allowFailures: false,
          members: [{ id: crypto.randomUUID(), job: 'test.child' }],
          parent: continuation('parent'),
        };

        for (const name of ['queues-batches', `queues-batch:${id}`, `queues-batch-members:${id}`, `queues-batch:${id}:order`]) {
          await context.command('SET', context.key(name), 'text');
          const before = await snapshot(context);

          await expect(
            context.composition.create([batch], [{ queue: 'created', payload: '{}', delaySeconds: 0 }]),
            name,
          ).rejects.toThrow(/another type/);
          expect(await snapshot(context), name).toEqual(before);
          await context.command('DEL', context.key(name));
        }

        const due = await createBatch(context, { total: 0 });

        await followed(context);
        for (const name of [
          `queues-batch:${due.id}:failed`,
          `queues-batch:${due.id}:results`,
          `queues-batch-members:${due.id}`,
          `queues-batch:${due.id}:order`,
        ]) {
          await context.command('SET', context.key(name), 'text');
          const before = await snapshot(context);
          const now = context.queue.clock.now() + 1000;

          await expect(context.composition.prune({ now, finishedBefore: now }), name).rejects.toThrow(/another type|WRONGTYPE/);
          expect(await snapshot(context), name).toEqual(before);
          await context.command('DEL', context.key(name));
        }
      });
    },
  );

  it.skipIf(!REDIS_URL)('reads every stored batch of the fixture directory', async () => {
    await withBatches(async (context) => {
      const directory = new URL('../__fixtures__/formats/redis-batch/', import.meta.url);
      const files = readdirSync(directory).filter((file) => file.endsWith('.json'));

      expect(files).toEqual(
        expect.arrayContaining([
          'v1.json',
          'v1-batch.json',
          'v1-cancelled.json',
          'v1-parent-settled.json',
          'v1-parent-failed.json',
        ]),
      );
      for (const file of files) {
        const doc = JSON.parse(readFileSync(new URL(file, directory), 'utf8')) as {
          batch: string;
          stored?: Record<string, Record<string, string>>;
          midway?: Record<string, unknown>;
          expected?: unknown;
        };
        const stored = (doc.stored ?? doc.midway) as {
          hash: Record<string, string>;
          failed?: Record<string, string>;
          members?: Record<string, string>;
          order?: string[];
        };
        const { command, key } = context;

        await command('HSET', key(`queues-batch:${doc.batch}`), ...Object.entries(stored.hash).flat());
        if (stored.failed !== undefined && Object.keys(stored.failed).length > 0)
          await command('HSET', key(`queues-batch:${doc.batch}:failed`), ...Object.entries(stored.failed).flat());
        if (stored.members !== undefined && Object.keys(stored.members).length > 0)
          await command('HSET', key(`queues-batch-members:${doc.batch}`), ...Object.entries(stored.members).flat());
        if (stored.order !== undefined) await command('RPUSH', key(`queues-batch:${doc.batch}:order`), ...stored.order);
        const found = await context.composition.find(doc.batch);

        expect(found?.id, file).toBe(doc.batch);
        if (doc.expected !== undefined) expect(found, file).toEqual(doc.expected);
      }
    });
  });

  it.skipIf(!REDIS_URL)(
    'reads parentSettled and parentFailed of a stored flow: it goes by the time its parent ended or failed, not by the time it finished',
    async () => {
      await withBatches(async (context) => {
        const directory = new URL('../__fixtures__/formats/redis-batch/', import.meta.url);
        const cases = [
          ['v1-parent-settled.json', 'parentSettled', 'finishedBefore', 'failedBefore'],
          ['v1-parent-failed.json', 'parentFailed', 'failedBefore', 'finishedBefore'],
        ] as const;

        for (const [file, field, option, other] of cases) {
          const doc = JSON.parse(readFileSync(new URL(file, directory), 'utf8')) as {
            batch: string;
            stored: { hash: Record<string, string>; members: Record<string, string>; order: string[] };
          };
          const { command, key } = context;

          await command('HSET', key(`queues-batch:${doc.batch}`), ...Object.entries(doc.stored.hash).flat());
          await command('HSET', key(`queues-batch-members:${doc.batch}`), ...Object.entries(doc.stored.members).flat());
          await command('RPUSH', key(`queues-batch:${doc.batch}:order`), ...doc.stored.order);
          await command('ZADD', key('queues-batches'), doc.stored.hash.created!, doc.batch);
          const at = Number(doc.stored.hash[field]);
          const finished = Number(doc.stored.hash.finished);

          expect(finished, file).toBeLessThan(at);
          // Between the end of the children and the parent's: kept. The other cutoff never matches. From the parent's time on: gone.
          expect(await context.composition.prune({ now: at, [option]: finished + 1 }), file).toEqual({ batches: 0, results: 0 });
          expect(await context.composition.prune({ now: at, [other]: at + 1000, unfinishedBefore: undefined }), file).toEqual({
            batches: 0,
            results: 0,
          });
          expect(await context.composition.prune({ now: at, [option]: at }), file).toEqual({ batches: 0, results: 0 });
          expect(await context.composition.prune({ now: at, [option]: at + 1 }), file).toEqual({ batches: 1, results: 0 });
          expect(await context.composition.find(doc.batch), file).toBeUndefined();
        }
      });
    },
  );

  it.skipIf(!REDIS_URL)('prunes every due batch when an entry of the index has no batch any more', async () => {
    await withBatches(async (context) => {
      const { clock } = context.queue;
      const gone = crypto.randomUUID();

      await context.command('ZADD', context.key('queues-batches'), clock.now() - 1000, gone);
      const due = Array.from({ length: 150 }, () => ({
        id: crypto.randomUUID(),
        kind: 'batch' as const,
        total: 0,
        allowFailures: false,
      }));

      await context.composition.create(due, []);
      await followed(context);
      const now = clock.now() + 1000;

      expect(await context.composition.prune({ now, finishedBefore: now })).toEqual({ batches: 150, results: 0 });
      expect(await context.command<number>('ZCARD', context.key('queues-batches'))).toBe(0);
      expect(await context.command<string[]>('KEYS', context.key('queues-batch*'))).toEqual([]);
    });
  });

  it.skipIf(!REDIS_URL)('prunes the due batch at the page boundary behind a gone entry and batches that stay', async () => {
    await withBatches(async (context) => {
      const { clock } = context.queue;

      await context.command('ZADD', context.key('queues-batches'), clock.now() - 1000, crypto.randomUUID());
      // A gone entry, 99 batches that stay, then due ones: the first due batch opens the second page.
      await context.composition.create(
        Array.from({ length: 99 }, () => ({ id: crypto.randomUUID(), kind: 'batch' as const, total: 1, allowFailures: false })),
        [],
      );
      clock.travel({ seconds: 1 });
      await context.composition.create(
        Array.from({ length: 30 }, () => ({ id: crypto.randomUUID(), kind: 'batch' as const, total: 0, allowFailures: false })),
        [],
      );
      await followed(context);
      const now = clock.now() + 1000;

      expect(await context.composition.prune({ now, finishedBefore: now })).toEqual({ batches: 30, results: 0 });
      expect(await context.command<number>('ZCARD', context.key('queues-batches'))).toBe(99);
    });
  });

  it.skipIf(!REDIS_URL)('writes the continuations of a batch in the field layout of the fixture', async () => {
    await withBatches(async (context) => {
      const doc = JSON.parse(
        readFileSync(new URL('../__fixtures__/formats/redis-batch/v1-batch.json', import.meta.url), 'utf8'),
      ) as { stored: { hash: Record<string, string> } };
      const stored = doc.stored.hash;
      const id = crypto.randomUUID();

      await context.composition.create(
        [
          {
            id,
            kind: 'batch',
            total: 1,
            allowFailures: false,
            // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded
            then: { queue: stored['then.queue']!, payload: stored['then.payload']! },
            catch: {
              queue: stored['catch.queue']!,
              payload: stored['catch.payload']!,
              priority: Number(stored['catch.priority']),
            },
            finally: { queue: stored['finally.queue']!, payload: stored['finally.payload']! },
          },
        ],
        [],
      );
      const written = Object.fromEntries(
        Object.entries(await hash(context, `queues-batch:${id}`)).filter(([field]) => field.includes('.')),
      );
      const fixture = Object.fromEntries(Object.entries(stored).filter(([field]) => field.includes('.')));

      expect(written).toEqual(fixture);
    });
  });

  it('never builds a key from an id that is no UUID, and refuses an invalid settlement before it asks Redis', async () => {
    const { connection, calls } = untouched();
    const driver = new RedisQueueDriver(connection, { retryAfterSeconds: 90 });
    const composition = (await driver.composition())!;

    for (const id of [
      '',
      '../x',
      "x' or '1'='1",
      'queues-batch:*',
      '3F6C9A52-81D4-4B7E-A0C3-5E2D7B9F1A64',
      `${crypto.randomUUID()}:failed`,
      'a'.repeat(1000),
    ]) {
      expect(await composition.find(id)).toBeUndefined();
      expect(await composition.cancel(id)).toBe(false);
      expect(await composition.add(id, [{ queue: 'late', payload: '{}', delaySeconds: 0 }])).toBe(false);
      expect(await composition.result(id)).toBeUndefined();
      expect(await composition.results(id)).toEqual([]);
      const job = { id: 'x', queue: 'q', payload: 'p', attempts: 1, reservedAt: 0 };
      const batch = { id, member: crypto.randomUUID(), outcome: 'succeeded' as const, job: crypto.randomUUID() };

      await expect(driver.ack(job, undefined, { batch })).rejects.toThrow(QueueError);
      await expect(driver.fail(job, { batch })).rejects.toThrow(QueueError);
      await expect(driver.ack(job, undefined, { result: { id, job: 'test.child', value: '{}', expiresAt: 1 } })).rejects.toThrow(
        QueueError,
      );
    }

    await expect(composition.prune({ now: Number.NaN })).rejects.toThrow(QueueError);
    expect(calls).toEqual([]);
  });
});
