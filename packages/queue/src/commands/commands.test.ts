import { MIGRATIONS_LINKED_OUT, migrationsLinkedOut, tree } from '../../../../scripts/test/link-refusal.js';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CliServiceProvider, DevProcesses } from 'marmeon';
import { CommandRegistry } from 'marmeon/internal';
import { CacheServiceProvider, Cache } from '@marmeon/cache';
import {
  Clock,
  CommandArgumentsError,
  createApplication,
  Logger,
  resolveConfig,
  type Application,
  type Resolver,
} from '@marmeon/core';
import { readStubManifest } from '@marmeon/core/internal';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider, sql, type Migration } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  composingTarget,
  connectionOptions,
  databaseConnections,
  migrate,
  openDriver,
  silent,
  type MysqlTarget,
} from '../__fixtures__/targets.ts';
import { QueueConnections } from '../connections.ts';
import type { QueueDriver } from '../driver.ts';
import { Queue, QueueConfig, QueueServiceProvider } from '../index.ts';
import {
  MakeQueueTableCommand,
  QUEUE_BATCHES_MIGRATION,
  QUEUE_MIGRATION,
  QUEUE_PRIORITY_MIGRATION,
  QueueFailedCommand,
  QueueFlushCommand,
  QueueForgetCommand,
  QueuePruneFailedCommand,
  QueueRetryCommand,
  QueueSizeCommand,
} from './failed.ts';
import { JobRegistry } from '../registry.ts';
import { MemoryFailedJobStore, MemoryQueueDriver } from '../drivers/memory.ts';
import { QueueClearCommand } from './clear.ts';
import { QueuePruneBatchesCommand } from './prune-batches.ts';
import { QueuePauseCommand, QueueResumeCommand } from './pause.ts';
import { QueueRestartCommand } from './restart.ts';
import { QueueWorkCommand } from './work.ts';
import { tempDir } from '../../../../scripts/test/temp-dir.js';

// Runs the prune command on MySQL as well when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`).
const MYSQL = process.env.MARMEON_TEST_MYSQL_URL !== undefined;

// The console builds the command through the container, which injects the application.
const application = await createApplication({ root: import.meta.dirname, modules: [], discover: false }, { phase: 'build' });
const command = () => application.container.make(MakeQueueTableCommand);

class PingJob {
  static readonly job = 'test.ping';
  static readonly schema = v.object({ n: v.number() });
  handle() {}
}

class SecretJob {
  static readonly job = 'test.secret';
  static readonly schema = v.object({ token: v.string() });
  static readonly encrypted = true;
  handle() {}
}

async function app(
  options: {
    env?: Record<string, string>;
    providers?: 'all' | 'no-database' | 'no-encryption';
    jobs?: unknown[];
    cache?: { root: string };
    logger?: Logger;
    priorities?: boolean;
    extra?: unknown[];
    redact?: { keys: string[] };
  } = {},
): Promise<Application & { clock: TestClock }> {
  const clock = new TestClock();
  const providers =
    options.providers === 'no-database'
      ? [CliServiceProvider, QueueServiceProvider]
      : options.providers === 'no-encryption'
        ? [CliServiceProvider, DatabaseServiceProvider, QueueServiceProvider]
        : [CliServiceProvider, DatabaseServiceProvider, EncryptionServiceProvider, QueueServiceProvider];
  const application = await createApplication(
    {
      root: options.cache?.root ?? tempDir('marmeon-queue-commands-'),
      discover: false,
      providers: [...providers, ...(options.cache ? [CacheServiceProvider] : []), ...((options.extra ?? []) as never[])],
      modules: [{ name: 'test', jobs: (options.jobs ?? [PingJob]) as never }],
      ...(options.redact === undefined ? {} : { redact: options.redact }),
    },
    {
      env: {
        DB_MANAGED: 'false',
        DB_DRIVER: 'sqlite',
        DB_DATABASE: ':memory:',
        APP_KEY: 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=',
        NODE_ENV: 'test',
        ...options.env,
      },
      override: (container) => {
        container.instance(Clock, clock);
        container.instance(Logger, options.logger ?? silent);
      },
    },
  );

  if (application.container.has(Connections))
    await migrate(application.container.make(Connections), { priorities: options.priorities ?? true });

  return Object.assign(application, { clock });
}

function input(root: string, args: string[] = [], options: Record<string, unknown> = {}) {
  const lines: string[] = [];
  const output = {
    success: (line: string) => lines.push(`✓ ${line}`),
    error: (line: string) => lines.push(`✗ ${line}`),
    warn: (line: string) => lines.push(`! ${line}`),
    line: (line = '') => lines.push(line),
  };

  return { input: { root, args, options, output, spawn: async () => 0 } as never, lines };
}

