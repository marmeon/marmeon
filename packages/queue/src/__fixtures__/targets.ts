import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { CACHE_MIGRATION, DatabaseStore } from '@marmeon/cache/internal';
import type { Clock, Logger, ServiceProviderClass } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, Migrator, sql, type Connection, type ConnectionOptions, type Migration } from '@marmeon/database';
import { requireDriver, runMigration, tableHasColumn } from '@marmeon/database/internal';
import { RedisConnections } from '@marmeon/redis';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { QUEUE_BATCHES_MIGRATION, QUEUE_MIGRATION, QUEUE_PRIORITY_MIGRATION } from '../commands/failed.ts';
import type { MemberState } from '../composition.ts';
import { QueueConfig } from '../config.ts';
import type { FailedJobStore, QueueDriver } from '../driver.ts';
import { DatabaseFailedJobStore, DatabaseQueueDriver, tablesFound, type DatabaseQueueConnection } from '../drivers/database.ts';
import { MemoryFailedJobStore, memoryBatches, memoryMembers, memoryResults, MemoryQueueDriver } from '../drivers/memory.ts';
import { RedisQueueDriver } from '../drivers/redis.ts';

/**
 * Postgres runs when `MARMEON_TEST_PGSQL_URL` is set (`pnpm test:pgsql`), Redis when `MARMEON_TEST_REDIS_URL` is (`pnpm test:redis`), MySQL when the variable of
 * `pnpm test:mysql` is. The MySQL variable is spelled in parts: a file that only imports this module is not a MySQL test — the suites that use `queueKinds` name it themselves.
 */
export const PGSQL_URL = process.env.MARMEON_TEST_PGSQL_URL;
export const REDIS_URL = process.env.MARMEON_TEST_REDIS_URL;
export const MYSQL_URL = process.env[`MARMEON_TEST_${'MYSQL_URL'}`];

export const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };

/**
 * Where a queue keeps its jobs — enough for another process to open the same one. A Redis queue keeps the rest (the
 * fixture's `handled` table, failed jobs) in a SQLite file.
 */
export type QueueTarget = { kind: 'memory' } | { kind: 'sqlite'; file: string } | { kind: 'pgsql'; url: string } | { kind: 'redis'; url: string; prefix: string; file: string };
export type QueueKind = QueueTarget['kind'];
/** A target worker processes can share. */
export type SharedTarget = Exclude<QueueTarget, { kind: 'memory' }>;
/** MySQL, which only the suites that name it run on (a `jobs` table with the priority column and the tables of batches and results when the suite asks for them), and no worker process: an app cannot select it yet. */
export type MysqlTarget = { kind: 'mysql'; url: string };
/** A target of a database several connections can share, MySQL included. */
export type DatabaseTarget = Exclude<SharedTarget, { kind: 'redis' }> | MysqlTarget;

/** Every driver the suite runs against: memory and SQLite always, Postgres and Redis with their URLs. MySQL is left out: only the suites that name it use {@link queueKindsAndMysql}. */
export const queueKinds: readonly QueueKind[] = ['memory', 'sqlite', ...(PGSQL_URL ? (['pgsql'] as const) : []), ...(REDIS_URL ? (['redis'] as const) : [])];
/** {@link queueKinds} and MySQL (with its URL), for the suites of what the database queue does on MySQL: claims, pushes, settling, failed jobs, batches, flows and results. A fresh MySQL target has no priority column and no tables of batches unless the suite asks for them (`composingQueue` asks). */
export const queueKindsAndMysql: readonly (QueueKind | 'mysql')[] = [...queueKinds, ...(MYSQL_URL ? (['mysql'] as const) : [])];
/** The database drivers (what the transactions of the database queue need). */
export const databaseKinds: readonly Exclude<QueueKind, 'memory' | 'redis'>[] = ['sqlite', ...(PGSQL_URL ? (['pgsql'] as const) : [])];
/** {@link databaseKinds} and MySQL (with its URL). */
export const databaseKindsAndMysql: readonly (Exclude<QueueKind, 'memory' | 'redis'> | 'mysql')[] = [...databaseKinds, ...(MYSQL_URL ? (['mysql'] as const) : [])];
/** The drivers real `queue:work` processes run against (one suite for all). */
export const processKinds: readonly SharedTarget['kind'][] = [...databaseKinds, ...(REDIS_URL ? (['redis'] as const) : [])];

