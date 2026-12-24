import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import type { ModuleDefinition } from '@marmeon/core';
import { CompiledQuery, Kysely, sql, SqliteDialect, type DatabaseConnection, type QueryResult } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { appOf, drivers, freshDatabase, silent } from './__fixtures__/databases.ts';
import { testEncrypter } from './__fixtures__/encrypter.ts';
import './__fixtures__/relations.ts';
import type { FixtureTables } from './__fixtures__/tables.ts';
import { deriveRelations } from './introspection.ts';
import { MigrationStateError } from './migration-state.ts';
import { emptyProjection, factsOf } from './schema/projection.ts';
import { MarmeonDriver } from './driver.ts';
import { changesSchema, isRawSchemaChange, SchemaMetadata } from './metadata.ts';
import { softDelete, softDeleteFilter } from './schema-resolver.ts';
import { Connections, cursorPaginate, Migrator, Repository } from './index.ts';
import { tempDir, workspaceTempDir } from '../../../scripts/test/temp-dir.js';

const fixtures = (name: string) => new URL(`./__fixtures__/migrations/${name}/`, import.meta.url);
const modules: ModuleDefinition[] = [
  { name: 'auth', migrations: fixtures('auth') },
  { name: 'blog', migrations: fixtures('relations') },
];
// A cold `Connections` is a process that starts: it learns the schema from these modules' migrations, cached under `root`.
const root = workspaceTempDir('marmeon-metadata-app-');
const app = appOf(modules, root);

class CommentRepository extends Repository<'comments', FixtureTables> {
  static table = 'comments' as const;
}

/** Two `Connections` on one database — the second one a process that has not loaded anything yet. */
async function sharedDatabase(driver: 'sqlite' | 'pgsql' | 'mysql', { managed = true }: { managed?: boolean } = {}) {
  const fresh =
    driver === 'sqlite'
      ? {
          options: {
            driver: 'sqlite' as const,
            database: join(mkdtempSync(join(tempDir('marmeon-metadata-'), 'db-')), 'app.sqlite'),
          },
          drop: async () => {},
        }
      : await freshDatabase(driver);
  const options = managed ? fresh.options : { ...fresh.options, managed: false };
  const open = () => new Connections({ connections: { default: options }, root, logger: silent, ...(managed ? { app } : {}) });
  const first = open();

  return { first, open, drop: fresh.drop };
}

// Also runs on MySQL: the variable MARMEON_TEST_MYSQL_URL of `pnpm test:mysql`; this mention selects the file for it.
describe.each(drivers)('schema metadata on %s', (driver) => {
  let connections: Connections;
  let open: () => Connections;
  let drop: () => Promise<void>;
  const others: Connections[] = [];
  const cold = () => {
    const connections = open();

    others.push(connections);

    return connections;
  };

  beforeAll(async () => {
    ({ first: connections, open, drop } = await sharedDatabase(driver));
    await new Migrator(app, connections).migrate();
  });
  afterAll(async () => {
    for (const other of others) await other.destroy();
    await connections.destroy();
    await drop();
  });
  beforeEach(async () => {
    await connections.get<FixtureTables>().deleteFrom('comments').execute();
    await connections.get<FixtureTables>().deleteFrom('posts').execute();
    await connections.get<FixtureTables>().deleteFrom('users').execute();
  });

  // MySQL has no `returning`: the key of an insert is the `insertId` of its result.
  const seed = async (db: Kysely<FixtureTables>) => {
    const insertedId = async (query: { executeTakeFirstOrThrow(): Promise<unknown> }): Promise<number> => {
      const result = (await query.executeTakeFirstOrThrow()) as { id?: number; insertId?: bigint };

      return Number(driver === 'mysql' ? result.insertId : result.id);
    };
    const insert = <T extends 'users' | 'posts'>(table: T, values: never) => {
      const query = db.insertInto(table).values(values);

      return insertedId(driver === 'mysql' ? query : query.returning('id' as never));
    };
    const ada = await insert('users', { name: 'Ada', email: 'ada@example.com' } as never);
    const post = await insert('posts', { author_id: ada, title: 'Notes' } as never);

    await db
      .insertInto('comments')
      .values([
        { post_id: post, user_id: ada, body: 'kept' },
        { post_id: post, user_id: ada, body: 'deleted', deleted_at: new Date() },
      ])
      .execute();
  };

  it('loads relations, markers and the columns a relation may load — derived like db:types does', async () => {
    const db = connections.get<FixtureTables>();

    await db.selectFrom('users').select('id').execute();
    const metadata = connections.metadata();

    expect(metadata.relations).toEqual(deriveRelations(factsOf(connections.projection(), driver)).relations);
    expect(metadata.relations.get('posts')?.get('tags')).toMatchObject({ kind: 'belongsToMany', pivot: 'post_tag' });
    expect([...metadata.softDeletes].sort()).toEqual(['comments', 'users']);
    expect([...metadata.timestamps].sort()).toEqual(['comments', 'posts', 'users']);
    expect(metadata.columns.get('post_stats')).toEqual(['post_id', 'views']);
    expect(metadata.problems).toEqual([]);
  });

  it('knows which columns can hold NULL, from the migrations', async () => {
    await connections.get<FixtureTables>().selectFrom('users').select('id').execute();

    expect([...connections.metadata().nullable.get('comments')!]).toEqual(['deleted_at']);
    expect([...connections.metadata().nullable.get('posts')!].sort()).toEqual(['editor_id', 'published_at']);
  });

  it('resolves a soft-delete filter on the first query of a process — before anything was loaded', async () => {
    await seed(connections.get<FixtureTables>());
    const fresh = cold();
    const log: string[] = [];

    fresh.onQuery((query) => log.push(query.sql));
    const bodies = (await new CommentRepository(fresh).query().select('body').execute()).map((row) => row.body);

    expect(bodies).toEqual(['kept']);
    // One query in the log, the SQL that ran — the catalog queries that loaded the metadata are not in it.
    expect(log).toHaveLength(1);
    expect(log[0]).toMatch(driver === 'mysql' ? /`comments`\.`deleted_at` is null/ : /"comments"\."deleted_at" is null/);
    expect(log[0]).not.toMatch(/__marmeon/);
  });

  it('resolves every read and write of a repository on a process that has loaded nothing yet', async () => {
    await seed(connections.get<FixtureTables>());
    const [kept, deleted] = await connections
      .get<FixtureTables>()
      .selectFrom('comments')
      .select(['id', 'body'])
      .orderBy('id')
      .execute();
    const comments = () => new CommentRepository(cold());

    expect(await comments().count()).toBe(1);
    expect(await comments().exists(deleted!.id)).toBe(false);
    expect(await comments().find(deleted!.id)).toBeUndefined();
    expect(await comments().resolveRouteBinding(String(deleted!.id), { ctx: {} as never })).toBeUndefined();
    const repository = comments();

    expect(
      (await repository.paginate(repository.query().select('body').orderBy('id'), { page: 1, perPage: 10 })).meta.total,
    ).toBe(1);
    expect(
      (await cursorPaginate(comments().query().select(['id', 'body']), { column: 'id', encrypter: testEncrypter() })).data,
    ).toEqual([kept]);
    expect(await comments().update(deleted!.id, { body: 'changed' })).toBeUndefined(); // a soft-deleted row is left alone
    // MySQL takes no `Z` in a write.
    const old = driver === 'mysql' ? '2020-01-01 00:00:00.000' : '2020-01-01T00:00:00.000Z';

    await connections.get<FixtureTables>().updateTable('comments').set({ updated_at: old }).execute();
    expect((await comments().update(kept!.id, { body: 'changed' }))!.updated_at > old).toBe(true);
    expect(await comments().delete(kept!.id)).toBe(true);
    expect(await comments().delete(kept!.id)).toBe(false);
    expect(await connections.get<FixtureTables>().selectFrom('comments').select('id').execute()).toHaveLength(2); // both still there, deleted softly
  });

  it('refuses a soft delete with parts an update by the WHERE would lose', async () => {
    await expect(
      connections.get<FixtureTables>().deleteFrom('comments').where(softDelete('comments')).orderBy('id').execute(),
    ).rejects.toThrow(
      '[marmeon:D12] A soft delete of "comments" runs as an update of the table by its WHERE; it cannot keep orderBy.',
    );
  });

  it('resolves two executions of one query built while nothing was loaded', async () => {
    await seed(connections.get<FixtureTables>());
    const query = new CommentRepository(cold()).query().select('body');
    const [all, kept] = await Promise.all([query.execute(), query.where('body', '=', 'kept').execute()]);

    expect(all.map((row) => row.body)).toEqual(['kept']);
    expect(kept.map((row) => row.body)).toEqual(['kept']);
  });

  it.runIf(driver === 'sqlite')('resolves a streamed query the same way', async () => {
    await seed(connections.get<FixtureTables>());
    const rows: string[] = [];

    for await (const row of new CommentRepository(cold()).query().select('body').stream()) rows.push(row.body);
    expect(rows).toEqual(['kept']);
  });

  it('resolves only its own queries — an infrastructure connection’s placeholder is refused, not resolved', async () => {
    const fresh = cold();
    const infrastructure = fresh.infrastructure<FixtureTables>();

    await expect(
      infrastructure.selectFrom('comments').select('body').where(softDeleteFilter('comments')).execute(),
    ).rejects.toThrow(
      `only the app's connection resolves — it was not sent: it runs on the database connection "default" without Marmeon's plugins`,
    );
  });
});

