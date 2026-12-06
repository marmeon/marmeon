import { Redactor } from '@marmeon/core';
import type { RedisConnection } from '@marmeon/redis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { messageText, type LiveMessage } from './backend.ts';
import { LiveHub } from './hub.ts';
import { RedisLiveBackend } from './redis.ts';
import { LiveStreamReader } from './test-stream.ts';

const options = { heartbeatSeconds: 20, retryMs: 3000, maxStreams: 10 };
const silent = { debug() {}, info() {}, warn() {}, error() {} } as never;
const hintOf = (seq: number) => `${messageText({ kind: 'refresh', channel: 'orders.7', only: null, except: undefined }).slice(0, -1)},"seq":${seq}}`;
const hint = hintOf(1);

interface FakeSubscriber {
  readonly subscribe: ReturnType<typeof vi.fn>;
  readonly close: ReturnType<typeof vi.fn>;
  readonly stop: ReturnType<typeof vi.fn>;
  /** Whether this subscriber's subscription stands (the callback is the one the backend gave). */
  callback: ((text: string) => void) | undefined;
}

/** How the nth subscriber's subscription goes: it waits for `gate`, then fails when `fail` is set. */
interface Plan {
  readonly gate?: Promise<void>;
  readonly fail?: boolean;
  /** `stop` leaves the callback in place, like a message already on its way when the subscription ends. */
  readonly late?: boolean;
}

const failing = (count: number): Plan[] => Array.from({ length: count }, () => ({ fail: true }));

/** A deferred: a promise and the function that settles it. */
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

/** A connection whose `duplicate()` hands out subscribers that go as the plan of their number says (default: they stand at once). */
function fakeRedis(plans: readonly Plan[] = []) {
  const subscribers: FakeSubscriber[] = [];
  const connection = {
    key: (name: string) => `test:${name}`,
    run: async () => 1,
    command: async () => [],
    duplicate() {
      const plan = plans[subscribers.length] ?? {};
      const subscriber: FakeSubscriber = {
        callback: undefined,
        stop: vi.fn(async () => {
          if (!plan.late) subscriber.callback = undefined;
        }),
        close: vi.fn(async () => undefined),
        subscribe: vi.fn(async (_channel: string, callback: (text: string) => void) => {
          await plan.gate;
          if (plan.fail) throw new Error('subscribe refused');
          subscriber.callback = callback;
          return subscriber.stop;
        }),
      };
      subscribers.push(subscriber);
      return subscriber;
    },
  } as unknown as RedisConnection;
  /** Publishes to every subscription that stands. */
  const publish = (text: string) => {
    for (const subscriber of subscribers) subscriber.callback?.(text);
  };
  return { connection, subscribers, publish };
}