export function databaseConnections(options: ConnectionOptions): Connections {
  return new Connections({ connections: { default: { ...options, managed: false } }, root: '/', logger: silent });
}

/** The database of a target — for a Redis queue, the SQLite file beside it. */
export function connectionOptions(target: SharedTarget | MysqlTarget, poolMax = 5): ConnectionOptions {
  if (target.kind === 'mysql') return { driver: 'mysql', url: target.url, poolMax };
  return target.kind === 'pgsql' ? { driver: 'pgsql', url: target.url, poolMax } : { driver: 'sqlite', database: target.file };
}

export function redisConnections(url: string, prefix: string): RedisConnections {
  return new RedisConnections({ connections: { default: { url, prefix } }, logger: silent });
}

/**
 * Runs the queue migrations (the files `make:queue-table` copies: the tables, the priority of the jobs, the tables of job batches and results), the cache's (locks) and
 * the fixture table `handled`. `priorities: false` is a `jobs` table without the priority column; `batches: false` a database without
 * `job_batches`, `job_batch_members` and `job_results`.
 */
export async function migrate(connections: Connections, { priorities = true, batches = true }: { priorities?: boolean; batches?: boolean } = {}): Promise<void> {
  for (const file of [QUEUE_MIGRATION, ...(priorities ? [QUEUE_PRIORITY_MIGRATION] : []), ...(batches ? [QUEUE_BATCHES_MIGRATION] : []), CACHE_MIGRATION]) await runMigration(connections, ((await import(file.href)) as { default: Migration }).default);
  await runMigration(connections, {
    up: (schema) =>
      schema.create('handled', (table) => {
        table.string('uuid', 64);
        table.integer('n');
        table.integer('attempt');
        table.integer('pid');
        table.string('event');
        table.bigInteger('at').nullable();
      }),
  });
}

/**
 * The stub migrations as an app runs them on MySQL: through the `Migrator` (MySQL commits at a schema change, so they cannot run inside the transaction
 * `runMigration` opens). `files` are the migrations of the queue and the cache that run, linked into a directory of their own: `jobs` and `failed_jobs` without
 * the tables of batches and the priority column are added when a suite asks for them.
 */
export function mysqlMigrator(connections: Connections, files: readonly URL[]): Migrator {
  const directory = workspaceTempDir('marmeon-queue-mysql-migrations-');
  mkdirSync(directory, { recursive: true });
  for (const file of files) symlinkSync(fileURLToPath(file), join(directory, file.pathname.slice(file.pathname.lastIndexOf('/') + 1)));
  const config = { driver: 'database', connection: 'default', failed: { driver: 'database', connection: 'default' }, connections: { database: { connection: 'default' } } };
  const app = { modules: [{ name: 'stubs', migrations: new URL(`file://${directory}/`) }], root: workspaceTempDir('marmeon-queue-mysql-app-'), container: { has: () => false, make: () => config } };
  return new Migrator(app as never, connections);
}

/** A managed MySQL connection (it keeps the record of migrations the `Migrator` needs). */
export function mysqlManaged(url: string): Connections {
  return new Connections({ connections: { default: { driver: 'mysql', url, poolMax: 2 } }, root: '/', logger: silent });
}