describe('the queue provider', () => {
  it('adds the queue commands and a worker for `marmeon dev` — none with the sync connection', async () => {
    await using application = await app();
    const commands = application.container
      .make(CommandRegistry)
      .all()
      .map((command) => command.command);

    expect(commands).toEqual(
      expect.arrayContaining([
        'queue:work',
        'queue:restart',
        'queue:clear',
        'queue:pause',
        'queue:resume',
        'queue:failed',
        'queue:retry',
        'queue:forget',
        'queue:flush',
        'queue:prune-failed',
        'queue:prune-batches',
        'queue:size',
        'make:queue-table',
      ]),
    );
    expect(application.container.make(DevProcesses).all()).toEqual([{ name: 'queue', args: ['queue:work', '--stop-timeout=5'] }]);

    await using sync = await app({ env: { QUEUE_DRIVER: 'sync' } });
    expect(sync.container.make(DevProcesses).all()).toEqual([]);
  });

  it('lists the queue commands while the app only registers (marmeon build)', async () => {
    const built = await createApplication(
      {
        root: tempDir('marmeon-queue-commands-'),
        discover: false,
        providers: [CliServiceProvider, QueueServiceProvider],
      },
      { phase: 'build', env: { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:' } },
    );

    expect(
      built.container
        .make(CommandRegistry)
        .all()
        .map((command) => command.command),
    ).toEqual(expect.arrayContaining(['queue:work', 'queue:size', 'make:queue-table']));
  });

  it('fails the start with what is missing: the database package for QUEUE_DRIVER=database, the Encrypter for encrypted jobs', async () => {
    await expect(app({ providers: 'no-database' })).rejects.toThrow(
      'The database queue needs the DatabaseServiceProvider of @marmeon/database (add it to the app: marmeon add database).',
    );
    await using sync = await app({ providers: 'no-database', env: { QUEUE_DRIVER: 'sync', QUEUE_FAILED_DRIVER: 'null' } });
    expect(sync.container.make(Queue)).toBeDefined();
    await expect(app({ providers: 'no-encryption', jobs: [SecretJob] })).rejects.toThrow(
      'An encrypted job (static encrypted) needs the EncryptionServiceProvider',
    );
    await expect(app({ env: { QUEUE_DATABASE_CONNECTION: 'reporting' } })).rejects.toThrow(
      /Database connection "reporting" is not configured/,
    );
    await expect(app({ env: { QUEUE_DRIVER: 'redis' } })).rejects.toThrow(
      'QUEUE_DRIVER=redis needs the RedisServiceProvider of @marmeon/redis (add it to the app: marmeon add redis).',
    );
  });
});

describe('the queue commands', () => {
  afterEach(() => vi.restoreAllMocks());

  it('queue:work refuses to start with a timeout retryAfterSeconds cannot cover — a message, not a stack trace', async () => {
    await using application = await app({ env: { QUEUE_DATABASE_RETRY_AFTER_SECONDS: '30' } });
    const { input: run, lines } = input(tempDir('marmeon-queue-commands-'), [], { 'no-heartbeat': true });

    expect(await application.container.make(QueueWorkCommand).handle(run)).toBe(1);
    expect(lines).toEqual([
      expect.stringMatching(
        /^✗ \[marmeon:Q4\] The queue connection "database" gives a claimed job 30s \(retryAfterSeconds\).*test\.ping \(timeout 60s\)/,
      ),
    ]);
  });

  it('queue:restart writes the time to the cache without an expiry, for the workers to see', async () => {
    const root = tempDir('marmeon-queue-restart-');

    await using application = await app({ cache: { root } });
    application.clock.freeze(1_700_000_000_000);
    const { input: run, lines } = input(root);

    expect(await application.container.make(QueueRestartCommand).handle(run)).toBe(0);
    expect(lines).toEqual([
      `✓ Wrote queue:restart to the file cache in ${join(root, 'storage/framework/cache')}: workers that read it stop once their running jobs are done, and the supervisor starts them again.`,
    ]);
    const cache = application.container.make(Cache);

    expect(await cache.get('queue:restart')).toBe(1_700_000_000_000);
    // No expiry: a worker that starts much later still reads the same value as its base.
    application.clock.travel(10 * 365 * 24 * 3600);
    expect(await cache.get('queue:restart')).toBe(1_700_000_000_000);
  });

  it('queue:restart names the database cache it wrote to, and an absolute CACHE_PATH as it is', async () => {
    const root = tempDir('marmeon-queue-restart-');

    await using database = await app({ cache: { root }, env: { CACHE_DRIVER: 'database' } });
    const first = input(root);

    expect(await database.container.make(QueueRestartCommand).handle(first.input)).toBe(0);
    expect(first.lines).toEqual([
      '✓ Wrote queue:restart to the database cache: workers that read it stop once their running jobs are done, and the supervisor starts them again.',
    ]);
    expect(await database.container.make(Cache).get('queue:restart')).toEqual(expect.any(Number));

    const directory = tempDir('marmeon-queue-restart-cache-');

    await using file = await app({ cache: { root }, env: { CACHE_PATH: directory } });
    const second = input(root);

    expect(await file.container.make(QueueRestartCommand).handle(second.input)).toBe(0);
    expect(second.lines).toEqual([
      `✓ Wrote queue:restart to the file cache in ${directory}: workers that read it stop once their running jobs are done, and the supervisor starts them again.`,
    ]);
  });

  it('queue:restart with CACHE_DRIVER=memory refuses with a message and writes nothing', async () => {
    const root = tempDir('marmeon-queue-restart-');

    await using application = await app({ cache: { root }, env: { CACHE_DRIVER: 'memory' } });
    const { input: run, lines } = input(root);

    expect(await application.container.make(QueueRestartCommand).handle(run)).toBe(1);
    expect(lines).toEqual([
      '✗ queue:restart needs a cache the workers can read: CACHE_DRIVER=memory lives in one process only. Use file (workers that share this cache directory), database or redis.',
    ]);
    expect(await application.container.make(Cache).get('queue:restart')).toBeUndefined();
  });

  it('queue:restart names the missing cache package registration instead of failing with a stack trace', async () => {
    await using application = await app();
    const { input: run, lines } = input(tempDir('marmeon-queue-commands-'));

    expect(await application.container.make(QueueRestartCommand).handle(run)).toBe(1);
    expect(lines).toEqual([
      "✗ [marmeon:Q4] queue:restart keeps its signal in the app's cache — register the CacheServiceProvider of @marmeon/cache (add it to the app: marmeon add cache).",
    ]);
  });

  it('queue:pause writes the sorted list of paused queues to the cache without an expiry, queue:resume takes queues out of it', async () => {
    const root = tempDir('marmeon-queue-pause-');

    await using application = await app({ cache: { root } });
    const cache = application.container.make(Cache);
    const store = `the file cache in ${join(root, 'storage/framework/cache')}`;
    const pause = input(root, ['mail', 'default']);

    expect(await application.container.make(QueuePauseCommand).handle(pause.input)).toBe(0);
    expect(pause.lines).toEqual([
      `✓ Wrote the paused queues of database to ${store}: "default", "mail". Workers see it within about a second.`,
    ]);
    expect(await cache.get('queue:paused:database')).toEqual(['default', 'mail']);
    // No expiry: a worker that starts much later still finds the pause.
    application.clock.travel(10 * 365 * 24 * 3600);
    expect(await cache.get('queue:paused:database')).toEqual(['default', 'mail']);
    const resume = input(root, ['mail']);

    expect(await application.container.make(QueueResumeCommand).handle(resume.input)).toBe(0);
    expect(resume.lines).toEqual([
      `✓ Wrote the paused queues of database to ${store}: "default". Workers see it within about a second.`,
    ]);
    expect(await cache.get('queue:paused:database')).toEqual(['default']);
    const last = input(root, ['default']);

    expect(await application.container.make(QueueResumeCommand).handle(last.input)).toBe(0);
    expect(last.lines).toEqual([
      `✓ Wrote the paused queues of database to ${store}: none. Workers see it within about a second.`,
    ]);
    expect(await cache.has('queue:paused:database')).toBe(false);
  });

  it('queue:pause quotes every name and warns about a comma: the name stays one queue, as given', async () => {
    const root = tempDir('marmeon-queue-pause-');

    await using application = await app({ cache: { root } });
    const store = `the file cache in ${join(root, 'storage/framework/cache')}`;
    const run = input(root, ['mail,default']);

    expect(await application.container.make(QueuePauseCommand).handle(run.input)).toBe(0);
    expect(run.lines).toEqual([
      '! "mail,default" contains a comma: it is one queue name. Separate queue names with spaces; marmeon queue:resume with the same name undoes this pause.',
      `✓ Wrote the paused queues of database to ${store}: "mail,default". Workers see it within about a second.`,
    ]);
    expect(await application.container.make(Cache).get('queue:paused:database')).toEqual(['mail,default']);
    const spaced = input(root, ['a', 'b']);

    expect(await application.container.make(QueuePauseCommand).handle(spaced.input)).toBe(0);
    expect(
      spaced.lines.filter((line) => line.startsWith('!')),
      'no warning without a comma',
    ).toEqual([]);
    const resume = input(root, ['mail,default']);

    expect(await application.container.make(QueueResumeCommand).handle(resume.input)).toBe(0);
    expect(
      resume.lines.filter((line) => line.startsWith('!')),
      'resume with the same name undoes the slip without a warning',
    ).toEqual([]);
    expect(await application.container.make(Cache).get('queue:paused:database')).toEqual(['a', 'b']);
  });

  it('queue:pause and queue:resume without a queue name ask for one', async () => {
    const root = tempDir('marmeon-queue-pause-');

    await using application = await app({ cache: { root } });
    await expect(application.container.make(QueuePauseCommand).handle(input(root).input)).rejects.toThrow(
      'Pass the queues to pause',
    );
    await expect(application.container.make(QueueResumeCommand).handle(input(root).input)).rejects.toThrow(
      'Pass the queues to resume',
    );
  });

  it('queue:pause with CACHE_DRIVER=memory refuses with a message and writes nothing', async () => {
    const root = tempDir('marmeon-queue-pause-');

    await using application = await app({ cache: { root }, env: { CACHE_DRIVER: 'memory' } });
    for (const Command of [QueuePauseCommand, QueueResumeCommand]) {
      const { input: run, lines } = input(root, ['mail']);

      expect(await application.container.make(Command).handle(run)).toBe(1);
      expect(lines).toEqual([
        `✗ ${Command.command} needs a cache the workers can read: CACHE_DRIVER=memory lives in one process only. Use file (workers that share this cache directory), database or redis.`,
      ]);
    }

    expect(await application.container.make(Cache).get('queue:paused:database')).toBeUndefined();
  });

  it('queue:pause names the missing cache package registration, and refuses a connection that keeps no jobs or a name the redis driver cannot use', async () => {
    await using application = await app();
    const missing = input(tempDir('marmeon-queue-commands-'), ['mail']);

    expect(await application.container.make(QueuePauseCommand).handle(missing.input)).toBe(1);
    expect(missing.lines).toEqual([
      "✗ [marmeon:Q4] queue:pause keeps its state in the app's cache — register the CacheServiceProvider of @marmeon/cache (add it to the app: marmeon add cache).",
    ]);

    const root = tempDir('marmeon-queue-pause-');

    await using cached = await app({ cache: { root }, env: { QUEUE_DRIVER: 'sync' } });
    const sync = input(root, ['mail']);

    expect(await cached.container.make(QueuePauseCommand).handle(sync.input)).toBe(1);
    expect(sync.lines).toEqual([expect.stringContaining('there is nothing to pause')]);

    const config = (await resolveConfig([QueueConfig], { QUEUE_DRIVER: 'redis' })).get(QueueConfig) as QueueConfig;
    const connections = new QueueConnections(cached.container, config);

    await expect(connections.pause(['mail', 'x:delayed'])).rejects.toThrow(
      'The queue "x:delayed" cannot be used with the redis driver',
    );
  });

  it("queue:pause --connection writes the key of that connection and not the default's; an unknown connection exits 1", async () => {
    const root = tempDir('marmeon-queue-pause-');

    await using application = await app({ cache: { root } });
    const cache = application.container.make(Cache);
    const other = input(root, ['mail'], { connection: 'redis' });

    expect(await application.container.make(QueuePauseCommand).handle(other.input)).toBe(0);
    expect(other.lines[0]).toContain('paused queues of redis');
    expect(await cache.get('queue:paused:redis')).toEqual(['mail']);
    expect(await cache.get('queue:paused:database')).toBeUndefined();
    const missing = input(root, ['mail'], { connection: 'nowhere' });

    expect(await application.container.make(QueuePauseCommand).handle(missing.input)).toBe(1);
    expect(missing.lines).toEqual([
      expect.stringMatching(/^✗ \[marmeon:Q4\] The queue connection "nowhere" is not configured\./),
    ]);
    expect(await cache.has('queue:paused:nowhere')).toBe(false);
  });

  it('queue:pause and queue:resume refuse a name that cannot be a queue with exit 1, and print a name with an escape sequence escaped', async () => {
    const root = tempDir('marmeon-queue-pause-');

    await using application = await app({ cache: { root } });
    const star = input(root, ['mail', '*']);

    expect(await application.container.make(QueuePauseCommand).handle(star.input)).toBe(1);
    expect(star.lines).toEqual([expect.stringContaining('"*" is not a queue name')]);
    const redis = input(root, ['x:delayed'], { connection: 'redis' });

    // The cache keeps no redis rule: the name is only refused where the queue driver would use it.
    expect(await application.container.make(QueuePauseCommand).handle(redis.input)).toBe(1);
    expect(redis.lines).toEqual([expect.stringContaining('The queue "x:delayed" cannot be used with the redis driver')]);
    expect(await application.container.make(Cache).get('queue:paused:database')).toBeUndefined();
    const escape = String.fromCharCode(27);
    const escaped = input(root, [`a${escape}[31mb`]);

    expect(await application.container.make(QueuePauseCommand).handle(escaped.input)).toBe(0);
    expect(escaped.lines.join('\n')).not.toContain(escape);
  });

  it('queue:size warns, with the text masked, when it cannot read the paused queues, and still prints the sizes', async () => {
    const root = tempDir('marmeon-queue-pause-');

    await using application = await app({ cache: { root } });
    const password = ['hunt', 'er2'].join('');

    vi.spyOn(application.container.make(Cache), 'get').mockRejectedValue(
      new Error(`connect refused for postgres://user:${password}@db.internal/cache`),
    );
    const sized = input(root, ['default']);

    expect(await application.container.make(QueueSizeCommand).handle(sized.input)).toBe(0);
    expect(sized.lines).toHaveLength(2);
    expect(sized.lines[0]).toMatch(/^! Could not read the paused queues, so none is marked: connect refused/);
    expect(sized.lines[0]).not.toContain(password);
    expect(sized.lines[1]).toBe('database/default: 0');
  });

  it('queue:size marks the paused queues', async () => {
    const root = tempDir('marmeon-queue-pause-');

    await using application = await app({ cache: { root } });
    const driver = application.container.make(QueueConnections).driver('database');

    await driver.push('mail', '{}', 0);
    await driver.push('default', '{}', 0);
    await application.container.make(QueueConnections).pause('mail');
    const sized = input(root);

    await application.container.make(QueueSizeCommand).handle(sized.input);
    expect(sized.lines).toEqual(['database/default: 1', 'database/mail: 1 (paused)']);
  });

  it('queue:work --memory reaches the worker: it claims nothing over the limit and logs why it stopped', async () => {
    const info: string[] = [];
    const logger: Logger = {
      debug() {},
      info: (line: string) => void info.push(line),
      warn() {},
      error() {},
      child: () => logger,
    };

    await using application = await app({ logger });
    vi.spyOn(process.memoryUsage, 'rss').mockReturnValue(500 * 1024 * 1024);
    await application.container.make(Queue).dispatch(PingJob, { n: 1 });
    const { input: run } = input(tempDir('marmeon-queue-commands-'), [], { memory: '100' });

    expect(await application.container.make(QueueWorkCommand).handle(run)).toBe(0);
    expect(info).toContain('Worker stopped (memory): 0 processed, 0 released, 0 failed');
    expect(
      await application.container.make(QueueConnections).driver('database').size('default'),
      'the job was never claimed',
    ).toBe(1);
  });

  it.each(['0', 'abc', '', '-5', 'NaN'])('queue:work refuses --memory=%j as a wrong call', async (value) => {
    await using application = await app();
    const { input: run } = input(tempDir('marmeon-queue-commands-'), [], { memory: value });

    await expect(application.container.make(QueueWorkCommand).handle(run)).rejects.toMatchObject({
      name: 'CommandArgumentsError',
      message: `--memory must be a number of megabytes > 0, not ${value}.`,
    });
  });

  it.each([
    ['sleep', '', 'a number'],
    ['sleep', '  ', 'a number'],
    ['sleep', '-1', 'a number'],
    ['max-time', '', 'a number'],
    ['max-time', ' ', 'a number'],
    ['max-jobs', '', 'a number'],
    ['max-jobs', ' ', 'a number'],
  ])('queue:work refuses --%s=%j as a wrong call: a blank value is not 0', async (name, value, kind) => {
    await using application = await app();
    const { input: run } = input(tempDir('marmeon-queue-blank-'), [], { [name]: value, 'stop-when-empty': true });

    await expect(application.container.make(QueueWorkCommand).handle(run)).rejects.toMatchObject({
      name: 'CommandArgumentsError',
      message: `--${name} must be ${kind} ≥ 0, not ${value}.`,
    });
  });

  it('queue:work refuses --block on a connection whose driver cannot wait, as a wrong call (exit 2)', async () => {
    await using application = await app();
    const { input: run } = input(tempDir('marmeon-queue-commands-'), [], {
      connection: 'database',
      block: '5',
      'stop-when-empty': true,
    });

    await expect(application.container.make(QueueWorkCommand).handle(run)).rejects.toMatchObject({
      name: 'CommandArgumentsError',
      message:
        '--block needs a queue driver that can wait for a push, such as redis: the "database" connection uses the database driver, which cannot.',
    });
  });

  it('queue:work passes --block on to the worker as seconds, and nothing without the flag', async () => {
    await using application = await app();
    const connections = application.container.make(QueueConnections);
    const real = connections.driver('database');

    vi.spyOn(connections, 'driver').mockReturnValue({ ...real, wait: async () => {} } as never);
    const run = vi.fn(async (_options: unknown) => ({ processed: 0, released: 0, failed: 0, reason: 'stopped' }));

    vi.spyOn(connections, 'worker').mockReturnValue({ run } as never);
    await application.container
      .make(QueueWorkCommand)
      .handle(input(tempDir('marmeon-queue-commands-'), [], { block: '5' }).input);
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ block: 5 }));
    await application.container.make(QueueWorkCommand).handle(input(tempDir('marmeon-queue-commands-'), [], {}).input);
    expect(run.mock.lastCall![0]).not.toHaveProperty('block');
  });

  it('queue:work --block on the sync connection says what the connection is, as it does without the flag', async () => {
    await using application = await app({ env: { QUEUE_DRIVER: 'sync' } });
    const plain = input(tempDir('marmeon-queue-commands-'), [], {});
    const blocked = input(tempDir('marmeon-queue-commands-'), [], { block: '5' });

    expect(await application.container.make(QueueWorkCommand).handle(plain.input)).toBe(1);
    expect(await application.container.make(QueueWorkCommand).handle(blocked.input)).toBe(1);
    expect(blocked.lines).toEqual(plain.lines);
    expect(blocked.lines[0]).toContain('nothing for a worker to do');
  });

  it.each(['0', 'abc', '', '-5', 'NaN'])('queue:work refuses --block=%j as a wrong call', async (value) => {
    await using application = await app();
    const { input: run } = input(tempDir('marmeon-queue-commands-'), [], { block: value });

    await expect(application.container.make(QueueWorkCommand).handle(run)).rejects.toMatchObject({
      name: 'CommandArgumentsError',
      message: `--block must be a number of seconds > 0, not ${value}.`,
    });
  });

  it('queue:work without --queue (or with --queue=*) takes every queue, oldest first; --queue only narrows it down', async () => {
    await using application = await app();
    const queue = application.container.make(Queue);
    const connections = application.container.make(QueueConnections);
    const work = async (options: Record<string, unknown>) => {
      const { input: run, lines } = input(tempDir('marmeon-queue-commands-'), [], { 'stop-when-empty': true, ...options });
      const code = await application.container.make(QueueWorkCommand).handle(run);

      return { code, line: lines[0] };
    };
    const line = (queues: string) =>
      new RegExp(`^Processing jobs of the database connection: ${queues.replaceAll('(', '\\(').replaceAll(')', '\\)')} — in `);

    // --queue narrows it down: only mail runs, the default queue's job waits.
    await queue.dispatch(PingJob, { n: 1 });
    await queue.dispatch(PingJob, { n: 2 }, { queue: 'mail' });
    const narrowed = await work({ queue: 'mail' });

    expect(
      [await connections.driver('database').size('mail'), await connections.driver('database').size('default')],
      'only the named queue ran',
    ).toEqual([0, 1]);
    expect(narrowed.line).toMatch(line('mail'));

    // Without --queue every queue: the default queue's job runs too.
    await queue.dispatch(PingJob, { n: 3 }, { queue: 'reports' });
    const every = await work({});

    expect(
      [await connections.driver('database').size('default'), await connections.driver('database').size('reports')],
      'a worker without --queue left jobs',
    ).toEqual([0, 0]);
    expect(every.line).toMatch(line('every queue (oldest first)'));
    expect((await work({ queue: '*' })).line).toMatch(line('every queue (oldest first)'));
    expect((await work({ queue: 'mail,*' })).line).toMatch(line('mail, every other queue (oldest first)'));

    // A --queue that names nothing, or * twice, is a message.
    for (const [value, message] of [
      ['', '✗ --queue names no queue — leave it out to take every queue.'],
      [' , ', '✗ --queue names no queue — leave it out to take every queue.'],
      ['*,mail,*', '✗ --queue names * more than once.'],
    ] as const) {
      const { input: run } = input(tempDir('marmeon-queue-commands-'), [], { queue: value, 'stop-when-empty': true });

      await expect(application.container.make(QueueWorkCommand).handle(run)).rejects.toMatchObject({
        name: 'CommandArgumentsError',
        message: message.slice(2),
      });
    }
  });

  it('queue:work takes --stop-timeout up to 24 days, as schedule:work does, and refuses more as a wrong call', async () => {
    await using application = await app();
    for (const value of ['2073601', '1e10', '-1', 'abc', 'Infinity', '', ' ']) {
      const { input: run } = input(tempDir('marmeon-queue-commands-'), [], { 'stop-timeout': value, 'stop-when-empty': true });

      await expect(application.container.make(QueueWorkCommand).handle(run)).rejects.toMatchObject({
        name: 'CommandArgumentsError',
        message: `--stop-timeout must be a number of seconds from 0 to 2073600 (24 days), not ${value}.`,
      });
    }

    const connections = application.container.make(QueueConnections);
    const run = vi.fn(async (_options: unknown) => ({ processed: 0, released: 0, failed: 0, reason: 'stopped' }));

    vi.spyOn(connections, 'worker').mockReturnValue({ run } as never);
    for (const value of ['2073600', '0']) {
      await application.container
        .make(QueueWorkCommand)
        .handle(input(tempDir('marmeon-queue-commands-'), [], { 'stop-timeout': value }).input);
      expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ stopTimeout: Number(value) }));
    }
  });

  it('queue:work refuses a --concurrency that is not a whole number ≥ 1 as a wrong call', async () => {
    await using application = await app();
    for (const value of ['0', '1.5', 'many', '', '-2']) {
      const { input: run } = input(tempDir('marmeon-queue-commands-'), [], { concurrency: value, 'stop-when-empty': true });

      await expect(application.container.make(QueueWorkCommand).handle(run)).rejects.toMatchObject({
        name: 'CommandArgumentsError',
        message: `--concurrency must be a whole number ≥ 1, not ${value}.`,
      });
    }
  });

  it('queue:work --concurrency names the number in its start line, and warns on SQLite that its one connection runs the statements one after the other', async () => {
    await using application = await app();
    const queue = application.container.make(Queue);

    await queue.dispatch(PingJob, { n: 1 });
    const { input: run, lines } = input(tempDir('marmeon-queue-commands-'), [], { concurrency: '4', 'stop-when-empty': true });

    expect(await application.container.make(QueueWorkCommand).handle(run)).toBe(0);
    expect(lines[0]).toMatch(
      /^Processing jobs of the database connection: every queue \(oldest first\) — 4 jobs at a time — in /,
    );
    expect(lines.filter((line) => line.startsWith('! '))).toEqual([
      expect.stringMatching(/^! --concurrency=4 on SQLite: the database connection "default" is one connection/),
    ]);
    expect(await application.container.make(QueueConnections).driver('database').size('default')).toBe(0);

    // Without the flag, or with 1: no mention, no warning.
    const plain = input(tempDir('marmeon-queue-commands-'), [], { concurrency: '1', 'stop-when-empty': true });

    await application.container.make(QueueWorkCommand).handle(plain.input);
    expect(plain.lines).toEqual([
      expect.stringMatching(/^Processing jobs of the database connection: every queue \(oldest first\) — in /),
    ]);
  });

  describe('queue:work on a database queue without the priority column', () => {
    const priorityWarnings = (lines: string[]) => lines.filter((line) => line.startsWith('! ') && /priority/.test(line));

    it('warns exactly once at the start, says what to run, and works the jobs', async () => {
      await using application = await app({ priorities: false });
      await application.container.make(Queue).dispatch(PingJob, { n: 1 });
      const { input: run, lines } = input(tempDir('marmeon-queue-commands-'), [], { 'stop-when-empty': true });

      expect(await application.container.make(QueueWorkCommand).handle(run)).toBe(0);
      expect(priorityWarnings(lines)).toEqual([
        expect.stringMatching(
          /^! The jobs table of the "database" queue connection has no integer column `priority` that this process knows of: run marmeon make:queue-table .*marmeon migrate \(rename a column `priority` of your own first\), then restart the processes that dispatch or work jobs\. Until then the jobs are claimed in the order of a table without priorities/,
        ),
      ]);
      expect(lines[0]).toMatch(/^Processing jobs of the database connection/);
      expect(await application.container.make(QueueConnections).driver('database').size('default')).toBe(0);
    });

    it('stays quiet once the table has the column', async () => {
      await using application = await app();
      const { input: run, lines } = input(tempDir('marmeon-queue-commands-'), [], { 'stop-when-empty': true });

      expect(await application.container.make(QueueWorkCommand).handle(run)).toBe(0);
      expect(priorityWarnings(lines)).toEqual([]);
    });

    it('does not stop for a warning it cannot make: a failing load of the table says nothing and the worker runs', async () => {
      await using application = await app({ priorities: false });
      const connections = application.container.make(QueueConnections);
      const driver = connections.driver('database');
      // The start asks and fails; the worker's own operations ask again (the answer of a failed load is not kept) and the table says no.
      const spy = vi.spyOn(driver, 'priorities').mockRejectedValueOnce(new Error('database unreachable'));
      const { input: run, lines } = input(tempDir('marmeon-queue-commands-'), [], { 'stop-when-empty': true });

      expect(await application.container.make(QueueWorkCommand).handle(run)).toBe(0);
      expect(spy).toHaveBeenCalled();
      expect(priorityWarnings(lines)).toEqual([]);
      spy.mockRestore();
    });
  });

  it('QueueConnections.poolLimit: the pool of Postgres, one for SQLite, nothing for Redis', async () => {
    await using sqlite = await app();
    expect(await sqlite.container.make(QueueConnections).poolLimit('database')).toEqual({
      driver: 'sqlite',
      limit: 1,
      database: 'default',
    });
    // No connection is opened to read the pool's size: the app only has to register.
    await using pg = await createApplication(
      {
        root: tempDir('marmeon-queue-commands-'),
        discover: false,
        providers: [CliServiceProvider, DatabaseServiceProvider, QueueServiceProvider],
        modules: [],
      },
      {
        phase: 'build',
        env: {
          DB_MANAGED: 'false',
          DB_DRIVER: 'pgsql',
          DB_URL: 'postgres://u:p@127.0.0.1:1/none',
          DB_POOL_MAX: '4',
          NODE_ENV: 'test',
        },
      },
    );
    expect(await pg.container.make(QueueConnections).poolLimit('database')).toEqual({
      driver: 'pgsql',
      limit: 4,
      database: 'default',
    });
    expect(await pg.container.make(QueueConnections).poolLimit('redis')).toBeUndefined();
  });

  it('QueueConnections.poolLimit: the pool of a MySQL connection, ten without a poolMax', async () => {
    // Its connection is a stand-in that only says what it is configured with.
    const configured = (options: object) => ({ options: () => options }) as unknown as Connections;

    for (const [options, limit] of [
      [{ driver: 'mysql', url: 'mysql://u:p@127.0.0.1:1/none', poolMax: 4 }, 4],
      [{ driver: 'mysql', url: 'mysql://u:p@127.0.0.1:1/none' }, 10],
    ] as const) {
      await using mysql = await createApplication(
        {
          root: tempDir('marmeon-queue-commands-'),
          discover: false,
          providers: [CliServiceProvider, DatabaseServiceProvider, QueueServiceProvider],
          modules: [],
        },
        {
          phase: 'build',
          env: { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', NODE_ENV: 'test' },
          override: (container) => container.instance(Connections, configured(options)),
        },
      );
      expect(await mysql.container.make(QueueConnections).poolLimit('database')).toEqual({
        driver: 'mysql',
        limit,
        database: 'default',
      });
    }
  });

  describe('queue:work with a pool to warn about', () => {
    type Pool = Awaited<ReturnType<QueueConnections['poolLimit']>>;
    const runWith = async (
      pool: () => Promise<Pool>,
      concurrency: string,
      run: () => Promise<unknown> = async () => ({ processed: 0, failed: 0, released: 0, reason: 'empty' }),
    ) => {
      await using application = await app();
      const ran: unknown[] = [];
      const connections = {
        default: 'database',
        options: () => ({ driver: 'database' }),
        worker: () => ({ run: async (options: unknown) => (ran.push(options), run()) }),
        poolLimit: pool,
      } as unknown as QueueConnections;
      const { input: call, lines } = input(tempDir('marmeon-queue-commands-'), [], { concurrency });
      const outcome: { code?: number; error?: unknown } = await new QueueWorkCommand(connections, silent, application)
        .handle(call)
        .then(
          (code) => ({ code }),
          (error: unknown) => ({ error }),
        );

      return { ...outcome, lines: lines.filter((line) => line.startsWith('! ')), ran };
    };
    const pgsql = (limit: number) => async (): Promise<Pool> => ({ driver: 'pgsql', limit, database: 'default' });

    it("warns, in these words, when --concurrency reaches the pool of the queue's database connection", async () => {
      const { lines, code, ran } = await runWith(pgsql(4), '4');

      expect(lines).toEqual([
        '! --concurrency=4 is not below the pool of the queue\'s database connection "default" (4; poolMax, DB_POOL_MAX for the default connection): the jobs and the worker\'s claims wait for a free connection. Raise the pool above the concurrency.',
      ]);
      expect([code, ran]).toMatchObject([0, [{ concurrency: 4 }]]);
    });

    it('is silent below the pool, for no pool at all, and for a pool that cannot be read — and the worker still runs', async () => {
      const cases: [() => Promise<Pool>, string][] = [
        [pgsql(4), '3'],
        [async () => undefined, '2'],
        [async (): Promise<Pool> => Promise.reject(new Error('no database package')), '2'],
      ];

      for (const [pool, concurrency] of cases) {
        const { lines, code, ran } = await runWith(pool, concurrency);

        expect([lines, code, ran.length]).toEqual([[], 0, 1]);
      }
    });

    it('warns about a MySQL pool as about a Postgres one', async () => {
      const { lines } = await runWith(async (): Promise<Pool> => ({ driver: 'mysql', limit: 4, database: 'default' }), '4');

      expect(lines).toEqual([
        expect.stringMatching(
          /^! --concurrency=4 is not below the pool of the queue's database connection "default" \(4; poolMax/,
        ),
      ]);
      expect((await runWith(async (): Promise<Pool> => ({ driver: 'mysql', limit: 4, database: 'default' }), '3')).lines).toEqual(
        [],
      );
    });

    it('speaks of the pool, not of SQLite, for a Postgres pool of one', async () => {
      const { lines } = await runWith(pgsql(1), '2');

      expect(lines).toEqual([
        expect.stringMatching(
          /^! --concurrency=2 is not below the pool of the queue's database connection "default" \(1; poolMax/,
        ),
      ]);
      expect(lines[0]).not.toMatch(/SQLite/);
    });

    it('ends the process after the shutdown with code 1 when the worker throws, and passes the error on', async () => {
      vi.useFakeTimers();
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

      try {
        const failure = new Error('driver down');
        const { error } = await runWith(
          async () => undefined,
          '1',
          () => Promise.reject(failure),
        );

        expect(error).toBe(failure);
        expect(exit).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(2000);
        expect(exit).toHaveBeenCalledWith(1);
      } finally {
        exit.mockRestore();
        vi.useRealTimers();
      }
    });
  });

  describe('queue:work lock-name warning', () => {
    const job = (name: string) =>
      class {
        static readonly job = name;
        static readonly schema = v.object({});
        handle() {}
      };
    const run = async (
      jobs: unknown[],
      afterRegistered?: (queue: Queue) => Promise<void>,
      break_?: (output: { warn: (line: string) => void }) => void,
    ) => {
      await using application = await app({ jobs });
      application.container.make(JobRegistry);
      await afterRegistered?.(application.container.make(Queue));
      const { input: run, lines } = input(tempDir('marmeon-queue-commands-'), [], { 'stop-when-empty': true });

      break_?.((run as { output: { warn: (line: string) => void } }).output);
      const code = await application.container.make(QueueWorkCommand).handle(run);

      return { code, lines, size: await application.container.make(QueueConnections).driver('database').size('default') };
    };
    const warnings = async (jobs: unknown[]) => {
      const { code, lines } = await run(jobs);

      expect(code).toBe(0);

      return lines.filter((line) => line.startsWith('! '));
    };
    const message = (short: string, shortClass: string, long: string, longClass: string, rest: string) =>
      `! The jobs "${short}" (${shortClass}) and "${long}" (${longClass}) can share a lock: "${short}" with the key "${rest}:<key>" and "${long}" with the key "<key>" name one lock, for a unique key as for a withoutOverlapping() key without shared. The queue refuses such a unique key of "${short}" with a QueueError at dispatch, and fails the job at once, without retrying, when its withoutOverlapping() key does: it goes to the failed jobs (on sync, the dispatch call throws). Rename one of the jobs so it does not begin with the other's name and a colon (keep the old name registered until its waiting jobs are gone), or build the keys of "${short}" so they do not start with "${rest}:". See docs/queues.md#unique-jobs.`;

    it('warns once at the start, right after the start line, when one job name is another followed by a colon', async () => {
      class ReportsJob extends job('reports') {}
      class DailyReportsJob extends job('reports:daily') {}
      const { lines } = await run([ReportsJob, DailyReportsJob]);

      expect(lines).toEqual([
        expect.stringMatching(/^Processing jobs of the database connection: /),
        message('reports', 'ReportsJob', 'reports:daily', 'DailyReportsJob', 'daily'),
      ]);
    });

    it('warns for no names that only share a prefix', async () => {
      class A extends job('reports') {}
      class B extends job('reports-daily') {}
      class C extends job('reportsdaily') {}
      expect(await warnings([A, B, C])).toEqual([]);
    });

    it('warns for each pair of a, a:b and a:b:c, in order', async () => {
      class A extends job('a') {}
      class AB extends job('a:b') {}
      class ABC extends job('a:b:c') {}
      expect(await warnings([ABC, AB, A])).toEqual([
        message('a', 'A', 'a:b', 'AB', 'b'),
        message('a', 'A', 'a:b:c', 'ABC', 'b:c'),
        message('a:b', 'AB', 'a:b:c', 'ABC', 'c'),
      ]);
    });

    it('names a class whose name getter throws "(unnamed class)", and the worker still processes its jobs', async () => {
      // The registry reads the name once when it takes the class; the getter breaks after that.
      let broken = false;

      class Throwing extends job('reports:daily') {
        static override get name(): string {
          if (broken) throw new Error('no name');

          return 'Throwing';
        }
      }
      class ReportsJob extends job('reports') {}
      const { code, lines, size } = await run([ReportsJob, Throwing], async (queue) => {
        broken = true;
        await queue.dispatch(ReportsJob, {});
      });

      expect(lines.filter((line) => line.startsWith('! '))).toEqual([
        message('reports', 'ReportsJob', 'reports:daily', '(unnamed class)', 'daily'),
      ]);
      expect([code, size], 'the dispatched job was processed').toEqual([0, 0]);
    });

    it('names a class with an empty or non-string name "(unnamed class)"', async () => {
      class Empty extends job('reports') {
        static override name = '';
      }
      class Odd extends job('reports:daily') {
        static override name = 3 as never;
      }
      expect(await warnings([Empty, Odd])).toEqual([
        message('reports', '(unnamed class)', 'reports:daily', '(unnamed class)', 'daily'),
      ]);
    });

    it('warns for the next pair when printing one warning fails', async () => {
      class A extends job('a') {}
      class AB extends job('a:b') {}
      class ABC extends job('a:b:c') {}
      const seen: string[] = [];
      const { code } = await run([A, AB, ABC], undefined, (output) => {
        output.warn = (line) => {
          seen.push(line);
          if (seen.length === 1) throw new Error('cannot print');
        };
      });

      expect([code, seen]).toEqual([
        0,
        [
          message('a', 'A', 'a:b', 'AB', 'b').slice(2),
          message('a', 'A', 'a:b:c', 'ABC', 'b:c').slice(2),
          message('a:b', 'AB', 'a:b:c', 'ABC', 'c').slice(2),
        ],
      ]);
    });
  });

  it('queue:retry starts the count of thrown errors again and keeps the dispatch time', async () => {
    await using application = await app();
    application.clock.freeze(Date.UTC(2026, 9, 2, 12));
    const connections = application.container.make(QueueConnections);
    const payload = JSON.stringify({
      v: 1,
      uuid: 'counted',
      job: 'test.ping',
      data: { n: 1 },
      tries: 5,
      backoff: [],
      dispatchedAt: 5,
      exceptions: 3,
    });

    await connections.failed().record({
      uuid: 'counted',
      connection: 'database',
      queue: 'default',
      job: 'test.ping',
      payload,
      exception: 'Error: x',
      failedAt: application.clock.now(),
    });
    const retried = input(tempDir('marmeon-queue-commands-'), ['counted']);

    expect(await application.container.make(QueueRetryCommand).handle(retried.input)).toBe(0);
    const queued = JSON.parse((await connections.driver('database').reserve(['default']))!.payload) as Record<string, unknown>;

    expect(queued).toMatchObject({ uuid: 'counted', dispatchedAt: 5, availableAt: application.clock.now() });
    expect(queued).not.toHaveProperty('exceptions');
  });

  it('lists, retries (same id, attempts from zero), forgets, flushes and prunes failed jobs; counts queues', async () => {
    await using application = await app();
    application.clock.freeze(Date.UTC(2026, 9, 2, 12));
    const connections = application.container.make(QueueConnections);
    const failed = connections.failed();
    const payload = (uuid: string) =>
      JSON.stringify({ v: 1, uuid, job: 'test.ping', data: { n: 1 }, tries: 1, backoff: [], dispatchedAt: 0 });

    await failed.record({
      uuid: 'old',
      connection: 'database',
      queue: 'default',
      job: 'test.ping',
      payload: payload('old'),
      exception: 'Error: old\n    at x',
      failedAt: application.clock.now() - 200 * 3_600_000,
    });
    await failed.record({
      uuid: 'new',
      connection: 'database',
      queue: 'mail',
      job: 'test.ping',
      payload: payload('new'),
      exception: 'Error: new',
      failedAt: application.clock.now(),
    });

    const listed = input(tempDir('marmeon-queue-commands-'));

    await application.container.make(QueueFailedCommand).handle(listed.input);
    expect(listed.lines).toEqual([
      '2026-10-02T12:00:00.000Z  new  test.ping  (database/mail)',
      '    Error: new',
      '2026-09-24T04:00:00.000Z  old  test.ping  (database/default)',
      '    Error: old',
      '2 failed jobs — marmeon queue:retry <id|all>, queue:forget <id>',
    ]);

    const pruned = input(tempDir('marmeon-queue-commands-'), [], { hours: '168' });

    await application.container.make(QueuePruneFailedCommand).handle(pruned.input);
    expect(pruned.lines).toEqual(['✓ Pruned 1 failed job older than 168 hours.']);

    const retried = input(tempDir('marmeon-queue-commands-'), ['new', 'missing']);

    expect(await application.container.make(QueueRetryCommand).handle(retried.input)).toBe(1);
    expect(retried.lines).toEqual(['✓ Queued test.ping (new) again on database/mail', '✗ No failed job with the id missing.']);
    const job = await connections.driver('database').reserve(['mail']);

    expect(job).toMatchObject({ attempts: 1 });
    expect(JSON.parse(job!.payload)).toMatchObject({ uuid: 'new' });

    const sized = input(tempDir('marmeon-queue-commands-'), ['mail', 'default']);

    await application.container.make(QueueSizeCommand).handle(sized.input);
    expect(sized.lines).toEqual(['database/mail: 1', 'database/default: 0']);
    // Without names: every queue that holds jobs, the default one first (also when empty).
    await application.container.make(Queue).dispatch(PingJob, { n: 2 }, { queue: 'reports' });
    const all = input(tempDir('marmeon-queue-commands-'));

    await application.container.make(QueueSizeCommand).handle(all.input);
    expect(all.lines).toEqual(['database/default: 0', 'database/mail: 1', 'database/reports: 1']);

    await failed.record({
      uuid: 'x',
      connection: 'database',
      queue: 'default',
      job: 'test.ping',
      payload: payload('x'),
      exception: 'Error: x',
      failedAt: 0,
    });
    const forgot = input(tempDir('marmeon-queue-commands-'), ['x']);

    expect(await application.container.make(QueueForgetCommand).handle(forgot.input)).toBe(0);
    expect(
      await application.container.make(QueueForgetCommand).handle(input(tempDir('marmeon-queue-commands-'), ['x']).input),
    ).toBe(1);
    await failed.record({
      uuid: 'y',
      connection: 'database',
      queue: 'default',
      job: 'test.ping',
      payload: payload('y'),
      exception: 'Error: y',
      failedAt: 0,
    });
    const flushed = input(tempDir('marmeon-queue-commands-'));

    await application.container.make(QueueFlushCommand).handle(flushed.input);
    expect(flushed.lines).toEqual(['✓ Deleted 1 failed job.']);
  });

  it('writes out the control characters of what it prints from the failed jobs, so a stored error cannot redraw the terminal', async () => {
    await using application = await app();
    application.clock.freeze(Date.UTC(2026, 9, 2, 12));
    const connections = application.container.make(QueueConnections);
    const failed = connections.failed();
    const payload = (uuid: string, v: unknown = 1) =>
      JSON.stringify({ v, uuid, job: 'test.ping', data: { n: 1 }, tries: 1, backoff: [], dispatchedAt: 0 });
    // An error quoting what a client sent: a window title (OSC), a cleared line and a carriage return that forges another entry.
    const exception =
      'Error: Unknown SKU \u001b]0;owned\u0007\u001b[2K\u001b]52;c;aGk=\u0007\r2026-10-02T12:00:00.000Z  other  test.ping\n    at x';

    await failed.record({
      uuid: 'sku\u001b[8m',
      connection: 'database',
      queue: 'mail\u2028',
      job: 'test.ping\u202e',
      payload: payload('sku'),
      exception,
      failedAt: application.clock.now(),
    });
    await failed.record({
      uuid: 'gone',
      connection: 'gone\u001b]0;x\u0007',
      queue: 'default',
      job: 'test.ping',
      payload: payload('gone'),
      exception: 'Error: x',
      failedAt: 2,
    });
    // A C1 control is no escape in JSON, so the reason of a broken version still carries it.
    await failed.record({
      uuid: 'broken',
      connection: 'database',
      queue: 'default',
      job: 'test.ping',
      payload: payload('broken', '\u009b2J'),
      exception: 'Error: x',
      failedAt: 1,
    });
    const raw = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

    const listed = input(tempDir('marmeon-queue-commands-'));

    await application.container.make(QueueFailedCommand).handle(listed.input);
    expect(listed.lines.slice(0, 2)).toEqual([
      '2026-10-02T12:00:00.000Z  sku\\u001b[8m  test.ping\\u202e  (database/mail\\u2028)',
      '    Error: Unknown SKU \\u001b]0;owned\\u0007\\u001b[2K\\u001b]52;c;aGk=\\u0007\\r2026-10-02T12:00:00.000Z  other  test.ping',
    ]);
    expect(listed.lines.find((line) => line.includes(' gone '))).toBe(
      '1970-01-01T00:00:00.002Z  gone  test.ping  (gone\\u001b]0;x\\u0007/default)',
    );
    expect(listed.lines.filter((line) => raw.test(line))).toEqual([]);

    const retried = input(tempDir('marmeon-queue-commands-'), ['all']);

    expect(await application.container.make(QueueRetryCommand).handle(retried.input)).toBe(1);
    expect(retried.lines).toEqual([
      '✗ The failed job broken cannot be retried: The record\'s version (v) is "\\u009b2J", not a positive integer — it cannot run.',
      `✗ The failed job gone came from the queue connection "gone\\u001b]0;x\\u0007", which is not configured. Known: ${connections.names().join(', ')}.`,
      '✓ Queued test.ping\\u202e (sku\\u001b[8m) again on database/mail\\u2028',
    ]);
  });

  it('refuses a missing id and an --hours that is no number as a wrong call, not a failure', async () => {
    await using application = await app();
    const refused = { name: 'CommandArgumentsError' };

    await expect(
      application.container.make(QueueRetryCommand).handle(input(tempDir('marmeon-queue-commands-')).input),
    ).rejects.toMatchObject({ ...refused, message: expect.stringContaining('Pass the ids') });
    await expect(
      application.container.make(QueueForgetCommand).handle(input(tempDir('marmeon-queue-commands-')).input),
    ).rejects.toMatchObject({ ...refused, message: expect.stringContaining('Pass the id') });
    await expect(
      application.container
        .make(QueuePruneFailedCommand)
        .handle(input(tempDir('marmeon-queue-commands-'), [], { hours: 'x' }).input),
    ).rejects.toMatchObject({ ...refused, message: '--hours must be a number ≥ 0.' });
    // A blank value is not 0 hours: it would delete every failed job.
    for (const hours of ['', '  ']) {
      await expect(
        application.container.make(QueuePruneFailedCommand).handle(input(tempDir('marmeon-queue-blank-'), [], { hours }).input),
      ).rejects.toMatchObject({ ...refused, message: '--hours must be a number ≥ 0.' });
    }
  });

  it('refuses to retry a failed job of a record without a version, and keeps it for reading', async () => {
    await using application = await app();
    const connections = application.container.make(QueueConnections);
    const failed = connections.failed();
    const old = JSON.stringify({ uuid: 'old', job: 'test.ping', data: { n: 1 }, tries: 1, backoff: [], dispatchedAt: 0 });
    const current = JSON.stringify({
      v: 1,
      uuid: 'current',
      job: 'test.ping',
      data: { n: 1 },
      tries: 1,
      backoff: [],
      dispatchedAt: 0,
    });

    await failed.record({
      uuid: 'old',
      connection: 'database',
      queue: 'default',
      job: 'test.ping',
      payload: old,
      exception: 'Error: before versions',
      failedAt: 1,
    });
    await failed.record({
      uuid: 'current',
      connection: 'database',
      queue: 'default',
      job: 'test.ping',
      payload: current,
      exception: 'Error: current',
      failedAt: 2,
    });

    const retried = input(tempDir('marmeon-queue-commands-'), ['old']);

    expect(await application.container.make(QueueRetryCommand).handle(retried.input)).toBe(1);
    expect(retried.lines).toEqual([
      expect.stringMatching(
        /^✗ The failed job old cannot be retried: .*before job records carried a version.*docs\/queues\.md#deploying-while-jobs-wait/,
      ),
    ]);
    expect(await connections.driver('database').size('default')).toBe(0);
    expect((await failed.find('old'))?.payload).toBe(old);

    // `all` skips it, retries the rest, and says it failed.
    const every = input(tempDir('marmeon-queue-commands-'), ['all']);

    expect(await application.container.make(QueueRetryCommand).handle(every.input)).toBe(1);
    expect(every.lines).toEqual([
      expect.stringMatching(/^✗ The failed job old cannot be retried/),
      '✓ Queued test.ping (current) again on database/default',
    ]);
    expect(await connections.driver('database').size('default')).toBe(1);
  });

  it('stamps a retried job with the time it is queued again — the time a worker that cannot read it yet counts from', async () => {
    await using application = await app();
    application.clock.freeze();
    const connections = application.container.make(QueueConnections);
    const payload = JSON.stringify({
      v: 3,
      uuid: 'later',
      job: 'test.ping',
      data: { n: 1 },
      dispatchedAt: 1,
      availableAt: 2,
      extra: true,
    });

    await connections.failed().record({
      uuid: 'later',
      connection: 'database',
      queue: 'default',
      job: 'test.ping',
      payload,
      exception: 'Error: x',
      failedAt: 1,
    });
    expect(
      await application.container.make(QueueRetryCommand).handle(input(tempDir('marmeon-queue-commands-'), ['later']).input),
    ).toBe(0);
    const job = await connections.driver('database').reserve(['default']);

    expect(JSON.parse(job!.payload)).toEqual({ ...JSON.parse(payload), availableAt: application.clock.now() });
  });

  it("the queue tables of the web app, the blank app and the starter come from the stubs — made with the fair claim's index, the priority column and the tables of batches", () => {
    const stub = readFileSync(QUEUE_MIGRATION, 'utf8');
    const priority = readFileSync(QUEUE_PRIORITY_MIGRATION, 'utf8');
    const batches = readFileSync(QUEUE_BATCHES_MIGRATION, 'utf8');
    const index =
      "      // A worker without --queue claims the oldest due job of every queue in one statement — this index serves it.\n      table.index(['reserved_at', 'available_at', 'id']);\n";

    expect(stub, 'make:queue-table writes a new table with the index').toContain(index);
    expect(priority).toContain("table.integer('priority').default(0);");
    const repo = new URL('../../../../', import.meta.url);
    const filesOf = (dir: string) => readdirSync(new URL(dir, repo)).filter((file) => /(jobs_table|job_batch_tables)/.test(file));

    for (const [dir, created, added, batched] of [
      [
        'apps/web-app/modules/system/migrations/',
        '2026_10_02_211222_create_jobs_table.ts',
        /^2026_\d\d_\d\d_\d{6}_add_priority_to_jobs_table\.ts$/,
        /^2026_\d\d_\d\d_\d{6}_create_job_batch_tables\.ts$/,
      ],
      [
        'apps/blank-app/modules/system/migrations/',
        '2026_10_03_002234_create_jobs_table.ts',
        /^2026_\d\d_\d\d_\d{6}_add_priority_to_jobs_table\.ts$/,
        /^2026_\d\d_\d\d_\d{6}_create_job_batch_tables\.ts$/,
      ],
      [
        'packages/create-marmeon/template/base/modules/system/migrations/',
        '2026_10_03_002234_create_jobs_table.ts',
        /^2026_\d\d_\d\d_\d{6}_add_priority_to_jobs_table\.ts$/,
        /^2026_\d\d_\d\d_\d{6}_create_job_batch_tables\.ts$/,
      ],
    ] as const) {
      const files = filesOf(dir);

      expect(files, dir).toHaveLength(3);
      expect(files[0], dir).toBe(created);
      expect(files[1], dir).toMatch(added);
      expect(files[2], dir).toMatch(batched);
      expect(readFileSync(new URL(`${dir}${created}`, repo), 'utf8'), dir).toBe(stub);
      expect(readFileSync(new URL(`${dir}${files[1]}`, repo), 'utf8'), dir).toBe(priority);
      expect(readFileSync(new URL(`${dir}${files[2]}`, repo), 'utf8'), dir).toBe(batches);
    }
  });

  it("make:queue-table's migration runs on QUEUE_DATABASE_CONNECTION — a failed_jobs connection of its own stops it with what to do", async () => {
    const { default: migration } = (await import(QUEUE_MIGRATION.href)) as { default: Migration };
    const on = async (env: Record<string, string>) => {
      const config = (await resolveConfig([QueueConfig], env)).get(QueueConfig);
      const container = { make: () => config } as unknown as Resolver;

      return typeof migration.connection === 'function' ? migration.connection(container) : (migration.connection ?? 'default');
    };

    expect(await on({ QUEUE_DATABASE_CONNECTION: 'queue' })).toBe('queue');
    expect(await on({})).toBe('default');
    expect(await on({ QUEUE_DATABASE_CONNECTION: 'queue', QUEUE_FAILED_CONNECTION: 'queue' })).toBe('queue');
    // Failed jobs only logged: their table is never used, wherever QUEUE_FAILED_CONNECTION points.
    expect(
      await on({ QUEUE_DATABASE_CONNECTION: 'queue', QUEUE_FAILED_DRIVER: 'null', QUEUE_FAILED_CONNECTION: 'archive' }),
    ).toBe('queue');
    await expect(on({ QUEUE_FAILED_CONNECTION: 'archive' })).rejects.toThrow(
      "The migration of make:queue-table creates jobs and failed_jobs on one connection, QUEUE_DATABASE_CONNECTION (default) — but QUEUE_FAILED_CONNECTION is archive. Split it: this migration keeps jobs with connection: 'default', a migration of its own creates failed_jobs with connection: 'archive' — or let both use one connection.",
    );
  });

  it('the priority migration runs on QUEUE_DATABASE_CONNECTION alone — a failed_jobs connection of its own does not stop it', async () => {
    const { default: migration } = (await import(QUEUE_PRIORITY_MIGRATION.href)) as { default: Migration };
    const on = async (env: Record<string, string>) => {
      const config = (await resolveConfig([QueueConfig], env)).get(QueueConfig);
      const container = { make: () => config } as unknown as Resolver;

      return typeof migration.connection === 'function' ? migration.connection(container) : (migration.connection ?? 'default');
    };

    expect(await on({ QUEUE_DATABASE_CONNECTION: 'queue' })).toBe('queue');
    expect(await on({})).toBe('default');
    expect(await on({ QUEUE_DATABASE_CONNECTION: 'queue', QUEUE_FAILED_CONNECTION: 'archive' })).toBe('queue');
    expect(await on({ QUEUE_FAILED_CONNECTION: 'archive' })).toBe('default');
  });

  it("the job batch tables' migration runs on QUEUE_DATABASE_CONNECTION alone — a failed_jobs connection of its own does not stop it", async () => {
    const { default: migration } = (await import(QUEUE_BATCHES_MIGRATION.href)) as { default: Migration };
    const on = async (env: Record<string, string>) => {
      const config = (await resolveConfig([QueueConfig], env)).get(QueueConfig);
      const container = { make: () => config } as unknown as Resolver;

      return typeof migration.connection === 'function' ? migration.connection(container) : (migration.connection ?? 'default');
    };

    expect(await on({ QUEUE_DATABASE_CONNECTION: 'queue' })).toBe('queue');
    expect(await on({})).toBe('default');
    expect(await on({ QUEUE_DATABASE_CONNECTION: 'queue', QUEUE_FAILED_CONNECTION: 'archive' })).toBe('queue');
  });

  it('writes nothing when its migrations directory is a link out of the project', async () => {
    const root = tempDir('marmeon-queue-table-');
    const { input: run, lines } = input(root);
    const outside = migrationsLinkedOut(root);
    const before = [tree(root), tree(outside)];

    expect(await command().handle(run)).toBe(1);
    expect(lines).toEqual([MIGRATIONS_LINKED_OUT]);
    expect([tree(root), tree(outside)]).toEqual(before);
  });

  it('make:queue-table writes the migration of jobs and failed_jobs into the system module', async () => {
    const root = tempDir('marmeon-queue-table-');

    mkdirSync(join(root, 'bootstrap'));
    writeFileSync(
      join(root, 'bootstrap/app.ts'),
      "import { defineApplication } from '@marmeon/core';\n\nexport default defineApplication({ root: '', modules: [] });\n",
    );
    const { input: run, lines } = input(root);

    expect(await command().handle(run)).toBe(0);
    const [migration, addition, batches, ...rest] = readdirSync(join(root, 'modules/system/migrations'));

    expect(migration).toMatch(/^\d{4}_\d{2}_\d{2}_\d{6}_create_jobs_table\.ts$/);
    // The migration of the priority column goes behind the one that creates the table.
    expect(addition).toMatch(/^\d{4}_\d{2}_\d{2}_\d{6}_add_priority_to_jobs_table\.ts$/);
    expect(batches).toMatch(/^\d{4}_\d{2}_\d{2}_\d{6}_create_job_batch_tables\.ts$/);
    expect(rest).toEqual([]);
    expect(readFileSync(join(root, 'modules/system/migrations', addition!), 'utf8')).toBe(
      readFileSync(QUEUE_PRIORITY_MIGRATION, 'utf8'),
    );
    expect(readFileSync(join(root, 'modules/system/migrations', batches!), 'utf8')).toBe(
      readFileSync(QUEUE_BATCHES_MIGRATION, 'utf8'),
    );
    const contents = readFileSync(join(root, 'modules/system/migrations', migration!), 'utf8');

    expect(contents).toContain("schema.create('jobs'");
    expect(contents).toContain("schema.create('failed_jobs'");
    // The index of the fair claim: a worker without --queue takes the oldest due job of every queue through it.
    expect(contents).toContain("table.index(['reserved_at', 'available_at', 'id']);");
    expect(readFileSync(join(root, 'bootstrap/app.ts'), 'utf8')).toContain('modules: [system]');
    expect(lines.at(-1)).toBe('Then: marmeon migrate');

    // A second run has nothing to write, and ends well.
    const second = input(root);

    expect(await command().handle(second.input)).toBe(0);
    expect(second.lines.at(-1)).toBe('✓ Nothing to publish — every migration of @marmeon/queue is in your app');
    expect(readdirSync(join(root, 'modules/system/migrations'))).toHaveLength(3);
  });

  it('make:queue-table records its three migrations in an app that lists the package', async () => {
    const root = tempDir('marmeon-queue-table-');

    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { '@marmeon/queue': 'workspace:*' } }));
    mkdirSync(join(root, 'node_modules/@marmeon'), { recursive: true });
    symlinkSync(join(import.meta.dirname, '../..'), join(root, 'node_modules/@marmeon/queue'), 'dir');
    mkdirSync(join(root, 'bootstrap'));
    writeFileSync(
      join(root, 'bootstrap/app.ts'),
      "import { defineApplication } from '@marmeon/core';\n\nexport default defineApplication({ root: '', modules: [] });\n",
    );
    const { input: run, lines } = input(root);

    expect(await command().handle(run), lines.join('\n')).toBe(0);
    expect(lines.filter((line) => line.startsWith('!'))).toEqual([]);
    const manifest = readStubManifest(root);
    const files = manifest.ok ? manifest.value?.sets['@marmeon/queue:stubs/migrations']?.files : undefined;

    expect(Object.keys(files ?? {}).sort()).toEqual(
      readdirSync(join(root, 'modules/system/migrations'))
        .sort()
        .map((file) => `modules/system/migrations/${file}`),
    );
    expect(Object.keys(files ?? {})).toHaveLength(3);
  });

  it('make:queue-table writes only the migration the app lacks: an app with its own copy of the jobs table, under another stamp, gets the priority column and the batch tables alone', async () => {
    const root = tempDir('marmeon-queue-table-');

    mkdirSync(join(root, 'bootstrap'));
    writeFileSync(
      join(root, 'bootstrap/app.ts'),
      "import { defineApplication } from '@marmeon/core';\n\nexport default defineApplication({ root: '', modules: [] });\n",
    );
    mkdirSync(join(root, 'modules/system/migrations'), { recursive: true });
    writeFileSync(
      join(root, 'modules/system/index.ts'),
      "import { defineModule } from '@marmeon/core';\n\nexport default defineModule({ name: 'system', migrations: new URL('./migrations/', import.meta.url) });\n",
    );
    writeFileSync(
      join(root, 'modules/system/migrations/2026_01_05_101010_create_jobs_table.ts'),
      readFileSync(QUEUE_MIGRATION, 'utf8'),
    );
    const { input: run } = input(root);

    expect(await command().handle(run)).toBe(0);
    const files = readdirSync(join(root, 'modules/system/migrations'));

    expect(files).toHaveLength(3);
    expect(files[0]).toBe('2026_01_05_101010_create_jobs_table.ts');
    expect(files[1]).toMatch(/_add_priority_to_jobs_table\.ts$/);
    expect(files[2]).toMatch(/_create_job_batch_tables\.ts$/);
    // Behind the migration the app has, so a copy never sorts before one that ran.
    expect(files[1]! > files[0]!).toBe(true);
    expect(files[2]! > files[1]!).toBe(true);
    const second = input(root);

    expect(await command().handle(second.input)).toBe(0);
    expect(second.lines.at(-1)).toBe('✓ Nothing to publish — every migration of @marmeon/queue is in your app');
    expect(readdirSync(join(root, 'modules/system/migrations'))).toHaveLength(3);
  });

  it('make:queue-table writes the third migration alone to an app that has the first two, and nothing to an app that has all three', async () => {
    const root = tempDir('marmeon-queue-table-');

    mkdirSync(join(root, 'bootstrap'));
    writeFileSync(
      join(root, 'bootstrap/app.ts'),
      "import { defineApplication } from '@marmeon/core';\n\nexport default defineApplication({ root: '', modules: [] });\n",
    );
    mkdirSync(join(root, 'modules/system/migrations'), { recursive: true });
    writeFileSync(
      join(root, 'modules/system/index.ts'),
      "import { defineModule } from '@marmeon/core';\n\nexport default defineModule({ name: 'system', migrations: new URL('./migrations/', import.meta.url) });\n",
    );
    writeFileSync(
      join(root, 'modules/system/migrations/2026_01_05_101010_create_jobs_table.ts'),
      readFileSync(QUEUE_MIGRATION, 'utf8'),
    );
    writeFileSync(
      join(root, 'modules/system/migrations/2026_01_06_101010_add_priority_to_jobs_table.ts'),
      readFileSync(QUEUE_PRIORITY_MIGRATION, 'utf8'),
    );
    expect(await command().handle(input(root).input)).toBe(0);
    const files = readdirSync(join(root, 'modules/system/migrations'));

    expect(files).toHaveLength(3);
    expect(files[2]).toMatch(/_create_job_batch_tables\.ts$/);
    expect(files[2]! > files[1]!).toBe(true);
    expect(readFileSync(join(root, 'modules/system/migrations', files[2]!), 'utf8')).toBe(
      readFileSync(QUEUE_BATCHES_MIGRATION, 'utf8'),
    );

    // With all three in place, a run writes nothing and ends with exit 0.
    const again = input(root);

    expect(await command().handle(again.input)).toBe(0);
    expect(again.lines.at(-1)).toBe('✓ Nothing to publish — every migration of @marmeon/queue is in your app');
    expect(readdirSync(join(root, 'modules/system/migrations'))).toEqual(files);
  });

  it('make:queue-table takes --module=<name> to a module of its own, and refuses a name that leaves modules/', async () => {
    const root = tempDir('marmeon-queue-table-');

    expect(await command().handle(input(root, [], { module: '../x' }).input)).toBe(1);
    expect(existsSync(join(root, 'modules'))).toBe(false);
    expect(await command().handle(input(root, [], { module: 'jobs' }).input)).toBe(0);
    expect(readdirSync(join(root, 'modules/jobs/migrations'))).toHaveLength(3);
  });

  it('make:queue-table adds `migrations` to an existing system module that lacks it', async () => {
    const root = tempDir('marmeon-queue-table-');

    mkdirSync(join(root, 'modules/system'), { recursive: true });
    writeFileSync(
      join(root, 'modules/system/index.ts'),
      "import { defineModule } from '@marmeon/core';\n\nexport default defineModule({ name: 'system' });\n",
    );
    const { input: run, lines } = input(root);

    expect(await command().handle(run)).toBe(0);
    expect(readFileSync(join(root, 'modules/system/index.ts'), 'utf8')).toContain(
      "migrations: new URL('./migrations/', import.meta.url)",
    );
    expect(lines).toContain('✓ Registered the migrations folder in modules/system/index.ts');
    expect(lines.some((line) => line.includes('has no `migrations` yet'))).toBe(false);
  });
});