// A database another tool manages (`managed: false`): the schema is read from the catalog, and a change to it makes what was loaded stale.
// Also runs on MySQL.
describe.each(drivers)('schema metadata of a connection another tool manages, on %s', (driver) => {
  let connections: Connections;
  let open: () => Connections;
  let drop: () => Promise<void>;
  const others: Connections[] = [];
  const cold = () => {
    const connections = open();

    others.push(connections);

    return connections;
  };

  beforeAll(async () => {
    ({ first: connections, open, drop } = await sharedDatabase(driver, { managed: false }));
    await sql`create table users (id integer primary key, name varchar(255))`.execute(connections.get());
  });
  afterAll(async () => {
    for (const other of others) await other.destroy();
    await connections.destroy();
    await drop();
  });

  it('reads the columns and keys from the catalog, and knows no secret column, no soft delete, no timestamps', async () => {
    const fresh = cold();

    await fresh.get<any>().selectFrom('users').select('id').execute();
    const metadata = fresh.metadata();

    expect([...(metadata.kinds.get('users')?.keys() ?? [])]).toEqual(['id', 'name']);
    expect(metadata.secrets.size).toBe(0);
    expect(metadata.softDeletes.size).toBe(0);
    expect(metadata.timestamps.size).toBe(0);
  });

  it('knows which columns can hold NULL, from the catalog', async () => {
    const fresh = cold();

    await fresh.get<any>().selectFrom('users').select('id').execute();

    expect([...fresh.metadata().nullable.get('users')!]).toEqual(['name']);
  });

  it.runIf(driver === 'sqlite')('counts a key of SQLite as NOT NULL only where SQLite does', async () => {
    const db = connections.get();

    await sql`create table text_key (id text primary key)`.execute(db);
    await sql`create table two_keys (a integer, b integer, primary key (a, b))`.execute(db);
    await sql`create table row_key (id integer primary key)`.execute(db);
    await sql`create table falling_key (id integer primary key desc)`.execute(db);
    await sql`create table said (id text not null primary key)`.execute(db);
    const fresh = cold();

    await fresh.get<any>().selectFrom('users').select('id').execute();
    const nullable = fresh.metadata().nullable;

    expect(['text_key', 'two_keys', 'falling_key', 'row_key', 'said'].map((table) => [...nullable.get(table)!])).toEqual([
      ['id'],
      ['a', 'b'],
      ['id'],
      [],
      [],
    ]);
  });

  it('is not fresh while it loads, and never while a transaction that changed the schema is open', async () => {
    const fresh = cold();
    const metadata = fresh.metadata();

    expect(metadata.fresh).toBe(false);
    const loading = fresh.get<any>().selectFrom('users').select('id').execute();

    await Promise.resolve();
    expect(metadata.fresh).toBe(false);
    await loading;
    expect(metadata.fresh).toBe(true);

    if (driver === 'mysql') {
      // MySQL commits at a schema change, so the driver refuses it inside transaction(): no transaction holds a changed schema.
      await expect(
        fresh.transaction(
          async (transaction) =>
            void (await (transaction as unknown as Kysely<any>).schema
              .createTable('scratch')
              .addColumn('id', 'integer')
              .execute()),
        ),
      ).rejects.toThrow('[marmeon:D30]');
      expect(metadata.fresh).toBe(false); // refused, but not known to have changed nothing
      await fresh.get<any>().selectFrom('users').select('id').execute();
      expect(metadata.fresh).toBe(true);

      return;
    }

    await fresh.transaction(async (transaction) => {
      const trx = transaction as unknown as Kysely<any>;

      await trx.schema.createTable('scratch').addColumn('id', 'integer').execute();
      expect(metadata.fresh).toBe(false);
      await fresh.get<any>().selectFrom('users').select('id').execute(); // joins the transaction and loads again on its connection
      expect(metadata.fresh).toBe(false);
      await trx.schema.dropTable('scratch').execute();
    });
    await fresh.get<any>().selectFrom('users').select('id').execute();
    expect(metadata.fresh).toBe(true);

    await expect(
      fresh.transaction(async (transaction) => {
        const trx = transaction as unknown as Kysely<any>;

        await trx.schema.createTable('scratch').addColumn('id', 'integer').execute();
        throw new Error('undo it');
      }),
    ).rejects.toThrow('undo it');
    expect(metadata.fresh).toBe(false);
    await fresh.get<any>().selectFrom('users').select('id').execute();
    expect(metadata.fresh).toBe(true);
  });

  it('keeps what it loaded when a savepoint without a schema change rolls back — and loads again when one with a change does', async () => {
    const fresh = cold();
    const metadata = fresh.metadata();
    const read = () => fresh.get<any>().selectFrom('users').select('id').execute();

    await read();
    await fresh.transaction(async () => {
      await read();
      // The shape of a tryInsert() on a taken address: a savepoint, rolled back — nothing about the schema changed.
      await expect(
        fresh.transaction(async () => {
          await read();
          throw new Error('undo');
        }),
      ).rejects.toThrow('undo');
      expect(metadata.fresh).toBe(true);
      if (driver === 'mysql') {
        // A schema change inside the savepoint is refused (D30), so there is no change to load again.
        await expect(
          fresh.transaction(
            async (transaction) =>
              void (await (transaction as unknown as Kysely<any>).schema
                .createTable('scratch')
                .addColumn('id', 'integer')
                .execute()),
          ),
        ).rejects.toThrow('[marmeon:D30]');
        expect(metadata.fresh).toBe(false); // refused, but not known to have changed nothing
        await read();
        expect(metadata.fresh).toBe(false); // a transaction that may have changed the schema is still open: the next read after it makes it fresh
      } else {
        await expect(
          fresh.transaction(async (transaction) => {
            await (transaction as unknown as Kysely<any>).schema.createTable('scratch').addColumn('id', 'integer').execute();
            await read(); // the transaction's own view, with the table
            expect(metadata.kinds.has('scratch')).toBe(true);
            throw new Error('undo');
          }),
        ).rejects.toThrow('undo');
        expect(metadata.fresh).toBe(false);
        await read();
        expect(metadata.kinds.has('scratch')).toBe(false);
      }
    });
    await read();
    expect(metadata.fresh).toBe(true);
  });

  it('treats a savepoint Kysely rolls back itself the same way', async () => {
    const fresh = cold();
    const metadata = fresh.metadata();

    await fresh.get<any>().selectFrom('users').select('id').execute();
    const trx = await fresh.get<any>().startTransaction().execute();

    try {
      const plain = await trx.savepoint('plain').execute();

      await plain.selectFrom('users').select('id').execute();
      await plain.rollbackToSavepoint('plain').execute();
      expect(metadata.fresh).toBe(true);
      const ddl = await trx.savepoint('ddl').execute();

      if (driver === 'mysql') {
        await expect(ddl.schema.createTable('scratch').addColumn('id', 'integer').execute()).rejects.toThrow('[marmeon:D30]');
        expect(metadata.fresh).toBe(false); // refused, but not known to have changed nothing
        await ddl.selectFrom('users').select('id').execute();
        expect(metadata.fresh).toBe(false); // the transaction is still open: the read after it makes it fresh
      } else {
        await ddl.schema.createTable('scratch').addColumn('id', 'integer').execute();
        await ddl.selectFrom('users').select('id').execute();
        expect(metadata.kinds.has('scratch')).toBe(true);
        await ddl.rollbackToSavepoint('ddl').execute();
        await trx.selectFrom('users').select('id').execute();
        expect(metadata.kinds.has('scratch')).toBe(false);
      }
    } finally {
      await trx.rollback().execute();
    }

    await fresh.get<any>().selectFrom('users').select('id').execute();
    expect(metadata.fresh).toBe(true);
  });

  it('is stale after a schema change outside a transaction — also after an index — not before it ran', async () => {
    const fresh = cold();
    const metadata = fresh.metadata();

    await fresh.get<any>().selectFrom('users').select('id').execute();
    expect(metadata.fresh).toBe(true);
    await fresh.get<any>().schema.createIndex('users_name_index').on('users').column('name').execute();
    expect(metadata.fresh).toBe(false);
    await fresh.get<any>().selectFrom('users').select('id').execute();
    expect(metadata.fresh).toBe(true);
    const dropIndex = fresh.get<any>().schema.dropIndex('users_name_index');

    await (driver === 'mysql' ? dropIndex.on('users') : dropIndex).execute(); // MySQL names the table of an index it drops
    expect(metadata.fresh).toBe(false);
  });

  it('is stale after raw DDL — outside a transaction, and held inside one', async () => {
    const fresh = cold();
    const metadata = fresh.metadata();
    const db = fresh.get<any>();
    const read = () => db.selectFrom('users').select('id').execute();

    await read();
    await sql`create table raw_probe (id integer)`.execute(db);
    expect(metadata.fresh).toBe(false);
    await read();
    expect(metadata.fresh).toBe(true);
    expect(metadata.kinds.has('raw_probe')).toBe(true);
    await sql`alter table raw_probe add column pinned integer`.execute(db);
    expect(metadata.fresh).toBe(false);
    await read();
    await sql`create unique index raw_probe_pinned on raw_probe (pinned)`.execute(db);
    expect(metadata.fresh).toBe(false);
    await read();
    if (driver === 'mysql') {
      // A raw schema change inside transaction() is not recognised before it is sent: MySQL commits, and the driver ends the transaction (D24).
      await expect(
        fresh.transaction(async (transaction) => {
          await read();
          await sql`drop table raw_probe`.execute(transaction as unknown as Kysely<any>);
          await read();
        }),
      ).rejects.toThrow('[marmeon:D24]');
      expect(metadata.fresh).toBe(false);
      await read();
      expect(metadata.fresh).toBe(true);
      expect(metadata.kinds.has('raw_probe')).toBe(false);

      return;
    }

    await fresh.transaction(async (transaction) => {
      await read();
      await sql`drop table raw_probe`.execute(transaction as unknown as Kysely<any>);
      await read(); // the transaction's own view
      expect(metadata.fresh).toBe(false);
    });
    await read();
    expect(metadata.fresh).toBe(true);
    expect(metadata.kinds.has('raw_probe')).toBe(false);
  });

  it('does not reload for raw SQL that only mentions DDL — a reload would be measurably slower', async () => {
    const fresh = cold();
    const metadata = fresh.metadata();
    const db = fresh.get<any>();

    await db.selectFrom('users').select('id').execute();
    expect(metadata.fresh).toBe(true);
    for (const statement of [
      sql`select 'alter table x'`,
      sql`/* create */ select 1`,
      sql`-- drop
select 1`,
      sql`with created as (select 1 as one) select * from created`,
      sql`select 'a; drop table users'`,
    ]) {
      await statement.execute(db);
      expect(metadata.fresh).toBe(true);
    }
  });

  it('gives up waiting for another connection’s schema change after the limit — with an error, never a guess', async () => {
    const fresh = cold();

    await fresh.get<any>().selectFrom('users').select('id').execute();
    const metadata = fresh.metadata();
    const migration = {};

    metadata.hold(migration);
    try {
      await expect(metadata.settle({} as never, {}, { limit: 20, name: 'default' })).rejects.toThrow(
        'A query on the database connection "default" waited 0.02 s for a transaction that changes the schema to end',
      );
    } finally {
      metadata.release(migration);
    }
  });
});

