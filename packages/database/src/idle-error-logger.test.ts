import type { Logger } from '@marmeon/core';
import { join } from 'node:path';
import type { ModuleDefinition } from '@marmeon/core';
import { sql } from 'kysely';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { appOf, freshDatabase, MYSQL_URL, PGSQL_URL, silent } from './__fixtures__/databases.ts';
import { Connections } from './connections.ts';
import { Migrator } from './index.ts';
import { tempDir, workspaceTempDir } from '../../../scripts/test/temp-dir.js';

// The cases run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and MARMEON_TEST_MYSQL_URL; the others skip them.
const drops: (() => Promise<void>)[] = [];
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const drop of drops.splice(0)) await drop();
});

/** A logger whose `level` fails the way a bad sink does: it throws, or returns a promise that rejects. */
function brokenLogger(level: 'debug' | 'info' | 'warn', mode: 'throws' | 'rejects', seen: string[]): Logger {
  const broken = ((message: string) => {
    seen.push(message);
    if (mode === 'rejects') return Promise.reject(new Error('logger down'));
    throw new Error('logger down');
  }) as Logger['warn'];
  const logger: Logger = { debug() {}, info() {}, warn() {}, error() {}, [level]: broken, child: () => logger };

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

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.each([
  { driver: 'pgsql' as const, enabled: PGSQL_URL !== undefined },
  { driver: 'mysql' as const, enabled: MYSQL_URL !== undefined },
])('an idle $driver connection that the server ends, with an app logger that fails', ({ driver, enabled }) => {
  it.runIf(enabled).each(['throws', 'rejects'] as const)(
    `keeps the process and the pool alive when the logger %s`,
    { timeout: 30_000 },
    async (mode) => {
      const uncaught = collectUncaught();
      const seen: string[] = [];
      const fresh = await freshDatabase(driver);

      drops.push(fresh.drop);
      const connections = new Connections({
        connections: { default: fresh.options },
        root: '/',
        logger: brokenLogger('warn', mode, seen),
      });
      const admin = new Connections({ connections: { default: fresh.options }, root: '/', logger: silent });

      closers.push(
        () => connections.destroy(),
        () => admin.destroy(),
      );
      const idQuery =
        driver === 'pgsql'
          ? sql<{ id: number }>`select pg_backend_pid() as id`
          : sql<{ id: number }>`select connection_id() as id`;

      // A connection that is still being reset after its query is not idle yet: end it again until the pool has noticed one.
      for (let attempt = 0; attempt < 20 && seen.length === 0; attempt++) {
        const { rows } = await idQuery.execute(connections.get());

        await pause(100);
        const id = Number(rows[0]!.id);

        if (driver === 'pgsql') await sql`select pg_terminate_backend(${sql.lit(id)})`.execute(admin.get());
        else await sql`kill ${sql.lit(id)}`.execute(admin.get());
        await pause(100);
      }

      // A rejection nobody handled is reported after the microtasks have run.
      await new Promise((resolve) => setImmediate(resolve));
      expect(seen.length).toBeGreaterThan(0);
      expect(new Set(seen)).toEqual(new Set(['An idle database connection failed; the pool replaces it']));
      expect(uncaught).toEqual([]);
      expect((await sql<{ one: number }>`select 1 as one`.execute(connections.get())).rows).toEqual([{ one: 1 }]);
      expect(uncaught).toEqual([]);
    },
  );
});

/** Lets a rejection nobody handled be reported: it comes after the microtasks have run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe.each(['throws', 'rejects'] as const)('an app logger that %s while the connection logs', (mode) => {
  const sqlite = () => ({ driver: 'sqlite' as const, database: join(tempDir('marmeon-logger-guard-'), 'app.sqlite') });

  it('runs a query whose debug line fails, once, and reports it as the success it was', async () => {
    const uncaught = collectUncaught();
    const seen: string[] = [];
    const connections = new Connections({
      connections: { default: { ...sqlite(), managed: false } },
      root: '/',
      logger: brokenLogger('debug', mode, seen),
    });

    closers.push(() => connections.destroy());
    const db = connections.get<any>();

    await sql`create table notes (id integer primary key, body text not null)`.execute(db);
    await expect(db.insertInto('notes').values({ body: 'kept' }).execute()).resolves.toBeDefined();
    expect((await sql<{ body: string }>`select body from notes`.execute(db)).rows).toEqual([{ body: 'kept' }]);
    await settle();
    expect(seen).toContain('Query');
    expect(uncaught).toEqual([]);
  });

  it('becomes ready and runs queries when the database knows a migration the code does not and the info line fails', async () => {
    const uncaught = collectUncaught();
    const seen: string[] = [];
    const root = workspaceTempDir('marmeon-logger-guard-');
    const options = sqlite();
    const fixtures = (name: string) => new URL(`./__fixtures__/migrations/${name}/`, import.meta.url);
    const newer: ModuleDefinition[] = [{ name: 'lockers', migrations: fixtures('known-columns') }];
    const older: ModuleDefinition[] = [{ name: 'lockers', migrations: fixtures('known-columns-old') }];
    const release = new Connections({ connections: { default: options }, root, logger: silent, app: appOf(newer, root) });
    const deploying = new Connections({
      connections: { default: options },
      root,
      logger: brokenLogger('info', mode, seen),
      app: appOf(older, root),
    });

    closers.push(
      () => deploying.destroy(),
      () => release.destroy(),
    );
    await new Migrator(appOf(newer, root), release).migrate();
    await expect(sql<{ one: number }>`select 1 as one`.execute(deploying.get())).resolves.toMatchObject({ rows: [{ one: 1 }] });
    await settle();
    expect(seen.some((message) => message.startsWith('The database has migrations this version of the code does not know'))).toBe(
      true,
    );
    expect(uncaught).toEqual([]);
  });
});