describe('queue:clear', () => {
  afterEach(() => vi.unstubAllEnvs());

  async function seed(application: Application) {
    const driver = application.container.make(QueueConnections).driver('database');

    await driver.push('mail', 'waiting', 0);
    await driver.push('mail', 'later', 60);
    await driver.push('default', 'other', 0);

    return driver;
  }

  const clear = (application: Application, args: string[] = [], options: Record<string, unknown> = {}) => {
    const run = input(tempDir('marmeon-queue-commands-'), args, options);

    return application.container
      .make(QueueClearCommand)
      .handle(run.input)
      .then((code) => ({ code, lines: run.lines }));
  };

  it('removes the waiting and delayed jobs of the named queue, and says the unique locks stay', async () => {
    await using application = await app();
    const driver = await seed(application);
    const { code, lines } = await clear(application, ['mail']);

    expect(code).toBe(0);
    expect(lines).toEqual([
      expect.stringMatching(/^Environment: /),
      '✓ Cleared 2 jobs from database/mail; their unique locks hold until uniqueFor.',
    ]);
    expect(await driver.size('mail')).toBe(0);
    expect(await driver.size('default')).toBe(1);
  });

  it('clears jobs of every priority, and a jobs table without the priority column', async () => {
    await using application = await app();
    const driver = await seed(application);

    await driver.push('mail', 'urgent', 0, { priority: -5 });
    await driver.push('mail', 'late', 30, { priority: 5 });
    expect((await clear(application, ['mail'])).lines.at(-1)).toBe(
      '✓ Cleared 4 jobs from database/mail; their unique locks hold until uniqueFor.',
    );
    await using before = await app({ priorities: false });
    await seed(before);
    expect((await clear(before, ['mail'])).lines.at(-1)).toBe(
      '✓ Cleared 2 jobs from database/mail; their unique locks hold until uniqueFor.',
    );
  });

  it('clears the default queue of the connection without a name', async () => {
    await using application = await app();
    const driver = await seed(application);

    expect((await clear(application)).lines.at(-1)).toBe(
      '✓ Cleared 1 job from database/default; their unique locks hold until uniqueFor.',
    );
    expect(await driver.size('mail')).toBe(2);
  });

  it('clears the connection --connection names, and leaves the default connection alone', async () => {
    const other = new MemoryQueueDriver();
    const provider = class {
      static queueDrivers = { 'memory-x': () => ({ driver: other, queue: 'jobs', retryAfterSeconds: 90 }) };
    };

    await using application = await app({ extra: [provider] });
    const driver = await seed(application);

    await other.push('mail', 'a', 0);
    await other.push('mail', 'b', 30);
    const { code, lines } = await clear(application, ['mail'], { connection: 'memory-x' });

    expect(code).toBe(0);
    expect(lines.at(-1)).toBe('✓ Cleared 2 jobs from memory-x/mail; their unique locks hold until uniqueFor.');
    expect(await other.size('mail')).toBe(0);
    expect(await driver.size('mail')).toBe(2);
    await other.push('jobs', 'c', 0);
    await other.push('jobs', 'd', 0);
    const unnamed = await clear(application, [], { connection: 'memory-x' });

    expect(unnamed.lines.at(-1)).toBe('✓ Cleared 2 jobs from memory-x/jobs; their unique locks hold until uniqueFor.');
    expect(await other.size('jobs')).toBe(0);
    expect(await driver.size('default')).toBe(1);
  });

  it('refuses --connection=sync and a sync default', async () => {
    await using application = await app();
    const driver = await seed(application);
    const explicit = await clear(application, ['mail'], { connection: 'sync' });

    expect(explicit.code).toBe(1);
    expect(explicit.lines).toEqual([expect.stringContaining('keeps no jobs')]);
    expect(await driver.size('mail')).toBe(2);
    await using sync = await app({ env: { QUEUE_DRIVER: 'sync' } });
    expect((await clear(sync)).code).toBe(1);
  });

  it.each([['production'], ['staging'], [undefined]])(
    'refuses in a protected environment (NODE_ENV=%s) without --force, and deletes nothing',
    async (env) => {
      await using application = await app();
      const driver = await seed(application);

      if (env === undefined) vi.stubEnv('NODE_ENV', undefined as never);
      else vi.stubEnv('NODE_ENV', env);
      const { code, lines } = await clear(application, ['mail']);

      expect(code).toBe(1);
      expect(lines).toEqual([
        expect.stringMatching(/^Environment: /),
        expect.stringMatching(/The application is protected \(.*\)\. Pass --force to clear a queue/),
      ]);
      expect(await driver.size('mail')).toBe(2);
    },
  );

  it('clears in a protected environment with --force', async () => {
    await using application = await app();
    const driver = await seed(application);

    vi.stubEnv('NODE_ENV', 'production');
    const { code } = await clear(application, ['mail'], { force: true });

    expect(code).toBe(0);
    expect(await driver.size('mail')).toBe(0);
  });

  it('refuses more than one queue name, also in a protected environment, and deletes nothing', async () => {
    await using application = await app();
    const driver = await seed(application);

    await expect(clear(application, ['mail', 'default'])).rejects.toThrow(CommandArgumentsError);
    vi.stubEnv('NODE_ENV', 'production');
    await expect(clear(application, ['mail', 'default'])).rejects.toThrow(CommandArgumentsError);
    await expect(clear(application, ['mail', 'default'], { force: true })).rejects.toThrow(/takes one queue name/);
    expect(await driver.size('mail')).toBe(2);
    expect(await driver.size('default')).toBe(1);
  });

  it.each([[{}], [{ clear: null }]])('refuses a driver without clear() (%o)', async (stub) => {
    const connections = {
      default: 'custom',
      options: () => ({ driver: 'custom', queue: 'default' }),
      driver: () => stub,
    } as unknown as QueueConnections;
    const run = input(tempDir('marmeon-queue-commands-'));

    expect(await new QueueClearCommand(connections).handle(run.input)).toBe(1);
    expect(run.lines).toEqual([expect.stringContaining('has no clear()')]);
  });

  it('keeps the unique lock of a removed job until uniqueFor: a second dispatch is skipped', async () => {
    await using application = await app({ cache: { root: tempDir('marmeon-queue-commands-') } });
    const queue = application.container.make(Queue);

    expect(await queue.dispatch(PingJob, { n: 1 }, { unique: 'k', uniqueFor: 600 })).toBeDefined();
    const driver = application.container.make(QueueConnections).driver('database');

    expect(await driver.size('default')).toBe(1);
    const { code, lines } = await clear(application);

    expect(code).toBe(0);
    expect(lines.at(-1)).toBe('✓ Cleared 1 job from database/default; their unique locks hold until uniqueFor.');
    expect(await driver.size('default')).toBe(0);
    expect(await queue.dispatch(PingJob, { n: 1 }, { unique: 'k', uniqueFor: 600 })).toBeUndefined();
  });

  it("leaves the uniqueUntil: 'expiry' lock of a removed job in place: the next dispatch with the key is skipped", async () => {
    await using application = await app({ cache: { root: tempDir('marmeon-queue-commands-') } });
    const queue = application.container.make(Queue);
    const options = { unique: 'window', uniqueUntil: 'expiry', uniqueFor: 600 } as const;

    expect(await queue.dispatch(PingJob, { n: 1 }, options)).toBeTypeOf('string');
    const driver = application.container.make(QueueConnections).driver('database');
    const { code, lines } = await clear(application);

    expect(code).toBe(0);
    expect(lines.at(-1)).toBe('✓ Cleared 1 job from database/default; their unique locks hold until uniqueFor.');
    expect(await driver.size('default')).toBe(0);
    expect(await queue.dispatch(PingJob, { n: 1 }, options)).toBeUndefined();
    expect(await driver.size('default')).toBe(0);
    // Another key is free: the lock belongs to the key, not to the emptied queue.
    expect(await queue.dispatch(PingJob, { n: 1 }, { ...options, unique: 'other' })).toBeTypeOf('string');
  });
});

