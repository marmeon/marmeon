import { EventEmitter } from 'node:events';
import { createServer, type Server, type Socket } from 'node:net';
import { createApplication, env, Redactor, resolveConfig, type Logger } from '@marmeon/core';
import { showInstead } from '@marmeon/core/internal';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { defineRedisScript, describeRedisUrl, RedisConnection, RedisConnections } from './connections.ts';
import { defineRedisConnection, RedisConfig, RedisServiceProvider } from './index.ts';

/** Redis runs when `MARMEON_TEST_REDIS_URL` is set (`docker compose up -d`, then `pnpm test:redis`). */
const REDIS_URL = process.env.MARMEON_TEST_REDIS_URL;

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };

/** A logger whose `level` fails the way a bad sink does: it throws, or returns a promise that rejects. */
function brokenLogger(level: 'warn' | 'error', mode: 'throws' | 'rejects', seen: string[] = []): Logger {
  const broken = ((message: string) => {
    seen.push(message);
    if (mode === 'rejects') return Promise.reject(new Error('logger down'));
    throw new Error('logger down');
  }) as Logger['warn'];
  const logger: Logger = { ...silent, [level]: broken, child: () => logger };

  return logger;
}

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

function connections(
  prefix = `marmeon-test-${crypto.randomUUID().slice(0, 8)}:`,
  url = REDIS_URL ?? 'redis://127.0.0.1:1',
  logger: Logger = silent,
) {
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

    await expect(unreachable.get().command(['PING'])).rejects.toThrow(
      /Could not connect to Redis "default" \(redis:\/\/127\.0\.0\.1:1\)/,
    );
    await unreachable.close();
  });

  it('knows its connections by name and prefixes keys', async () => {
    const redis = connections('app:');

    expect(redis.get().key('cache:hits')).toBe('app:cache:hits');
    expect(redis.get()).toBe(redis.get('default'));
    expect(() => redis.get('queue')).toThrow(
      /Redis connection "queue" is not configured\. Known: default\. Add one with defineRedisConnection\('queue', …\)/,
    );
    await redis.close();
    expect(() => redis.get()).toThrow(/closed/);
  });

  it('reports an unknown connection without its name when that may be a URL', async () => {
    const redis = connections('app:');
    let message = '';

    try {
      redis.get('redis://:hunter2@cache:6379');
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toContain('A Redis connection is not configured. Its name is not shown');
    expect(message).toContain('Known: default. Check the variables that name a connection, such as CACHE_CONNECTION.');
    expect(message).not.toContain('hunter2');
    await redis.close();
  });

  it('configures the default from REDIS_URL, prefixed with the app name unless REDIS_PREFIX says otherwise', async () => {
    const Queue = defineRedisConnection('queue', {
      env: env({ QUEUE_REDIS_URL: env.string() }),
      resolve: (e) => ({ url: e.QUEUE_REDIS_URL, prefix: 'q:' }),
    });
    const app = await createApplication(
      {
        root: import.meta.dirname,
        discover: false,
        providers: [RedisServiceProvider],
        config: [Queue],
      },
      {
        env: {
          APP_NAME: 'My Shop (EU)',
          REDIS_URL: 'redis://cache.internal:6380/2',
          QUEUE_REDIS_URL: 'redis://queue.internal:6379',
        },
      },
    );

    expect(app.container.make(RedisConfig).default).toEqual({ url: 'redis://cache.internal:6380/2', prefix: 'my-shop-eu:' });
    const redis = app.container.make(RedisConnections);

    expect(redis.names()).toEqual(['default', 'queue']);
    expect(redis.options('queue')).toEqual({ url: 'redis://queue.internal:6379', prefix: 'q:' });
    await app.shutdown(); // nothing was opened: nothing to wait for
    expect(() => defineRedisConnection('default', { env: env({}), resolve: () => ({ url: 'redis://x', prefix: '' }) })).toThrow(
      /REDIS_URL/,
    );
  });

  it('makes the prefix from the app name without dashes at its ends', async () => {
    const app = await createApplication(
      { root: import.meta.dirname, discover: false, providers: [RedisServiceProvider] },
      { env: { APP_NAME: '--a--', REDIS_URL: 'redis://cache.internal:6380/2' } },
    );

    expect(app.container.make(RedisConfig).default).toEqual({ url: 'redis://cache.internal:6380/2', prefix: 'a:' });
  });

  it('stops the start for a named connection with an empty prefix, listing it with the other problems', async () => {
    const Queue = defineRedisConnection('queue', {
      env: env({ QUEUE_PREFIX: env.string().default('') }),
      resolve: (e) => ({ url: 'redis://queue.internal:6379', prefix: e.QUEUE_PREFIX }),
    });
    const definition = { root: import.meta.dirname, discover: false, providers: [RedisServiceProvider], config: [Queue] };
    const message = await createApplication(definition, { env: { APP_NAME: 'Shop', REDIS_URL: 'http://wrong' } }).then(
      () => '',
      (error: Error) => error.message,
    );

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
      (
        await createApplication(
          { root: import.meta.dirname, discover: false, providers: [RedisServiceProvider] },
          { env: { APP_NAME: 'Shop', ...variables } },
        )
      ).container.make(RedisConfig).default.prefix;

    expect(await prefix({ REDIS_PREFIX: '' })).toBe('shop:');
    expect(await prefix({ REDIS_PREFIX: 'tenant-a:' })).toBe('tenant-a:');
  });

  it('takes the prefix from REDIS_PREFIX alone, or from APP_NAME alone', async () => {
    const prefix = async (variables: Record<string, string>) =>
      (
        await createApplication(
          { root: import.meta.dirname, discover: false, providers: [RedisServiceProvider] },
          { env: variables },
        )
      ).container.make(RedisConfig).default.prefix;

    expect(await prefix({ REDIS_PREFIX: 'tenant-a:' })).toBe('tenant-a:');
    expect(await prefix({ APP_NAME: 'My App' })).toBe('my-app:');
    expect(await prefix({ APP_NAME: 'My App', REDIS_PREFIX: 'x:' })).toBe('x:');
  });

  it('stops at the start with neither REDIS_PREFIX nor a usable APP_NAME — never a silent "marmeon:"', async () => {
    const start = (variables: Record<string, string>) =>
      createApplication({ root: import.meta.dirname, discover: false, providers: [RedisServiceProvider] }, { env: variables });
    const unusable: Record<string, string>[] = [
      {},
      { APP_NAME: '' },
      { REDIS_PREFIX: '' },
      { APP_NAME: '', REDIS_PREFIX: '' },
      { APP_NAME: '!!!' },
    ];

    for (const variables of unusable) {
      await expect(start(variables), JSON.stringify(variables)).rejects.toThrow(/REDIS_PREFIX.*APP_NAME.*share their keys/s);
    }
  });

  it('rejects a REDIS_URL that is not one', async () => {
    await expect(
      createApplication(
        { root: import.meta.dirname, discover: false, providers: [RedisServiceProvider] },
        { env: { REDIS_URL: 'localhost:6379', APP_NAME: 'Shop' } },
      ),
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
    const connection = new RedisConnection(
      'fake',
      { url: 'redis://127.0.0.1:1', prefix: '' },
      {
        load: async () => ({ createClient: () => client }),
        logger: silent,
        redactor: new Redactor(),
        track: () => () => undefined,
      },
    );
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

/** The part of node-redis a subscription meets, in the order its events come: a drop is `error`, `reconnecting`; a new socket is `connect`, then the handshake, then `ready`. */
function fakeRedis(logger: Logger = silent) {
  const emitter = new EventEmitter();
  const channels = new Map<string, ((message: string, channel: string) => void)[]>();
  let down = false;
  let failUnsubscribe = false;
  let options: Record<string, unknown> = {};
  const client = {
    connect: async () => void emitter.emit('ready'),
    sendCommand: async () => undefined,
    // `disableOfflineQueue`: a command while the connection is down fails at once.
    subscribe: vi.fn(async (channel: string, listener: (message: string, channel: string) => void) => {
      if (down) throw new Error('The client is closed');
      channels.set(channel, [...(channels.get(channel) ?? []), listener]);
    }),
    unsubscribe: vi.fn(async (channel: string, listener?: (message: string, channel: string) => void) => {
      if (down || failUnsubscribe) throw new Error('refused');
      channels.set(
        channel,
        (channels.get(channel) ?? []).filter((entry) => entry !== listener),
      );
    }),
    close: async () => undefined,
    destroy: () => undefined,
    on: (event: string, listener: (error: Error) => void) => emitter.on(event, listener),
  };
  const connection = new RedisConnection(
    't',
    { url: 'redis://fake', prefix: 'p:' },
    {
      load: async () => ({ createClient: (given: Record<string, unknown>) => ((options = given), client) }),
      logger,
      redactor: new Redactor(),
      track: () => () => undefined,
    },
  );

  return {
    client,
    connection,
    options: () => options,
    drop() {
      down = true;
      emitter.emit('error', new Error('socket closed'));
      emitter.emit('reconnecting');
    },
    retryFailed() {
      emitter.emit('error', new Error('refused'));
      emitter.emit('reconnecting');
    },
    /** The new socket is connected; the driver subscribes again and says `ready` later. */
    connectSocket() {
      emitter.emit('connect');
      down = false;
    },
    ready: () => void emitter.emit('ready'),
    deliver(channel: string, message: string) {
      for (const listener of channels.get(channel) ?? []) listener(message, channel);
    },
    failStop: (fail: boolean) => void (failUnsubscribe = fail),
    listeners: (channel: string) => (channels.get(channel) ?? []).length,
  };
}

describe('telling a subscriber about its connection, without a server', () => {
  const recorder = () => {
    const warnings: { message: string; error: string }[] = [];
    const logger: Logger = {
      ...silent,
      warn: (message, context) =>
        void warnings.push({ message, error: String((context as { error?: unknown } | undefined)?.error) }),
      child: () => logger,
    };

    return { logger, failed: () => warnings.filter((entry) => entry.message.includes('callback failed')) };
  };
  const flush = async () => {
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    // A rejection nobody handled is reported after the microtasks have run.
    await new Promise((resolve) => setImmediate(resolve));
  };

  it('calls onInterrupt once and onResume once for a drop, however often the driver retries and says ready', async () => {
    const fake = fakeRedis();
    const events: string[] = [];

    await fake.connection.subscribe('c', () => undefined, {
      onInterrupt: () => events.push('interrupt'),
      onResume: () => events.push('resume'),
    });
    fake.drop();
    fake.retryFailed();
    fake.retryFailed();
    fake.connectSocket();
    // The socket is up, but the channel is not subscribed yet: not resumed.
    expect(events).toEqual(['interrupt']);
    fake.ready();
    fake.ready();
    expect(events).toEqual(['interrupt', 'resume']);
    fake.drop();
    fake.connectSocket();
    fake.ready();
    expect(events).toEqual(['interrupt', 'resume', 'interrupt', 'resume']);
  });

  it('tells nothing when ready comes without a drop, before or after subscribing', async () => {
    const fake = fakeRedis();
    const onInterrupt = vi.fn();
    const onResume = vi.fn();

    fake.ready();
    await fake.connection.subscribe('c', () => undefined, { onInterrupt, onResume });
    fake.ready();
    fake.ready();
    expect(onInterrupt).not.toHaveBeenCalled();
    expect(onResume).not.toHaveBeenCalled();
  });

  it('turns the maintenance notifications of the client off', async () => {
    const fake = fakeRedis();

    await fake.connection.command(['PING']);
    expect(fake.options().maintNotifications).toBe('disabled');
  });

  it('counts the same options object passed twice as two subscriptions, and stopping one leaves the other', async () => {
    const fake = fakeRedis();
    const onInterrupt = vi.fn();
    const options = { onInterrupt };
    const stopFirst = await fake.connection.subscribe('c', () => undefined, options);

    await fake.connection.subscribe('c', () => undefined, options);
    fake.drop();
    expect(onInterrupt).toHaveBeenCalledTimes(2);
    fake.connectSocket();
    fake.ready();
    await stopFirst();
    fake.drop();
    expect(onInterrupt).toHaveBeenCalledTimes(3);
  });

  it('tells every subscription once, whether it passed options or not', async () => {
    const fake = fakeRedis();
    const first = vi.fn();
    const second = vi.fn();

    await fake.connection.subscribe('a', () => undefined, { onInterrupt: first });
    await fake.connection.subscribe('b', () => undefined);
    await fake.connection.subscribe('c', () => undefined, {});
    await fake.connection.subscribe('d', () => undefined, { onInterrupt: second });
    fake.drop();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('logs a callback that throws a non-error, rejects, or meets a logger that throws — and the next subscription still hears', async () => {
    const { logger, failed } = recorder();
    const fake = fakeRedis(logger);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => void unhandled.push(reason);

    process.on('unhandledRejection', onUnhandled);
    onTestFinished(() => void process.off('unhandledRejection', onUnhandled));
    const last = vi.fn();

    await fake.connection.subscribe('a', () => undefined, {
      onInterrupt: () => {
        throw Object.create(null);
      },
    });
    await fake.connection.subscribe('b', () => undefined, {
      onInterrupt: async () => {
        throw new Error('async boom');
      },
    });
    await fake.connection.subscribe('c', () => undefined, { onInterrupt: last });
    fake.drop();
    await flush();
    expect(
      failed()
        .map((entry) => entry.error)
        .sort(),
    ).toEqual(['[object Object]', 'async boom']);
    expect(last).toHaveBeenCalledTimes(1);
    expect(unhandled).toEqual([]);
  });

  it.each(['throws', 'rejects'] as const)(
    'meets a logger that %s on a failed onInterrupt callback — and the next subscription still hears',
    async (mode) => {
      const fake = fakeRedis(brokenLogger('warn', mode));
      const uncaught = collectUncaught();
      const heard = vi.fn();

      await fake.connection.subscribe('a', () => undefined, {
        onInterrupt: () => {
          throw new Error('boom');
        },
      });
      await fake.connection.subscribe('b', () => undefined, {
        onInterrupt: async () => {
          throw new Error('boom');
        },
      });
      await fake.connection.subscribe('c', () => undefined, { onInterrupt: heard });
      fake.drop();
      await flush();
      expect(heard).toHaveBeenCalledTimes(1);
      expect(uncaught).toEqual([]);
    },
  );

  it.each(['throws', 'rejects'] as const)(
    'resumes after a drop although the logger %s in the connection error handler',
    async (mode) => {
      const seen: string[] = [];
      const fake = fakeRedis(brokenLogger('warn', mode, seen));
      const uncaught = collectUncaught();
      const onResume = vi.fn();

      await fake.connection.subscribe('c', () => undefined, { onResume });
      fake.drop();
      fake.connectSocket();
      fake.ready();
      await flush();
      expect(onResume).toHaveBeenCalledTimes(1);
      expect(seen).toContain('The Redis connection failed; reconnecting');
      expect(uncaught).toEqual([]);
    },
  );

  it('calls the callbacks of a class instance with its own this', async () => {
    const fake = fakeRedis();

    class Watcher {
      seen: string[] = [];
      onInterrupt() {
        this.seen.push('interrupt');
      }

      onResume() {
        this.seen.push('resume');
      }
    }
    const watcher = new Watcher();

    await fake.connection.subscribe('c', () => undefined, watcher);
    fake.drop();
    fake.connectSocket();
    fake.ready();
    expect(watcher.seen).toEqual(['interrupt', 'resume']);
  });

  it('refuses options that are no object with function callbacks, before it connects or subscribes', async () => {
    const fake = fakeRedis();
    const bad = [null, { onResume: 'x' }, { onInterrupt: 1 }] as unknown as Parameters<RedisConnection['subscribe']>[2][];

    for (const options of bad) await expect(fake.connection.subscribe('c', () => undefined, options)).rejects.toThrow(TypeError);
    expect(fake.client.subscribe).not.toHaveBeenCalled();
    // Nothing connected either: the first `ready` of a later connect tells nobody.
    expect(fake.options()).toEqual({});
  });

  it('tells a subscription that stopped during the same round nothing more', async () => {
    const fake = fakeRedis();
    const second = vi.fn();
    let stopSecond: (() => Promise<void>) | undefined;

    await fake.connection.subscribe('a', () => undefined, { onInterrupt: () => void stopSecond?.() });
    stopSecond = await fake.connection.subscribe('b', () => undefined, { onInterrupt: second });
    // A closed connection stops at once, in the middle of the round.
    await fake.connection.close();
    fake.drop();
    expect(second).not.toHaveBeenCalled();
  });

  it('keeps telling a subscription whose stop failed, and stops after the stop that worked', async () => {
    const fake = fakeRedis();
    const onInterrupt = vi.fn();
    const stop = await fake.connection.subscribe('c', () => undefined, { onInterrupt });

    fake.failStop(true);
    await expect(stop()).rejects.toThrow('refused');
    fake.drop();
    expect(onInterrupt).toHaveBeenCalledTimes(1);
    fake.connectSocket();
    fake.ready();
    fake.failStop(false);
    await stop();
    fake.drop();
    expect(onInterrupt).toHaveBeenCalledTimes(1);
  });

  it('a stop after the connection closed ends the callbacks too', async () => {
    const fake = fakeRedis();
    const onInterrupt = vi.fn();
    const stop = await fake.connection.subscribe('c', () => undefined, { onInterrupt });

    await fake.connection.close();
    await stop();
    fake.drop();
    expect(onInterrupt).not.toHaveBeenCalled();
  });

  it('says resume before a message that arrives ahead of ready, and only once', async () => {
    const fake = fakeRedis();
    const events: string[] = [];

    await fake.connection.subscribe('c', (message) => events.push(`message ${message}`), {
      onInterrupt: () => events.push('interrupt'),
      onResume: () => events.push('resume'),
    });
    fake.deliver('c', 'before');
    fake.drop();
    fake.connectSocket();
    fake.deliver('c', 'first');
    fake.ready();
    fake.deliver('c', 'second');
    expect(events).toEqual(['message before', 'interrupt', 'resume', 'message first', 'message second']);
  });
});

/** A RESP3 server of just enough Redis for one client: `HELLO`, `SUBSCRIBE`, and an answer to the rest. */
async function fakeResp3Server(onSubscribe: (socket: Socket, channels: string[], reply: string) => void) {
  const sockets = new Set<Socket>();
  const commands: string[][] = [];
  const bulk = (value: string) => `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    let pending = Buffer.alloc(0);

    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, Buffer.from(chunk)]);
      for (;;) {
        const text = pending.toString('latin1');
        const header = /^\*(\d+)\r\n/.exec(text);

        if (!header) return;
        let offset = header[0].length;
        const parts: string[] = [];

        for (let index = 0; index < Number(header[1]); index++) {
          const length = /^\$(\d+)\r\n/.exec(text.slice(offset));

          if (!length) return;
          const start = offset + length[0].length;

          if (text.length < start + Number(length[1]) + 2) return;
          parts.push(text.slice(start, start + Number(length[1])));
          offset = start + Number(length[1]) + 2;
        }

        pending = pending.subarray(offset);
        commands.push(parts);
        const name = (parts[0] ?? '').toUpperCase();

        if (name === 'HELLO') socket.write(`%1\r\n${bulk('server')}${bulk('redis')}`);
        else if (name === 'SUBSCRIBE') {
          const channels = parts.slice(1);

          onSubscribe(
            socket,
            channels,
            channels.map((channel, index) => `>3\r\n${bulk('subscribe')}${bulk(channel)}:${index + 1}\r\n`).join(''),
          );
        } else if (name === 'UNSUBSCRIBE')
          socket.write(
            parts
              .slice(1)
              .map((channel) => `>3\r\n${bulk('unsubscribe')}${bulk(channel)}:0\r\n`)
              .join(''),
          );
        else socket.write('+OK\r\n');
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    url: `redis://127.0.0.1:${port}`,
    commands,
    push: (socket: Socket, channel: string, message: string) =>
      socket.write(`>3\r\n${bulk('message')}${bulk(channel)}${bulk(message)}`),
    moving: (socket: Socket) => socket.write(`>4\r\n${bulk('MOVING')}:1\r\n:15\r\n${bulk('127.0.0.1')}`),
    sockets: () => [...sockets],
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('telling a subscriber about its connection, against a RESP3 server', () => {
  it('says resume before a message that comes in the same write as the confirmation of the new subscription', async () => {
    let subscribes = 0;
    const server = await fakeResp3Server((socket, channels, reply) => {
      subscribes++;
      socket.write(
        subscribes === 1 ? reply : `${reply}>3\r\n$7\r\nmessage\r\n$${channels[0]?.length}\r\n${channels[0]}\r\n$6\r\nbefore\r\n`,
      );
    });

    onTestFinished(() => server.close());
    const redis = connections('p:', server.url);

    onTestFinished(() => redis.close());
    const events: string[] = [];
    const subscriber = redis.get().duplicate();

    await subscriber.subscribe('news', (message) => events.push(`message ${message}`), {
      onInterrupt: () => events.push('interrupt'),
      onResume: () => events.push('resume'),
    });
    server.sockets()[0]?.destroy();
    await vi.waitFor(() => expect(events).toEqual(['interrupt', 'resume', 'message before']), { timeout: 5_000 });
  }, 10_000);

  it('keeps listening after a maintenance push, sends no maintenance command, and still hears of a later drop', async () => {
    const server = await fakeResp3Server((socket, _channels, reply) => void socket.write(reply));

    onTestFinished(() => server.close());
    const redis = connections('p:', server.url);

    onTestFinished(() => redis.close());
    const events: string[] = [];
    const subscriber = redis.get().duplicate();

    await subscriber.subscribe('news', (message) => events.push(`message ${message}`), {
      onInterrupt: () => events.push('interrupt'),
      onResume: () => events.push('resume'),
    });
    const [socket] = server.sockets();

    expect(server.commands.some((command) => command.join(' ').toUpperCase().includes('MAINT_NOTIFICATIONS'))).toBe(false);
    server.moving(socket!);
    server.push(socket!, 'news', 'after the move');
    await vi.waitFor(() => expect(events).toEqual(['message after the move']), { timeout: 5_000 });
    socket!.destroy();
    await vi.waitFor(() => expect(events).toEqual(['message after the move', 'interrupt', 'resume']), { timeout: 5_000 });
    const [again] = server.sockets();

    server.push(again!, 'news', 'later');
    await vi.waitFor(() => expect(events.at(-1)).toBe('message later'), { timeout: 5_000 });
  }, 10_000);
});

describe.runIf(REDIS_URL)('RedisConnections on Redis', () => {
  const blockedFlag = async (redis: RedisConnections, id: number) =>
    (await redis.get().command<string>(['CLIENT', 'LIST', 'ID', id])).match(/flags=(\S*)/)?.[1] ?? '';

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

  it('runs named scripts by hash — and loads them when Redis does not know them (after a restart or a flush)', async () => {
    const redis = connections();
    const connection = redis.get();
    // A body of its own has a hash the server has never seen, so the NOSCRIPT path runs without flushing the shared script cache.
    const double = defineRedisScript('test.double', `-- ${crypto.randomUUID()}\nreturn tonumber(ARGV[1]) * 2 + #KEYS`);

    expect(await connection.command(['SCRIPT', 'EXISTS', double.sha])).toEqual([0]);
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
    for (
      let tries = 0;
      (await publisher.command<number>(['PUBLISH', publisher.key('news'), 'hello'])) === 0 && tries < 50;
      tries++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    await arrived;
    expect(received[0]).toBe('hello');
    await redis.close();
    await expect(subscriber.command(['PING'])).rejects.toThrow(/closed/);
  });

  describe('telling a subscriber about its connection', () => {
    const wait = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
    /** Cuts only this connection (by its own id): the Redis is shared with other tests. */
    const kill = async (redis: RedisConnections, id: number) => void (await redis.get().command(['CLIENT', 'KILL', 'ID', id]));

    async function publishUntil(connection: RedisConnection, channel: string, message: string, done: () => boolean) {
      for (let tries = 0; !done() && tries < 200; tries++) {
        await connection.command(['PUBLISH', channel, message]);
        await wait(10);
      }
    }

    it('tells a subscriber that its connection dropped and that it listens again — and a message after that arrives', async () => {
      const redis = connections();

      onTestFinished(() => redis.close());
      const publisher = redis.get();
      const subscriber = publisher.duplicate();
      const channel = publisher.key('drop');
      const id = Number(await subscriber.command(['CLIENT', 'ID']));
      const events: string[] = [];
      const received: string[] = [];

      await subscriber.subscribe(channel, (message) => received.push(message), {
        onInterrupt: () => events.push('interrupt'),
        onResume: () => events.push('resume'),
      });
      await kill(redis, id);
      await vi.waitFor(() => expect(events).toEqual(['interrupt', 'resume']), { timeout: 5_000 });
      // `resume` means the channel is subscribed again: one publish, no retry, reaches it.
      expect(await publisher.command(['PUBLISH', channel, 'after'])).toBe(1);
      await vi.waitFor(() => expect(received).toEqual(['after']));
      expect(events).toEqual(['interrupt', 'resume']);
    }, 10_000);

    it('a stopped subscription hears of no later drop', async () => {
      const redis = connections();

      onTestFinished(() => redis.close());
      const publisher = redis.get();
      const subscriber = publisher.duplicate();
      const id = Number(await subscriber.command(['CLIENT', 'ID']));
      const onInterrupt = vi.fn();
      const onResume = vi.fn();
      const stop = await subscriber.subscribe(publisher.key('stopped'), () => undefined, { onInterrupt, onResume });

      await stop();
      const events: string[] = [];
      const other = await subscriber.subscribe(publisher.key('other'), () => undefined, {
        onInterrupt: () => events.push('interrupt'),
        onResume: () => events.push('resume'),
      });

      await kill(redis, id);
      // The other subscription on the same connection hears the drop: the socket is back when it has.
      await vi.waitFor(() => expect(events).toEqual(['interrupt', 'resume']), { timeout: 5_000 });
      await other();
      expect(onInterrupt).not.toHaveBeenCalled();
      expect(onResume).not.toHaveBeenCalled();
    }, 10_000);

    it('a callback that throws is logged and the subscription still resumes', async () => {
      const warnings: { message: string; context: { error: string } }[] = [];
      const logger: Logger = {
        ...silent,
        warn: (message, context) => void warnings.push({ message, context: context as { error: string } }),
        child: () => logger,
      };
      const redis = connections(undefined, undefined, logger);

      onTestFinished(() => redis.close());
      const publisher = redis.get();
      const subscriber = publisher.duplicate();
      const channel = publisher.key('throws');
      const id = Number(await subscriber.command(['CLIENT', 'ID']));
      const password = ['s3cr', 'et', 'pw'].join('');
      const onResume = vi.fn();
      const received: string[] = [];

      await subscriber.subscribe(channel, (message) => received.push(message), {
        onInterrupt: () => {
          throw new Error(`cannot reach redis://user:${password}@cache:6379`);
        },
        onResume,
      });
      await kill(redis, id);
      await vi.waitFor(() => expect(onResume).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      const failures = warnings.filter((entry) => entry.message.includes('onInterrupt'));

      expect(failures).toHaveLength(1);
      expect(failures[0]?.context.error).toContain('redis://user:***@cache:6379');
      expect(JSON.stringify(warnings)).not.toContain(password);
      await publishUntil(publisher, channel, 'after', () => received.includes('after'));
      expect(received).toContain('after');
    }, 10_000);

    it.each(['throws', 'rejects'] as const)(
      'reconnects after a lost socket although the logger %s in the connection error handler',
      async (mode) => {
        const calls: string[] = [];
        const logger = brokenLogger('warn', mode, calls);
        const redis = connections(undefined, undefined, logger);
        const uncaught = collectUncaught();

        onTestFinished(() => redis.close());
        const publisher = redis.get();
        const subscriber = publisher.duplicate();
        const channel = publisher.key('logger-down');
        const id = Number(await subscriber.command(['CLIENT', 'ID']));
        const resumed = vi.fn();
        const received: string[] = [];

        await subscriber.subscribe(channel, (message) => received.push(message), { onResume: resumed });
        await kill(redis, id);
        await vi.waitFor(() => expect(resumed).toHaveBeenCalledTimes(1), { timeout: 5_000 });
        expect(await subscriber.command(['PING'])).toBe('PONG');
        await publishUntil(publisher, channel, 'after', () => received.includes('after'));
        expect(received).toContain('after');
        // The logger was reached by the connection's error handler.
        expect(calls).toContain('The Redis connection failed; reconnecting');
        expect(uncaught).toEqual([]);
      },
      10_000,
    );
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

    it('logs what stands for the error of a listener, not the error itself', async () => {
      const errors: string[] = [];
      const logger: Logger = {
        ...silent,
        error: (_message, context) => void errors.push(String((context as { error: string }).error)),
        child: () => logger,
      };
      const redis = connections(undefined, undefined, logger);

      onTestFinished(() => redis.close());
      const publisher = redis.get();
      const channel = publisher.key('shown');
      const error = new Error('got payload-secret-77');

      showInstead(error, new Error('left out'));
      await publisher.duplicate().subscribe(channel, () => {
        throw error;
      });
      await publishUntil(publisher, channel, 'x', () => errors.length > 0);
      expect(errors[0]).toBe('left out');
    });

    it('keeps the other listeners receiving when one throws or rejects, and logs it without the secrets in it', async () => {
      const errors: { message: string; context: { error: string } }[] = [];
      const logger: Logger = {
        ...silent,
        error: (message, context) => void errors.push({ message, context: context as { error: string } }),
        child: () => logger,
      };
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

    it.each(['throws', 'rejects'] as const)('survives a logger that %s', async (mode) => {
      const logger = brokenLogger('error', mode);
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
      await subscriber.subscribe(channel, () => {
        throw new Error('boom');
      });
      await subscriber.subscribe(channel, async () => {
        throw new Error('boom');
      });
      await subscriber.subscribe(channel, (message) => received.push(message));
      await publishUntil(publisher, channel, 'y', () => received.length > 0);
      await new Promise((resolve) => setImmediate(resolve));
      expect(received).toContain('y');
      expect(unhandled).toEqual([]);
    });
  });
});

describe('defineRedisConnection — what the start says', () => {
  const start = (config: ReturnType<typeof defineRedisConnection>) =>
    resolveConfig([config], {}).then(
      () => '',
      (error: Error) => error.message,
    );

  it('hides the text of what its resolve throws', async () => {
    const Queue = defineRedisConnection('queue', {
      env: env({}),
      resolve: () => ({ url: new URL('hunter2-secret').href, prefix: 'a:' }),
    });
    const message = await start(Queue);

    expect(message).toContain('• redis.queue: its env schema or resolve() threw (TypeError).');
    expect(message).not.toContain('hunter2');
  });

  it('keeps its message about the empty prefix around the schema of another library', async () => {
    const schema = {
      '~standard': { version: 1, vendor: 'vendor-x', validate: () => ({ value: {} }) },
    } as const;
    const Queue = defineRedisConnection('queue', { env: schema, resolve: () => ({ url: 'redis://queue:6379', prefix: '' }) });

    expect(await start(Queue)).toContain('• redis.queue: the prefix is empty — set one in its resolve');
  });
});
