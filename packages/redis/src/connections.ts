import { createHash } from 'node:crypto';
import { Redactor, type Logger } from '@marmeon/core';
import { guardedLog, maskUrlPasswords, shownFor } from '@marmeon/core/internal';

/** Where a connection points: `redis://[[user]:password@]host[:port][/db]` (`rediss://` for TLS), and the prefix of its keys. */
export interface RedisConnectionOptions {
  readonly url: string;
  /** Put in front of every key and channel through {@link RedisConnection.key} — apps sharing one Redis stay apart. */
  readonly prefix: string;
}

/**
 * What a subscription tells its caller about the connection under it. Redis keeps nothing for a subscriber that is not
 * connected: a message published in between is gone for good. Both callbacks are optional and run once per drop for the
 * connection, not for one channel. A callback that throws or returns a rejected promise is logged and ignored. They are not
 * awaited: a message can arrive while an async `onResume` still runs, so drop what you read twice.
 * See `docs/redis.md#when-redis-is-down`.
 */
export interface RedisSubscribeOptions {
  /** The connection is lost and reconnecting. What is published until {@link onResume} is lost; the loss can begin shortly before this call, so read from a point before it. */
  readonly onInterrupt?: (() => void) | undefined;
  /** The connection is back and the channel is subscribed again. It runs before the first message after the gap; messages published since the loss are gone. */
  readonly onResume?: (() => void) | undefined;
}

/**
 * A Lua script, run atomically by Redis. Defined once at module scope and run by its hash (`EVALSHA`); the script itself
 * is sent only when this Redis does not know it yet (after a restart or `SCRIPT FLUSH`). See `docs/redis.md#using-redis-yourself`.
 */
export interface RedisScript {
  readonly name: string;
  readonly lua: string;
  readonly sha: string;
}

export function defineRedisScript(name: string, lua: string): RedisScript {
  return Object.freeze({ name, lua, sha: createHash('sha1').update(lua).digest('hex') });
}

/**
 * The part of node-redis this package uses — its own types never reach the API, and a new major of the client changes one
 * file.
 */
interface Client {
  connect(): Promise<unknown>;
  sendCommand(args: string[]): Promise<unknown>;
  subscribe(channel: string, listener: (message: string, channel: string) => void): Promise<unknown>;
  unsubscribe(channel: string, listener?: (message: string, channel: string) => void): Promise<unknown>;
  close(): Promise<unknown>;
  destroy(): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'reconnecting' | 'ready', listener: () => void): unknown;
}
interface ClientModule {
  createClient(options: Record<string, unknown>): Client;
}

/** node-redis, a dependency of this package, imported on first use: an app whose drivers never talk to Redis never loads it. */
async function loadClient(): Promise<ClientModule> {
  const module = (await import('redis')) as unknown as Partial<ClientModule> & { default?: Partial<ClientModule> };
  const createClient = module.createClient ?? module.default?.createClient;

  if (typeof createClient !== 'function')
    throw new TypeError('The "redis" package this one depends on has no createClient() — a broken install? (pnpm install)');

  return { createClient };
}

/**
 * One Redis connection (a socket), opened on its first command. Keys are not prefixed for you — commands are raw —
 * so name them with {@link key}: `connection.command(['GET', connection.key('stats')])`.
 *
 * Fails fast: an unreachable Redis rejects the first command (no endless waiting in a request), and while a lost
 * connection reconnects, commands fail instead of queueing.
 */
