import { MIGRATIONS_LINKED_OUT, migrationsLinkedOut, tree } from '../../../scripts/test/link-refusal.js';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { createApplication, defineModule, env, type ConfigDefinition, type ServiceProviderClass } from '@marmeon/core';
import { Connections, DatabaseServiceProvider, defineConnection, InfrastructureTransactionError, sql } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import { RedisServiceProvider } from '@marmeon/redis';
import { createHttpKernel } from '@marmeon/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Cache, StoreCache } from './cache.ts';
import { MakeCacheTableCommand } from './commands/make-cache-table.ts';
import { CacheConfig, cacheTablesConnection, CacheServiceProvider } from './index.ts';
import { Limit, RateLimiter, throttle } from './rate-limiter.ts';
import { DatabaseStore } from './stores/database.ts';
import { RedisStore } from './stores/redis.ts';
import { withBinaryKeys } from './__fixtures__/mysql-on-sqlite.ts';
import { freshTarget, migrate, PGSQL_URL, REDIS_URL } from './__fixtures__/stores.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { openRoutes } from './test-helpers/open-routes.ts';

// The console builds the command through the container, which injects the application.
const application = await createApplication({ root: import.meta.dirname, modules: [], discover: false }, { phase: 'build' });
const command = () => application.container.make(MakeCacheTableCommand);

class Limits {
  boot(app: { container: { make(key: typeof RateLimiter): RateLimiter } }) {
    app.container.make(RateLimiter).for('login', () => Limit.perMinute(3).by('everyone'));
  }
}

function boot(env: Record<string, string>, providers: ServiceProviderClass[], config: ConfigDefinition<unknown>[] = []) {
  return createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      config,
      providers: [EncryptionServiceProvider, HttpServiceProvider, ...providers, CacheServiceProvider, Limits],
      modules: [
        defineModule({
          name: 'limits',
          apiRoutes: openRoutes((Route) => Route.middleware(throttle('login')).post('/login', () => ({ ok: true }))),
        }),
      ],
    },
    { env: { APP_KEY: generateKey(), ...env } },
  );
}

/** Makes the named connection answer with a driver the packages have no SQL for, and records every connection taken from it. */
function onUnknownDriver(connection: string): { taken: string[]; restore: () => void } {
  const taken: string[] = [];
  const options = Connections.prototype.options;
  const spies = [
    vi.spyOn(Connections.prototype, 'options').mockImplementation(function (this: Connections, name?: string) {
      return (name ?? 'default') === connection
        ? ({ driver: 'oracle', url: 'oracle://x@127.0.0.1/db' } as never)
        : options.call(this, name);
    }),
    vi.spyOn(Connections.prototype, 'get').mockImplementation((name?: string) => {
      taken.push(`get ${name ?? ''}`);
      throw new Error('no connection may be taken');
    }),
    vi.spyOn(Connections.prototype, 'infrastructure').mockImplementation((name?: string) => {
      taken.push(`infrastructure ${name ?? ''}`);
      throw new Error('no connection may be taken');
    }),
  ];

  return { taken, restore: () => spies.forEach((spy) => spy.mockRestore()) };
}

/** Makes the `default` connection answer as MySQL (its options only), and hands the store the app's SQLite connection `db` in place of an infrastructure connection. */
function asMysql(db: unknown): { restore: () => void } {
  const options = Connections.prototype.options;
  const spies = [
    vi.spyOn(Connections.prototype, 'options').mockImplementation(function (this: Connections, name?: string) {
      return (name ?? 'default') === 'default'
        ? ({ driver: 'mysql', url: 'mysql://x@127.0.0.1/db' } as never)
        : options.call(this, name);
    }),
    vi.spyOn(Connections.prototype, 'infrastructure').mockImplementation(() => db as never),
  ];

  return { restore: () => spies.forEach((spy) => spy.mockRestore()) };
}

