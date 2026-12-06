import { createApplication, env, Redactor, type Logger } from '@marmeon/core';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { defineRedisScript, describeRedisUrl, RedisConnection, RedisConnections } from './connections.ts';
import { defineRedisConnection, RedisConfig, RedisServiceProvider } from './index.ts';

/** Redis runs when `MARMEON_TEST_REDIS_URL` is set (`docker compose up -d`, then `pnpm test:redis`). */
const REDIS_URL = process.env.MARMEON_TEST_REDIS_URL;

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };

function connections(prefix = `marmeon-test-${crypto.randomUUID().slice(0, 8)}:`, url = REDIS_URL ?? 'redis://127.0.0.1:1', logger: Logger = silent) {
  return new RedisConnections({ connections: { default: { url, prefix } }, logger });
}

describe('describeRedisUrl', () => {
  it.each([
    ['redis://:p4ss@cache:6379/0', 'redis://:***@cache:6379/0'],
    ['redis://user:p%40ss%2Fw0rd@cache:6379', 'redis://user:***@cache:6379'],
    ['redis://:p@ss/w0rd@cache:6379/1', 'redis://:***@cache:6379/1'],
    ['redis://:pa/ss@[::1]:6379', '(invalid URL)'],
    ['redis://token_svc:pw@pass-cache:6379', 'redis://token_svc:***@pass-cache:6379'],
    ['redis://cache:6379/0', 'redis://cache:6379/0'],
  ])('masks the password of %s whole', (url, expected) => {
    expect(describeRedisUrl(url)).toBe(expected);
  });
});