/** A fresh MySQL database (default collation `collation`: a test of what the Migrator gives its tables starts from another); `close()` drops it. */
export async function freshMysql(files: readonly URL[], { record = false, collation = 'utf8mb4_0900_bin' }: { record?: boolean; collation?: string } = {}): Promise<{ url: string; close: () => Promise<void> }> {
  // `marmeon_test_<tag>_`: the prefix the test run's cleanup drops after an interrupted run.
  const name = `marmeon_test_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_queue_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = databaseConnections({ driver: 'mysql', url: MYSQL_URL!, poolMax: 1 });
  try {
    await sql`create database ${sql.id(name)} default character set utf8mb4 collate ${sql.raw(collation)}`.execute(admin.get());
  } catch (error) {
    await admin.destroy();
    throw error;
  }
  const url = new URL(MYSQL_URL!);
  url.pathname = `/${name}`;
  const close = async () => {
    await sql`drop database ${sql.id(name)}`.execute(admin.get());
    await admin.destroy();
  };
  const connections = mysqlManaged(url.href);
  try {
    await mysqlMigrator(connections, files).migrate();
    await sql`create table handled (uuid varchar(64) not null, n int not null, attempt int not null, pid int not null, event varchar(255) not null, at bigint null)`.execute(connections.get<any>());
    // The queue opens the database unmanaged, as the other targets do: the migrator's own tables go (unless the test migrates again).
    if (!record) for (const { table_name } of (await sql<{ table_name: string }>`select table_name as table_name from information_schema.tables where table_schema = database() and table_name not in ('jobs', 'failed_jobs', 'job_batches', 'job_batch_members', 'job_results', 'cache', 'cache_locks', 'handled')`.execute(connections.get<any>())).rows) {
      await sql`drop table ${sql.id(table_name)}`.execute(connections.get<any>());
    }
    await connections.destroy();
  } catch (error) {
    await connections.destroy().catch(() => {});
    await close();
    throw error;
  }
  return { url: url.href, close };
}

/** A fresh, empty, migrated target (a new SQLite file or Postgres or MySQL database); `priorities: false`: a `jobs` table without the priority column; `batches: false`: without the tables of job batches and results. */
export async function freshTarget(kind: QueueKind, options?: { priorities?: boolean; batches?: boolean }): Promise<{ target: QueueTarget; drop: () => Promise<void> }>;
export async function freshTarget(kind: QueueKind | 'mysql', options?: { priorities?: boolean; batches?: boolean }): Promise<{ target: QueueTarget | MysqlTarget; drop: () => Promise<void> }>;
export async function freshTarget(kind: QueueKind | 'mysql', options: { priorities?: boolean; batches?: boolean } = {}): Promise<{ target: QueueTarget | MysqlTarget; drop: () => Promise<void> }> {
  switch (kind) {
    case 'memory':
      return { target: { kind }, drop: async () => {} };
    case 'sqlite':
    case 'redis': {
      const directory = mkdtempSync(join(tmpdir(), 'marmeon-queue-'));
      const file = join(directory, 'queue.sqlite');
      const connections = databaseConnections({ driver: 'sqlite', database: file });
      await migrate(connections, options);
      await connections.destroy();
      const removeFile = async () => rmSync(directory, { recursive: true, force: true });
      if (kind === 'sqlite') return { target: { kind, file }, drop: removeFile };
      const prefix = `marmeon-queue-test-${crypto.randomUUID().slice(0, 8)}:`;
      return {
        target: { kind, url: REDIS_URL!, prefix, file },
        drop: async () => {
          const redis = redisConnections(REDIS_URL!, prefix);
          const keys = await redis.get().command<string[]>(['KEYS', `${prefix}*`]);
          if (keys.length > 0) await redis.get().command(['DEL', ...keys]);
          await redis.close();
          await removeFile();
        },
      };
    }
    case 'mysql': {
      // `priorities` and `batches` default to `false` here, as the claims suites of MySQL need; the suites of batches ask for both (`composingTarget`).
      const files = [QUEUE_MIGRATION, ...(options.priorities === true ? [QUEUE_PRIORITY_MIGRATION] : []), ...(options.batches === true ? [QUEUE_BATCHES_MIGRATION] : []), CACHE_MIGRATION];
      const { url, close } = await freshMysql(files);
      return { target: { kind, url }, drop: close };
    }
    case 'pgsql': {
      const name = `marmeon_queue_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
      const admin = databaseConnections({ driver: 'pgsql', url: PGSQL_URL! });
      await sql`create database ${sql.id(name)}`.execute(admin.get());
      const url = new URL(PGSQL_URL!);
      url.pathname = `/${name}`;
      const connections = databaseConnections({ driver: 'pgsql', url: url.href, poolMax: 2 });
      await migrate(connections, options);
      await connections.destroy();
      return {
        target: { kind, url: url.href },
        drop: async () => {
          await sql`drop database ${sql.id(name)} with (force)`.execute(admin.get());
          await admin.destroy();
        },
      };
    }
  }
}

