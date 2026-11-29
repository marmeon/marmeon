import { createApplication, HealthChecks, Logger } from '@marmeon/core';
import { Connections, DatabaseServiceProvider, sql, type Migration } from '@marmeon/database';
import { SchemaRequirements } from '@marmeon/database';
import { runMigration } from '@marmeon/database/internal';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import { RedisServiceProvider } from '@marmeon/redis';
import { CliServiceProvider } from 'marmeon';
import { describe, expect, it } from 'vitest';
import { connectionOptions, databaseConnections, databaseKinds, freshTarget, migrate, REDIS_URL, silent, type SharedTarget } from './__fixtures__/targets.ts';
import { QUEUE_MIGRATION, QUEUE_PRIORITY_MIGRATION } from './commands/failed.ts';
import { QueueServiceProvider } from './index.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

const load = async (file: URL) => ((await import(file.href)) as { default: Migration }).default;

describe.each(databaseKinds)('the queue migration on %s', (kind) => {
  it('stops an app migration that creates jobs a second time at the CREATE TABLE', async () => {
    const { target, drop } = await freshTarget(kind);
    const connections = databaseConnections(connectionOptions(target as SharedTarget));
    try {
      // The target was made by the stub; the same migration again is an app migration that creates jobs a second time.
      await expect(runMigration(connections, await load(QUEUE_MIGRATION))).rejects.toThrow(/jobs/);
    } finally {
      await connections.destroy();
      await drop();
    }
  });
});

describe.each(databaseKinds)('the priority migration on %s', (kind) => {
  /** The column `priority` of `jobs` as the catalog has it, and the names of the indexes of `jobs`. */
  async function catalog(connections: ReturnType<typeof databaseConnections>) {
    const db = connections.get();
    if (kind === 'sqlite') {
      const columns = (await sql<{ name: string; notnull: number; dflt_value: string | null }>`select name, "notnull", dflt_value from pragma_table_info('jobs') where name = 'priority'`.execute(db)).rows;
      const indexes = (await sql<{ name: string }>`select name from pragma_index_list('jobs')`.execute(db)).rows.map((row) => row.name);
      return { column: columns[0] && { nullable: columns[0].notnull === 0, default: columns[0].dflt_value }, indexes: indexes.sort() };
    }
    const columns = (await sql<{ is_nullable: string; column_default: string | null }>`select is_nullable, column_default from information_schema.columns where table_name = 'jobs' and column_name = 'priority'`.execute(db)).rows;
    const indexes = (await sql<{ indexname: string }>`select indexname from pg_indexes where tablename = 'jobs'`.execute(db)).rows.map((row) => row.indexname);
    return { column: columns[0] && { nullable: columns[0].is_nullable === 'YES', default: columns[0].column_default }, indexes: indexes.sort() };
  }

  /** The tables of the first migration alone, made through these connections so they know them as the migrator's projection. */
  async function legacy() {
    const { target, drop } = await freshTarget(kind, { priorities: false });
    const connections = databaseConnections(connectionOptions(target as SharedTarget));
    await sql`drop table failed_jobs`.execute(connections.get());
    await sql`drop table jobs`.execute(connections.get());
    await runMigration(connections, await load(QUEUE_MIGRATION));
    return { connections, drop };
  }

  it('adds the column as NOT NULL DEFAULT 0 to a jobs table that has rows, with both indexes, and takes them away again', async () => {
    const { connections, drop } = await legacy();
    try {
      const before = await catalog(connections);
      expect(before.column).toBeUndefined();
      await sql`insert into jobs (queue, payload, attempts, reserved_at, available_at, created_at) values ('default', 'old', 0, null, 1, 1)`.execute(connections.get());
      await runMigration(connections, await load(QUEUE_PRIORITY_MIGRATION));
      const after = await catalog(connections);
      expect(after.column).toEqual({ nullable: false, default: '0' });
      expect(after.indexes).toEqual(expect.arrayContaining(['jobs_queue_priority_id_index', 'jobs_queue_reserved_at_priority_available_at_id_index']));
      expect(after.indexes.length).toBe(before.indexes.length + 2);
      const { rows } = await sql<{ priority: number | string }>`select priority from jobs`.execute(connections.get());
      expect(rows.map((row) => Number(row.priority))).toEqual([0]);
      await runMigration(connections, await load(QUEUE_PRIORITY_MIGRATION), { direction: 'down' });
      expect(await catalog(connections)).toEqual(before);
    } finally {
      await connections.destroy();
      await drop();
    }
  });

  it('stops where the jobs table has a column priority of its own, and changes nothing', async () => {
    const { connections, drop } = await legacy();
    try {
      await sql`alter table jobs add column priority varchar(20)`.execute(connections.get());
      const before = await catalog(connections);
      await expect(runMigration(connections, await load(QUEUE_PRIORITY_MIGRATION))).rejects.toThrow(/priority/);
      expect(await catalog(connections)).toEqual(before);
    } finally {
      await connections.destroy();
      await drop();
    }
  });
});

describe('the tables readiness waits for', () => {
  async function required(providers: Parameters<typeof createApplication>[0]['providers'], env: Record<string, string>) {
    await using application = await createApplication(
      { root: tempDir('marmeon-queue-tables-'), discover: false, providers },
      { env: { DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', APP_KEY: 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=', NODE_ENV: 'test', ...env }, override: (container) => container.instance(Logger, silent) },
    );
    return { tables: application.container.make(SchemaRequirements).all().map((requirement) => requirement.table), report: await application.container.make(HealthChecks).run(application.container) };
  }

  it('are none for QUEUE_DRIVER=sync, so /up/ready stays green without them', async () => {
    const { tables, report } = await required([CliServiceProvider, DatabaseServiceProvider, EncryptionServiceProvider, QueueServiceProvider], { QUEUE_DRIVER: 'sync' });
    expect(tables).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it('are both for the database queue', async () => {
    const { tables } = await required([CliServiceProvider, DatabaseServiceProvider, EncryptionServiceProvider, QueueServiceProvider], {});
    expect(tables).toEqual(['jobs', 'failed_jobs']);
  });

  it.each([false, true])('keep the queue ready on a jobs table with priorities: %s — the column is not one readiness asks for', async (priorities) => {
    await using application = await createApplication(
      { root: tempDir('marmeon-queue-tables-'), discover: false, providers: [CliServiceProvider, DatabaseServiceProvider, EncryptionServiceProvider, QueueServiceProvider] },
      {
        env: { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', APP_KEY: 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=', NODE_ENV: 'test', QUEUE_DRIVER: 'database' },
        override: (container) => container.instance(Logger, silent),
      },
    );
    await migrate(application.container.make(Connections), { priorities });
    const report = await application.container.make(HealthChecks).run(application.container);
    expect(report.ok, JSON.stringify(report.checks)).toBe(true);
  });

  it.skipIf(!REDIS_URL)('are the failed-job table alone for a Redis queue that keeps its failures in the database', async () => {
    const { tables } = await required([CliServiceProvider, DatabaseServiceProvider, RedisServiceProvider, EncryptionServiceProvider, QueueServiceProvider], { QUEUE_DRIVER: 'redis', REDIS_URL: REDIS_URL!, REDIS_PREFIX: 'tables-test:', QUEUE_FAILED_DRIVER: 'database' });
    expect(tables).toEqual(['failed_jobs']);
  });
});