describe('queue:prune-batches', () => {
  afterEach(() => vi.unstubAllEnvs());

  const HOUR = 3_600_000;
  const memory = class {
    static queueDrivers = {
      'memory-batches': ({ clock }: { clock: Clock }) => ({
        driver: new MemoryQueueDriver({ clock }),
        queue: 'default',
        retryAfterSeconds: 90,
      }),
    };
  };

  /** A finished, a cancelled and a running batch, and a result that expires an hour on; every one created now. */
  async function seed(application: Application & { clock: TestClock }, connection: string) {
    const driver = application.container.make(QueueConnections).driver(connection);
    const store = (await driver.composition?.())!;
    const batch = { kind: 'batch', total: 1, allowFailures: false } as const;
    const ids = { finished: crypto.randomUUID(), cancelled: crypto.randomUUID(), running: crypto.randomUUID() };

    await store.create([{ ...batch, id: ids.finished }], [{ queue: 'finished', payload: '{}', delaySeconds: 0 }]);
    const member = crypto.randomUUID();
    const job = (await driver.reserve(['finished']))!;
    const result = { id: member, job: 'test.ping', value: '{}', expiresAt: application.clock.now() + HOUR };

    await driver.ack(job, undefined, { batch: { id: ids.finished, member, outcome: 'succeeded', job: member }, result });
    await store.create([{ ...batch, id: ids.cancelled }], []);
    await store.cancel(ids.cancelled);
    await store.create([{ ...batch, id: ids.running }], []);

    return { store, ids, result: result.id };
  }

  const exists = async (store: Awaited<ReturnType<typeof seed>>['store'], id: string) => (await store.find(id)) !== undefined;
  const prune = (application: Application, connection: string, options: Record<string, unknown> = {}) => {
    const run = input(tempDir('marmeon-queue-commands-'), [], { connection, ...options });

    return application.container
      .make(QueuePruneBatchesCommand)
      .handle(run.input)
      .then((code) => ({ code, lines: run.lines }));
  };

  describe.each([['memory-batches'], ['database'], ...(MYSQL ? [['mysql-batches']] : [])])(
    'on the %s connection',
    (connection) => {
      /** On MySQL the connection is a database queue on a database of its own, with the clock of the application. */
      const open = async () => {
        if (connection !== 'mysql-batches') return app({ extra: [memory] });
        const fresh = await composingTarget('mysql');
        const connections = databaseConnections(connectionOptions(fresh.target as MysqlTarget));
        const mysql = class {
          static queueDrivers = {
            'mysql-batches': ({ clock }: { clock: Clock }) => ({
              driver: openDriver(fresh.target as MysqlTarget, connections, { clock }).driver,
              queue: 'default',
              retryAfterSeconds: 90,
            }),
          };
        };
        const application = await app({ extra: [memory, mysql] });
        const dispose = application[Symbol.asyncDispose].bind(application);

        application[Symbol.asyncDispose] = async () => {
          await dispose();
          await connections.destroy();
          await fresh.drop();
        };

        return application;
      };

      it('removes the finished batches older than --hours (24 by default) and the results that expired, and keeps the others', async () => {
        await using application = await open();
        const { store, ids } = await seed(application, connection);

        application.clock.travel(23 * 3600);
        expect((await prune(application, connection)).lines).toEqual([
          '✓ Pruned 0 batches and 1 expired result from ' + connection + '.',
        ]);
        expect(await exists(store, ids.finished)).toBe(true);
        application.clock.travel(2 * 3600);
        const { code, lines } = await prune(application, connection);

        expect(code).toBe(0);
        expect(lines).toEqual([`✓ Pruned 1 batch and 0 expired results from ${connection}.`]);
        expect(await exists(store, ids.finished)).toBe(false);
        expect(await exists(store, ids.cancelled)).toBe(true);
        expect(await exists(store, ids.running)).toBe(true);
      });

      it('takes --hours for the age of a finished batch, and counts the results that expired', async () => {
        await using application = await open();
        const { store, ids, result } = await seed(application, connection);

        application.clock.travel(2 * 3600);
        expect(await store.result(result)).toBeUndefined();
        expect((await prune(application, connection, { hours: '1' })).lines).toEqual([
          `✓ Pruned 1 batch and 1 expired result from ${connection}.`,
        ]);
        expect(await exists(store, ids.finished)).toBe(false);
      });

      it('removes a cancelled batch with --cancelled, and keeps a running one', async () => {
        await using application = await open();
        const { store, ids } = await seed(application, connection);

        application.clock.travel(48 * 3600);
        await prune(application, connection, { cancelled: '24' });
        expect(await exists(store, ids.finished)).toBe(false);
        expect(await exists(store, ids.cancelled)).toBe(false);
        expect(await exists(store, ids.running)).toBe(true);
      });

      it('keeps a running batch without --unfinished, and removes it, and a cancelled one, with it', async () => {
        await using application = await open();
        const { store, ids } = await seed(application, connection);

        application.clock.travel(48 * 3600);
        await prune(application, connection);
        expect(await exists(store, ids.running)).toBe(true);
        expect(await exists(store, ids.cancelled)).toBe(true);
        await prune(application, connection, { unfinished: '72' });
        expect(await exists(store, ids.running)).toBe(true);
        const { code } = await prune(application, connection, { unfinished: '24' });

        expect(code).toBe(0);
        expect(await exists(store, ids.running)).toBe(false);
        expect(await exists(store, ids.cancelled)).toBe(false);
      });

      it.each([['hours'], ['failed-hours'], ['cancelled'], ['unfinished']])(
        'refuses a blank, non-numeric, negative or infinite --%s, and deletes nothing',
        async (name) => {
          await using application = await open();
          const { store, ids } = await seed(application, connection);

          application.clock.travel(48 * 3600);
          for (const value of ['', ' ', 'x', 'NaN', '-1', '-0.5', 'Infinity', '-Infinity', true]) {
            await expect(prune(application, connection, { [name]: value, force: true })).rejects.toMatchObject({
              message: `--${name} must be a number ≥ 0.`,
            });
            await expect(prune(application, connection, { [name]: value, force: true })).rejects.toThrow(CommandArgumentsError);
          }

          for (const id of Object.values(ids)) expect(await exists(store, id)).toBe(true);
        },
      );

      it('accepts a value far in the past: nothing is that old', async () => {
        await using application = await open();
        const { store, ids } = await seed(application, connection);

        application.clock.travel(48 * 3600);
        expect(
          (
            await prune(application, connection, {
              hours: '1e308',
              'failed-hours': '1e308',
              cancelled: '1e308',
              unfinished: '1e308',
            })
          ).code,
        ).toBe(0);
        for (const id of Object.values(ids)) expect(await exists(store, id)).toBe(true);
      });

      it('runs in a protected environment without --force, and refuses --unfinished and --cancelled without it, deleting nothing', async () => {
        await using application = await open();
        const { store, ids } = await seed(application, connection);

        application.clock.travel(48 * 3600);
        vi.stubEnv('NODE_ENV', 'production');
        for (const option of ['unfinished', 'cancelled']) {
          const { code, lines } = await prune(application, connection, { [option]: '24' });

          expect(code).toBe(1);
          expect(lines).toEqual([
            expect.stringMatching(/^Environment: /),
            expect.stringMatching(/The application is protected \(.*\)\. Pass --force to prune cancelled or unfinished batches/),
          ]);
          for (const id of Object.values(ids)) expect(await exists(store, id)).toBe(true);
        }

        expect((await prune(application, connection)).code).toBe(0);
        expect(await exists(store, ids.finished)).toBe(false);
        expect(await exists(store, ids.cancelled)).toBe(true);
        expect(await exists(store, ids.running)).toBe(true);
        expect((await prune(application, connection, { unfinished: '24', force: true })).code).toBe(0);
        expect(await exists(store, ids.running)).toBe(false);
        expect(await exists(store, ids.cancelled)).toBe(false);
      });

      it('prunes a cancelled batch with --cancelled and --force in a protected environment', async () => {
        await using application = await open();
        const { store, ids } = await seed(application, connection);

        application.clock.travel(48 * 3600);
        vi.stubEnv('NODE_ENV', 'production');
        expect((await prune(application, connection, { cancelled: '24', force: true })).code).toBe(0);
        expect(await exists(store, ids.cancelled)).toBe(false);
        expect(await exists(store, ids.running)).toBe(true);
      });
    },
  );

  it('is in the registry', async () => {
    await using application = await app();
    expect(
      application.container
        .make(CommandRegistry)
        .all()
        .map((command) => command.command),
    ).toContain('queue:prune-batches');
  });

  it('refuses the sync connection', async () => {
    await using application = await app();
    const explicit = await prune(application, 'sync');

    expect(explicit.code).toBe(1);
    expect(explicit.lines).toEqual([expect.stringContaining('keeps no batches')]);
    await using sync = await app({ env: { QUEUE_DRIVER: 'sync' } });
    expect(await sync.container.make(QueuePruneBatchesCommand).handle(input(tempDir('marmeon-queue-commands-')).input)).toBe(1);
  });

  it.each([[{}], [{ composition: async () => undefined }]])(
    'says a driver without a batch store keeps no batches, and exits 0 (%o)',
    async (stub) => {
      const connections = {
        default: 'custom',
        options: () => ({ driver: 'custom', queue: 'default' }),
        driver: () => stub,
      } as unknown as QueueConnections;
      const run = input(tempDir('marmeon-queue-commands-'));

      expect(await new QueuePruneBatchesCommand(connections, new TestClock()).handle(run.input)).toBe(0);
      expect(run.lines).toEqual([expect.stringContaining('keeps no batches')]);
    },
  );

  it('says the database connection keeps no batches while its tables are missing', async () => {
    await using application = await app();
    const connections = application.container.make(Connections);

    await sql`drop table job_batch_members`.execute(connections.get());
    await sql`drop table job_results`.execute(connections.get());
    await sql`drop table job_batches`.execute(connections.get());
    const { code, lines } = await prune(application, 'database');

    expect(code).toBe(0);
    expect(lines).toEqual([expect.stringContaining('keeps no batches')]);
  });

  it('refuses a wrong value before the protected-environment gate, and deletes nothing', async () => {
    await using application = await app();
    vi.stubEnv('NODE_ENV', 'production');
    const run = input(tempDir('marmeon-queue-commands-'), [], { unfinished: 'x' });

    await expect(application.container.make(QueuePruneBatchesCommand).handle(run.input)).rejects.toThrow(CommandArgumentsError);
    expect(run.lines).toEqual([]);
  });

  describe('what it gives the driver', () => {
    const NOW = 1_700_000_000_000;

    async function passed(options: Record<string, unknown>, at = NOW) {
      const prune = vi.fn(async (_options: Record<string, number>) => ({ batches: 0, results: 0 }));
      const connections = {
        default: 'custom',
        options: () => ({ driver: 'custom', queue: 'default' }),
        driver: () => ({ composition: async () => ({ prune }) }),
      } as unknown as QueueConnections;
      const clock = new TestClock();

      clock.freeze(at);
      expect(
        await new QueuePruneBatchesCommand(connections, clock).handle(
          input(tempDir('marmeon-queue-commands-'), [], { force: true, ...options }).input,
        ),
      ).toBe(0);

      return prune.mock.calls[0]![0];
    }

    it('prunes finished batches after 24 hours and those with a failed job after 168, and nothing else, by default', async () => {
      expect(await passed({})).toEqual({ now: NOW, finishedBefore: NOW - 24 * 3_600_000, failedBefore: NOW - 168 * 3_600_000 });
    });

    it('maps every option to now minus its hours', async () => {
      expect(await passed({ hours: '1', 'failed-hours': '2', cancelled: '3', unfinished: '4' })).toEqual({
        now: NOW,
        finishedBefore: NOW - 3_600_000,
        failedBefore: NOW - 2 * 3_600_000,
        cancelledBefore: NOW - 3 * 3_600_000,
        unfinishedBefore: NOW - 4 * 3_600_000,
      });
    });

    it('clamps a time before 1970 to 0', async () => {
      expect(await passed({ hours: '1e300', 'failed-hours': '1e300', cancelled: '1e300', unfinished: '1e300' })).toEqual({
        now: NOW,
        finishedBefore: 0,
        failedBefore: 0,
        cancelledBefore: 0,
        unfinishedBefore: 0,
      });
    });

    it('gives whole milliseconds for a fraction of an hour', async () => {
      const options = await passed({ hours: '1e-7', 'failed-hours': '1e-7', cancelled: '1e-7', unfinished: '1e-7' });

      for (const key of ['finishedBefore', 'failedBefore', 'cancelledBefore', 'unfinishedBefore'])
        expect(Number.isInteger(options[key]), key).toBe(true);
    });

    it('gives whole milliseconds for a clock that gives a fraction', async () => {
      expect(await passed({}, NOW + 0.5)).toEqual({
        now: NOW,
        finishedBefore: NOW - 24 * 3_600_000,
        failedBefore: NOW - 168 * 3_600_000,
      });
    });
  });
});