const backendOf = (connection: RedisConnection) => new RedisLiveBackend({ connection, script: (() => ({})) as never, logger: silent });

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('the Redis live backend without a server', () => {
  it('a subscription that fails closes the connection it opened and keeps no listener', async () => {
    const { connection, subscribers, publish } = fakeRedis(failing(1));
    const backend = backendOf(connection);
    cleanups.push(() => backend.close());
    const a = vi.fn<(message: LiveMessage) => void>();
    const b = vi.fn<(message: LiveMessage) => void>();
    await expect(backend.listen(a)).rejects.toThrow('subscribe refused');
    expect(subscribers[0]?.close).toHaveBeenCalledTimes(1);
    await backend.listen(b);
    publish(hint);
    expect(b).toHaveBeenCalledTimes(1);
    expect(a).not.toHaveBeenCalled();
  });

  it("three failed starts, then one: every message reaches the hub's stream once", async () => {
    const { connection, subscribers, publish } = fakeRedis(failing(3));
    const backend = backendOf(connection);
    const hub = new LiveHub(backend, options, silent, undefined, new Redactor());
    cleanups.push(
      () => backend.close(),
      () => hub.close(),
    );
    const request = { channels: ['orders.7'], scope: 'scope-of-ada', connection: 'tab-a-0001' };
    for (let attempt = 0; attempt < 3; attempt++) expect((await hub.open(request)).status).toBe(503);
    const reader = new LiveStreamReader(await hub.open(request));
    cleanups.push(() => reader.close());
    await reader.hello();
    // A message heard twice would put a second hint with seq 1 before seq 2, so the first two hints would read [1, 1].
    publish(hintOf(1));
    publish(hintOf(2));
    await reader.waitFor(2);
    expect(reader.hints.map((each) => each.seq)).toEqual([1, 2]);
    expect(subscribers).toHaveLength(4);
    for (const failed of subscribers.slice(0, 3)) expect(failed.close).toHaveBeenCalledTimes(1);
    expect(subscribers[3]?.close).not.toHaveBeenCalled();
    expect(subscribers.filter((subscriber) => subscriber.callback !== undefined)).toHaveLength(1);
  });

  it('close() while the subscription is being made closes it once it stands and leaves no listener', async () => {
    const gate = deferred();
    const { connection, subscribers, publish } = fakeRedis([{ gate: gate.promise }]);
    const backend = backendOf(connection);
    const heard = vi.fn<(message: LiveMessage) => void>();
    const listening = backend.listen(heard).then(
      () => 'listening',
      () => 'refused',
    );
    const closing = backend.close();
    gate.release();
    await closing;
    expect(await listening).toBe('refused');
    publish(hint);
    expect(heard).not.toHaveBeenCalled();
    expect(subscribers).toHaveLength(1);
    expect(subscribers[0]?.callback).toBeUndefined();
    expect(subscribers[0]?.stop).toHaveBeenCalledTimes(1);
    expect(subscribers[0]?.close).toHaveBeenCalledTimes(1);
  });

  it('a message that arrives after close() reaches no listener', async () => {
    const { connection, publish } = fakeRedis([{ late: true }]);
    const backend = backendOf(connection);
    const heard = vi.fn<(message: LiveMessage) => void>();
    await backend.listen(heard);
    await backend.close();
    publish(hint);
    expect(heard).not.toHaveBeenCalled();
  });

  it('a start that fails after a close() and a newer start does not take the newer one away', async () => {
    const first = deferred();
    const { connection, subscribers, publish } = fakeRedis([{ gate: first.promise, fail: true }]);
    const backend = backendOf(connection);
    const a = vi.fn<(message: LiveMessage) => void>();
    const b = vi.fn<(message: LiveMessage) => void>();
    const c = vi.fn<(message: LiveMessage) => void>();
    const listeningA = backend.listen(a).catch(() => 'refused');
    const closing = backend.close();
    const listeningB = backend.listen(b);
    first.release();
    expect(await listeningA).toBe('refused');
    await closing;
    await listeningB;
    await backend.listen(c);
    expect(subscribers).toHaveLength(2);
    publish(hint);
    expect([a.mock.calls.length, b.mock.calls.length, c.mock.calls.length]).toEqual([0, 1, 1]);
    await backend.close();
    expect(subscribers.map((subscriber) => subscriber.close.mock.calls.length)).toEqual([1, 1]);
  });

  it('two listeners on one failing start are both refused and both gone', async () => {
    const { connection, publish } = fakeRedis(failing(1));
    const backend = backendOf(connection);
    cleanups.push(() => backend.close());
    const a = vi.fn<(message: LiveMessage) => void>();
    const b = vi.fn<(message: LiveMessage) => void>();
    const results = await Promise.allSettled([backend.listen(a), backend.listen(b)]);
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    const c = vi.fn<(message: LiveMessage) => void>();
    await backend.listen(c);
    publish(hint);
    expect([a.mock.calls.length, b.mock.calls.length, c.mock.calls.length]).toEqual([0, 0, 1]);
  });
});