async function statuses(app: Awaited<ReturnType<typeof boot>>, count: number): Promise<number[]> {
  const kernel = createHttpKernel(app);

  return Promise.all(Array.from({ length: count }, async () => (await kernel.request('/api/login', { method: 'POST' })).status));
}

describe('CACHE_DRIVER', () => {
  it('database: the cache and the throttle run on the app database', async () => {
    const app = await boot({ CACHE_DRIVER: 'database', DB_MANAGED: 'false', DB_DATABASE: ':memory:' }, [DatabaseServiceProvider]);

    await migrate(app.container.make(Connections));
    const cache = app.container.make(Cache);

    expect(cache).toBeInstanceOf(StoreCache);
    expect((await statuses(app, 10)).sort()).toEqual([200, 200, 200, 429, 429, 429, 429, 429, 429, 429]);
    const { rows } = await import('@marmeon/database').then(({ sql }) =>
      sql<{ key: string; value: string }>`select key, value from cache`.execute(app.container.make(Connections).get()),
    );

    expect(rows).toEqual([{ key: 'limiter:login:60:everyone', value: '10' }]);
    await app.shutdown();
  });

  it('database: names what is missing at startup', async () => {
    await expect(boot({ CACHE_DRIVER: 'database' }, [])).rejects.toThrow(
      'CACHE_DRIVER=database needs the DatabaseServiceProvider of @marmeon/database (add it to the app: marmeon add database).',
    );
    await expect(
      boot({ CACHE_DRIVER: 'database', CACHE_CONNECTION: 'reporting', DB_MANAGED: 'false', DB_DATABASE: ':memory:' }, [
        DatabaseServiceProvider,
      ]),
    ).rejects.toThrow(/Database connection "reporting" is not configured/);
  });

  it('database: refuses a connection on a driver the store has no SQL for (D29) before a connection is taken', async () => {
    const unknown = onUnknownDriver('reporting');

    try {
      await expect(
        boot({ CACHE_DRIVER: 'database', CACHE_CONNECTION: 'reporting', DB_MANAGED: 'false', DB_DATABASE: ':memory:' }, [
          DatabaseServiceProvider,
        ]),
      ).rejects.toThrow(
        /\[marmeon:D29\] CACHE_DRIVER=database needs a sqlite or pgsql or mysql connection, not "oracle"; use CACHE_DRIVER=redis, file or memory\./,
      );
      expect(unknown.taken).toEqual([]);
    } finally {
      unknown.restore();
    }
  });

  it('database: refuses on first use when the connection changed driver after the start — before a connection is taken', async () => {
    const app = await boot({ CACHE_DRIVER: 'database', DB_MANAGED: 'false', DB_DATABASE: ':memory:' }, [DatabaseServiceProvider]);
    const unknown = onUnknownDriver('default');

    try {
      await expect(app.container.make(Cache).get('k')).rejects.toThrow(
        /\[marmeon:D29\] CACHE_DRIVER=database needs a sqlite or pgsql or mysql connection, not "oracle"/,
      );
      expect(unknown.taken).toEqual([]);
    } finally {
      unknown.restore();
      await app.shutdown();
    }
  });

  it('database: a mysql connection passes the start check, and the store speaks the SQL of MySQL', async () => {
    const mysql = asMysql(undefined);

    try {
      const app = await boot({ CACHE_DRIVER: 'database', DB_MANAGED: 'false', DB_DATABASE: ':memory:' }, [
        DatabaseServiceProvider,
      ]);

      await app.shutdown();
    } finally {
      mysql.restore();
    }

    const app = await boot({ CACHE_DRIVER: 'database', DB_MANAGED: 'false', DB_DATABASE: ':memory:' }, [DatabaseServiceProvider]);
    const connections = app.container.make(Connections);

    await migrate(connections);
    const queries: string[] = [];

    connections.onQuery((query) => queries.push(query.sql));
    const again = asMysql(withBinaryKeys(connections.get()));

    try {
      expect(await app.container.make(Cache).add('k', 'v', 60)).toBe(true);
      expect(queries.some((query) => query.startsWith('insert into cache ("key"'))).toBe(true);
      expect(queries.filter((query) => /on conflict/i.test(query))).toEqual([]);
    } finally {
      again.restore();
      await app.shutdown();
    }
  });

  it('memory: starts and works on a connection of a driver the database store has no SQL for', async () => {
    const unknown = onUnknownDriver('default');

    try {
      const app = await boot({ CACHE_DRIVER: 'memory', DB_MANAGED: 'false', DB_DATABASE: ':memory:' }, [DatabaseServiceProvider]);

      await app.container.make(Cache).put('k', 'v', 60);
      expect(await app.container.make(Cache).get('k')).toBe('v');
      expect(unknown.taken).toEqual([]);
      await app.shutdown();
    } finally {
      unknown.restore();
    }
  });

  it('redis: names what is missing at startup', async () => {
    await expect(boot({ CACHE_DRIVER: 'redis' }, [])).rejects.toThrow(
      'CACHE_DRIVER=redis needs the RedisServiceProvider of @marmeon/redis (add it to the app: marmeon add redis).',
    );
  });

  it.runIf(REDIS_URL)('redis: the cache and the throttle run on Redis', async () => {
    const prefix = `marmeon-test-${crypto.randomUUID().slice(0, 8)}:`;
    const app = await boot({ CACHE_DRIVER: 'redis', REDIS_URL: REDIS_URL!, REDIS_PREFIX: prefix }, [RedisServiceProvider]);

    expect((await statuses(app, 10)).sort()).toEqual([200, 200, 200, 429, 429, 429, 429, 429, 429, 429]);
    const { RedisConnections } = await import('@marmeon/redis');
    const redis = app.container.make(RedisConnections).get();

    expect(await redis.command(['GET', `${prefix}cache:limiter:login:60:everyone`])).toBe('10');
    await redis.command(['DEL', `${prefix}cache:limiter:login:60:everyone`]);
    await app.shutdown();
  });

  it('memory and file stay the defaults without any other package', async () => {
    const app = await boot({ CACHE_DRIVER: 'memory' }, []);

    expect((await statuses(app, 4)).sort()).toEqual([200, 200, 200, 429]);
    await app.shutdown();
  });

  it('reads the seconds left of a key and of a limit under names with the unit; the old names are gone', async () => {
    const app = await boot({ CACHE_DRIVER: 'memory' }, []);
    const cache = app.container.make(Cache);
    const limiter = app.container.make(RateLimiter);

    await cache.put('session', 1, { minutes: 1 });
    expect(await cache.ttlSeconds('session')).toBe(60);
    expect(await cache.ttlSeconds('missing')).toBeUndefined();
    await limiter.hit('login', 60);
    expect(await limiter.availableInSeconds('login')).toBe(60);
    // @ts-expect-error `ttl` is `ttlSeconds`
    expect(() => cache.ttl('session')).toThrow(TypeError);
    // @ts-expect-error `availableIn` is `availableInSeconds`
    expect(() => limiter.availableIn('login')).toThrow(TypeError);
    await app.shutdown();
  });

  it('exports the stores for apps that build their own cache', () => {
    expect(new DatabaseStore(async () => ({ db: undefined as never, driver: 'sqlite' }))).toBeDefined();
    expect(new RedisStore(async () => undefined as never)).toBeDefined();
  });
});