describe('queue:prune-failed and the time it gives the store', () => {
  const NOW = 1_700_000_000_000;

  it('gives the store a whole number of milliseconds, 0 or more, also for a fraction of an hour and a far one', async () => {
    const given: number[] = [];
    const connections = {
      failed: () => ({ prune: async (before: number) => (given.push(before), 0) }),
    } as unknown as QueueConnections;
    const clock = new TestClock();

    clock.freeze(NOW);
    for (const hours of ['1e-7', '1', '1e308', '0.5'])
      await new QueuePruneFailedCommand(connections, clock).handle(
        input(tempDir('marmeon-queue-commands-'), [], { hours }).input,
      );
    expect(given).toEqual([NOW - 1, NOW - 3_600_000, 0, NOW - 1_800_000]);
    expect(given.every((time) => Number.isSafeInteger(time) && time >= 0)).toBe(true);
  });

  const memoryStore = class {
    static failedJobDrivers = { 'failed-memory': () => new MemoryFailedJobStore() };
  };

  it.each([['failed-memory'], ['database']])(
    'prunes a failed job older than the hours on the %s store, also for a fraction of an hour',
    async (driver) => {
      await using application = await app({ env: { QUEUE_FAILED_DRIVER: driver }, extra: [memoryStore] });
      application.clock.freeze(NOW);
      const failed = application.container.make(QueueConnections).failed();
      const payload = JSON.stringify({
        v: 1,
        uuid: 'x',
        job: 'test.ping',
        data: { n: 1 },
        tries: 1,
        backoff: [],
        dispatchedAt: 0,
      });

      await failed.record({
        uuid: 'old',
        connection: 'database',
        queue: 'default',
        job: 'test.ping',
        payload,
        exception: 'Error: x',
        failedAt: NOW - 10,
      });
      await failed.record({
        uuid: 'new',
        connection: 'database',
        queue: 'default',
        job: 'test.ping',
        payload,
        exception: 'Error: x',
        failedAt: NOW,
      });
      const run = input(tempDir('marmeon-queue-commands-'), [], { hours: '1e-7' });

      expect(await application.container.make(QueuePruneFailedCommand).handle(run.input)).toBe(0);
      expect((await failed.all()).map((entry) => entry.uuid)).toEqual(['new']);
    },
  );
});

