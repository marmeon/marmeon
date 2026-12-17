import type { Cache, Limit } from '@marmeon/cache';
import {
  Application,
  Clock,
  durationToSeconds,
  ErrorReports,
  EventDispatcher,
  Logger,
  Redactor,
  type Container,
  type Duration,
} from '@marmeon/core';
import { collectDrivers, guardedLog } from '@marmeon/core/internal';
import type { Connections } from '@marmeon/database';
import { QueueConfig } from './config.ts';
import type { FailedJobStore, FailedJobStoreFactory, QueueConnection, QueueDriver, QueueDriverFactory } from './driver.ts';
import {
  DATABASE_QUEUE_DRIVERS,
  DatabaseFailedJobStore,
  DatabaseQueueDriver,
  FAILED_DATABASE_DRIVER,
  JOBS_TABLE,
  PRIORITY_COLUMN,
  QUEUE_DATABASE_DRIVER,
  tablesFound,
  type DatabaseQueueConnection,
  type QueueSqlDriver,
} from './drivers/database.ts';
import { NullFailedJobStore } from './drivers/memory.ts';
import { queueNameProblem, RedisQueueDriver } from './drivers/redis.ts';
import type { JobEvent } from './events.ts';
import type { QueueConnectionOptions } from './queue.ts';
import { JobRegistry, kindOf, MAX_DELAY_SECONDS, providerSourceOf, QueueError, QueueSetupError, timeoutOf } from './registry.ts';
import { JobRunner, type PayloadCipher } from './runner.ts';
import { MAX_PAUSED, PAUSE_LOCK, PAUSED_KEY, Worker, parsePaused, type QueueLimit } from './worker.ts';
import { withCode } from '@marmeon/core/internal';

/** A queue driver's package is missing — what to install, said at startup (the CLI prints it without a stack trace). */
async function importOptional<T>(load: () => Promise<T>, name: string, what: string, install: string): Promise<T> {
  try {
    return await load();
  } catch (error) {
    const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };

    if (code === 'ERR_MODULE_NOT_FOUND' && typeof message === 'string' && message.includes(name)) {
      throw new QueueSetupError(withCode('Q4', `${what} needs ${name}, which is not installed in this app: ${install}`));
    }

    throw error;
  }
}

/** The names the framework's own drivers answer to — a provider cannot bring a driver under one of them. */
export const BUILT_IN_QUEUE_DRIVERS = ['sync', 'database', 'redis'] as const;
export const BUILT_IN_FAILED_DRIVERS = ['database', 'null'] as const;

export const importDatabase = (what = 'QUEUE_DRIVER=database') =>
  importOptional(
    () => import('@marmeon/database'),
    '@marmeon/database',
    what,
    'marmeon add database (or pnpm add -E @marmeon/database@<version of your app>)',
  );
export const importEncryption = (what = 'An encrypted job (static encrypted)') =>
  importOptional(
    () => import('@marmeon/encryption'),
    '@marmeon/encryption',
    what,
    'marmeon add encryption (or pnpm add -E @marmeon/encryption@<version of your app>)',
  );
export const importRedis = () =>
  importOptional(
    () => import('@marmeon/redis'),
    '@marmeon/redis',
    'QUEUE_DRIVER=redis',
    'marmeon add redis (or pnpm add -E @marmeon/redis@<version of your app>)',
  );
export const importCache = (what = 'Unique jobs, withoutOverlapping, job.once, rateLimited() and throttleExceptions()') =>
  importOptional(
    () => import('@marmeon/cache'),
    '@marmeon/cache',
    what,
    'marmeon add cache (or pnpm add -E @marmeon/cache@<version of your app>)',
  );

/**
 * The queue's connections, built on first use: a driver per connection, the failed-job store, and workers for
 * `queue:work`. One per application.
 */
export class QueueConnections {
  readonly #container: Container;
  readonly #config: QueueConfig;
  readonly #drivers = new Map<string, QueueDriver>();
  readonly #queueFactories: ReadonlyMap<string, QueueDriverFactory>;
  readonly #failedFactories: ReadonlyMap<string, FailedJobStoreFactory>;
  readonly #custom = new Map<string, QueueConnection>();
  readonly #failures = new Map<string, unknown>();
  /** The limits `limit()` registered: connection, then queue. Checked right away when `preload()` has run (they need `@marmeon/cache`, which is optional), else when a worker runs. */
  readonly #limits = new Map<string, Map<string, { readonly raw: unknown; readonly checked: QueueLimit | undefined }>>();
  #readLimit: (typeof import('@marmeon/cache/internal'))['limitsOf'] | undefined;
  #failed: FailedJobStore | undefined;
  #runner: JobRunner | undefined;