describe('CACHE_DRIVER=database never joins the app’s transactions', () => {
  class Rollback extends Error {}
  /** A connection with a SQLite file of its own for the cache (as the web app's `system`). */
  const System = (file: string) =>
    defineConnection('system', { env: env({}), resolve: () => ({ driver: 'sqlite', database: file, managed: false }) });
  const counted = async (connections: Connections, name = 'default') =>
    (await sql<{ value: string }>`select value from cache where key = 'limiter:login'`.execute(connections.get(name))).rows.map(
      (row) => row.value,
    );

  it('SQLite without a file of its own: rate limits and locks refuse loudly inside a transaction — never a silent join', async () => {
    const app = await boot({ CACHE_DRIVER: 'database', DB_MANAGED: 'false', DB_DATABASE: ':memory:' }, [DatabaseServiceProvider]);
    const connections = app.container.make(Connections);

    await migrate(connections);
    const limiter = app.container.make(RateLimiter);
    const cache = app.container.make(Cache);

    await expect(
      connections.transaction(async () => {
        await expect(limiter.hit('login', 60)).rejects.toThrow(InfrastructureTransactionError);
        await expect(limiter.hit('login', 60)).rejects.toThrow(
          'The cache (CACHE_DRIVER=database — also rate limits and locks) cannot work inside the open transaction on the database connection "default": it is a SQLite file',
        );
        await expect(limiter.hit('login', 60)).rejects.toThrow(
          "Give the cache its own SQLite file — a connection like defineConnection('system', …) for storage/system.sqlite, CACHE_CONNECTION=system, and `marmeon migrate` (the migration of `marmeon make:cache-table` follows CACHE_CONNECTION) — or use Redis (CACHE_DRIVER=redis).",
        );
        await expect(cache.lock('stats:7', 60).get()).rejects.toThrow(InfrastructureTransactionError);
        throw new Rollback();
      }),
    ).rejects.toBeInstanceOf(Rollback);
    // Outside of transactions — the normal case — the shared file works.
    expect(await limiter.hit('login', 60)).toBe(1);
    await app.shutdown();
  });

  it('SQLite with a file of its own (CACHE_CONNECTION): works inside a transaction, and a hit survives its rollback', async () => {
    const directory = tempDir('marmeon-cache-system-');
    const app = await boot(
      { CACHE_DRIVER: 'database', CACHE_CONNECTION: 'system', DB_MANAGED: 'false', DB_DATABASE: join(directory, 'app.sqlite') },
      [DatabaseServiceProvider],
      [System(join(directory, 'system.sqlite'))],
    );
    const connections = app.container.make(Connections);

    await migrate(connections, 'system');
    const limiter = app.container.make(RateLimiter);

    await expect(
      connections.transaction(async () => {
        expect(await limiter.hit('login', 60)).toBe(1);
        expect(await limiter.hit('login', 60)).toBe(2);
        throw new Rollback();
      }),
    ).rejects.toBeInstanceOf(Rollback);
    expect(await counted(connections, 'system')).toEqual(['2']);
    await app.shutdown();
  });

  it('puts the cache tables where the cache looks: CACHE_CONNECTION with the database driver, else default', async () => {
    const tablesOn = async (env: Record<string, string>) => {
      const app = await boot(
        { DB_MANAGED: 'false', DB_DATABASE: ':memory:', ...env },
        [DatabaseServiceProvider],
        [System(':memory:')],
      );
      const name = cacheTablesConnection(app.container);

      expect(app.container.make(CacheConfig).driver).toBe(env.CACHE_DRIVER ?? 'file');
      await app.shutdown();

      return name;
    };

    expect(await tablesOn({ CACHE_DRIVER: 'database', CACHE_CONNECTION: 'system' })).toBe('system');
    expect(await tablesOn({ CACHE_DRIVER: 'database' })).toBe('default');
    expect(await tablesOn({ CACHE_DRIVER: 'memory', CACHE_CONNECTION: 'system' })).toBe('default');
  });

  describe.runIf(PGSQL_URL)('on Postgres: a pool of its own, nothing to configure', () => {
    let url: string;
    let drop: () => Promise<void>;

    beforeAll(async () => {
      const fresh = await freshTarget('pgsql');

      url = (fresh.target as { url: string }).url;
      drop = fresh.drop;
    });
    afterAll(() => drop());
    const pgsql = () =>
      boot({ CACHE_DRIVER: 'database', DB_MANAGED: 'false', DB_DRIVER: 'pgsql', DB_URL: url }, [DatabaseServiceProvider]);

    it('a rate-limit hit inside a transaction that rolls back is kept', async () => {
      const app = await pgsql();
      const connections = app.container.make(Connections);

      await sql`delete from cache`.execute(connections.get());
      const limiter = app.container.make(RateLimiter);

      await expect(
        connections.transaction(async () => {
          await limiter.hit('login', 60);
          await limiter.hit('login', 60);
          throw new Rollback();
        }),
      ).rejects.toBeInstanceOf(Rollback);
      expect(await counted(connections)).toEqual(['2']);
      await app.shutdown();
    });

    it('a lock taken inside an open transaction is visible to another process at once', async () => {
      const [app, other] = [await pgsql(), await pgsql()];
      const lock = app.container.make(Cache).lock('unique:stats:7', 60);

      await app.container.make(Connections).transaction(async () => {
        expect(await lock.get()).toBe(true);
        // Still inside the transaction: the other process sees the lock and does not get it.
        expect(await other.container.make(Cache).lock('unique:stats:7', 60).get()).toBe(false);
        await lock.release();
      });
      await Promise.all([app.shutdown(), other.shutdown()]);
    });
  });
});