const BATCH = '0190a000-0000-7000-8000-000000000001';
const BROKEN = '0190a000-0000-7000-8000-000000000002';
const FINE = '0190a000-0000-7000-8000-000000000003';

/** A failed job that cannot be retried for the reason under test, and one after it that can. */
async function failedJobs(application: Application, extra: Record<string, unknown>) {
  const connections = application.container.make(QueueConnections);

  for (const [uuid, record] of [
    [BROKEN, extra],
    [FINE, {}],
  ] as const) {
    await connections.failed().record({
      uuid,
      connection: 'database',
      queue: 'default',
      job: 'test.ping',
      payload: JSON.stringify({
        v: 2,
        uuid,
        job: 'test.ping',
        data: { n: 1 },
        tries: 1,
        backoff: [],
        dispatchedAt: 0,
        ...record,
      }),
      exception: 'Error: x',
      failedAt: 0,
    });
  }

  return connections.driver('database');
}

async function retry(application: Application): Promise<string[]> {
  const retried = input(tempDir('marmeon-queue-commands-'), [BROKEN, FINE]);

  expect(await application.container.make(QueueRetryCommand).handle(retried.input)).toBe(1);

  return retried.lines;
}

const queued = `✓ Queued test.ping (${FINE}) again on database/default`;
const member = { batch: { id: BATCH, member: BATCH } };
const parent = { parentOf: BATCH };

