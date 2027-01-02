import { Writable } from 'node:stream';
import { Redactor } from '@marmeon/core';
import { createPinoLogger } from '@marmeon/log';
import type { RedisConnection } from '@marmeon/redis';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { messageText, type LiveMessage } from './backend.ts';
import { LiveHub } from './hub.ts';
import { RedisLiveBackend } from './redis.ts';
import { LiveStreamReader } from './test-stream.ts';

const options = { heartbeatSeconds: 20, retryMs: 3000, maxStreams: 10 };
const silent = { debug() {}, info() {}, warn() {}, error() {} } as never;
const hintOf = (seq: number) =>
  `${messageText({ kind: 'refresh', channel: 'orders.7', only: null, except: undefined }).slice(0, -1)},"seq":${seq}}`;
const hint = hintOf(1);

interface FakeSubscriber {
  readonly subscribe: ReturnType<typeof vi.fn>;
  readonly close: ReturnType<typeof vi.fn>;
  readonly stop: ReturnType<typeof vi.fn>;
  /** Whether this subscriber's subscription stands (the callback is the one the backend gave). */
  callback: ((text: string) => void) | undefined;
  /** The options the backend gave `subscribe` (3rd argument). */
  options: { readonly onResume?: () => void } | undefined;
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
        options: undefined,
        stop: vi.fn(async () => {
          if (!plan.late) subscriber.callback = undefined;
        }),
        close: vi.fn(async () => undefined),
        subscribe: vi.fn(async (_channel: string, callback: (text: string) => void, options?: { onResume?: () => void }) => {
          subscriber.options = options;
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

const backendOf = (connection: RedisConnection, logger: never = silent) =>
  new RedisLiveBackend({ connection, script: (() => ({})) as never, logger, redactor: new Redactor() });

/** The connection reports the return of a subscription: what `RedisConnection` does after the client subscribed again. */
const resume = (subscriber: FakeSubscriber | undefined) => subscriber!.options!.onResume!();

/** Collects what no handler caught, for the length of the test. */
function collectUncaught(): unknown[] {
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => void uncaught.push(error);

  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onUncaught);
  onTestFinished(() => {
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onUncaught);
  });

  return uncaught;
}

/**
 * A log method that fails the way a bad sink does: it throws, or returns a promise that rejects. A plain function, not a `vi.fn`:
 * a spy attaches a handler to the promise it returns, which would hide the unhandled rejection.
 */
function brokenSink(mode: 'throws' | 'rejects') {
  const sink = Object.assign(
    () => {
      sink.calls++;
      if (mode === 'throws') throw new Error('logger down');

      return Promise.reject(new Error('logger down'));
    },
    { calls: 0 },
  );

  return sink;
}

/** Lets a rejection that nobody handled surface (Node reports it after the microtasks of the turn). */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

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

  it('the return of the subscription tells every listener once; a hint after it reaches them, and a listener without onLost does not matter', async () => {
    const { connection, subscribers, publish } = fakeRedis();
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const backend = backendOf(connection, logger as never);

    cleanups.push(() => backend.close());
    const lostA = vi.fn();
    const lostB = vi.fn();
    const heardA = vi.fn<(message: LiveMessage) => void>();
    const heardB = vi.fn<(message: LiveMessage) => void>();
    const heardC = vi.fn<(message: LiveMessage) => void>();

    await backend.listen(heardA, lostA);
    await backend.listen(heardB, lostB);
    await backend.listen(heardC);
    expect(subscribers[0]?.options?.onResume).toBeTypeOf('function');
    expect(lostA).not.toHaveBeenCalled();
    resume(subscribers[0]);
    expect([lostA.mock.calls.length, lostB.mock.calls.length]).toEqual([1, 1]);
    // The listener without an onLost is skipped without a word.
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    publish(hint);
    expect([heardA.mock.calls.length, heardB.mock.calls.length, heardC.mock.calls.length]).toEqual([1, 1, 1]);
    expect([lostA.mock.calls.length, lostB.mock.calls.length]).toEqual([1, 1]);
  });