  /** @internal Built by the container. */
  constructor(container: Container, config: QueueConfig) {
    this.#container = container;
    this.#config = config;
    // The drivers that providers bring: a built-in name, a name twice or a malformed one stops the start here.
    const { providers } = container.make(Application);

    this.#queueFactories = collectDrivers<QueueDriverFactory>(providers, 'queueDrivers', BUILT_IN_QUEUE_DRIVERS, 'queue driver');
    this.#failedFactories = collectDrivers<FailedJobStoreFactory>(
      providers,
      'failedJobDrivers',
      BUILT_IN_FAILED_DRIVERS,
      'failed-job store',
    );
  }

  /**
   * @internal Fails the start when `QUEUE_DRIVER` or `QUEUE_FAILED_DRIVER` names a driver nobody brought (a typo never lands on another
   * driver), and builds what a driver of a provider provides — its factory's errors surface now, not at the first dispatch.
   */
  verify(): void {
    this.options(this.default);
    const failed = this.#config.failed.driver;

    if (!(BUILT_IN_FAILED_DRIVERS as readonly string[]).includes(failed) && !this.#failedFactories.has(failed)) {
      throw new QueueSetupError(
        withCode(
          'Q4',
          `QUEUE_FAILED_DRIVER=${failed} is not a failed-job store. Known: ${[...BUILT_IN_FAILED_DRIVERS, ...this.#failedFactories.keys()].join(', ')}.`,
        ),
      );
    }

    this.failed();
  }

  get default(): string {
    return this.#config.default;
  }

  names(): string[] {
    return [...Object.keys(this.#config.connections), ...this.#queueFactories.keys()];
  }

  /** @internal Whether `name` is a connection — a config entry that names a driver, or a provider's driver — without building any driver. */
  has(name: string): boolean {
    const built = Object.hasOwn(this.#config.connections, name) ? this.#config.connections[name] : undefined;

    return (built !== undefined && built.driver !== 'custom') || this.#queueFactories.has(name);
  }

  options(name: string): QueueConnectionOptions {
    const options = this.find(name);

    if (!options)
      throw new QueueSetupError(
        withCode('Q4', `The queue connection "${name}" is not configured. Known: ${this.names().join(', ')}.`),
      );

    return options;
  }

  /** @internal {@link options}, or `undefined` for a name that is no connection. */
  find(name: string): QueueConnectionOptions | undefined {
    // A `custom` entry of an overridden config names no factory of its own: only a provider's driver is custom.
    const built = Object.hasOwn(this.#config.connections, name) ? this.#config.connections[name] : undefined;

    if (built && built.driver !== 'custom') return built;
    const custom = this.#customConnection(name);

    return custom && { driver: 'custom', queue: custom.queue, retryAfterSeconds: custom.retryAfterSeconds };
  }

  /**
   * The connection a provider's driver provides — built once, its failure remembered (a factory that throws does not run, and leak,
   * again on every lookup). The result is checked: a driver without a positive `retryAfterSeconds` never runs.
   */
  #customConnection(name: string): QueueConnection | undefined {
    const made = this.#custom.get(name);

    if (made) return made;
    if (this.#failures.has(name)) throw this.#failures.get(name);
    const factory = this.#queueFactories.get(name);

    if (!factory) return undefined;
    try {
      const checked = checkConnection(name, factory({ name, container: this.#container, clock: this.#container.make(Clock) }));

      this.#custom.set(name, checked);

      return checked;
    } catch (error) {
      this.#failures.set(name, error);
      throw error;
    }
  }

  /** The driver of a connection that keeps jobs (not `sync`). */
  driver(name: string): QueueDriver {
    let driver = this.#drivers.get(name);

    if (!driver) {
      const options = this.options(name);

      if (options.driver === 'sync')
        throw new QueueSetupError(
          withCode('Q4', `The sync queue connection runs each job when it is dispatched — it keeps no jobs to work on.`),
        );
      const clock = this.#container.make(Clock);

      driver =
        options.driver === 'custom'
          ? this.#customConnection(name)!.driver
          : options.driver === 'redis'
            ? new RedisQueueDriver(
                async () => this.#container.make((await importRedis()).RedisConnections).get(options.connection),
                { retryAfterSeconds: options.retryAfterSeconds, clock },
              )
            : new DatabaseQueueDriver(async () => this.#database(options.connection, QUEUE_DATABASE_DRIVER), {
                retryAfterSeconds: options.retryAfterSeconds,
                clock,
              });
      this.#drivers.set(name, driver);
    }

    return driver;
  }

  /** @internal Where failed jobs go (`QUEUE_FAILED_DRIVER`). */
  failed(): FailedJobStore {
    this.#failed ??= this.#failedStore();

    return this.#failed;
  }

  #failedStore(): FailedJobStore {
    const name = this.#config.failed.driver;

    if (name === 'null') return new NullFailedJobStore();
    if (name === 'database')
      return new DatabaseFailedJobStore(async () => this.#database(this.#config.failed.connection, FAILED_DATABASE_DRIVER));
    const factory = this.#failedFactories.get(name);

    if (!factory)
      throw new QueueSetupError(
        withCode(
          'Q4',
          `QUEUE_FAILED_DRIVER=${name} is not a failed-job store. Known: ${[...BUILT_IN_FAILED_DRIVERS, ...this.#failedFactories.keys()].join(', ')}.`,
        ),
      );
    const key = `failed:${name}`;

    if (this.#failures.has(key)) throw this.#failures.get(key);
    try {
      const store = factory({ container: this.#container });
      const members = ['record', 'all', 'find', 'forget', 'flush', 'prune'] as const;

      if (members.some((member) => typeof (store as Partial<FailedJobStore> | undefined)?.[member] !== 'function')) {
        throw new QueueSetupError(
          withCode('Q4', `The failed-job store "${name}" must return a FailedJobStore (${members.join(', ')}).`),
        );
      }

      return store;
    } catch (error) {
      this.#failures.set(key, error);
      throw error;
    }
  }

  /** @internal The worker and the `sync` connection share it. */
  runner(): JobRunner {
    this.#runner ??= new JobRunner(
      this.#container,
      this.#container.make(JobRegistry),
      () => this.cipher(),
      () => this.cache(),
    );

    return this.#runner;
  }

  /**
   * Caps how many jobs of `queue` start per window across every worker of the connection (`Limit.perMinute(10)`); a job over the cap waits in the queue,
   * its attempt not used. `options.connection` names the connection, default the default connection. Call it in the `boot()` of a provider that boots after
   * `QueueServiceProvider` (the app's own and the modules' do, when the queue's provider is discovered, the default): it applies to workers built after it.
   *
   * Throws a `QueueSetupError` (`Q4`) at once for an `options` that is no `{ connection }`, an unknown connection, `sync` (no workers), a queue name that is
   * empty, not text or `*`, a second limit for the same connection and queue — and, when `@marmeon/cache` is installed and `QueueServiceProvider` has booted, for a
   * value that is no `Limit` of it, a key (`.by()`), fewer than one start or a window past the longest delay. `Limit.none()` sets no limit. Called earlier (a provider that
   * boots before the queue's), those last checks wait until a worker runs, before its first claim. See `docs/queues.md#limiting-a-queue`.
   */
  limit(queue: string, limit: Limit, options: { readonly connection?: string } = {}): this {
    const refuse = (message: string): never => {
      throw new QueueSetupError(withCode('Q4', message));
    };

    if (typeof options !== 'object' || options === null || Array.isArray(options))
      refuse(`QueueConnections.limit() takes its options as { connection }, not ${kindOf(options)}.`);
    const unknown = Object.keys(options).filter((key) => key !== 'connection');

    if (unknown.length > 0)
      refuse(
        `QueueConnections.limit() has no option ${unknown.map((key) => JSON.stringify(key)).join(', ')}; it takes { connection } only.`,
      );
    if (options.connection !== undefined && (typeof options.connection !== 'string' || options.connection === ''))
      refuse(`QueueConnections.limit() takes the name of a connection in { connection }, not ${kindOf(options.connection)}.`);
    if (typeof queue !== 'string' || queue === '' || queue === '*') {
      refuse(
        `QueueConnections.limit() takes the name of one queue, not ${typeof queue === 'string' ? JSON.stringify(queue) : kindOf(queue)}. A limit over several queues is not available; rateLimited() limits a group of jobs.`,
      );
    }

    const connection = options.connection ?? this.default;

    if (this.options(connection).driver === 'sync') {
      refuse(
        `QueueConnections.limit() cannot limit the sync queue connection "${connection}": it runs each job when it is dispatched and has no workers.`,
      );
    }

    // With the cache's reader loaded, a limit is judged now; `Limit.none()` is no limit and registers nothing, so it can come twice or next to a real one.
    const checked = this.#readLimit
      ? checkedLimit(this.#readLimit, limit, `QueueConnections.limit('${queue}') of the ${connection} connection`)
      : undefined;

    if (checked === null) return this;
    const registered =
      this.#limits.get(connection) ?? new Map<string, { readonly raw: unknown; readonly checked: QueueLimit | undefined }>();

    if (registered.has(queue))
      refuse(
        `The "${queue}" queue of the ${connection} connection has a limit already: QueueConnections.limit() takes one per queue. Register it once, in one provider.`,
      );
    registered.set(queue, { raw: limit, checked });
    this.#limits.set(connection, registered);

    return this;
  }

  /** @internal Loads what `limit()` needs of `@marmeon/cache` to judge a limit at once; nothing happens (and no error) without the package — a missing cache is the `QueueSetupError` of the worker's `run()`. */
  async preload(): Promise<void> {
    try {
      await importCache();
    } catch (error) {
      if (error instanceof QueueSetupError) return;
      throw error;
    }

    this.#readLimit = (await import('@marmeon/cache/internal')).limitsOf;
  }

  /** The limits of one connection for a worker: what `run()` resolves before its first claim. `undefined` when none was registered. */
  #limitsOf(
    connection: string,
  ): (() => Promise<{ readonly queues: ReadonlyMap<string, QueueLimit>; readonly cache: Cache } | undefined>) | undefined {
    const registered = this.#limits.get(connection);

    if (!registered || registered.size === 0) return undefined;
    const snapshot = new Map(registered);
    const what = 'A queue limit (QueueConnections.limit())';

    return async () => {
      await importCache(what);
      const { limitsOf } = await import('@marmeon/cache/internal');
      const queues = new Map<string, QueueLimit>();

      for (const [queue, { raw, checked }] of snapshot) {
        const found =
          checked ?? checkedLimit(limitsOf, raw, `QueueConnections.limit('${queue}') of the ${connection} connection`);

        if (found !== null) queues.set(queue, found);
      }

      if (queues.size === 0) return undefined;

      return { queues, cache: await this.cache(what, 'keeps its counter') };
    };
  }

  /**
   * Keeps workers from claiming jobs of `queues` (a name or a list) on `options.connection` (default: `QUEUE_DRIVER`); running jobs end normally, and a worker follows within about a second. Only workers that share this cache see it: with `CACHE_DRIVER=memory`, only those of this process.
   * Throws a `QueueError` for a bad name or argument, more than 1000 paused queues, or a lock that another change holds for more than 5 s or that ran out during this change; a `QueueSetupError` (`Q4`) without a cache, for `sync` or an unknown connection; the cache's own error when it cannot be read or written.
   * See `docs/queues.md#pausing-a-queue`.
   */
  async pause(queues: string | readonly string[], options: { readonly connection?: string } = {}): Promise<void> {
    await this.#change(queues, options, (paused, names) => new Set([...paused, ...names]));
  }

  /** Lets workers claim jobs of `queues` on `options.connection` (default: `QUEUE_DRIVER`) again; only workers that share this cache see it (with `CACHE_DRIVER=memory`, only those of this process). Throws as {@link QueueConnections.pause} does, the cache's own error included. See `docs/queues.md#pausing-a-queue`. */
  async resume(queues: string | readonly string[], options: { readonly connection?: string } = {}): Promise<void> {
    await this.#change(queues, options, (paused, names) => new Set([...paused].filter((queue) => !names.includes(queue))));
  }

  /**
   * The paused queues of `options.connection` (default: `QUEUE_DRIVER`), sorted; a stored value that is no list of queue names counts as none.
   * Throws a `QueueError` for a bad argument, a `QueueSetupError` (`Q4`) as {@link QueueConnections.pause} does, and the cache's own error when it cannot be read. See `docs/queues.md#pausing-a-queue`.
   */
  async paused(options: { readonly connection?: string } = {}): Promise<string[]> {
    const connection = this.#pausable(options);
    const cache = await this.cache('queue:pause', 'keeps its state');

    return this.#readPaused(cache, connection);
  }

  #pausable(options: unknown): string {
    // A JS caller's `pause('mail', 'redis')` or `{ connection: 5 }` would otherwise pause the default connection or throw somewhere else.
    if (typeof options !== 'object' || options === null || Array.isArray(options))
      throw new QueueError(
        `\`options\` is an object { connection }, not a value of type ${Array.isArray(options) ? 'array' : kindOf(options)}.`,
      );
    // A misspelt key (`{ conection: 'redis' }`) would otherwise change the default connection's queues.
    const unknown = Object.keys(options).filter((key) => key !== 'connection');

    if (unknown.length > 0)
      throw new QueueError(
        `\`options\` has no ${unknown.map((key) => JSON.stringify(key)).join(', ')}; it takes { connection } only.`,
      );
    const { connection: given } = options as { connection?: unknown };

    if (given !== undefined && typeof given !== 'string')
      throw new QueueError(
        `{ connection } is the name of a queue connection, not a value of type ${Array.isArray(given) ? 'array' : kindOf(given)}.`,
      );
    const connection = given ?? this.default;

    if (this.options(connection).driver === 'sync')
      throw new QueueSetupError(
        withCode('Q4', 'The sync queue connection runs each job when it is dispatched — there is nothing to pause.'),
      );

    return connection;
  }

  async #readPaused(cache: Cache, connection: string): Promise<string[]> {
    const value = await cache.get(PAUSED_KEY(connection));
    const queues = parsePaused(value);

    if (queues === undefined) {
      guardedLog(() =>
        this.#container
          .make(Logger)
          .warn(
            `The cache holds no list of at most ${MAX_PAUSED} queue names at ${PAUSED_KEY(connection)}; no queue counts as paused.`,
          ),
      );

      return [];
    }

    return queues;
  }

  async #change(
    queues: unknown,
    options: unknown,
    next: (paused: ReadonlySet<string>, names: readonly string[]) => ReadonlySet<string>,
  ): Promise<void> {
    if (typeof queues !== 'string' && !Array.isArray(queues))
      throw new QueueError(`Name the queues as a string or an array of strings, not a value of type ${kindOf(queues)}.`);
    const names: unknown[] = typeof queues === 'string' ? [queues] : [...(queues as unknown[])];
    const connection = this.#pausable(options);

    for (const queue of names) {
      if (typeof queue !== 'string' || queue === '' || queue === '*')
        throw new QueueError(
          `${typeof queue === 'string' ? JSON.stringify(queue) : `A value of type ${kindOf(queue)}`} is not a queue name: name the queues to pause or resume (not an empty name, not *).`,
        );
      const problem = this.options(connection).driver === 'redis' ? queueNameProblem(queue) : undefined;

      if (problem !== undefined) throw new QueueError(problem);
    }

    const cache = await this.cache('queue:pause', 'keeps its state');
    // Two commands at once read, change and write the same list: the lock keeps either from losing the other's queue.
    const lock = cache.lock(PAUSE_LOCK(connection), 30);
    const done = await lock.block(5, async () => {
      const paused = next(new Set(await this.#readPaused(cache, connection)), names as string[]);

      if (paused.size > MAX_PAUSED)
        throw new QueueError(
          `At most ${MAX_PAUSED} queues can be paused at once (the change would make ${paused.size}): every worker on all queues names each of them to its driver.`,
        );
      // A lock that ran out during the read let another change write meanwhile: writing now would replace its list with one that lacks its queues.
      if (!(await lock.owned()))
        throw new QueueError(
          `The lock ${PAUSE_LOCK(connection)} ran out while the paused queues of ${connection} were read, so nothing was written. Run the change again.`,
        );
      if (paused.size === 0) await cache.forget(PAUSED_KEY(connection));
      else await cache.put(PAUSED_KEY(connection), [...paused].sort());
      // A lock that ran out meanwhile let another change read the old list: this write may have replaced theirs.
      if (!(await lock.owned()))
        throw new QueueError(
          `The lock ${PAUSE_LOCK(connection)} ran out while the paused queues of ${connection} were written, so another change may have run meanwhile. Check them with queue:size or paused(), and run the change again.`,
        );
    });

    if (!done.ok)
      throw new QueueError(
        `Could not change the paused queues of the ${connection} connection: another change held ${PAUSE_LOCK(connection)} for more than 5 seconds. Try again.`,
      );
  }

  /** @internal The app's cache (@marmeon/cache) — for unique jobs, `withoutOverlapping`, `job.once`, `rateLimited` and `throttleExceptions`; `what` and `keeps` name another use in the messages that say it is missing. */
  async cache(
    what = 'Unique jobs, withoutOverlapping, job.once, rateLimited() and throttleExceptions()',
    keeps = 'keep their locks and counters',
  ): Promise<Cache> {
    const { Cache } = await importCache(what);

    if (!this.#container.has(Cache)) {
      throw new QueueSetupError(
        withCode(
          'Q4',
          `${what} ${keeps} in the app's cache — register the CacheServiceProvider of @marmeon/cache (add it to the app: marmeon add cache).`,
        ),
      );
    }

    return this.#container.make(Cache);
  }

  /** @internal Dispatches a job event through the app's `EventDispatcher` (listeners built from the root container). */
  readonly events = (event: JobEvent): Promise<void> => this.#container.make(EventDispatcher).dispatch(event);

  /** @internal The app's `Encrypter`, for `static encrypted` jobs. */
  async cipher(): Promise<PayloadCipher> {
    const { Encrypter } = await importEncryption();

    if (!this.#container.has(Encrypter))
      throw new QueueSetupError(
        withCode(
          'Q4',
          'An encrypted job (static encrypted) needs the EncryptionServiceProvider of @marmeon/encryption and an APP_KEY.',
        ),
      );

    return this.#container.make(Encrypter);
  }

  /**
   * A worker for `connection`. It renews the claim of each running job (`{ heartbeat: false }` turns that off) when the connection's driver can
   * (`extend`): a job may then run longer than `retryAfterSeconds`. Otherwise it checks that every job's timeout fits the connection's `retryAfterSeconds`:
   * a job may hold its claim for `timeout` plus `stopTimeout` (the grace before its worker gives up), and must be done before
   * another worker may claim it again. Throws a `QueueSetupError` (`Q4`) for the `sync` connection, which has nothing to work, and — without
   * renewals — for a job whose timeout does not fit. See `docs/queues.md#timeouts-and-retryafterseconds`.
   */
  worker(connection: string, stopTimeout: Duration, workerOptions: { readonly heartbeat?: boolean } = {}): Worker {
    const options = this.options(connection);

    if (options.driver === 'sync')
      throw new QueueSetupError(
        withCode(
          'Q4',
          'The sync queue connection runs each job when it is dispatched — there is nothing for a worker to do. Use --connection=database (or redis).',
        ),
      );
    const driver = this.driver(connection);
    // Only a driver whose `extend` is a function can renew: anything else (or `heartbeat: false`) keeps the timeout check.
    const heartbeat = workerOptions.heartbeat !== false && typeof driver.extend === 'function';

    if (!heartbeat)
      checkTimeouts(this.#container.make(JobRegistry), connection, options.retryAfterSeconds, durationToSeconds(stopTimeout));
    const limits = this.#limitsOf(connection);

    return new Worker({
      driver,
      heartbeat,
      connection,
      runner: this.runner(),
      failed: this.failed(),
      clock: this.#container.make(Clock),
      logger: this.#container.make(Logger).child({ channel: 'queue' }),
      retryAfterSeconds: options.retryAfterSeconds,
      events: this.events,
      ...(limits ? { limits } : {}),
      ...(this.#container.has(ErrorReports) ? { errors: this.#container.make(ErrorReports) } : {}),
      // The app's: the names its packages add (the session's cookie) are masked in failed jobs and their log lines too.
      ...(this.#container.has(Redactor) ? { redactor: this.#container.make(Redactor) } : {}),
    });
  }

  /**
   * @internal The pool of the database connection a queue connection keeps its jobs on, for the warning of `queue:work --concurrency`:
   * `sqlite` (one connection, statements one after the other) or `pgsql` or `mysql` with the size of its pool (`poolMax`); `undefined` for Redis, a
   * custom driver, and a database driver the queue does not run on.
   */
  async poolLimit(
    connection: string,
  ): Promise<{ readonly driver: QueueSqlDriver; readonly limit: number; readonly database: string } | undefined> {
    const options = this.options(connection);

    if (options.driver !== 'database') return undefined;
    const { Connections } = await importDatabase();
    const database = this.#container.make(Connections).options(options.connection);

    if (database.driver === 'sqlite') return { driver: 'sqlite', limit: 1, database: options.connection };

    // 10 is the pool's size without a `poolMax` (see postgres.ts and mysql.ts); the app's own connections always carry one (DB_POOL_MAX).
    return database.driver === 'pgsql' || database.driver === 'mysql'
      ? { driver: database.driver, limit: database.poolMax ?? 10, database: options.connection }
      : undefined;
  }

  async #database(
    connection: string,
    feature: { readonly what: string; readonly instead: string },
  ): Promise<DatabaseQueueConnection> {
    const { Connections } = await importDatabase(feature.what);
    const internal = await import('@marmeon/database/internal');
    const { requireDriver } = internal;
    const connections = this.#container.make(Connections);
    // The driver first: a connection that cannot run the queue's SQL is never opened.
    const driver = requireDriver(connections.options(connection).driver, DATABASE_QUEUE_DRIVERS, feature);

    return databaseQueueConnection(connections, connection, driver, internal);
  }
}

/**
 * @internal The connection the database queue and the failed-job store write through: `connection` of `connections`, joining its transactions.
 * `transactionKey` is the key the queue driver and the `database` failed-job store order their writes inside a transaction by.
 */
export function databaseQueueConnection(
  connections: Connections,
  connection: string,
  driver: QueueSqlDriver,
  internal: Pick<
    typeof import('@marmeon/database/internal'),
    'tableHasColumn' | 'ambientConnectionKey' | 'ambientTransactionIsolation'
  >,
): DatabaseQueueConnection {
  return {
    db: connections.get(connection),
    driver,
    inTransaction: () => connections.inTransaction(connection),
    transaction: queueTransaction(connections, connection),
    transactionKey: () => internal.ambientConnectionKey(connections, connection),
    isolationLevel: () => internal.ambientTransactionIsolation(connections, connection),
    hasPriority: (through) => internal.tableHasColumn(connections, connection, JOBS_TABLE, PRIORITY_COLUMN, 'integer', through),
    hasTables: (through) =>
      tablesFound((table, column) => internal.tableHasColumn(connections, connection, table, column, undefined, through)),
  };
}

/**
 * @internal The `transaction` of a database queue connection: `connections.transaction()` on `connection`, with the isolation level the driver asks for (the
 * claim of MySQL asks for READ COMMITTED) and none when it asks for none.
 */
export function queueTransaction(
  connections: {
    transaction: (work: () => any, options?: { connection?: string; isolationLevel?: 'read committed' }) => Promise<any>;
  },
  connection: string,
): NonNullable<DatabaseQueueConnection['transaction']> {
  return (work, options) =>
    connections.transaction(() => work(), {
      connection,
      ...(options?.isolationLevel === undefined ? {} : { isolationLevel: options.isolationLevel }),
    });
}

/** A limit as the worker counts it, or `null` for `Limit.none()`; anything the queue cannot honour is a `QueueSetupError` (`Q4`). */
function checkedLimit(
  limitsOf: (
    value: unknown,
    refuse: (reason: string) => Error,
    example?: string,
  ) => readonly { readonly maxAttempts: number; readonly decaySeconds: number; readonly key: string }[],
  value: unknown,
  where: string,
): QueueLimit | null {
  // One limit per queue: a list, even of one, is not a limit.
  if (Array.isArray(value))
    throw new QueueSetupError(withCode('Q4', `${where} needs a Limit of @marmeon/cache (\`Limit.perMinute(10)\`), not a list.`));
  const found = limitsOf(
    value,
    (reason) => new QueueSetupError(withCode('Q4', `${where} ${reason}.`)),
    '`Limit.perMinute(10)`',
  )[0]!;

  if (found.maxAttempts === Number.POSITIVE_INFINITY) return null;
  if (found.key !== '')
    throw new QueueSetupError(
      withCode(
        'Q4',
        `${where} limits a whole queue and takes no key (\`.by('${found.key}')\`). For a limit per key or per group of jobs, use rateLimited() with Limit.by().`,
      ),
    );
  // Fewer than one start per window could never be met: the queue would wait for ever.
  if (found.maxAttempts < 1)
    throw new QueueSetupError(withCode('Q4', `${where} allows at least 1 start per window, not ${found.maxAttempts}.`));
  if (found.decaySeconds > MAX_DELAY_SECONDS)
    throw new QueueSetupError(
      withCode('Q4', `${where}: a window is at most ${MAX_DELAY_SECONDS} seconds, not ${found.decaySeconds}.`),
    );

  return { maxAttempts: found.maxAttempts, decaySeconds: found.decaySeconds };
}

const DRIVER_MEMBERS = ['push', 'reserve', 'ack', 'release', 'fail', 'size', 'queues'] as const;

/** What a queue driver's factory returned, or why it cannot run: every required member, a queue, a positive `retryAfterSeconds`, and no transaction join without `using`. */
function checkConnection(name: string, connection: unknown): QueueConnection {
  const { driver, queue, retryAfterSeconds } = (connection ?? {}) as Partial<QueueConnection>;

  if (DRIVER_MEMBERS.some((member) => typeof driver?.[member] !== 'function')) {
    throw new QueueSetupError(
      withCode(
        'Q4',
        `The queue driver "${name}" must return { driver, queue, retryAfterSeconds } with a QueueDriver (${DRIVER_MEMBERS.join(', ')}).`,
      ),
    );
  }

  if (typeof queue !== 'string' || queue === '')
    throw new QueueSetupError(withCode('Q4', `The queue driver "${name}" returned no default queue name.`));
  if (typeof retryAfterSeconds !== 'number' || !Number.isFinite(retryAfterSeconds) || retryAfterSeconds <= 0) {
    throw new QueueSetupError(
      withCode(
        'Q4',
        `The queue driver "${name}" returned retryAfterSeconds ${String(retryAfterSeconds)} — it must be a positive number of seconds, or a claim could be taken again at once and run twice.`,
      ),
    );
  }

  // A driver that joins the app's transaction writes through it: without `using` a push could land outside and survive a rollback.
  if (typeof driver!.joinsTransaction === 'function' && typeof driver!.using !== 'function') {
    throw new QueueSetupError(
      withCode(
        'Q4',
        `The queue driver "${name}" has joinsTransaction() but no using(transaction): a job it pushes inside a transaction could outlive a rollback. Give it both, or neither.`,
      ),
    );
  }

  return { driver: driver!, queue, retryAfterSeconds };
}

/** Every job must be done (timeout + the worker's grace) before its claim may be taken again (`retryAfterSeconds`) — else it runs twice. */
export function checkTimeouts(registry: JobRegistry, connection: string, retryAfterSeconds: number, stopTimeout: number): void {
  const offenders = registry.all().filter((job) => timeoutOf(job) + stopTimeout >= retryAfterSeconds);

  if (offenders.length === 0) return;
  const list = offenders
    .map(
      (job) =>
        `${job.job} (timeout ${timeoutOf(job)}s${providerSourceOf(registry, job) === undefined ? '' : `, ${providerSourceOf(registry, job)}`})`,
    )
    .join(', ');

  throw new QueueSetupError(
    withCode(
      'Q4',
      `The queue connection "${connection}" gives a claimed job ${retryAfterSeconds}s (retryAfterSeconds) before another worker may take it, but ${list} may hold it ` +
        `for its timeout plus the worker's --stop-timeout of ${stopTimeout}s — a second worker would run it while the first still does. ` +
        `Raise retryAfterSeconds (e.g. QUEUE_DATABASE_RETRY_AFTER_SECONDS) above timeout + stop timeout, or lower the job's static timeout.`,
    ),
  );
}