describe('a driver that rejects with a value without a string form', () => {
  const nothing = (): Promise<never> => Promise.reject(Object.create(null));

  it('queue:retry names it for a batch it cannot read, and goes on', async () => {
    await using application = await app();
    const driver = await failedJobs(application, member);

    vi.spyOn(driver, 'composition').mockResolvedValue({ find: nothing } as never);
    expect(await retry(application)).toEqual([
      `✗ The failed job ${BROKEN} belongs to the batch ${BATCH}, which could not be read (an error). It is not retried and stays failed.`,
      queued,
    ]);
  });

  it('queue:retry names it for a priority it cannot check, and goes on', async () => {
    await using application = await app();
    const driver = await failedJobs(application, { priority: 5 });

    vi.spyOn(driver as Required<QueueDriver>, 'priorities').mockImplementationOnce(nothing);
    expect(await retry(application)).toEqual([
      `✗ The failed job ${BROKEN} has the priority 5 and stays failed: an error`,
      queued,
    ]);
  });

  it('queue:retry names it for a flow it cannot reopen, and goes on', async () => {
    await using application = await app();
    const driver = await failedJobs(application, parent);

    vi.spyOn(driver, 'composition').mockResolvedValue({
      find: async () => ({ kind: 'flow' }),
      reopenParent: nothing,
    } as never);
    expect(await retry(application)).toEqual([
      `✗ The failed job ${BROKEN} is not retried and stays failed: the flow could not be marked as waiting again: an error.`,
      queued,
    ]);
  });

  it('queue:retry names it for a parent it cannot queue, and goes on', async () => {
    await using application = await app();
    const driver = await failedJobs(application, parent);

    vi.spyOn(driver, 'composition').mockResolvedValue({
      find: async () => ({ kind: 'flow' }),
      reopenParent: async () => true,
    } as never);
    vi.spyOn(driver, 'push').mockImplementationOnce(nothing);
    expect(await retry(application)).toEqual([
      `✗ The failed job ${BROKEN} stays failed: it could not be queued (an error). Its flow ${BATCH} stays until the parent is retried again or queue:prune-batches --unfinished removes it.`,
      queued,
    ]);
  });

  it('queue:size names it for the paused queues it cannot read, and prints the sizes', async () => {
    await using application = await app();

    vi.spyOn(application.container.make(QueueConnections), 'paused').mockImplementation(nothing);
    const sized = input(tempDir('marmeon-queue-commands-'), ['default']);

    expect(await application.container.make(QueueSizeCommand).handle(sized.input)).toBe(0);
    expect(sized.lines).toEqual(['! Could not read the paused queues, so none is marked: an error', 'database/default: 0']);
  });
});