describe('make:cache-table', () => {
  function app(): string {
    const root = tempDir('marmeon-cache-table-');

    mkdirSync(join(root, 'bootstrap'));
    writeFileSync(
      join(root, 'bootstrap/app.ts'),
      "import { defineApplication } from '@marmeon/core';\nimport auth from '#modules/auth';\n\nexport default defineApplication({ root: '', modules: [auth] });\n",
    );

    return root;
  }

  function input(root: string, options: Record<string, unknown> = {}) {
    const lines: string[] = [];
    const output = {
      success: (line: string) => lines.push(`✓ ${line}`),
      error: (line: string) => lines.push(`✗ ${line}`),
      warn: (line: string) => lines.push(`! ${line}`),
      line: (line = '') => lines.push(line),
    };

    return { input: { root, args: [], options, output, spawn: async () => 0 } as never, lines };
  }

  it('writes nothing when its migrations directory is a link out of the project', async () => {
    const root = app();
    const { input: run, lines } = input(root);
    const outside = migrationsLinkedOut(root);
    const before = [tree(root), tree(outside)];

    expect(await command().handle(run)).toBe(1);
    expect(lines).toEqual([MIGRATIONS_LINKED_OUT]);
    expect([tree(root), tree(outside)]).toEqual(before);
  });

  it('writes the migration into the system module, creating and registering the module', async () => {
    const root = app();
    const { input: first, lines } = input(root);

    expect(await command().handle(first)).toBe(0);
    const [migration] = readdirSync(join(root, 'modules/system/migrations'));

    expect(migration).toMatch(/^\d{4}_\d{2}_\d{2}_\d{6}_create_cache_table\.ts$/);
    expect(readFileSync(join(root, 'modules/system/migrations', migration!), 'utf8')).toContain("schema.create('cache_locks'");
    expect(readFileSync(join(root, 'modules/system/index.ts'), 'utf8')).toContain(
      "migrations: new URL('./migrations/', import.meta.url)",
    );
    const bootstrap = readFileSync(join(root, 'bootstrap/app.ts'), 'utf8');

    expect(bootstrap).toContain("import system from '#modules/system';");
    expect(bootstrap).toContain('modules: [auth, system]');
    expect(lines).toEqual([
      '✓ Created modules/system/index.ts',
      `✓ Created modules/system/migrations/${migration}`,
      '✓ Registered the module in bootstrap/app.ts',
      'Then: marmeon migrate',
    ]);

    const { input: again, lines: refused } = input(root, { module: 'billing' });

    expect(await command().handle(again)).toBe(0);
    expect(refused).toEqual([
      `modules/system/migrations/${migration} is there — skipped`,
      '✓ Nothing to publish — every migration of @marmeon/cache is in your app',
    ]);
    expect(existsSync(join(root, 'modules/billing'))).toBe(false);
  });

  it('writes into a module of its own with --module, which then holds the migration', async () => {
    const root = app();
    const { input: run } = input(root, { module: 'billing' });

    expect(await command().handle(run)).toBe(0);
    expect(readdirSync(join(root, 'modules/billing/migrations'))).toHaveLength(1);
    expect(readFileSync(join(root, 'modules/billing/index.ts'), 'utf8')).toContain('`marmeon publish @marmeon/cache`');
    expect(existsSync(join(root, 'modules/system'))).toBe(false);
  });

  it('refuses a module name that is no plain kebab-case name, and writes nothing', async () => {
    const root = app();
    const { input: run, lines } = input(root, { module: '../x' });

    expect(await command().handle(run)).toBe(1);
    expect(lines).toEqual(['✗ Pass the module as a kebab-case name: --module=<name>.']);
    expect(existsSync(join(root, 'modules'))).toBe(false);
    expect(existsSync(join(root, '..', 'x'))).toBe(false);
  });

  it('refuses a name that another package of the app ships too, and writes nothing', async () => {
    const root = app();
    const other = join(root, 'node_modules/@acme/other');

    mkdirSync(join(other, 'stubs/migrations'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { '@acme/other': '1.0.0' } }));
    writeFileSync(join(other, 'package.json'), JSON.stringify({ name: '@acme/other', exports: './index.js' }));
    writeFileSync(join(other, 'stubs/migrations/2026_01_01_000000_create_cache_table.ts'), 'export default {};\n');
    class OtherServiceProvider {
      static migrations = { from: pathToFileURL(join(realpathSync(other), 'stubs/migrations')), module: 'other' };
    }
    (globalThis as { __otherProvider?: unknown }).__otherProvider = OtherServiceProvider;
    writeFileSync(join(other, 'index.js'), 'export const provider = globalThis.__otherProvider;\n');
    // The container hands the command the application, whose providers tell what the other packages ship.
    const withOther = await createApplication(
      { root, modules: [], providers: [OtherServiceProvider], discover: false },
      { phase: 'build' },
    );
    const { input: run, lines } = input(root);

    expect(await withOther.container.make(MakeCacheTableCommand).handle(run)).toBe(1);
    expect(lines).toEqual([
      '✗ @marmeon/cache and @acme/other both ship create_cache_table — one name is one migration in an app, so they cannot both be published',
    ]);
    expect(existsSync(join(root, 'modules'))).toBe(false);
  });

  it('adds no copy when another module holds the migration already', async () => {
    const root = app();

    mkdirSync(join(root, 'modules/platform/migrations'), { recursive: true });
    writeFileSync(join(root, 'modules/platform/migrations/2026_01_01_000000_create_cache_table.ts'), '');
    const { input: run } = input(root);

    expect(await command().handle(run)).toBe(0);
    expect(existsSync(join(root, 'modules/system'))).toBe(false);
    expect(readdirSync(join(root, 'modules/platform/migrations'))).toHaveLength(1);
  });

  it('writes into another existing module with --module', async () => {
    const root = app();

    mkdirSync(join(root, 'modules/platform'), { recursive: true });
    writeFileSync(
      join(root, 'modules/platform/index.ts'),
      "export default defineModule({ name: 'platform', migrations: new URL('./migrations/', import.meta.url) });",
    );
    const { input: run, lines } = input(root, { module: 'platform' });

    expect(await command().handle(run)).toBe(0);
    expect(readdirSync(join(root, 'modules/platform/migrations'))).toHaveLength(1);
    expect(lines.some((line) => line.includes('Registered'))).toBe(false); // it was registered already
  });
});
