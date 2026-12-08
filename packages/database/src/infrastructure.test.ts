import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { sql, type DatabaseConnection, type Kysely } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { freshConnections, freshDatabase, PGSQL_URL, silent, MYSQL_URL, otherDrivers } from './__fixtures__/databases.ts';
import { migratorConnection } from './migrator-connection.ts';
import { InfrastructureDriver } from './infrastructure.ts';
import type { MarmeonDriver } from './driver.ts';
import { Connections, InfrastructureTransactionError, outsideTransaction, TransactionError } from './index.ts';
import type { ConnectionOptions } from './config.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// The infrastructure connection: the cache, rate limits, locks and sessions never join the app's transactions.

class Rollback extends Error {}

const USAGE = { system: 'The counter', remedy: 'Give the counter its own SQLite file (COUNTER_CONNECTION) or use Redis.' };

/** A hang is a failure, not a stuck suite. */
function within<T>(promise: Promise<T>, ms = 3000): Promise<T> {
  return Promise.race([promise, sleep(ms).then(() => Promise.reject(new Error(`hung for ${ms} ms`)))]);
}

async function createHits(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('hits')
    .ifNotExists()
    .addColumn('key', 'text', (c) => c.primaryKey())
    .addColumn('n', 'integer', (c) => c.notNull())
    .execute();
}

/** One rate-limit hit: a single atomic statement, like the cache's `increment`. */
async function hit(db: Kysely<any>, key = 'login'): Promise<void> {
  await sql`insert into hits (key, n) values (${key}, 1) on conflict (key) do update set n = hits.n + 1`.execute(db);
}

async function count(db: Kysely<any>, key = 'login'): Promise<number> {
  const { rows } = await sql<{ n: number }>`select n from hits where key = ${key}`.execute(db);

  return Number(rows[0]?.n ?? 0);
}

describe.each(otherDrivers)('connections.infrastructure() on %s — outside of transactions', (driver) => {
  let connections: Connections;
  let drop: () => Promise<void>;

  beforeAll(async () => {
    const fresh = await freshDatabase(driver, { managed: false });

    drop = fresh.drop;
    connections = new Connections({ connections: { default: fresh.options }, root: '/', logger: silent });
    await createHits(connections.get());
  });
  afterAll(async () => {
    await connections.destroy();
    await drop();
  });

  it('works on the same database as the connection, and its writes are there for everyone', async () => {
    const infrastructure = connections.infrastructure('default', USAGE);

    await hit(infrastructure);
    await hit(infrastructure);
    expect(await count(connections.get())).toBe(2);
    expect(connections.infrastructure('default', USAGE)).toBe(infrastructure); // one handle per connection and user
  });

  it('runs single statements only — no transactions of its own', async () => {
    await expect(
      connections
        .infrastructure('default', USAGE)
        .transaction()
        .execute(async () => {}),
    ).rejects.toThrow('The counter runs single statements on its own connection — it has no transactions.');
  });

  it('refuses an unknown connection', () => {
    expect(() => connections.infrastructure('cache', USAGE)).toThrow(
      'Database connection "cache" is not configured. Known: default.',
    );
  });
});