describe('schema metadata, unit', () => {
  /** A connection whose statements answer no rows — `sql` waits on `gate` when it is that statement. */
  const fake = (gated?: { sql: string; gate: Promise<void> }): DatabaseConnection => ({
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      if (gated && query.sql === gated.sql) await gated.gate;

      return { rows: [] };
    },
    async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {},
  });
  /** A stream whose first read fails with what `read` throws. */
  const unreadable = (read: () => Promise<never>) =>
    ({
      next: read,
      [Symbol.asyncIterator]() {
        return this;
      },
    }) as unknown as AsyncIterableIterator<QueryResult<never>>;
  const gate = () => {
    let open!: () => void;

    return { gate: new Promise<void>((resolve) => (open = resolve)), open: () => open() };
  };

  /** A connection whose catalog read fails with the error `fail` makes, once `failing` settled; `reads` counts the reads. */
  const unreadableConnection = (failing: Promise<void>, fail: () => Error, reads: { count: number }): DatabaseConnection => ({
    async executeQuery() {
      reads.count++;
      await failing;
      throw fail();
    },
    streamQuery: () =>
      unreadable(async () => {
        reads.count++;
        await failing;
        throw fail();
      }),
  });

  /** A connection whose catalog holds one table, `t`, with the column `column`; the read of the columns waits for `held`. */
  const catalog = (column: string, held?: Promise<void>, reads = { count: 0 }): DatabaseConnection => ({
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      reads.count++;
      if (!query.sql.includes('lower(p.type)')) return { rows: [] };
      await held;

      return { rows: [{ table_name: 't', column_name: column, type: 'text', nullable: 0 }] as R[] };
    },
    async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {},
  });
  const never = new Promise<void>(() => {});

  it('lets a caller that only waited for a load that failed inside its starter’s transaction load on its own connection', async () => {
    const metadata = new SchemaMetadata('sqlite', 'default', false);
    const { gate: failing, open } = gate();
    const connection = unreadableConnection(failing, () => new Error('the starter was refused'), { count: 0 });
    const starter = metadata.refresh(connection, connection, true);
    const waiter = metadata.refresh(fake());

    open();
    await expect(starter).rejects.toThrow('the starter was refused');
    await expect(waiter).resolves.toBeUndefined();
    expect(metadata.fresh).toBe(true);
  });

  it('gives each caller its own error when every load fails inside a transaction, each one reading once', async () => {
    const metadata = new SchemaMetadata('sqlite', 'default', false);
    const { gate: failing, open } = gate();
    const reads = { starter: { count: 0 }, waiter: { count: 0 } };
    const [first, second] = [
      unreadableConnection(failing, () => new Error('the starter was refused'), reads.starter),
      unreadableConnection(failing, () => new Error('the waiter was refused'), reads.waiter),
    ];
    const starter = metadata.refresh(first, first, true);
    const waiter = metadata.refresh(second, second, true);

    open();
    await expect(starter).rejects.toThrow('the starter was refused');
    await expect(waiter).rejects.toThrow('the waiter was refused');
    expect([reads.starter.count, reads.waiter.count]).toEqual([1, 1]);
  });

  it.each([
    ['frozen', Object.freeze(new Error('aborted'))],
    ['no object', 'aborted'],
  ])('gives the starter in a transaction its error as it is, and spares the waiter, when it is %s', async (_, thrown) => {
    const metadata = new SchemaMetadata('sqlite', 'default', false);
    const { gate: failing, open } = gate();
    const connection: DatabaseConnection = {
      async executeQuery() {
        await failing;
        throw thrown;
      },
      async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {},
    };
    const starter = metadata.refresh(connection, connection, true).catch((error: unknown) => error);
    const waiter = metadata.refresh(fake());

    open();
    expect(await starter).toBe(thrown);
    await expect(waiter).resolves.toBeUndefined();
  });

  it('fails every caller that waited with the error of a load that failed for another reason, after one load', async () => {
    const metadata = new SchemaMetadata('sqlite', 'default', false);
    const { gate: failing, open } = gate();
    const reads = { starter: { count: 0 }, waiter: { count: 0 } };
    const starter = metadata.refresh(unreadableConnection(failing, () => new Error('the catalog is unreadable'), reads.starter));
    const waiter = metadata.refresh(unreadableConnection(failing, () => new Error('the waiter read it'), reads.waiter));

    open();
    await expect(starter).rejects.toThrow('the catalog is unreadable');
    await expect(waiter).rejects.toThrow('the catalog is unreadable');
    expect([reads.starter.count, reads.waiter.count]).toEqual([1, 0]);
  });

  it('is not fresh while it loads again — what it had is being replaced', async () => {
    const metadata = new SchemaMetadata('sqlite', 'default', false);

    await metadata.refresh(fake());
    expect(metadata.fresh).toBe(true);
    metadata.invalidate();
    const { gate: slow, open } = gate();
    const reloading = metadata.refresh(fake({ sql: await firstCatalogQuery(), gate: slow }));

    expect(metadata.fresh).toBe(false);
    open();
    await reloading;
    expect(metadata.fresh).toBe(true);
  });

  it('is not ready when a reload comes while the database is compared: the files are compared again, and refused if they must be', async () => {
    const { gate: slow, open } = gate();
    let comparisons = 0;
    const follow = async () => {
      // The first comparison is with the files as they were; the files have a migration the database lacks by the second.
      if (++comparisons === 1) return slow;
      throw new MigrationStateError('pending', 'other', 'pending', ['2026_01_01_000000_new']);
    };
    const metadata = new SchemaMetadata('sqlite', 'other', true, { projection: async () => emptyProjection, follow });
    const loading = metadata.refresh(fake());

    await Promise.resolve();
    metadata.reload();
    open();
    await expect(loading).rejects.toBeInstanceOf(MigrationStateError);
    expect(metadata.ready).toBe(false);
  });

  it('sends no catalog query after a savepoint rolled back without a schema change — and loads again after one with it', async () => {
    const metadata = new SchemaMetadata('sqlite', 'default', false);
    const sent: string[] = [];
    const connection: DatabaseConnection = {
      async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
        sent.push(query.sql);

        return { rows: [] };
      },
      async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {},
    };
    const driver = new MarmeonDriver(
      {
        init: async () => {},
        acquireConnection: async () => connection,
        releaseConnection: async () => {},
        beginTransaction: async () => {},
        commitTransaction: async () => {},
        rollbackTransaction: async () => {},
        destroy: async () => {},
      },
      { name: 'default', driver: 'sqlite', target: 'fake', metadata },
    );
    const acquired = await driver.acquireConnection();
    const loaded = sent.length;

    expect(loaded).toBeGreaterThan(0);
    await driver.beginTransaction(acquired, {});
    await driver.beginTransaction(acquired, {});
    await driver.rollbackTransaction(acquired);
    await metadata.refresh(connection, acquired);
    expect(sent.slice(loaded)).toEqual(['savepoint marmeon_savepoint_1', 'rollback to savepoint marmeon_savepoint_1']);
    expect(metadata.fresh).toBe(true);

    const ddl = new Kysely<any>({ dialect: new SqliteDialect({ database: async () => ({}) as never }) }).schema
      .createTable('x')
      .addColumn('id', 'integer')
      .compile();

    await driver.beginTransaction(acquired, {});
    await acquired.executeQuery(ddl);
    await metadata.refresh(connection, acquired); // the transaction's own view
    const before = sent.length;

    await driver.rollbackTransaction(acquired);
    await metadata.refresh(connection, acquired);
    expect(sent.length - before).toBeGreaterThan(1); // the rollback, then the catalog again
    await driver.rollbackTransaction(acquired);
    await driver.releaseConnection(acquired);
  });

  it.each([
    ['rollback to savepoint sp', true],
    ['ROLLBACK TO SAVEPOINT "sp"', true],
    ['rollback to sp', true],
    ['/* undo */ rollback to savepoint sp', true],
    ['-- undo\nrollback to savepoint sp', true],
    ['rollback transaction to savepoint sp', true],
    ['rollback work to sp', true],
    ['select 1; rollback to sp', true],
    ['; rollback to sp', true],
    // Any statement that says it: a false alarm costs one load.
    ["select 'rollback to savepoint sp'", true],
    ['release savepoint sp', false],
    ['select 1', false],
  ])('loads again after a hand-written %j while the transaction changed the schema: %s', async (statement, undone) => {
    const metadata = new SchemaMetadata('sqlite', 'default', false);
    const sent: string[] = [];
    const connection: DatabaseConnection = {
      async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
        sent.push(query.sql);

        return { rows: [] };
      },
      async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {},
    };
    const driver = new MarmeonDriver(
      {
        init: async () => {},
        acquireConnection: async () => connection,
        releaseConnection: async () => {},
        beginTransaction: async () => {},
        commitTransaction: async () => {},
        rollbackTransaction: async () => {},
        destroy: async () => {},
      },
      { name: 'default', driver: 'sqlite', target: 'fake', metadata },
    );
    const acquired = await driver.acquireConnection();

    await driver.beginTransaction(acquired, {});
    await acquired.executeQuery(
      new Kysely<any>({ dialect: new SqliteDialect({ database: async () => ({}) as never }) }).schema
        .createTable('x')
        .addColumn('id', 'integer')
        .compile(),
    );
    await metadata.refresh(connection, acquired);
    await acquired.executeQuery(CompiledQuery.raw(statement));
    const before = sent.length;

    await metadata.refresh(connection, acquired);
    expect(sent.length > before).toBe(undone);
    await driver.rollbackTransaction(acquired);
    await driver.releaseConnection(acquired);
  });

  it('takes DDL for a schema change and a write to a table for none', () => {
    const builder = new Kysely<any>({ dialect: new SqliteDialect({ database: async () => ({}) as never }) });

    expect(changesSchema(builder.schema.createTable('x').addColumn('id', 'integer').toOperationNode())).toBe(true);
    expect(changesSchema(builder.schema.dropTable('x').toOperationNode())).toBe(true);
    expect(changesSchema(builder.insertInto('users').values({ name: 'a' }).toOperationNode())).toBe(false);
    expect(changesSchema(builder.deleteFrom('migrations').toOperationNode())).toBe(false);
  });

  describe('a load on another connection that does not finish', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** Whether `work` has finished, once every callback that is due has run. */
    const finished = async (work: Promise<unknown>) => {
      let done = false;

      void work.then(
        () => (done = true),
        () => (done = true),
      );
      await vi.advanceTimersByTimeAsync(0);

      return done;
    };

    it('is waited for until it is a second old, then the caller loads on its own connection', async () => {
      const metadata = new SchemaMetadata('sqlite', 'default', false);
      const reads = { count: 0 };

      void metadata.refresh(catalog('stuck', never));
      const other = metadata.refresh(catalog('own', undefined, reads));

      await vi.advanceTimersByTimeAsync(999);
      expect(reads.count).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(await finished(other)).toBe(true);
      expect(reads.count).toBeGreaterThan(0);
      expect(metadata.columns.get('t')).toEqual(['own']);
      expect(metadata.fresh).toBe(true);
    });

    it('is not waited for by a caller that comes when it is already a second old', async () => {
      const metadata = new SchemaMetadata('sqlite', 'default', false);

      void metadata.refresh(catalog('stuck', never));
      await vi.advanceTimersByTimeAsync(1000);

      expect(await finished(metadata.refresh(catalog('own')))).toBe(true);
      expect(metadata.columns.get('t')).toEqual(['own']);
    });

    it('is waited for without a limit by a caller on the connection it runs on', async () => {
      const metadata = new SchemaMetadata('sqlite', 'default', false);
      const { gate: slow, open } = gate();
      const owner = {};
      const reads = { count: 0 };
      const starter = metadata.refresh(catalog('first', slow), owner);
      const same = metadata.refresh(catalog('second', undefined, reads), owner);

      await vi.advanceTimersByTimeAsync(5000);
      expect(reads.count).toBe(0);
      open();
      await starter;
      await same;
      expect(reads.count).toBe(0);
      expect(metadata.columns.get('t')).toEqual(['first']);
    });

    it('is taken over by one of two waiting callers, and the other uses its result', async () => {
      const metadata = new SchemaMetadata('sqlite', 'default', false);
      const reads = { one: { count: 0 }, two: { count: 0 } };

      void metadata.refresh(catalog('stuck', never));
      const one = metadata.refresh(catalog('one', undefined, reads.one));
      const two = metadata.refresh(catalog('two', undefined, reads.two));

      await vi.advanceTimersByTimeAsync(1000);
      expect(await finished(Promise.all([one, two]))).toBe(true);
      expect(reads.one.count).toBeGreaterThan(0);
      expect(reads.two.count).toBe(0);
      expect(metadata.columns.get('t')).toEqual(['one']);
    });

    /** A load on `old` that is held, and one a second later that took over, on `new`. */
    async function overtaken(older: DatabaseConnection, newer: DatabaseConnection, between?: (m: SchemaMetadata) => void) {
      const metadata = new SchemaMetadata('sqlite', 'default', false);
      const first = metadata.refresh(older);

      first.catch(() => undefined);
      between?.(metadata);
      await vi.advanceTimersByTimeAsync(1000);
      const second = metadata.refresh(newer);

      second.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(0);

      return { metadata, first, second };
    }

    it('keeps the facts of the newer load when the older one finishes after it', async () => {
      const { gate: slow, open } = gate();
      const { metadata, first, second } = await overtaken(catalog('old', slow), catalog('new'));

      await second;
      open();
      await first;
      expect(metadata.columns.get('t')).toEqual(['new']);
      expect(metadata.fresh).toBe(true);
    });

    it('makes the metadata fresh when the older load finishes first with no change since, while the newer one still hangs', async () => {
      const { gate: slow, open } = gate();
      const older = { count: 0 };
      const { metadata, first, second } = await overtaken(catalog('old', slow, older), catalog('new', never));
      const reads = { count: 0 };

      open();
      expect(await finished(first)).toBe(true);
      // One load: what it read counts, so its starter does not read again.
      expect(older.count).toBe(await oneLoad());
      expect(await finished(second)).toBe(false);
      expect(metadata.fresh).toBe(true);
      expect(metadata.columns.get('t')).toEqual(['old']);
      expect(await finished(metadata.refresh(catalog('third', undefined, reads)))).toBe(true);
      expect(reads.count).toBe(0);
    });

    it('does not make the metadata fresh with an older load that a change came after', async () => {
      const { gate: slow, open } = gate();
      const { metadata, first } = await overtaken(catalog('old', slow), catalog('new', never), (m) => m.invalidate());

      open();
      // The first load finished; its starter looks again and waits for the newer one.
      expect(await finished(first)).toBe(false);
      expect(metadata.columns.get('t')).toEqual(['old']);
      expect(metadata.fresh).toBe(false);
    });

    it('keeps the view of a transaction that changes the schema when a load that took over finishes after it', async () => {
      const metadata = new SchemaMetadata('sqlite', 'default', false);
      const { gate: slow, open } = gate();
      const { gate: slower, open: openOther } = gate();
      const changing = {};

      metadata.hold(changing);
      const own = metadata.refresh(catalog('own', slow), changing);

      await vi.advanceTimersByTimeAsync(1000);
      const other = metadata.refresh(catalog('committed', slower));

      open();
      await own;
      openOther();
      await other;
      expect(metadata.columns.get('t')).toEqual(['own']);
    });

    it('does not take an overtaken load for the view of its connection', async () => {
      const metadata = new SchemaMetadata('sqlite', 'default', false);
      const { gate: slow, open } = gate();
      const changing = {};
      const overtakenLoad = metadata.refresh(catalog('old', slow), changing);

      metadata.hold(changing);
      await vi.advanceTimersByTimeAsync(1000);
      await metadata.refresh(catalog('theirs'), {});
      open();
      await overtakenLoad;
      await metadata.settle(catalog('mine'), changing, { limit: 100, name: 'default' });
      expect(metadata.columns.get('t')).toEqual(['mine']);
    });

    it('keeps the projection of the newer load of a managed connection when the older one finishes after it', async () => {
      const { gate: slow, open } = gate();
      const [older, newer] = [{ ...emptyProjection }, { ...emptyProjection }];
      let projections = 0;
      let comparisons = 0;
      const metadata = new SchemaMetadata('sqlite', 'other', true, {
        projection: async () => (++projections === 1 ? older : newer),
        follow: async () => {
          if (++comparisons === 1) await slow;
        },
      });
      const first = metadata.refresh(fake());

      await vi.advanceTimersByTimeAsync(1000);
      await metadata.refresh(fake());
      open();
      await first;
      expect(metadata.projection).toBe(newer);
    });

    it('stays fresh when the older load fails after the newer one succeeded: only its starter gets the error', async () => {
      const { gate: failing, open } = gate();
      const older = unreadableConnection(failing, () => new Error('the older load failed'), { count: 0 });
      const { metadata, first, second } = await overtaken(older, catalog('new'));
      const reads = { count: 0 };

      await second;
      open();
      await expect(first).rejects.toThrow('the older load failed');
      expect(metadata.fresh).toBe(true);
      await metadata.refresh(catalog('third', undefined, reads));
      expect(reads.count).toBe(0);
    });

    it('does not fail a caller that still waited for the older load when that fails while the newer one is pending', async () => {
      const metadata = new SchemaMetadata('sqlite', 'default', false);
      const { gate: failing, open: fail } = gate();
      const { gate: slow, open } = gate();
      const older = unreadableConnection(failing, () => new Error('the older load failed'), { count: 0 });
      const starter = metadata.refresh(older);

      starter.catch(() => undefined);
      // The same connection: waits for the older load however old it gets.
      const waiter = metadata.refresh(older);

      waiter.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1000);
      const newer = metadata.refresh(catalog('new', slow));

      fail();
      await expect(starter).rejects.toThrow('the older load failed');
      expect(await finished(waiter)).toBe(false);
      open();
      await newer;
      await waiter;
      expect(metadata.fresh).toBe(true);
    });

    it('does not refuse a ready connection when the older comparison of a managed one refuses late', async () => {
      const { gate: slow, open } = gate();
      let comparisons = 0;
      const follow = async () => {
        if (++comparisons > 1) return;
        await slow;
        throw new MigrationStateError('pending', 'other', 'pending', ['2026_01_01_000000_new']);
      };
      const metadata = new SchemaMetadata('sqlite', 'other', true, { projection: async () => emptyProjection, follow });
      const first = metadata.refresh(fake());

      first.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1000);
      await metadata.refresh(fake());
      expect(metadata.ready).toBe(true);
      open();
      await first;
      await metadata.refresh(fake());
      expect(metadata.ready).toBe(true);
      expect(metadata.fresh).toBe(true);
    });

    it('reports migrations the code does not know once, not again from the older comparison', async () => {
      const { gate: slow, open } = gate();
      const reported: (readonly string[])[] = [];
      /** A database whose record of migrations names one the code does not have. */
      const recorded = (held?: Promise<void>): DatabaseConnection => ({
        async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
          if (query.sql.includes('lower(p.type)')) {
            await held;

            return {
              rows: ['batch', 'checksum', 'id', 'module', 'name'].map((column) => ({
                table_name: 'migrations',
                column_name: column,
                type: 'text',
                nullable: 0,
              })) as R[],
            };
          }

          return { rows: query.sql.startsWith('select name from') ? ([{ name: 'unknown' }] as R[]) : [] };
        },
        async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {},
      });
      const metadata = new SchemaMetadata('sqlite', 'default', true, {
        projection: async () => emptyProjection,
        ahead: (migrations) => void reported.push(migrations),
      });
      const first = metadata.refresh(recorded(slow));

      await vi.advanceTimersByTimeAsync(1000);
      await metadata.refresh(recorded());
      open();
      await first;
      expect(reported).toEqual([['unknown']]);
    });
  });

  /** How often one load reads. */
  const oneLoad = async () => {
    const reads = { count: 0 };

    await new SchemaMetadata('sqlite', 'default', false).refresh(catalog('c', undefined, reads));

    return reads.count;
  };

  it('loads again when a transaction changes the schema while a load runs', async () => {
    const metadata = new SchemaMetadata('sqlite', 'default', false);
    const { gate: slow, open } = gate();
    const reads = { count: 0 };
    const loading = metadata.refresh(catalog('c', slow, reads));

    metadata.hold({});
    open();
    await loading;
    expect(reads.count).toBe(2 * (await oneLoad()));
  });

  it('loads again when a transaction that changed the schema ends while a load runs', async () => {
    const metadata = new SchemaMetadata('sqlite', 'default', false);
    const { gate: slow, open } = gate();
    const reads = { count: 0 };
    const changing = {};

    metadata.hold(changing);
    const loading = metadata.refresh(catalog('c', slow, reads));

    metadata.release(changing);
    open();
    await loading;
    expect(reads.count).toBe(2 * (await oneLoad()));
  });

  describe('through the driver, outside a transaction', () => {
    /** Hands out a connection of its own each time; while `failing`, a read of the columns fails once the gate opens. */
    function failingDriver() {
      const { gate: slow, open } = gate();
      const state = { failing: false, reads: 0 };
      const connection = (): DatabaseConnection => ({
        async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
          if (query.sql.includes('lower(p.type)') && state.failing) {
            state.reads++;
            await slow;
            throw new Error('the catalog is unreadable');
          }

          return { rows: [] };
        },
        async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {},
      });
      const metadata = new SchemaMetadata('sqlite', 'default', false);
      // As `pgsql`: several connections, no lock that lets one caller at a time through.
      const driver = new MarmeonDriver(
        {
          init: async () => {},
          acquireConnection: async () => connection(),
          releaseConnection: async () => {},
          beginTransaction: async () => {},
          commitTransaction: async () => {},
          rollbackTransaction: async () => {},
          destroy: async () => {},
        },
        {
          name: 'default',
          driver: 'pgsql',
          target: 'fake',
          metadata,
          deferred: { deferred: () => true, resolve: (query) => query },
        },
      );

      return { driver, metadata, state, open };
    }

    const oneErrorFromOneRead = async (works: Promise<unknown>[], state: { reads: number }, open: () => void) => {
      const settled = Promise.allSettled(works);

      // Both are waiting for the load before it fails.
      await new Promise((resolve) => setImmediate(resolve));
      open();
      const [first, second] = (await settled) as PromiseRejectedResult[];

      expect(first!.reason).toMatchObject({ message: 'the catalog is unreadable' });
      expect(second!.reason).toBe(first!.reason);
      expect(state.reads).toBe(1);
    };

    it('fails two connections that are handed out with the error of one load', async () => {
      const { driver, state, open } = failingDriver();

      state.failing = true;
      await oneErrorFromOneRead([driver.acquireConnection(), driver.acquireConnection()], state, open);
    });

    it('fails two statements that need the schema on two connections with the error of one load', async () => {
      const { driver, metadata, state, open } = failingDriver();
      const [one, two] = [await driver.acquireConnection(), await driver.acquireConnection()];

      metadata.invalidate();
      state.failing = true;
      const query = CompiledQuery.raw('select 1');

      await oneErrorFromOneRead([one.executeQuery(query), two.executeQuery(query)], state, open);
    });
  });

  it('is stale after a schema change has run — also when it was loaded again while the change was under way', async () => {
    const metadata = new SchemaMetadata('sqlite', 'default', false);
    const { gate: slow, open } = gate();
    const ddl = new Kysely<any>({ dialect: new SqliteDialect({ database: async () => ({}) as never }) }).schema
      .createTable('x')
      .addColumn('id', 'integer')
      .compile();
    const connection = fake({ sql: ddl.sql, gate: slow });
    const driver = new MarmeonDriver(
      {
        init: async () => {},
        acquireConnection: async () => connection,
        releaseConnection: async () => {},
        beginTransaction: async () => {},
        commitTransaction: async () => {},
        rollbackTransaction: async () => {},
        destroy: async () => {},
      },
      { name: 'default', driver: 'sqlite', target: 'fake', metadata },
    );
    const acquired = await driver.acquireConnection();
    const running = acquired.executeQuery(ddl);

    await metadata.refresh(fake()); // another connection loads meanwhile — before the table exists
    expect(metadata.fresh).toBe(true);
    open();
    await running;
    expect(metadata.fresh).toBe(false);
    await driver.releaseConnection(acquired);
  });
});