/**
 * `freshTarget` for the suites of batches, flows and results: MySQL gets the priority column and the tables of batches and results unless the options say otherwise
 * (the other databases have them by default; the suites of the claims on MySQL start without).
 */
export function composingTarget(kind: QueueKind | 'mysql', options: { priorities?: boolean; batches?: boolean } = {}): ReturnType<typeof freshTarget> {
  return freshTarget(kind, kind === 'mysql' ? { priorities: true, batches: true, ...options } : options);
}

/** `queueUnderTest` for the suites of batches, flows and results: see {@link composingTarget}. */
export function composingQueue(kind: QueueKind | 'mysql', options: { retryAfterSeconds?: number; priorities?: boolean; batches?: boolean } = {}): ReturnType<typeof queueUnderTest> {
  return queueUnderTest(kind, kind === 'mysql' ? { priorities: true, batches: true, ...options } : options);
}

/** A queue under test: its driver and failed store on a fresh target, a test clock, and its connections (database kinds). */
export interface QueueUnderTest<Target extends QueueTarget | MysqlTarget = QueueTarget | MysqlTarget> {
  readonly driver: QueueDriver;
  readonly failed: FailedJobStore;
  readonly clock: TestClock;
  readonly target: Target;
  readonly connections: Connections | undefined;
  /** Writes the stored batch `id` again with its format version `v` (`undefined`: the field removed) — what a process of another release leaves behind. */
  markBatchFormat(id: string, v: unknown): Promise<void>;
  /** Writes one part of the continuation `name` (`then`, `catch`, `finally`, `parent`) of the stored batch `id` as another release or a stray write would leave it (`undefined`: the part removed). */
  markContinuation(id: string, name: string, part: 'queue' | 'payload' | 'priority', value: string | number | undefined): Promise<void>;
  /** The stored batch `id` as the driver keeps it, opaque to the caller: compared before and after, to show that nothing was written. */
  rawBatch(id: string): Promise<string | undefined>;
  /** Writes the state of `member` of the batch `id` as a release this one does not know it would: `state` is a name the driver has no meaning for. */
  markMemberState(id: string, member: string, state: string): Promise<void>;
  /** Writes the stored result of `member` of the flow `batch` again with `value` as its text — what a stray write or another release leaves behind. For redis the stored outer record is replaced, so `value` is the raw entry. */
  markResult(batch: string, member: string, value: string): Promise<void>;
  /** Deletes the stored batch `id` with its members, as a prune that removed only this one would (the default prune never removes a flow whose parent has not ended). */
  removeBatch(id: string): Promise<void>;
  close(): Promise<void>;
}