describe('connections.infrastructure() on SQLite', () => {
  let directory: string;
  let open: Connections | undefined;
  const connect = (named: Record<string, ConnectionOptions>) =>
    (open = new Connections({
      connections: {
        default: { driver: 'sqlite', database: join(directory, 'app.sqlite'), managed: false },
        ...Object.fromEntries(Object.entries(named).map(([key, options]) => [key, { ...options, managed: false }])),
      },
      root: directory,
      logger: silent,
    }));

  beforeAll(() => {
    directory = tempDir('marmeon-infrastructure-');
  });
  afterEach(async () => {
    await open?.destroy();
    open = undefined;
    for (const file of ['app.sqlite', 'system.sqlite'])
      for (const suffix of ['', '-wal', '-shm']) rmSync(join(directory, `${file}${suffix}`), { force: true });
  });

  it('without a file of its own: refuses loudly inside a transaction of that file — never joins, never hangs', async () => {
    const connections = connect({});

    await createHits(connections.get());
    const infrastructure = connections.infrastructure('default', USAGE);

    await expect(
      within(
        connections.transaction(async () => {
          await expect(hit(infrastructure)).rejects.toThrow(InfrastructureTransactionError);
          await expect(hit(infrastructure)).rejects.toThrow(
            'The counter cannot work inside the open transaction on the database connection "default": it is a SQLite file, and that transaction holds its only connection — ' +
              'its writes would either join the transaction (and be rolled back with it) or wait for it forever. ' +
              'Give the counter its own SQLite file (COUNTER_CONNECTION) or use Redis. Outside of transactions the shared connection works.',
          );
          // Stepping out does not help: the transaction still holds the file's one connection.
          await expect(outsideTransaction(() => hit(infrastructure))).rejects.toThrow(InfrastructureTransactionError);
          throw new Rollback();
        }),
      ),
    ).rejects.toBeInstanceOf(Rollback);
    // Outside again: the shared file works.
    await hit(infrastructure);
    expect(await count(connections.get())).toBe(1);
  });

  it('waits for another call chain’s transaction on the shared file — like every query there', async () => {
    const connections = connect({});

    await createHits(connections.get());
    const infrastructure = connections.infrastructure('default', USAGE);
    const order: string[] = [];
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    const transaction = connections.transaction(async () => {
      await connections.get<any>().selectFrom('hits').selectAll().execute();
      entered();
      await sleep(50);
      order.push('transaction done');
    });

    await inside;
    // Another request, outside of any transaction: it waits for the file's connection, then runs.
    await within(hit(infrastructure).then(() => order.push('hit')));
    await transaction;
    expect(order).toEqual(['transaction done', 'hit']);
  });

  it('with a file of its own: works inside a transaction of the app, and its writes survive that rollback', async () => {
    const connections = connect({ system: { driver: 'sqlite', database: 'system.sqlite' } });

    await createHits(connections.get('system'));
    const infrastructure = connections.infrastructure('system', USAGE);

    await expect(
      within(
        connections.transaction(async () => {
          await hit(infrastructure);
          await hit(infrastructure);
          throw new Rollback();
        }),
      ),
    ).rejects.toBeInstanceOf(Rollback);
    expect(await count(connections.get('system'))).toBe(2);
  });

  it('another connection name for the SAME file is no way out: the transaction holds the file', async () => {
    const connections = connect({ alias: { driver: 'sqlite', database: 'app.sqlite' } });

    await createHits(connections.get());
    const infrastructure = connections.infrastructure('alias', USAGE);

    await within(
      connections.transaction(async () => {
        await hit(connections.get(), 'in the transaction'); // it holds the file's write lock now
        await expect(hit(infrastructure)).rejects.toThrow(
          'The counter cannot work inside the open transaction on the database connection "default"',
        );
      }),
    );
  });

  it('in a test’s isolated connection: works on the isolated connection outside of transactions, refuses inside one', async () => {
    const connections = connect({});

    await createHits(connections.get());
    const isolation = await connections.isolate();

    try {
      const infrastructure = connections.infrastructure('default', USAGE);

      await hit(infrastructure);
      expect(await count(connections.get())).toBe(1); // the test sees it — and its rollback undoes it
      await within(
        connections.transaction(async () => {
          await expect(hit(infrastructure)).rejects.toThrow(InfrastructureTransactionError);
        }),
      );
    } finally {
      await isolation.rollback();
    }

    expect(await count(connections.get())).toBe(0);
  });
});

/** `promise`, or a failure after `ms`; the timer is cleared either way. */
async function withinTimer<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;

  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(message)), ms))),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Shuts `connections` down while a statement runs on its infrastructure connection: `start` begins it with a marker in its text,
 * `running` asks an observer whether a backend executes that marker. The statement still finishes, and the shutdown ends — its pool
 * waits for every connection to come back.
 */
async function destroyDuringStatement(
  connections: Connections,
  start: (marker: string) => Promise<unknown>,
  running: (marker: string) => Promise<boolean>,
) {
  const marker = `infra_release_${randomUUID().replaceAll('-', '')}`;
  const outcome = start(marker).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  let stop = false;
  const seen = async () => {
    while (!stop && !(await running(marker))) await sleep(20);
  };

  try {
    await withinTimer(seen(), 5000, 'the statement never started running');
  } finally {
    stop = true;
  }

  const ended = await withinTimer(
    connections.destroy().then(() => 'ended'),
    3000,
    'the shutdown hung',
  ).catch((error: unknown) => String(error));

  return { ended, outcome: await withinTimer(outcome, 6000, 'the statement never finished') };
}