/** The first statement a load sends (to hold it there). */
async function firstCatalogQuery(): Promise<string> {
  const sent: string[] = [];

  await new SchemaMetadata('sqlite', 'default', false).refresh({
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      sent.push(query.sql);

      return { rows: [] };
    },
    async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {},
  });

  return sent[0]!;
}

describe('SQLite connections', () => {
  it('enforce foreign keys', async () => {
    const connections = new Connections({
      connections: { default: { driver: 'sqlite', database: ':memory:' } },
      root,
      logger: silent,
    });

    try {
      const row = await sql<{ foreign_keys: number }>`pragma foreign_keys`.execute(connections.get());

      expect(row.rows).toEqual([{ foreign_keys: 1 }]);
    } finally {
      await connections.destroy();
    }
  });
});

describe('isRawSchemaChange', () => {
  it('classifies a literal of ten megabytes without overflowing the regex stack', () => {
    expect(isRawSchemaChange(`select '${'a'.repeat(10_000_000)}'`)).toBe(false);
    expect(isRawSchemaChange(`select '${"b''".repeat(5_000_000)}'; drop table x`)).toBe(true);
  });

  it('recognizes a statement that starts with create, alter or drop', () => {
    expect(isRawSchemaChange('ALTER TABLE users ADD COLUMN x integer')).toBe(true);
    expect(isRawSchemaChange('  \n create index i on users (name)')).toBe(true);
    expect(isRawSchemaChange('/* note */ -- more\n drop table users')).toBe(true);
    expect(isRawSchemaChange('select 1; drop table users')).toBe(true);
  });

  it('ignores the words anywhere else', () => {
    expect(isRawSchemaChange('select 1')).toBe(false);
    expect(isRawSchemaChange("select 'drop table x'")).toBe(false);
    expect(isRawSchemaChange('select "alter" from t')).toBe(false);
    expect(isRawSchemaChange('/* create */ select 1')).toBe(false);
    expect(isRawSchemaChange('-- drop\nselect 1')).toBe(false);
    expect(isRawSchemaChange('with created as (select 1) select * from created')).toBe(false);
    expect(isRawSchemaChange('select dropped, altered, creates from t')).toBe(false);
    expect(isRawSchemaChange('select $q$ ; drop table x $q$')).toBe(false);
    expect(isRawSchemaChange(`select $${'t'.repeat(200)}$ ; drop table x $${'t'.repeat(200)}$`)).toBe(false);
    expect(isRawSchemaChange('select a$b$c from t; alter table t add c int')).toBe(true);
    expect(isRawSchemaChange('select $1; select $tag$a$tag$; drop table x')).toBe(true);
  });
});