  it('a listener whose start failed hears of no loss', async () => {
    const { connection, subscribers } = fakeRedis(failing(1));
    const backend = backendOf(connection);

    cleanups.push(() => backend.close());
    const lostA = vi.fn();
    const lostB = vi.fn();

    await expect(backend.listen(vi.fn(), lostA)).rejects.toThrow('subscribe refused');
    await backend.listen(vi.fn(), lostB);
    resume(subscribers[1]);
    expect([lostA.mock.calls.length, lostB.mock.calls.length]).toEqual([0, 1]);
  });

  it('a listener that stopped, or the backend after close(), hears of no loss', async () => {
    const { connection, subscribers } = fakeRedis([{ late: true }]);
    const backend = backendOf(connection);
    const lostA = vi.fn();
    const lostB = vi.fn();
    const stopA = await backend.listen(vi.fn(), lostA);

    await backend.listen(vi.fn(), lostB);
    await stopA();
    resume(subscribers[0]);
    expect([lostA.mock.calls.length, lostB.mock.calls.length]).toEqual([0, 1]);
    await backend.close();
    resume(subscribers[0]);
    expect([lostA.mock.calls.length, lostB.mock.calls.length]).toEqual([0, 1]);
  });

  it('the return of a subscription that close() ended tells the listener of the newer one nothing', async () => {
    const { connection, subscribers } = fakeRedis();
    const backend = backendOf(connection);

    cleanups.push(() => backend.close());
    await backend.listen(vi.fn(), vi.fn());
    await backend.close();
    const lost = vi.fn();

    await backend.listen(vi.fn(), lost);
    expect(subscribers).toHaveLength(2);
    // The old subscription's stop may still be pending when node-redis subscribes again: its onResume comes late.
    resume(subscribers[0]);
    expect(lost).not.toHaveBeenCalled();
    resume(subscribers[1]);
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it('an onLost that throws is logged masked, whatever it throws, and holds back neither the next onLost nor the connection', async () => {
    const error = vi.fn();
    const { connection, subscribers } = fakeRedis();
    const backend = backendOf(connection, { debug() {}, info() {}, warn: vi.fn(), error } as never);

    cleanups.push(() => backend.close());
    const throwers: unknown[] = [
      new Error('failed with password=x'),
      'a plain string',
      {
        toString() {
          throw new Error('no text');
        },
      },
    ];

    for (const thrown of throwers) {
      await backend.listen(vi.fn(), () => {
        throw thrown;
      });
    }

    const next = vi.fn();

    await backend.listen(vi.fn(), next);
    expect(() => resume(subscribers[0])).not.toThrow();
    expect(next).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(3);
    for (const call of error.mock.calls) expect(call[0]).toBe('A listener of the live backend failed to catch up');
    const texts = error.mock.calls.map((call) => (call[1] as { exception: string }).exception);

    expect(texts[0]).toContain('[redacted]');
    expect(texts[0]).not.toContain('password=x');
    expect(texts[1]).toContain('a plain string');
    expect(texts[2]).toBe('[object Object]');
  });

  it.each(['throws', 'rejects'] as const)(
    'a logger that %s on a failed onLost does not hold back the next onLost and leaves no unhandled rejection',
    async (mode) => {
      const uncaught = collectUncaught();
      const error = brokenSink(mode);
      const { connection, subscribers } = fakeRedis();
      const backend = backendOf(connection, { debug() {}, info() {}, warn() {}, error } as never);

      cleanups.push(() => backend.close());
      const next = vi.fn();

      await backend.listen(vi.fn(), () => {
        throw new Error('onLost failed');
      });
      await backend.listen(vi.fn(), next);
      expect(() => resume(subscribers[0])).not.toThrow();
      expect(error.calls).toBe(1);
      expect(next).toHaveBeenCalledTimes(1);
      await settle();
      expect(uncaught).toEqual([]);
    },
  );

  it("names the Redis channel of an invalid message liveChannel, beside the logger's own channel", async () => {
    const lines: Record<string, unknown>[] = [];
    const destination = new Writable({
      write(chunk, _encoding, done) {
        lines.push(JSON.parse(String(chunk)));
        done();
      },
    });
    const logger = createPinoLogger({ level: 'info', format: 'json' }, { destination }).child({ channel: 'live' });
    const { connection, publish } = fakeRedis();
    const backend = backendOf(connection, logger as never);

    cleanups.push(() => backend.close());
    await backend.listen(vi.fn());
    publish('not a live message');
    expect(lines).toEqual([
      {
        level: 40,
        time: expect.any(Number),
        channel: 'live',
        liveChannel: 'test:live',
        msg: 'A live message that is not one was published on the live channel; ignored',
      },
    ]);
  });

  it.each(['throws', 'rejects'] as const)(
    'a logger that %s on an invalid message neither breaks the connection callback nor leaves an unhandled rejection, and the next message is heard',
    async (mode) => {
      const uncaught = collectUncaught();
      const warn = brokenSink(mode);
      const { connection, publish } = fakeRedis();
      const backend = backendOf(connection, { debug() {}, info() {}, warn, error() {} } as never);

      cleanups.push(() => backend.close());
      const heard = vi.fn<(message: LiveMessage) => void>();

      await backend.listen(heard);
      expect(() => publish('not a live message')).not.toThrow();
      expect(warn.calls).toBe(1);
      expect(heard).not.toHaveBeenCalled();
      publish(hint);
      expect(heard).toHaveBeenCalledTimes(1);
      await settle();
      expect(uncaught).toEqual([]);
    },
  );

  it('an onLost that stops a later listener, or closes the backend, means that listener is not told', async () => {
    const { connection, subscribers } = fakeRedis();
    const backend = backendOf(connection);

    cleanups.push(() => backend.close());
    const stops: (() => Promise<void>)[] = [];
    const lostB = vi.fn();
    const lostC = vi.fn();

    await backend.listen(vi.fn(), () => void stops[0]!());
    stops.push(await backend.listen(vi.fn(), lostB));
    resume(subscribers[0]);
    expect(lostB).not.toHaveBeenCalled();

    const second = fakeRedis();
    const closing = backendOf(second.connection);
    // A listener that listens again right after the close() belongs to the newer subscription, which has not come back.
    const heardC = vi.fn<(message: LiveMessage) => void>();

    await closing.listen(vi.fn(), () => {
      void closing.close();
      void closing.listen(heardC, lostC).catch(() => undefined);
    });
    await closing.listen(heardC, lostC);
    resume(second.subscribers[0]);
    expect(lostC).not.toHaveBeenCalled();
  });

  it('an onLost that replaces the onLost of a later listener: the new one is called, the old one is not', async () => {
    const { connection, subscribers } = fakeRedis();
    const backend = backendOf(connection);

    cleanups.push(() => backend.close());
    const later = vi.fn();
    const replaced = vi.fn();
    const heardB = vi.fn<(message: LiveMessage) => void>();

    await backend.listen(vi.fn(), () => void backend.listen(heardB, later));
    await backend.listen(heardB, replaced);
    resume(subscribers[0]);
    expect(replaced).not.toHaveBeenCalled();
    expect(later).toHaveBeenCalledTimes(1);
  });

  it('listen again with the same listener replaces its onLost; a call without one leaves it with none', async () => {
    const { connection, subscribers } = fakeRedis();
    const backend = backendOf(connection);

    cleanups.push(() => backend.close());
    const same = vi.fn<(message: LiveMessage) => void>();
    const lostA = vi.fn();
    const lostB = vi.fn();

    await backend.listen(same, lostA);
    await backend.listen(same, lostB);
    resume(subscribers[0]);
    expect([lostA.mock.calls.length, lostB.mock.calls.length]).toEqual([0, 1]);
    await backend.listen(same);
    resume(subscribers[0]);
    expect(lostB).toHaveBeenCalledTimes(1);
  });

  it('a listener that stops a later one while a message is delivered: the later one does not get that message', async () => {
    const { connection, publish } = fakeRedis();
    const backend = backendOf(connection);

    cleanups.push(() => backend.close());
    let stopB!: () => Promise<void>;
    const heardB = vi.fn<(message: LiveMessage) => void>();

    await backend.listen(() => void stopB());
    stopB = await backend.listen(heardB);
    publish(hint);
    expect(heardB).not.toHaveBeenCalled();
  });
});