describe.runIf(PGSQL_URL)('connections.infrastructure() on Postgres', () => {
  let drop: () => Promise<void>;
  let options: Extract<ConnectionOptions, { driver: 'pgsql' }>;
  let open: Connections[] = [];
  const connect = (overrides: Partial<Extract<ConnectionOptions, { driver: 'pgsql' }>> = {}) => {
    const connections = new Connections({ connections: { default: { ...options, ...overrides } }, root: '/', logger: silent });

    open.push(connections);

    return connections;
  };

  beforeAll(async () => {
    const fresh = await freshDatabase('pgsql', { managed: false });

    drop = fresh.drop;
    options = fresh.options as typeof options;
    const setup = connect();

    await createHits(setup.get());
  });
  afterEach(async () => {
    await Promise.all(open.map((connections) => connections.destroy()));
    open = [];
    const cleanup = connect();

    await sql`delete from hits`.execute(cleanup.get());
  });
  afterAll(async () => {
    await Promise.all(open.map((connections) => connections.destroy()));
    await drop();
  });

  it('a rate-limit hit inside a transaction that rolls back is kept', async () => {
    const connections = connect();
    const infrastructure = connections.infrastructure('default', USAGE);

    await expect(
      within(
        connections.transaction(async () => {
          await hit(infrastructure);
          throw new Rollback();
        }),
      ),
    ).rejects.toBeInstanceOf(Rollback);
    expect(await count(connections.get())).toBe(1);
  });

  it('a lock taken inside an open transaction is visible to another process at once', async () => {
    const connections = connect();
    const other = connect(); // another process: its own pools
    const infrastructure = connections.infrastructure('default', USAGE);

    await within(
      connections.transaction(async () => {
        await hit(infrastructure, 'lock:stats:7');
        expect(await count(other.get(), 'lock:stats:7')).toBe(1); // the transaction is still open
      }),
    );
  });

  it('has a pool of its own: transactions holding every connection of the app’s pool do not starve it', async () => {
    const connections = connect({ poolMax: 2, infrastructurePoolMax: 1 });
    const infrastructure = connections.infrastructure('default', USAGE);

    // Two transactions take both connections of the app's pool and each waits for a rate-limit hit.
    await within(Promise.all([0, 1].map(() => connections.transaction(() => hit(infrastructure)))));
    expect(await count(connections.get())).toBe(2);
  });

  it('in a test’s isolated connection: one physical connection as on SQLite — shared outside, refused inside a transaction', async () => {
    const connections = connect();
    const isolation = await connections.isolate();

    try {
      const infrastructure = connections.infrastructure('default', USAGE);

      await hit(infrastructure);
      expect(await count(connections.get())).toBe(1);
      await within(
        connections.transaction(async () => {
          await expect(hit(infrastructure)).rejects.toThrow(
            'The counter cannot work inside the open transaction on the database connection "default": in a test, the connection is isolated',
          );
        }),
      );
    } finally {
      await isolation.rollback();
    }

    expect(await count(connections.get())).toBe(0);
  });

  it('a shutdown during a running statement ends: the connection goes back to the pool it came from', async () => {
    const connections = connect();
    const observer = connect();
    const infrastructure = connections.infrastructure('default', USAGE);

    await sql`select 1`.execute(infrastructure);
    const { ended, outcome } = await destroyDuringStatement(
      connections,
      (marker) => sql`/* ${sql.raw(marker)} */ select pg_sleep(2)`.execute(infrastructure),
      async (marker) =>
        Number(
          (
            await sql<{
              n: string;
            }>`select count(*) as n from pg_stat_activity where state = 'active' and pid <> pg_backend_pid() and query like ${`%${marker}%`}`.execute(
              observer.get(),
            )
          ).rows[0]!.n,
        ) > 0,
    );

    expect(ended).toBe('ended');
    expect(outcome).toEqual({ value: expect.objectContaining({ rows: [expect.anything()] }) });
  }, 20_000);

  it('closes its pool with the connections', async () => {
    // Its own backend, by pid — not a count of the shared test database, which other test files use at the same time.
    const observer = connect();
    const alive = async (pid: number) =>
      Number(
        (await sql<{ n: string }>`select count(*) as n from pg_stat_activity where pid = ${pid}`.execute(observer.get())).rows[0]!
          .n,
      ) === 1;
    const connections = connect();
    const infrastructure = connections.infrastructure('default', USAGE);

    await hit(infrastructure);
    const pid = Number((await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(infrastructure)).rows[0]!.pid);

    expect(await alive(pid)).toBe(true);
    await connections.destroy();
    // The server drops a closed backend a moment later.
    for (let i = 0; i < 20 && (await alive(pid)); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await alive(pid)).toBe(false);
    expect(() => connections.infrastructure('default', USAGE)).toThrow('The database connections are closed');
  });
});