describe('a driver whose error quotes a secret', () => {
  const password = ['hunter2', 'pass', 'word'].join('-');
  const token = ['tenant', 'value', '4711'].join('-');
  const failing = (): Promise<never> =>
    Promise.reject(new Error(`connect redis://app:${password}@cache.internal:6379 refused, tenant_ref=${token}`));
  // `tenant_ref` is a name the app added: only the app's own redactor knows it. The text ends with its value, so the sentence
  // around it stays whole only when the foreign text is masked before it is embedded.
  const masked = 'connect redis://app:***@cache.internal:6379 refused, tenant_ref=[redacted]';
  const masking = () => app({ redact: { keys: ['tenant_ref'] } });

  it('queue:retry masks it for a batch it cannot read', async () => {
    await using application = await masking();
    const driver = await failedJobs(application, member);

    vi.spyOn(driver, 'composition').mockResolvedValue({ find: failing } as never);
    expect(await retry(application)).toEqual([
      `✗ The failed job ${BROKEN} belongs to the batch ${BATCH}, which could not be read (${masked}). It is not retried and stays failed.`,
      queued,
    ]);
  });

  it('queue:retry masks it for a batch it cannot read again after the push', async () => {
    await using application = await masking();
    const driver = await failedJobs(application, member);
    const find = vi.fn().mockResolvedValueOnce({ kind: 'batch', failedJobIds: [], failedJobs: 0 }).mockImplementation(failing);

    vi.spyOn(driver, 'composition').mockResolvedValue({ find } as never);
    const retried = input(tempDir('marmeon-queue-commands-'), [BROKEN]);

    expect(await application.container.make(QueueRetryCommand).handle(retried.input)).toBe(1);
    expect(retried.lines).toEqual([
      `✗ The failed job ${BROKEN} was queued again on database/default, but its entry stays in queue:failed: meanwhile it belongs to the batch ${BATCH}, which could not be read (${masked}).`,
    ]);
  });

  it('queue:retry masks it for a priority it cannot check', async () => {
    await using application = await masking();
    const driver = await failedJobs(application, { priority: 5 });

    vi.spyOn(driver as Required<QueueDriver>, 'priorities').mockImplementationOnce(failing);
    expect(await retry(application)).toEqual([
      `✗ The failed job ${BROKEN} has the priority 5 and stays failed: ${masked}`,
      queued,
    ]);
  });

  it('queue:retry masks it for a flow it cannot reopen', async () => {
    await using application = await masking();
    const driver = await failedJobs(application, parent);

    vi.spyOn(driver, 'composition').mockResolvedValue({
      find: async () => ({ kind: 'flow' }),
      reopenParent: failing,
    } as never);
    expect(await retry(application)).toEqual([
      `✗ The failed job ${BROKEN} is not retried and stays failed: the flow could not be marked as waiting again: ${masked}.`,
      queued,
    ]);
  });

  it('queue:retry masks it for a parent it cannot queue', async () => {
    await using application = await masking();
    const driver = await failedJobs(application, parent);

    vi.spyOn(driver, 'composition').mockResolvedValue({
      find: async () => ({ kind: 'flow' }),
      reopenParent: async () => true,
    } as never);
    vi.spyOn(driver, 'push').mockImplementationOnce(failing);
    expect(await retry(application)).toEqual([
      `✗ The failed job ${BROKEN} stays failed: it could not be queued (${masked}). Its flow ${BATCH} stays until the parent is retried again or queue:prune-batches --unfinished removes it.`,
      queued,
    ]);
  });

  it('queue:size masks it for the paused queues it cannot read', async () => {
    await using application = await masking();

    vi.spyOn(application.container.make(QueueConnections), 'paused').mockImplementation(failing);
    const sized = input(tempDir('marmeon-queue-commands-'), ['default']);

    expect(await application.container.make(QueueSizeCommand).handle(sized.input)).toBe(0);
    expect(sized.lines).toEqual([`! Could not read the paused queues, so none is marked: ${masked}`, 'database/default: 0']);
  });
});