export async function queueUnderTest(kind: QueueKind, options?: { retryAfterSeconds?: number; priorities?: boolean; batches?: boolean }): Promise<QueueUnderTest<QueueTarget>>;
export async function queueUnderTest(kind: QueueKind | 'mysql', options?: { retryAfterSeconds?: number; priorities?: boolean; batches?: boolean }): Promise<QueueUnderTest<QueueTarget | MysqlTarget>>;
export async function queueUnderTest(kind: QueueKind | 'mysql', options: { retryAfterSeconds?: number; priorities?: boolean; batches?: boolean } = {}): Promise<QueueUnderTest<QueueTarget | MysqlTarget>> {
  const { target, drop } = await freshTarget(kind, options);
  const clock = new TestClock();
  const retryAfterSeconds = options.retryAfterSeconds ?? 90;
  if (target.kind === 'memory') {
    const driver = new MemoryQueueDriver({ clock, retryAfterSeconds });
    const batches = memoryBatches(driver);
    return {
      driver,
      failed: new MemoryFailedJobStore(),
      clock,
      target,
      connections: undefined,
      async markBatchFormat(id, v) {
        const stored = JSON.parse(batches.get(id)!) as Record<string, unknown>;
        if (v === undefined) delete stored.v;
        else stored.v = v;
        batches.set(id, JSON.stringify(stored));
      },
      async markContinuation(id, name, part, value) {
        const stored = JSON.parse(batches.get(id)!) as Record<string, Record<string, unknown> | undefined>;
        const continuation = stored[name] ?? {};
        if (value === undefined) delete continuation[part];
        else continuation[part] = value;
        stored[name] = continuation;
        batches.set(id, JSON.stringify(stored));
      },
      async rawBatch(id) {
        return batches.get(id);
      },
      async markMemberState(id, member, state) {
        const stored = memoryMembers(driver);
        let store = stored.get(id);
        if (store === undefined) stored.set(id, (store = { flow: false, members: new Map() }));
        store.members.set(member, { job: store.members.get(member)?.job, state: { state } as unknown as MemberState });
      },
      async markResult(_batch, member, value) {
        const results = memoryResults(driver);
        results.set(member, { ...results.get(member)!, value });
      },
      async removeBatch(id) {
        batches.delete(id);
        memoryMembers(driver).delete(id);
      },
      close: drop,
    };
  }
  const connections = databaseConnections(connectionOptions(target));
  const connection = {
    db: connections.get(),
    driver: requireDriver(connections.options().driver, ['sqlite', 'pgsql', 'mysql'] as const, { what: 'A queue under test' }),
    hasPriority: (through?: Connection<any>) => tableHasColumn(connections, 'default', 'jobs', 'priority', 'integer', through),
    hasTables: (through?: Connection<any>) => tablesFound((table, column) => tableHasColumn(connections, 'default', table, column, undefined, through)),
  };
  const redis = target.kind === 'redis' ? redisConnections(target.url, target.prefix) : undefined;
  return {
    driver: redis ? new RedisQueueDriver(redis.get(), { retryAfterSeconds, clock: clock as Clock }) : new DatabaseQueueDriver(connection, { retryAfterSeconds, clock: clock as Clock }),
    failed: new DatabaseFailedJobStore(connection),
    clock,
    target,
    connections,
    async markBatchFormat(id, v) {
      if (target.kind === 'redis') {
        const hash = redis!.get().key(`queues-batch:${id}`);
        // A number is a version as written; a text is written quoted, so that the text "1" is not the version 1.
        if (v === undefined) await redis!.get().command(['HDEL', hash, 'v']);
        else await redis!.get().command(['HSET', hash, 'v', typeof v === 'string' ? JSON.stringify(v) : String(v)]);
        return;
      }
      const row = (await sql<{ options: string }>`select options from job_batches where id = ${id}`.execute(connections.get())).rows[0]!;
      const stored = JSON.parse(row.options) as Record<string, unknown>;
      if (v === undefined) delete stored.v;
      else stored.v = v;
      await sql`update job_batches set options = ${JSON.stringify(stored)} where id = ${id}`.execute(connections.get());
    },
    async markContinuation(id, name, part, value) {
      if (target.kind === 'redis') {
        const hash = redis!.get().key(`queues-batch:${id}`);
        if (value === undefined) await redis!.get().command(['HDEL', hash, `${name}.${part}`]);
        else await redis!.get().command(['HSET', hash, `${name}.${part}`, String(value)]);
        return;
      }
      // The database keeps the state of the batch, continuations included, as the JSON of its `options` column.
      const row = (await sql<{ options: string }>`select options from job_batches where id = ${id}`.execute(connections.get())).rows[0]!;
      const stored = JSON.parse(row.options) as Record<string, Record<string, unknown> | undefined>;
      const continuation = stored[name] ?? {};
      if (value === undefined) delete continuation[part];
      else continuation[part] = value;
      stored[name] = continuation;
      await sql`update job_batches set options = ${JSON.stringify(stored)} where id = ${id}`.execute(connections.get());
    },
    async rawBatch(id) {
      if (target.kind === 'redis') {
        const flat = await redis!.get().command<string[]>(['HGETALL', redis!.get().key(`queues-batch:${id}`)]);
        if (flat.length === 0) return undefined;
        // The structure of the batch alone: the member states, failed jobs and results live in keys of their own.
        return JSON.stringify(Object.fromEntries(Array.from({ length: flat.length / 2 }, (_, n) => [flat[2 * n]!, flat[2 * n + 1]!] as const).toSorted(([a], [b]) => (a < b ? -1 : 1))));
      }
      return (await sql<{ options: string }>`select options from job_batches where id = ${id}`.execute(connections.get())).rows[0]?.options;
    },
    async markMemberState(id, member, state) {
      if (target.kind === 'redis') {
        await redis!.get().command(['HSET', redis!.get().key(`queues-batch-members:${id}`), member, state]);
        return;
      }
      // A member that has not ended yet has no row in a plain batch: it gets one, as an ended member of a plain batch does (no job name, position 0).
      if (target.kind === 'mysql') {
        await sql`insert into job_batch_members (batch_id, member, position, job, state, failed_job_id) values (${id}, ${member}, 0, '', ${state}, null)
          on duplicate key update state = ${state}`.execute(connections.get());
        return;
      }
      await sql`insert into job_batch_members (batch_id, member, position, job, state, failed_job_id) values (${id}, ${member}, 0, '', ${state}, null)
        on conflict (batch_id, member) do update set state = ${state}`.execute(connections.get());
    },
    async markResult(batch, member, value) {
      if (target.kind === 'redis') {
        await redis!.get().command(['HSET', redis!.get().key(`queues-batch:${batch}:results`), member, `1 ${value}`]);
        return;
      }
      await sql`update job_results set result = ${value} where uuid = ${member}`.execute(connections.get());
    },
    async removeBatch(id) {
      if (target.kind === 'redis') {
        const hash = redis!.get().key(`queues-batch:${id}`);
        await redis!.get().command(['DEL', hash, `${hash}:failed`, `${hash}:results`, `${hash}:order`, redis!.get().key(`queues-batch-members:${id}`)]);
        await redis!.get().command(['ZREM', redis!.get().key('queues-batches'), id]);
        return;
      }
      await sql`delete from job_batch_members where batch_id = ${id}`.execute(connections.get());
      await sql`delete from job_batches where id = ${id}`.execute(connections.get());
    },
    close: async () => {
      await redis?.close();
      await connections.destroy();
      await drop();
    },
  };
}