// MySQL has its own pool for the infrastructure, as Postgres does. A MySQL connection is managed (its catalog is not read yet), so the table
// is made through the migrator's way to the connection. MARMEON_TEST_MYSQL_URL selects this file for `pnpm test:mysql`.
describe.runIf(MYSQL_URL !== undefined)('connections.infrastructure() on MySQL', () => {
  let connections: Connections;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections('mysql'));
    await migratorConnection(connections)
      .schema.createTable('hits')
      .addColumn('key', 'varchar(64)', (c) => c.primaryKey())
      .addColumn('n', 'integer', (c) => c.notNull())
      .execute();
  });
  afterAll(() => close());

  const mysqlHit = async (db: Kysely<any>, key = 'login') =>
    void (await sql`insert into hits (\`key\`, n) values (${key}, 1) on duplicate key update n = n + 1`.execute(db));

  const mysqlCount = async (db: Kysely<any>) =>
    Number((await sql<{ n: number }>`select n from hits where \`key\` = ${'login'}`.execute(db)).rows[0]?.n ?? 0);

  it('a rate-limit hit inside a transaction that rolls back is kept, on a pool of its own', async () => {
    const infrastructure = connections.infrastructure('default', USAGE);

    await expect(
      within(
        connections.transaction(async () => {
          await mysqlHit(infrastructure);
          throw new Rollback();
        }),
      ),
    ).rejects.toBeInstanceOf(Rollback);
    expect(await mysqlCount(migratorConnection(connections))).toBe(1);
  });

  it('runs single statements only — no transactions of its own', async () => {
    await expect(
      connections
        .infrastructure('default', USAGE)
        .transaction()
        .execute(async () => {}),
    ).rejects.toThrow('The counter runs single statements on its own connection — it has no transactions.');
  });

  it('a shutdown during a running statement ends: the connection goes back to the pool it came from', async () => {
    const own = await freshConnections('mysql');
    const infrastructure = own.connections.infrastructure('default', USAGE);

    try {
      await sql`select 1`.execute(infrastructure);
      const { ended, outcome } = await destroyDuringStatement(
        own.connections,
        (marker) => sql`/* ${sql.raw(marker)} */ select sleep(2)`.execute(infrastructure),
        async (marker) =>
          Number(
            (
              await sql<{
                n: number;
              }>`select count(*) as n from information_schema.processlist where id <> connection_id() and info like ${`%${marker}%`}`.execute(
                own.connections.get(),
              )
            ).rows[0]!.n,
          ) > 0,
      );

      expect(ended).toBe('ended');
      expect(outcome).toEqual({ value: expect.objectContaining({ rows: [expect.anything()] }) });
    } finally {
      await own.close();
    }
  }, 20_000);
});

describe('InfrastructureDriver without a database', () => {
  it('returns a connection to the pool that issued it, after the connections are closed', async () => {
    const issued = { id: 'from the pool' } as unknown as DatabaseConnection;
    const returned: DatabaseConnection[] = [];
    const pool = {
      init: async () => {},
      acquireConnection: async () => issued,
      releaseConnection: async (connection: DatabaseConnection) => void returned.push(connection),
    };
    const detached: DatabaseConnection[] = [];
    const main = {
      sharesOneConnection: false,
      init: async () => {},
      releaseDetached: async (connection: DatabaseConnection) => void detached.push(connection),
    };
    let closed = false;
    const driver = new InfrastructureDriver({
      main: main as unknown as MarmeonDriver,
      peers: () => [],
      pool: () => {
        if (closed) throw new Error('The database connections are closed');

        return pool as unknown as MarmeonDriver;
      },
    });
    const connection = await driver.acquireConnection();

    closed = true;
    await driver.releaseConnection(connection);
    expect(returned).toEqual([issued]);
    expect(detached).toEqual([]);
  });
});

describe('TransactionError', () => {
  it('is the base of InfrastructureTransactionError', () => {
    expect(new InfrastructureTransactionError('default', USAGE, false)).toBeInstanceOf(TransactionError);
  });
});
