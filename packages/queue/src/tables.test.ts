import { createApplication, HealthChecks, Logger } from '@marmeon/core';
import { Connections, DatabaseServiceProvider, sql, type Migration } from '@marmeon/database';
import { SchemaRequirements } from '@marmeon/database';
import { runMigration } from '@marmeon/database/internal';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import { RedisServiceProvider } from '@marmeon/redis';
import { CliServiceProvider } from 'marmeon';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import {
  connectionOptions,
  databaseConnections,
  databaseKinds,
  freshTarget,
  migrate,
  REDIS_URL,
  silent,
  type SharedTarget,
} from './__fixtures__/targets.ts';
import { QueueConfig } from './config.ts';
import { QueueConnections } from './connections.ts';
import { QUEUE_BATCHES_MIGRATION, QUEUE_MIGRATION, QUEUE_PRIORITY_MIGRATION } from './commands/failed.ts';
import {
  JOB_BATCH_MEMBERS_COLUMNS,
  JOB_BATCH_MEMBERS_TABLE,
  JOB_BATCHES_COLUMNS,
  JOB_BATCHES_TABLE,
  JOB_RESULTS_COLUMNS,
  JOB_RESULTS_TABLE,
} from './drivers/database.ts';
import { Queue, QueueError, QueueServiceProvider } from './index.ts';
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
      const columns = (
        await sql<{
          name: string;
          notnull: number;
          dflt_value: string | null;
        }>`select name, "notnull", dflt_value from pragma_table_info('jobs') where name = 'priority'`.execute(db)
      ).rows;
      const indexes = (await sql<{ name: string }>`select name from pragma_index_list('jobs')`.execute(db)).rows.map(
        (row) => row.name,
      );

      return {
        column: columns[0] && { nullable: columns[0].notnull === 0, default: columns[0].dflt_value },
        indexes: indexes.sort(),
      };
    }

    const columns = (
      await sql<{
        is_nullable: string;
        column_default: string | null;
      }>`select is_nullable, column_default from information_schema.columns where table_name = 'jobs' and column_name = 'priority'`.execute(
        db,
      )
    ).rows;
    const indexes = (
      await sql<{ indexname: string }>`select indexname from pg_indexes where tablename = 'jobs'`.execute(db)
    ).rows.map((row) => row.indexname);

    return {
      column: columns[0] && { nullable: columns[0].is_nullable === 'YES', default: columns[0].column_default },
      indexes: indexes.sort(),
    };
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

  it('adds the column as NOT NULL DEFAULT 0 to a jobs table that has rows, with its index, and takes it away again', async () => {
    const { connections, drop } = await legacy();

    try {
      const before = await catalog(connections);

      expect(before.column).toBeUndefined();
      await sql`insert into jobs (queue, payload, attempts, reserved_at, available_at, created_at) values ('default', 'old', 0, null, 1, 1)`.execute(
        connections.get(),
      );
      await runMigration(connections, await load(QUEUE_PRIORITY_MIGRATION));
      const after = await catalog(connections);

      expect(after.column).toEqual({ nullable: false, default: '0' });
      expect(after.indexes).toEqual(expect.arrayContaining(['jobs_queue_reserved_at_priority_available_at_id_index']));
      expect(after.indexes.length).toBe(before.indexes.length + 1);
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

describe.each(databaseKinds)('the job batch tables migration on %s', (kind) => {
  const TABLES = ['job_batches', 'job_batch_members', 'job_results'] as const;

  /** What the catalog says of each table: its columns as `name type nullability` and the names of its indexes, both sorted. */
  async function catalog(connections: ReturnType<typeof databaseConnections>) {
    const db = connections.get();
    const out: Record<string, { columns: string[]; indexes: string[] }> = {};

    for (const table of TABLES) {
      if (kind === 'sqlite') {
        const columns = (
          await sql<{
            name: string;
            type: string;
            notnull: number;
          }>`select name, type, "notnull" from pragma_table_info(${table})`.execute(db)
        ).rows;
        const indexes = (await sql<{ name: string }>`select name from pragma_index_list(${table})`.execute(db)).rows;

        out[table] = {
          columns: columns
            .map((column) => `${column.name} ${column.type.toLowerCase()} ${column.notnull ? 'not null' : 'null'}`)
            .sort(),
          indexes: indexes.map((index) => index.name).sort(),
        };
      } else {
        const columns = (
          await sql<{
            column_name: string;
            data_type: string;
            character_maximum_length: number | null;
            is_nullable: string;
          }>`select column_name, data_type, character_maximum_length, is_nullable from information_schema.columns where table_schema = current_schema() and table_name = ${table}`.execute(
            db,
          )
        ).rows;
        const indexes = (
          await sql<{
            indexname: string;
          }>`select indexname from pg_indexes where schemaname = current_schema() and tablename = ${table}`.execute(db)
        ).rows;

        out[table] = {
          columns: columns
            .map(
              (column) =>
                `${column.column_name} ${column.data_type}${column.character_maximum_length ? `(${column.character_maximum_length})` : ''} ${column.is_nullable === 'YES' ? 'null' : 'not null'}`,
            )
            .sort(),
          indexes: indexes.map((index) => index.indexname).sort(),
        };
      }
    }

    return out;
  }

  // SQLite reports a text primary key as nullable; Postgres does not.
  const EXPECTED = {
    sqlite: {
      job_batches: {
        columns: [
          'cancelled_at integer null',
          'created_at integer not null',
          'failed_jobs integer not null',
          'finished_at integer null',
          'id varchar(36) null',
          'kind varchar(8) not null',
          'name varchar(255) null',
          'options text not null',
          'pending_jobs integer not null',
          'total_jobs integer not null',
        ],
        indexes: ['job_batches_finished_at_created_at_index', 'sqlite_autoindex_job_batches_1'],
      },
      job_batch_members: {
        columns: [
          'batch_id varchar(36) not null',
          'failed_job_id varchar(36) null',
          'job varchar(255) not null',
          'member varchar(36) not null',
          'position integer not null',
          'state varchar(8) not null',
        ],
        indexes: ['job_batch_members_batch_id_member_unique', 'job_batch_members_state_batch_id_index'],
      },
      job_results: {
        columns: [
          'batch_id varchar(36) null',
          'created_at integer not null',
          'expires_at integer not null',
          'job varchar(255) not null',
          'result text not null',
          'uuid varchar(64) null',
        ],
        indexes: ['job_results_batch_id_index', 'job_results_expires_at_index', 'sqlite_autoindex_job_results_1'],
      },
    },
    pgsql: {
      job_batches: {
        columns: [
          'cancelled_at bigint null',
          'created_at bigint not null',
          'failed_jobs integer not null',
          'finished_at bigint null',
          'id character varying(36) not null',
          'kind character varying(8) not null',
          'name character varying(255) null',
          'options text not null',
          'pending_jobs integer not null',
          'total_jobs integer not null',
        ],
        indexes: ['job_batches_finished_at_created_at_index', 'job_batches_pkey'],
      },
      job_batch_members: {
        columns: [
          'batch_id character varying(36) not null',
          'failed_job_id character varying(36) null',
          'job character varying(255) not null',
          'member character varying(36) not null',
          'position integer not null',
          'state character varying(8) not null',
        ],
        indexes: ['job_batch_members_batch_id_member_unique', 'job_batch_members_state_batch_id_index'],
      },
      job_results: {
        columns: [
          'batch_id character varying(36) null',
          'created_at bigint not null',
          'expires_at bigint not null',
          'job character varying(255) not null',
          'result text not null',
          'uuid character varying(64) not null',
        ],
        indexes: ['job_results_batch_id_index', 'job_results_expires_at_index', 'job_results_pkey'],
      },
    },
  } as const;

  /** A target of the first two migrations alone: the three tables are not there. */
  const withoutBatches = () => freshTarget(kind, { batches: false });

  it('creates the three tables with the columns and indexes the constants name, and takes them away again', async () => {
    const { target, drop } = await withoutBatches();
    const connections = databaseConnections(connectionOptions(target as SharedTarget));

    try {
      expect(Object.values(await catalog(connections)).map((table) => table.columns)).toEqual([[], [], []]);
      await runMigration(connections, await load(QUEUE_BATCHES_MIGRATION));
      const after = await catalog(connections);

      expect(after).toEqual(EXPECTED[kind]);
      // The constants the drivers use are the catalog's names.
      const names = (table: string) => after[table]!.columns.map((column) => column.split(' ')[0]).sort();

      expect([JOB_BATCHES_TABLE, JOB_BATCH_MEMBERS_TABLE, JOB_RESULTS_TABLE]).toEqual([...TABLES]);
      expect(names(JOB_BATCHES_TABLE)).toEqual([...JOB_BATCHES_COLUMNS].sort());
      expect(names(JOB_BATCH_MEMBERS_TABLE)).toEqual([...JOB_BATCH_MEMBERS_COLUMNS].sort());
      expect(names(JOB_RESULTS_TABLE)).toEqual([...JOB_RESULTS_COLUMNS].sort());
      // The unique key is the gate: a member counts once.
      await sql`insert into job_batch_members (batch_id, member, position, job, state, failed_job_id) values ('b', 'm', 0, 'test.child', 'done', null)`.execute(
        connections.get(),
      );
      await expect(
        sql`insert into job_batch_members (batch_id, member, position, job, state, failed_job_id) values ('b', 'm', 0, 'test.child', 'failed', 'j')`.execute(
          connections.get(),
        ),
      ).rejects.toThrow();
      await runMigration(connections, await load(QUEUE_BATCHES_MIGRATION), { direction: 'down' });
      expect(Object.values(await catalog(connections)).map((table) => table.columns)).toEqual([[], [], []]);
    } finally {
      await connections.destroy();
      await drop();
    }
  });

  it.each(['job_results', 'job_batches'] as const)(
    'stops with the database error where a %s table of your own exists, leaves your rows alone and creates none of the others',
    async (own) => {
      const { target, drop } = await withoutBatches();
      const connections = databaseConnections(connectionOptions(target as SharedTarget));

      try {
        await sql.raw(`create table ${own} (mine integer)`).execute(connections.get());
        await sql.raw(`insert into ${own} (mine) values (7)`).execute(connections.get());
        await expect(runMigration(connections, await load(QUEUE_BATCHES_MIGRATION))).rejects.toThrow(new RegExp(own));
        const { rows } = await sql<{ mine: number }>`select mine from ${sql.id(own)}`.execute(connections.get());

        expect(rows).toEqual([{ mine: 7 }]);
        // The migration stopped as a whole: no table created before the clash is left behind.
        const after = await catalog(connections);

        for (const table of TABLES) expect(after[table]!.columns.length > 0, table).toBe(table === own);
        expect(after[own]!.columns).toEqual(['mine integer null']);
      } finally {
        await connections.destroy();
        await drop();
      }
    },
  );
});

describe.each(databaseKinds)('the job batch tables migration after an own job_batches migration on %s', (kind) => {
  it('stops with the database error, leaves the own table alone and creates no other', async () => {
    const { target, drop } = await freshTarget(kind, { batches: false });
    const connections = databaseConnections(connectionOptions(target as SharedTarget));

    try {
      await runMigration(connections, {
        up: (schema) =>
          schema.create('job_batches', (table) => {
            table.string('title');
          }),
      });
      await sql`insert into job_batches (title) values ('mine')`.execute(connections.get());
      await expect(runMigration(connections, await load(QUEUE_BATCHES_MIGRATION))).rejects.toThrow(/job_batches/);
      const { rows } = await sql<{ title: string }>`select title from job_batches`.execute(connections.get());

      expect(rows).toEqual([{ title: 'mine' }]);
      for (const table of ['job_batch_members', 'job_results'])
        await expect(sql.raw(`select 1 from ${table}`).execute(connections.get()), table).rejects.toThrow(new RegExp(table));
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
      {
        env: {
          DB_DRIVER: 'sqlite',
          DB_DATABASE: ':memory:',
          APP_KEY: 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=',
          NODE_ENV: 'test',
          ...env,
        },
        override: (container) => container.instance(Logger, silent),
      },
    );

    return {
      tables: application.container
        .make(SchemaRequirements)
        .all()
        .map((requirement) => requirement.table),
      report: await application.container.make(HealthChecks).run(application.container),
    };
  }

  it('are none for QUEUE_DRIVER=sync, so /up/ready stays green without them', async () => {
    const { tables, report } = await required(
      [CliServiceProvider, DatabaseServiceProvider, EncryptionServiceProvider, QueueServiceProvider],
      { QUEUE_DRIVER: 'sync' },
    );

    expect(tables).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it('are both for the database queue', async () => {
    const { tables } = await required(
      [CliServiceProvider, DatabaseServiceProvider, EncryptionServiceProvider, QueueServiceProvider],
      {},
    );

    expect(tables).toEqual(['jobs', 'failed_jobs']);
  });

  it.each([
    { priorities: false, batches: true },
    { priorities: true, batches: true },
    { priorities: true, batches: false },
    { priorities: false, batches: false },
  ])(
    'keep the queue ready with $priorities for the priority column and $batches for the job batch tables — neither is one readiness asks for',
    async (options) => {
      await using application = await createApplication(
        {
          root: tempDir('marmeon-queue-tables-'),
          discover: false,
          providers: [CliServiceProvider, DatabaseServiceProvider, EncryptionServiceProvider, QueueServiceProvider],
        },
        {
          env: {
            DB_MANAGED: 'false',
            DB_DRIVER: 'sqlite',
            DB_DATABASE: ':memory:',
            APP_KEY: 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=',
            NODE_ENV: 'test',
            QUEUE_DRIVER: 'database',
          },
          override: (container) => container.instance(Logger, silent),
        },
      );
      await migrate(application.container.make(Connections), options);
      const names = (
        await sql<{
          name: string;
        }>`select name from sqlite_master where type = 'table' and name in ('job_batches', 'job_batch_members', 'job_results')`.execute(
          application.container.make(Connections).get(),
        )
      ).rows
        .map((row) => row.name)
        .sort();

      expect(names, 'the tables the test says it has').toEqual(
        options.batches ? ['job_batch_members', 'job_batches', 'job_results'] : [],
      );
      const report = await application.container.make(HealthChecks).run(application.container);

      expect(report.ok, JSON.stringify(report.checks)).toBe(true);
    },
  );

  it.each([false, true])(
    'gives the queue driver of the app its store only when the tables exist (tables: %s), and writes through the transaction of the app',
    async (batches) => {
      await using application = await createApplication(
        {
          root: tempDir('marmeon-queue-tables-'),
          discover: false,
          providers: [CliServiceProvider, DatabaseServiceProvider, EncryptionServiceProvider, QueueServiceProvider],
        },
        {
          env: {
            DB_MANAGED: 'false',
            DB_DRIVER: 'sqlite',
            DB_DATABASE: ':memory:',
            APP_KEY: 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=',
            NODE_ENV: 'test',
            QUEUE_DRIVER: 'database',
          },
          override: (container) => container.instance(Logger, silent),
        },
      );
      const connections = application.container.make(Connections);

      await migrate(connections, { batches });
      const driver = application.container.make(QueueConnections).driver(application.container.make(QueueConfig).default);
      const store = await driver.composition?.();

      expect(store !== undefined).toBe(batches);
      if (store === undefined) {
        // Without the tables a result cannot be read, and the refusal names the migration that adds them.
        const ResultJob = class {
          static readonly job = 'test.tables-result';
          static readonly schema = v.object({});
          static readonly result = v.object({});
          handle() {
            return {};
          }
        };
        const refusal = application.container.make(Queue).result(ResultJob, crypto.randomUUID());

        await expect(refusal).rejects.toThrow(QueueError);
        await expect(application.container.make(Queue).result(ResultJob, crypto.randomUUID())).rejects.toThrow(
          /cannot keep job results yet: the tables .*make:queue-table/,
        );

        return;
      }

      const id = crypto.randomUUID();
      const member = crypto.randomUUID();

      await connections.transaction(async () => {
        await store.create(
          // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded
          [{ id, kind: 'batch', total: 1, allowFailures: false, then: { queue: 'follow', payload: '{}' } }],
          [{ queue: 'work', payload: '{}', delaySeconds: 0 }],
        );
        const job = await driver.reserve(['work']);

        expect(await driver.ack(job!, undefined, { batch: { id, member, job: member, outcome: 'succeeded' } })).toBe(true);
      });
      expect(await store.find(id)).toMatchObject({ pendingJobs: 0 });
      expect(await driver.size('follow')).toBe(1);
      const rolledBack = crypto.randomUUID();

      await connections
        .transaction(async () => {
          await store.create(
            [{ id: rolledBack, kind: 'batch', total: 1, allowFailures: false }],
            [{ queue: 'work', payload: '{}', delaySeconds: 0 }],
          );
          throw new Error('rollback');
        })
        .catch(() => {});
      expect(await store.find(rolledBack)).toBeUndefined();
      expect(await driver.size('work')).toBe(0);
    },
  );

  it.skipIf(!REDIS_URL)('are the failed-job table alone for a Redis queue that keeps its failures in the database', async () => {
    const { tables } = await required(
      [CliServiceProvider, DatabaseServiceProvider, RedisServiceProvider, EncryptionServiceProvider, QueueServiceProvider],
      { QUEUE_DRIVER: 'redis', REDIS_URL: REDIS_URL!, REDIS_PREFIX: 'tables-test:', QUEUE_FAILED_DRIVER: 'database' },
    );

    expect(tables).toEqual(['failed_jobs']);
  });
});