/** The name of the queue connection, the failed-job store and the cache an app of the suites gets on MySQL: `QUEUE_DRIVER=mysql-database`. */
export const MYSQL_DRIVER = 'mysql-database';

/**
 * What an app of the suites needs to keep its jobs, failed jobs and cache on MySQL. An app cannot select MySQL yet (`DB_DRIVER` refuses it, and so does
 * `QUEUE_DRIVER=database`), so its own connection stays on SQLite and a provider brings drivers of its own, on connections of their own to the target:
 * the queue (the database driver), its failed-job store and the cache (`CACHE_DRIVER=database`'s store). `close()` ends those connections. An app's own
 * `connections.transaction()` is a SQLite one: what a dispatch inside a transaction does on MySQL is for the driver's own suites.
 */
export function mysqlApp(target: MysqlTarget): { provider: ServiceProviderClass; env: Record<string, string>; close(): Promise<void> } {
  const connections = databaseConnections(connectionOptions(target, 4));
  const database = (): DatabaseQueueConnection => ({
    db: connections.get(),
    driver: 'mysql',
    inTransaction: () => connections.inTransaction(),
    transaction: (work, options) => connections.transaction(() => work(), options),
    hasPriority: (through) => tableHasColumn(connections, 'default', 'jobs', 'priority', 'integer', through),
    hasTables: (through) => tablesFound((table, column) => tableHasColumn(connections, 'default', table, column, undefined, through)),
  });
  type Container = { make<T>(token: unknown): T };
  const provider = class MysqlDrivers {
    static queueDrivers = {
      [MYSQL_DRIVER]: ({ container, clock }: { container: Container; clock: Clock }) => {
        const options = container.make<QueueConfig>(QueueConfig).connections.database!;
        const retryAfterSeconds = options.driver === 'database' ? options.retryAfterSeconds : 90;
        return { driver: new DatabaseQueueDriver(database(), { retryAfterSeconds, clock }), queue: 'default', retryAfterSeconds };
      },
    };
    static failedJobDrivers = { [MYSQL_DRIVER]: () => new DatabaseFailedJobStore(database()) };
    static cacheDrivers = {
      [MYSQL_DRIVER]: ({ clock }: { clock: Clock }) => {
        const store = new DatabaseStore({ db: connections.get(), driver: 'mysql' }, clock);
        return { store, locks: store };
      },
    };
  } as unknown as ServiceProviderClass;
  const env = { APP_NAME: 'Queue Fixture', DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', QUEUE_DRIVER: MYSQL_DRIVER, QUEUE_FAILED_DRIVER: MYSQL_DRIVER, CACHE_DRIVER: MYSQL_DRIVER };
  return { provider, env, close: () => connections.destroy() };
}

/** The queue driver of a shared target, as another process opens it (with the system clock). */
export function openDriver(target: SharedTarget | MysqlTarget, connections: Connections, options: { retryAfterSeconds?: number; clock?: Clock } = {}): { driver: QueueDriver; close(): Promise<void> } {
  const retryAfterSeconds = options.retryAfterSeconds ?? 90;
  if (target.kind === 'redis') {
    const redis = redisConnections(target.url, target.prefix);
    return { driver: new RedisQueueDriver(redis.get(), { retryAfterSeconds, ...(options.clock === undefined ? {} : { clock: options.clock }) }), close: () => redis.close() };
  }
  return { driver: new DatabaseQueueDriver({ db: connections.get(), driver: target.kind, hasPriority: (through) => tableHasColumn(connections, 'default', 'jobs', 'priority', 'integer', through), hasTables: (through) => tablesFound((table, column) => tableHasColumn(connections, 'default', table, column, undefined, through)) }, { retryAfterSeconds, ...(options.clock === undefined ? {} : { clock: options.clock }) }), close: async () => {} };
}

/** What a target's queue and cache settings are for an app process (the fixture app's environment). */
export function targetEnv(target: SharedTarget, retryAfterSeconds?: number): Record<string, string> {
  const retry = retryAfterSeconds === undefined ? {} : { [target.kind === 'redis' ? 'QUEUE_REDIS_RETRY_AFTER_SECONDS' : 'QUEUE_DATABASE_RETRY_AFTER_SECONDS']: String(retryAfterSeconds) };
  switch (target.kind) {
    case 'sqlite':
      return { APP_NAME: 'Queue Fixture', DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: target.file, QUEUE_DRIVER: 'database', CACHE_DRIVER: 'database', ...retry };
    case 'pgsql':
      return { APP_NAME: 'Queue Fixture', DB_MANAGED: 'false', DB_DRIVER: 'pgsql', DB_URL: target.url, DB_POOL_MAX: '3', QUEUE_DRIVER: 'database', CACHE_DRIVER: 'database', ...retry };
    case 'redis':
      return { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: target.file, QUEUE_DRIVER: 'redis', CACHE_DRIVER: 'redis', REDIS_URL: target.url, REDIS_PREFIX: target.prefix, ...retry };
  }
}

const CLI = fileURLToPath(new URL('../../../cli/bin/marmeon.js', import.meta.url));
const APP = fileURLToPath(new URL('./app/', import.meta.url));

/** A `marmeon queue:work` process in the fixture app — the real command, with the real signal handling. */
export interface WorkerProcess {
  readonly child: ChildProcess;
  /** Every line it wrote so far (stdout and stderr). */
  readonly lines: string[];
  /** The same lines, each after the milliseconds since the spawn — what a failure message shows. */
  readonly stamped: string[];
  /** Waits for a line matching `pattern` (rejects after `ms`). */
  waitFor(pattern: RegExp, ms?: number): Promise<string>;
  /** Waits for the exit (rejects after `ms`): the exit code, or the signal's name. */
  exited(ms?: number): Promise<number | string>;
}

export function startWorker(target: SharedTarget, args: readonly string[], env: Record<string, string> = {}): WorkerProcess {
  return startProcess(['--conditions=@marmeon/source', CLI, 'queue:work', ...args], { ...targetEnv(target), ...env });
}

/** `marmeon queue:restart` in the fixture app: a process of its own, as an operator runs it after a deploy. */
export function startRestart(target: SharedTarget): WorkerProcess {
  return startProcess(['--conditions=@marmeon/source', CLI, 'queue:restart'], targetEnv(target));
}

/** `marmeon queue:pause` or `queue:resume` in the fixture app: a process of its own, as an operator runs it. */
export function startPause(target: SharedTarget, command: 'queue:pause' | 'queue:resume', queues: readonly string[]): WorkerProcess {
  return startProcess(['--conditions=@marmeon/source', CLI, command, ...queues], targetEnv(target));
}

/** `marmeon fixture:dispatch` in the fixture app: says "ready", waits for "go" on stdin, then dispatches. */
export function startDispatcher(target: SharedTarget, args: readonly string[], env: Record<string, string> = {}): WorkerProcess {
  return startProcess(['--conditions=@marmeon/source', CLI, 'fixture:dispatch', ...args], { ...targetEnv(target), ...env }, 'pipe');
}

function startProcess(argv: readonly string[], env: Record<string, string>, stdin: 'ignore' | 'pipe' = 'ignore'): WorkerProcess {
  const child = spawn(process.execPath, argv, {
    cwd: APP,
    // Through the launcher, in this one process: the condition is set, so it neither re-executes nor needs MARMEON_CHILD.
    env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test', ...env },
    stdio: [stdin, 'pipe', 'pipe'],
  });
  const lines: string[] = [];
  const stamped: string[] = [];
  const spawnedAt = performance.now();
  const since = () => `+${Math.round(performance.now() - spawnedAt)}ms`;
  const waiters = new Set<() => void>();
  for (const stream of [child.stdout!, child.stderr!]) {
    createInterface({ input: stream }).on('line', (line) => {
      lines.push(line);
      stamped.push(`${since()} ${line}`);
      if (process.env.MARMEON_TEST_VERBOSE) console.log(`[worker ${child.pid}] ${line}`);
      for (const waiter of waiters) waiter();
    });
  }
  const exit = once(child, 'exit').then(([code, signal]) => {
    stamped.push(`${since()} [exit] ${String(code ?? signal)}`);
    return (code ?? signal) as number | string;
  });
  return {
    child,
    lines,
    stamped,
    waitFor: (pattern, ms = 15_000) =>
      new Promise((resolve, reject) => {
        const check = () => {
          const line = lines.find((candidate) => pattern.test(candidate));
          if (line === undefined) return;
          waiters.delete(check);
          clearTimeout(timer);
          resolve(line);
        };
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`No line matching ${pattern} within ${ms} ms. Output:\n${stamped.join('\n')}`));
        }, ms);
        waiters.add(check);
        check();
      }),
    exited: (ms = 15_000) =>
      Promise.race([
        exit,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`The worker did not exit within ${ms} ms. Output:\n${stamped.join('\n')}`)), ms).unref()),
      ]),
  };
}

/** Stops a worker that may still run (after a failed test). */
export function kill(worker: WorkerProcess | undefined): void {
  if (worker && worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill('SIGKILL');
}