export class RedisConnection {
  readonly name: string;
  readonly prefix: string;
  readonly #options: RedisConnectionOptions;
  readonly #load: () => Promise<ClientModule>;
  readonly #logger: Logger;
  readonly #redactor: Redactor;
  readonly #track: (connection: RedisConnection) => () => void;
  #untrack: (() => void) | undefined;
  #client: Promise<Client> | undefined;
  #closed = false;
  /** The subscriptions to tell when the socket drops and comes back: one entry per `subscribe` call, with its own bound callbacks. */
  readonly #watchers = new Set<{
    readonly onInterrupt: (() => unknown) | undefined;
    readonly onResume: (() => unknown) | undefined;
  }>();

  #down = false;

  /** @internal Built by `RedisConnections`. */
  constructor(
    name: string,
    options: RedisConnectionOptions,
    internals: {
      load: () => Promise<ClientModule>;
      logger: Logger;
      redactor: Redactor;
      track: (connection: RedisConnection) => () => void;
    },
  ) {
    this.name = name;
    this.prefix = options.prefix;
    this.#options = options;
    this.#load = internals.load;
    this.#logger = internals.logger;
    this.#redactor = internals.redactor;
    this.#track = internals.track;
  }

  /** The key (or channel) with this connection's prefix: `key('cache:hits')` → `myapp:cache:hits`. */
  key(name: string): string {
    return this.prefix + name;
  }

  /** Any Redis command, raw: `command(['SET', key, value, 'NX', 'PX', '5000'])`. Numbers are sent as strings. */
  async command<T = unknown>(args: readonly (string | number)[]): Promise<T> {
    return (await (await this.#connect()).sendCommand(args.map(String))) as T;
  }

  /** Runs a named script ({@link defineRedisScript}) atomically: by hash, loading it first when Redis does not know it. */
  async run<T = unknown>(script: RedisScript, keys: readonly string[], args: readonly (string | number)[] = []): Promise<T> {
    const rest = [String(keys.length), ...keys, ...args.map(String)];

    try {
      return await this.command<T>(['EVALSHA', script.sha, ...rest]);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('NOSCRIPT')) throw error;

      return this.command<T>(['EVAL', script.lua, ...rest]);
    }
  }

  /**
   * A second connection to the same Redis, with the same prefix — for what blocks a socket: `SUBSCRIBE`, blocking pops.
   * Closed with the others on shutdown; throws once this connection is closed.
   */
  duplicate(): RedisConnection {
    if (this.#closed) throw new Error(`The Redis connection "${this.name}" is closed; it cannot be duplicated.`);
    const copy = new RedisConnection(this.name, this.#options, {
      load: this.#load,
      logger: this.#logger,
      redactor: this.#redactor,
      track: this.#track,
    });

    copy.#untrack = this.#track(copy);

    return copy;
  }

  /**
   * Listens on a channel (the name as given — prefix it with {@link key}). The connection becomes a subscriber and
   * runs no other commands: use a {@link duplicate}. Returns a function that stops listening.
   *
   * The function removes only this registration: other listeners on the channel, even the same function registered
   * twice, keep receiving, and the connection leaves the channel with its last listener. A second call waits for the
   * running stop and does nothing after it succeeded; after a failed stop the next call tries again. After {@link close}
   * it does nothing. A listener that throws (or returns a rejected promise) is logged; the other listeners still receive
   * the message.
   *
   * Redis keeps nothing for a subscription whose connection is lost: what is published until it is back is gone. The
   * connection reconnects and subscribes again by itself; `onInterrupt` and `onResume` of `options` tell you when that gap
   * begins and ends, and the stop function ends them once it has resolved. A callback that is not a function throws a
   * `TypeError` before anything connects. A `subscribe` that fails leaves the connection open: close your {@link duplicate}.
   */
  async subscribe(
    channel: string,
    listener: (message: string) => void,
    options: RedisSubscribeOptions = {},
  ): Promise<() => Promise<void>> {
    if (
      options === null ||
      typeof options !== 'object' ||
      (options.onInterrupt !== undefined && typeof options.onInterrupt !== 'function') ||
      (options.onResume !== undefined && typeof options.onResume !== 'function')
    ) {
      throw new TypeError('The options of subscribe() must be an object with function callbacks.');
    }

    // Bound copies: the callbacks of a class instance keep their `this`, and a later change of `options` does not reach this call.
    const watcher = { onInterrupt: options.onInterrupt?.bind(options), onResume: options.onResume?.bind(options) };
    const client = await this.#connect();
    // Reports a listener's failure; it must not throw itself (an odd error value, a failing logger), or the other listeners lose the message.
    const failed = (error: unknown) => this.#report('error', 'A Redis subscription listener failed', error);
    // One function per registration, so a stop finds its own listener even when `listener` is registered twice.
    const registration = (message: string) => {
      // A message in the same chunk as the resubscribe confirmation arrives before `ready`: the gap is over, so say so first.
      // It holds for every channel because node-redis subscribes them again with one `SUBSCRIBE a b c`; a pattern or sharded subscription would be a command of its own.
      if (this.#down) {
        this.#down = false;
        this.#tell('onResume');
      }

      try {
        const result: unknown = listener(message);

        if (result !== null && typeof result === 'object' && typeof (result as PromiseLike<unknown>).then === 'function') {
          (result as PromiseLike<unknown>).then(undefined, failed);
        }
      } catch (error) {
        failed(error);
      }
    };

    await client.subscribe(channel, registration);
    this.#watchers.add(watcher);
    let stopping: Promise<void> | undefined;

    return () =>
      (stopping ??= (async () => {
        if (!this.#closed) await client.unsubscribe(channel, registration);
        // After the unsubscribe: a failed stop leaves its listener registered, and it keeps hearing of the gaps.
        this.#watchers.delete(watcher);
      })().catch((error: unknown) => {
        stopping = undefined;
        throw error;
      }));
  }

  /** Closes the socket (waits for replies in flight). Later commands throw. */
  async close(): Promise<void> {
    await this.closeWithin(Number.POSITIVE_INFINITY);
  }

  /**
   * @internal Closes the socket: waits at most `milliseconds` for replies in flight, then drops them (a command still waiting
   * rejects). 0 closes without waiting — for a connection that blocks on a command nobody will answer in time. A connection that is still connecting is waited for first.
   */
  async closeWithin(milliseconds: number): Promise<void> {
    this.#closed = true;
    // A closed duplicate leaves the shutdown's list: a caller that opens and closes duplicates does not grow it.
    this.#untrack?.();
    const client = await this.#client?.catch(() => undefined);

    this.#client = undefined;
    if (!client) return;
    const destroy = () => {
      try {
        client.destroy();
      } catch {
        // Already gone.
      }
    };

    if (milliseconds <= 0) return destroy();
    let timer: NodeJS.Timeout | undefined;
    const patience = Number.isFinite(milliseconds)
      ? new Promise<void>((resolve) => (timer = setTimeout(resolve, milliseconds)))
      : undefined;

    try {
      await Promise.race([client.close(), ...(patience ? [patience] : [])]);
    } catch {
      // Closed badly: dropped below.
    } finally {
      clearTimeout(timer);
      destroy();
    }
  }

  /** @internal Closes without waiting for replies in flight (see {@link closeWithin}). */
  destroy(): Promise<void> {
    return this.closeWithin(0);
  }

  /**
   * Calls the callbacks of the watchers — the only place that does. They run inside the driver's socket handlers: what escapes
   * from one would fail the connection, so a throw or a rejection is logged and the next watcher still hears.
   */
  #tell(event: 'onInterrupt' | 'onResume'): void {
    const report = (error: unknown) => this.#report('warn', `A Redis subscription's ${event} callback failed`, error);

    for (const watcher of [...this.#watchers]) {
      // Stopped by an earlier callback of this round.
      if (!this.#watchers.has(watcher)) continue;
      try {
        const result: unknown = watcher[event]?.();

        if (result !== null && typeof result === 'object' && typeof (result as PromiseLike<unknown>).then === 'function') {
          (result as PromiseLike<unknown>).then(undefined, report);
        }
      } catch (error) {
        report(error);
      }
    }
  }

  /**
   * Logs a failure with its text masked by the app's Redactor. It never throws (an odd error value, a failing logger or
   * redactor, a logger whose promise rejects): the callers run inside the driver's handlers, where a throw would break the socket's error path.
   */
  #report(level: 'warn' | 'error', message: string, error: unknown): void {
    try {
      let text: string;

      try {
        const shown = shownFor(error) ?? error;

        text = shown instanceof Error ? String(shown.message) : String(shown);
      } catch {
        text = Object.prototype.toString.call(error);
      }

      guardedLog(() => this.#logger[level](message, { connection: this.name, error: this.#redactor.text(text) }));
    } catch {
      // Nothing left to report to.
    }
  }

  #connect(): Promise<Client> {
    if (this.#closed)
      return Promise.reject(new Error(`The Redis connection "${this.name}" is closed (the application shut down).`));
    this.#client ??= this.#open().catch((error: unknown) => {
      this.#client = undefined; // the next command tries again
      throw error;
    });

    return this.#client;
  }

  async #open(): Promise<Client> {
    const { createClient } = await this.#load();
    let connected = false;

    this.#down = false;
    const client = createClient({
      url: this.#options.url,
      // A command while the connection is down fails at once instead of waiting in a queue (a request would hang).
      disableOfflineQueue: true,
      // A maintenance push swaps the socket without `reconnecting`, `ready` or a new subscribe, so a subscriber would lose messages unnoticed.
      // Off, a move of the server arrives as a lost connection.
      maintNotifications: 'disabled',
      socket: {
        connectTimeout: 5_000,
        // The first connect fails fast (Redis down, wrong URL); a lost connection is retried, at most every 2 s.
        reconnectStrategy: (retries: number, cause: Error) => (connected ? Math.min(50 * 2 ** retries, 2_000) : cause),
      },
    });

    // Without a listener, a connection error would crash the process.
    client.on('error', (error) => {
      // The driver's text is masked by the app's Redactor, like every error line of the framework.
      if (connected) this.#report('warn', 'The Redis connection failed; reconnecting', error);
    });
    client.on('reconnecting', () => {
      if (this.#down) return;
      this.#down = true;
      this.#tell('onInterrupt');
    });
    client.on('ready', () => {
      if (!this.#down) return;
      this.#down = false;
      this.#tell('onResume');
    });
    try {
      await client.connect();
    } catch (error) {
      try {
        client.destroy();
      } catch {
        // Already closed by the failed connect.
      }

      const reason = error instanceof Error ? error.message : String(error);

      throw new Error(`Could not connect to Redis "${this.name}" (${describeRedisUrl(this.#options.url)}): ${reason}`, {
        cause: error,
      });
    }

    connected = true;

    return client;
  }
}

/** How long shutdown waits for a duplicate's replies in flight before it drops the socket (ms). */
const DUPLICATE_DRAIN = 250;

/** For messages: the URL with its password masked. */
export function describeRedisUrl(url: string): string {
  try {
    const parsed = new URL(url);

    if (parsed.password) parsed.password = '***';

    // A password with a raw `/` or `@` ends the userinfo early: what the parser took for the path still holds a rest of it.
    return maskUrlPasswords(parsed.href);
  } catch {
    return '(invalid URL)';
  }
}

/**
 * The app's Redis connections, opened on first use and closed on shutdown: `redis.get()` is `default` (from `REDIS_URL`),
 * `redis.get('queue')` one of {@link defineRedisConnection}.
 */
export class RedisConnections {
  readonly #options: ReadonlyMap<string, RedisConnectionOptions>;
  readonly #logger: Logger;
  readonly #redactor: Redactor;
  readonly #load: () => Promise<ClientModule>;
  readonly #instances = new Map<string, RedisConnection>();
  readonly #duplicates = new Set<RedisConnection>();
  #client: Promise<ClientModule> | undefined;
  #closed = false;

  /**
   * `redactor` masks a connection's failure in the log — the app's, so the names its packages add count; without one, the core's key list.
   * @internal Built by the container, which applies the connections' key prefix.
   */
  constructor(options: { connections: Readonly<Record<string, RedisConnectionOptions>>; logger: Logger; redactor?: Redactor }) {
    this.#options = new Map(Object.entries(options.connections));
    this.#logger = options.logger.child({ channel: 'redis' });
    this.#redactor = options.redactor ?? new Redactor();
    this.#load = () =>
      (this.#client ??= loadClient().catch((error: unknown) => {
        this.#client = undefined;
        throw error;
      }));
  }

  /** The connection by name (default: `default`, from `REDIS_URL`). Nothing connects until its first command. */
  get(name = 'default'): RedisConnection {
    if (this.#closed) throw new Error(`The Redis connections are closed (the application shut down); cannot use "${name}".`);
    let connection = this.#instances.get(name);

    if (!connection) {
      connection = new RedisConnection(name, this.options(name), {
        load: this.#load,
        logger: this.#logger,
        redactor: this.#redactor,
        track: (copy) => {
          this.#duplicates.add(copy);

          return () => void this.#duplicates.delete(copy);
        },
      });
      this.#instances.set(name, connection);
    }

    return connection;
  }

  options(name = 'default'): RedisConnectionOptions {
    const options = this.#options.get(name);

    if (!options) {
      // The name often comes from a variable such as CACHE_CONNECTION, where a URL with its password may stand by mistake.
      const message = /^[\w.-]+$/.test(name)
        ? `Redis connection "${name}" is not configured. Known: ${this.names().join(', ')}. Add one with defineRedisConnection('${name}', …) in the app's config.`
        : `A Redis connection is not configured. Its name is not shown, because it is no plain name and may be a URL with a password. Known: ${this.names().join(', ')}. Check the variables that name a connection, such as CACHE_CONNECTION.`;

      throw new Error(message);
    }

    return options;
  }

  /** Names of every configured connection. */
  names(): string[] {
    return [...this.#options.keys()];
  }

  /** @internal Names of the connections the app uses — asked for with `get()` by a driver or the app — in that order. */
  inUse(): string[] {
    return [...this.#instances.keys()];
  }

  /**
   * Checks what can be checked without connecting: loads the client. Drivers call it when they boot, so a broken install
   * fails the start, not the first request; an unreachable Redis is noticed by the first command.
   * @internal
   */
  async verify(): Promise<void> {
    await this.#load();
  }

  /**
   * @internal Closes every opened connection, duplicates included. Later `get()` calls throw. A duplicate gets a moment to finish
   * what it waits for, then is dropped: one that blocks on a pop would hold the shutdown until the pop ends.
   */
  async close(): Promise<void> {
    this.#closed = true;
    const connections = [...this.#instances.values()];
    const duplicates = [...this.#duplicates];

    this.#instances.clear();
    this.#duplicates.clear();
    await Promise.all([
      ...connections.map((connection) => connection.close()),
      ...duplicates.map((connection) => connection.closeWithin(DUPLICATE_DRAIN)),
    ]);
  }
}