describe('RedisConnections without a server', () => {
  it('refuses to duplicate a closed connection, so nothing opens after the shutdown', async () => {
    const redis = connections('x:', 'redis://127.0.0.1:1');
    const connection = redis.get();
    await redis.close();
    expect(() => connection.duplicate()).toThrow(/closed/);
  });

  it('forgets a duplicate once it is closed, so shutdown does not close it again and the list does not grow', async () => {
    const close = vi.spyOn(RedisConnection.prototype, 'closeWithin');
    try {
      const redis = connections('x:', 'redis://127.0.0.1:1');
      const duplicate = redis.get().duplicate();
      await duplicate.close();
      expect(close).toHaveBeenCalledTimes(1);
      await redis.close();
      // Shutdown closed the default connection only: the closed duplicate was no longer tracked.
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      close.mockRestore();
    }
  });

  it('loads its client at the start without connecting — node-redis comes with this package, the app installs nothing else', async () => {
    const redis = connections('x:', 'redis://127.0.0.1:1');
    await expect(redis.verify()).resolves.toBeUndefined();
    await redis.close();
  });

  it('refuses a command with the cause when Redis is unreachable', async () => {
    const unreachable = connections('x:', 'redis://127.0.0.1:1');
    await expect(unreachable.get().command(['PING'])).rejects.toThrow(/Could not connect to Redis "default" \(redis:\/\/127\.0\.0\.1:1\)/);
    await unreachable.close();
  });

  it('knows its connections by name and prefixes keys', async () => {
    const redis = connections('app:');
    expect(redis.get().key('cache:hits')).toBe('app:cache:hits');
    expect(redis.get()).toBe(redis.get('default'));
    expect(() => redis.get('queue')).toThrow(/Redis connection "queue" is not configured\. Known: default\. Add one with defineRedisConnection\('queue', …\)/);
    await redis.close();
    expect(() => redis.get()).toThrow(/closed/);
  });

  it('configures the default from REDIS_URL, prefixed with the app name unless REDIS_PREFIX says otherwise', async () => {
    const Queue = defineRedisConnection('queue', {
      env: env({ QUEUE_REDIS_URL: env.string() }),
      resolve: (e) => ({ url: e.QUEUE_REDIS_URL, prefix: 'q:' }),
    });
    const app = await createApplication({
      root: import.meta.dirname,
      discover: false,
      providers: [RedisServiceProvider],
      config: [Queue],
    }, { env: { APP_NAME: 'My Shop (EU)', REDIS_URL: 'redis://cache.internal:6380/2', QUEUE_REDIS_URL: 'redis://queue.internal:6379' } });
    expect(app.container.make(RedisConfig).default).toEqual({ url: 'redis://cache.internal:6380/2', prefix: 'my-shop-eu:' });
    const redis = app.container.make(RedisConnections);
    expect(redis.names()).toEqual(['default', 'queue']);
    expect(redis.options('queue')).toEqual({ url: 'redis://queue.internal:6379', prefix: 'q:' });
    await app.shutdown(); // nothing was opened: nothing to wait for
    expect(() => defineRedisConnection('default', { env: env({}), resolve: () => ({ url: 'redis://x', prefix: '' }) })).toThrow(/REDIS_URL/);
  });

  it('makes the prefix from the app name without dashes at its ends', async () => {
    const app = await createApplication({ root: import.meta.dirname, discover: false, providers: [RedisServiceProvider] }, { env: { APP_NAME: '--a--', REDIS_URL: 'redis://cache.internal:6380/2' } });
    expect(app.container.make(RedisConfig).default).toEqual({ url: 'redis://cache.internal:6380/2', prefix: 'a:' });
  });

  it('stops the start for a named connection with an empty prefix, listing it with the other problems', async () => {
    const Queue = defineRedisConnection('queue', {
      env: env({ QUEUE_PREFIX: env.string().default('') }),
      resolve: (e) => ({ url: 'redis://queue.internal:6379', prefix: e.QUEUE_PREFIX }),
    });
    const definition = { root: import.meta.dirname, discover: false, providers: [RedisServiceProvider], config: [Queue] };
    const message = await createApplication(definition, { env: { APP_NAME: 'Shop', REDIS_URL: 'http://wrong' } }).then(() => '', (error: Error) => error.message);
    expect(message).toMatch(/Invalid configuration/);
    expect(message).toMatch(/• redis\.queue: the prefix is empty — set one in its resolve/);
    expect(message).toMatch(/REDIS_URL/);

    const building = await createApplication(definition, { env: { APP_NAME: 'Shop' }, phase: 'build' });
    expect(() => building.container.make(Queue)).toThrow(/prefix is empty/);

    const app = await createApplication(definition, { env: { APP_NAME: 'Shop', QUEUE_PREFIX: 'queue:' } });
    expect(app.container.make(RedisConnections).options('queue').prefix).toBe('queue:');
    await app.shutdown();
  });

  it('takes an empty REDIS_PREFIX as a missing one — the app name, never a key without a prefix', async () => {
    const prefix = async (variables: Record<string, string>) =>
      (await createApplication({ root: import.meta.dirname, discover: false, providers: [RedisServiceProvider] }, { env: { APP_NAME: 'Shop', ...variables } })).container.make(RedisConfig).default.prefix;
    expect(await prefix({ REDIS_PREFIX: '' })).toBe('shop:');
    expect(await prefix({ REDIS_PREFIX: 'tenant-a:' })).toBe('tenant-a:');
  });

  it('takes the prefix from REDIS_PREFIX alone, or from APP_NAME alone', async () => {
    const prefix = async (variables: Record<string, string>) =>
      (await createApplication({ root: import.meta.dirname, discover: false, providers: [RedisServiceProvider] }, { env: variables })).container.make(RedisConfig).default.prefix;
    expect(await prefix({ REDIS_PREFIX: 'tenant-a:' })).toBe('tenant-a:');
    expect(await prefix({ APP_NAME: 'My App' })).toBe('my-app:');
    expect(await prefix({ APP_NAME: 'My App', REDIS_PREFIX: 'x:' })).toBe('x:');
  });

  it('stops at the start with neither REDIS_PREFIX nor a usable APP_NAME — never a silent "marmeon:"', async () => {
    const start = (variables: Record<string, string>) => createApplication({ root: import.meta.dirname, discover: false, providers: [RedisServiceProvider] }, { env: variables });
    const unusable: Record<string, string>[] = [{}, { APP_NAME: '' }, { REDIS_PREFIX: '' }, { APP_NAME: '', REDIS_PREFIX: '' }, { APP_NAME: '!!!' }];
    for (const variables of unusable) {
      await expect(start(variables), JSON.stringify(variables)).rejects.toThrow(/REDIS_PREFIX.*APP_NAME.*share their keys/s);
    }
  });

  it('rejects a REDIS_URL that is not one', async () => {
    await expect(
      createApplication({ root: import.meta.dirname, discover: false, providers: [RedisServiceProvider] }, { env: { REDIS_URL: 'localhost:6379', APP_NAME: 'Shop' } }),
    ).rejects.toThrow(/REDIS_URL.*redis:\/\//s);
  });
});

describe('stopping a subscription on a client that refuses', () => {
  it('lets a second call share the running stop, retries after a failure, and stops calling after success', async () => {
    const unsubscribe = vi.fn<(channel: string, listener: unknown) => Promise<void>>();
    unsubscribe.mockRejectedValueOnce(new Error('refused')).mockResolvedValue(undefined);
    const client = {
      connect: async () => undefined,
      sendCommand: async () => undefined,
      subscribe: async () => undefined,
      unsubscribe,
      close: async () => undefined,
      destroy: () => undefined,
      on: () => undefined,
    };
    const connection = new RedisConnection('fake', { url: 'redis://127.0.0.1:1', prefix: '' }, {
      load: async () => ({ createClient: () => client }),
      logger: silent,
      redactor: new Redactor(),
      track: () => () => undefined,
    });
    const stop = await connection.subscribe('c', () => undefined);
    const first = stop();
    const second = stop();
    await expect(first).rejects.toThrow('refused');
    await expect(second).rejects.toThrow('refused');
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    await expect(stop()).resolves.toBeUndefined();
    expect(unsubscribe).toHaveBeenCalledTimes(2);
    await stop();
    expect(unsubscribe).toHaveBeenCalledTimes(2);
  });
});

describe.runIf(REDIS_URL)('RedisConnections on Redis', () => {
  const blockedFlag = async (redis: RedisConnections, id: number) => (await redis.get().command<string>(['CLIENT', 'LIST', 'ID', id])).match(/flags=(\S*)/)?.[1] ?? '';

  it('shuts down while a duplicate waits in a blocking pop, without waiting for it', async () => {
    const redis = connections();
    const duplicate = redis.get().duplicate();
    const id = Number(await duplicate.command(['CLIENT', 'ID']));
    const pop = duplicate.command(['BLPOP', redis.get().key('blocked'), 30]);
    pop.catch(() => {});
    await vi.waitFor(async () => expect(await blockedFlag(redis, id)).toContain('b'));
    // A graceful close would wait for the pop: the test times out first.
    await redis.close();
    await expect(pop).rejects.toThrow();
  }, 10_000);

  it('gives a duplicate a moment to finish its command at shutdown', async () => {
    const redis = connections();
    const pusher = connections();
    try {
      await pusher.get().command(['PING']);
      const duplicate = redis.get().duplicate();
      const id = Number(await duplicate.command(['CLIENT', 'ID']));
      const key = redis.get().key('blocked');
      const pop = duplicate.command(['BLPOP', key, 0]);
      pop.catch(() => {});
      await vi.waitFor(async () => expect(await blockedFlag(redis, id)).toContain('b'), { interval: 5 });
      // An answer that arrives while the shutdown drains is delivered; a shutdown that cut at once would reject the pop.
      const closing = redis.close();
      await pusher.get().command(['LPUSH', key, 'v']);
      await closing;
      expect(await pop).toEqual([key, 'v']);
    } finally {
      await pusher.close();
    }
  }, 10_000);

  it('runs raw commands, opened on the first one', async () => {
    const redis = connections();
    const connection = redis.get();
    expect(await connection.command(['SET', connection.key('k'), 'v', 'NX', 'PX', 5_000])).toBe('OK');
    expect(await connection.command(['SET', connection.key('k'), 'w', 'NX'])).toBeNull();
    expect(await connection.command(['GET', connection.key('k')])).toBe('v');
    await connection.command(['DEL', connection.key('k')]);
    await redis.close();
    await expect(connection.command(['PING'])).rejects.toThrow(/closed/);
  });

  it('runs named scripts by hash — and loads them when Redis does not know them (after a restart, SCRIPT FLUSH)', async () => {
    const redis = connections();
    const connection = redis.get();
    const double = defineRedisScript('test.double', `return tonumber(ARGV[1]) * 2 + #KEYS`);
    await connection.command(['SCRIPT', 'FLUSH']);
    expect(await connection.run(double, [connection.key('a')], [20])).toBe(41); // NOSCRIPT → EVAL
    expect(await connection.command(['SCRIPT', 'EXISTS', double.sha])).toEqual([1]);
    expect(await connection.run(double, [], [5])).toBe(10); // EVALSHA
    await redis.close();
  });

  it('subscribes on a duplicate connection — closed with the others', async () => {
    const redis = connections();
    const publisher = redis.get();
    const subscriber = publisher.duplicate();
    const received: string[] = [];
    const arrived = new Promise<void>((resolve) => {
      void subscriber.subscribe(publisher.key('news'), (message) => {
        received.push(message);
        resolve();
      });
    });
    // The subscription is set up before the publish is answered: retry until a subscriber counts it.
    for (let tries = 0; (await publisher.command<number>(['PUBLISH', publisher.key('news'), 'hello'])) === 0 && tries < 50; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await arrived;
    expect(received[0]).toBe('hello');
    await redis.close();
    await expect(subscriber.command(['PING'])).rejects.toThrow(/closed/);
  });

  describe('stopping a subscription', () => {
    const wait = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
    const subscribers = (connection: RedisConnection, channel: string) =>
      connection.command<[string, number]>(['PUBSUB', 'NUMSUB', channel]).then((reply) => Number(reply[1]));
    /** Publishes until `done()` holds, so the test does not depend on when the subscription becomes active. */
    async function publishUntil(connection: RedisConnection, channel: string, message: string, done: () => boolean) {
      for (let tries = 0; !done() && tries < 100; tries++) {
        await connection.command(['PUBLISH', channel, message]);
        await wait(10);
      }
    }

    it('removes only its own listener — the other one on the channel keeps receiving', async () => {
      const redis = connections();
      onTestFinished(() => redis.close());
      const publisher = redis.get();
      const subscriber = publisher.duplicate();
      const channel = publisher.key('own');
      const first: string[] = [];
      const second: string[] = [];
      const stopFirst = await subscriber.subscribe(channel, (message) => first.push(message));
      const stopSecond = await subscriber.subscribe(channel, (message) => second.push(message));
      await publishUntil(publisher, channel, 'before', () => first.length > 0 && second.length > 0);
      await stopFirst();
      expect(await subscribers(publisher, channel)).toBe(1);
      const seen = first.length;
      await publishUntil(publisher, channel, 'after', () => second.includes('after'));
      expect(second).toContain('after');
      expect(first).toHaveLength(seen);
      await stopSecond();
      expect(await subscribers(publisher, channel)).toBe(0);
    });

    it('a second stop while the first is running waits for it — it does not stop a listener registered in between', async () => {
      const redis = connections();
      onTestFinished(() => redis.close());
      const publisher = redis.get();
      const subscriber = publisher.duplicate();
      const channel = publisher.key('running');
      const received: string[] = [];
      const stopFirst = await subscriber.subscribe(channel, () => undefined);
      const first = stopFirst();
      const registered = subscriber.subscribe(channel, (message) => received.push(message));
      // Microtasks only: the SUBSCRIBE is queued behind the first UNSUBSCRIBE, and no reply can arrive in between.
      for (let turn = 0; turn < 10; turn++) await Promise.resolve();
      const again = stopFirst();
      const [stopSecond] = await Promise.all([registered, first, again]);
      expect(await subscribers(publisher, channel)).toBe(1);
      await publishUntil(publisher, channel, 'still', () => received.length > 0);
      expect(received).toContain('still');
      await stopSecond();
      expect(await subscribers(publisher, channel)).toBe(0);
    });

    it('a stale second stop after the first finished does not stop a listener registered since', async () => {
      const redis = connections();
      onTestFinished(() => redis.close());
      const publisher = redis.get();
      const subscriber = publisher.duplicate();
      const channel = publisher.key('stale');
      const received: string[] = [];
      const stopFirst = await subscriber.subscribe(channel, () => undefined);
      await stopFirst();
      const registered = subscriber.subscribe(channel, (message) => received.push(message));
      await new Promise((resolve) => setImmediate(resolve));
      const again = stopFirst();
      const [stopSecond] = await Promise.all([registered, again]);
      expect(await subscribers(publisher, channel)).toBe(1);
      await publishUntil(publisher, channel, 'fresh', () => received.length > 0);
      expect(received).toContain('fresh');
      await stopSecond();
    });

    it('registers the same function twice independently — stopping one registration keeps the other', async () => {
      const redis = connections();
      onTestFinished(() => redis.close());
      const publisher = redis.get();
      const subscriber = publisher.duplicate();
      const channel = publisher.key('same');
      const received: string[] = [];
      const listener = (message: string) => received.push(message);
      const stopFirst = await subscriber.subscribe(channel, listener);
      const stopSecond = await subscriber.subscribe(channel, listener);
      await stopFirst();
      expect(await subscribers(publisher, channel)).toBe(1);
      await publishUntil(publisher, channel, 'once', () => received.length > 0);
      const count = received.length;
      await publisher.command(['PUBLISH', channel, 'exact']);
      await publishUntil(publisher, channel, 'control', () => received.includes('control'));
      expect(received.filter((message) => message === 'exact')).toHaveLength(1);
      expect(received.length).toBeGreaterThan(count);
      await stopSecond();
    });

    it('does not throw when stopped after the connection closed', async () => {
      const redis = connections();
      onTestFinished(() => redis.close());
      const subscriber = redis.get().duplicate();
      const stop = await subscriber.subscribe(redis.get().key('late'), () => undefined);
      await redis.close();
      await redis.close();
      await expect(stop()).resolves.toBeUndefined();
    });

    it('keeps the other listeners receiving when one throws or rejects, and logs it without the secrets in it', async () => {
      const errors: { message: string; context: { error: string } }[] = [];
      const logger: Logger = { ...silent, error: (message, context) => void errors.push({ message, context: context as { error: string } }), child: () => logger };
      const redis = connections(undefined, undefined, logger);
      onTestFinished(() => redis.close());
      const publisher = redis.get();
      const subscriber = publisher.duplicate();
      const channel = publisher.key('failing');
      const received: string[] = [];
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => void unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      onTestFinished(() => void process.off('unhandledRejection', onUnhandled));
      const password = ['s3cr', 'et', 'pw'].join('');
      await subscriber.subscribe(channel, () => {
        throw new Error(`cannot reach redis://user:${password}@cache:6379`);
      });
      await subscriber.subscribe(channel, async () => {
        throw new Error('async boom');
      });
      await subscriber.subscribe(channel, () => {
        throw Object.create(null);
      });
      await subscriber.subscribe(channel, async () => {
        throw Object.create(null);
      });
      await subscriber.subscribe(channel, (message) => received.push(message));
      await publishUntil(publisher, channel, 'x', () => received.length > 0 && errors.length >= 4);
      expect(received).toContain('x');
      const texts = errors.map((entry) => entry.context.error);
      expect(errors.every((entry) => entry.message === 'A Redis subscription listener failed')).toBe(true);
      expect(texts.some((text) => text.includes('redis://user:***@cache:6379'))).toBe(true);
      expect(texts.join(' ')).not.toContain(password);
      expect(texts.some((text) => text.includes('async boom'))).toBe(true);
      expect(texts).toContain('[object Object]');
      expect(unhandled).toEqual([]);
    });

    it('survives a logger that throws', async () => {
      const logger: Logger = { ...silent, error: () => { throw new Error('logger down'); }, child: () => logger };
      const redis = connections(undefined, undefined, logger);
      onTestFinished(() => redis.close());
      const publisher = redis.get();
      const subscriber = publisher.duplicate();
      const channel = publisher.key('loud');
      const received: string[] = [];
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => void unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      onTestFinished(() => void process.off('unhandledRejection', onUnhandled));
      await subscriber.subscribe(channel, () => { throw new Error('boom'); });
      await subscriber.subscribe(channel, async () => { throw new Error('boom'); });
      await subscriber.subscribe(channel, (message) => received.push(message));
      await publishUntil(publisher, channel, 'y', () => received.length > 0);
      await new Promise((resolve) => setImmediate(resolve));
      expect(received).toContain('y');
      expect(unhandled).toEqual([]);
    });
  });
});
