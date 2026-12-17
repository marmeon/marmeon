import { createApplication, Logger } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider, sql } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import { HttpError } from '@marmeon/router';
import { afterAll, describe, expect, it, onTestFinished } from 'vitest';
import { freshDirectory, removeDirectories } from './__fixtures__/disks.ts';
import { MemoryDisk } from './drivers/memory.ts';
import { freshMysql, mysqlConnections, mysqlUploads, uploadsMigrator } from './__fixtures__/mysql.ts';
import { around, deadlock } from './__fixtures__/statements.ts';
import { NO_TEMPORARY_URLS } from './temporary.ts';
import { StorageServiceProvider, UPLOADS_TABLE } from './index.ts';
import { TemporaryUploads, UPLOADS_TABLE_SHAPES, type TargetRequest } from './uploads/service.ts';
import type { TemporaryUpload } from './uploads/temporary-upload.ts';

const MB = 1024 * 1024;

// The cases that need a MySQL server: they run when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`).
describe.runIf(process.env.MARMEON_TEST_MYSQL_URL !== undefined)('temporary uploads on MySQL', () => {
  const drops: (() => Promise<void>)[] = [];

  afterAll(async () => {
    for (const drop of drops) await drop();
    removeDirectories();
  });

  // A database of its own per test, made in the test: a run without MySQL skips the suite and leaves nothing behind.
  async function setup(limits: Parameters<typeof mysqlUploads>[3] = {}) {
    const database = await freshMysql();

    drops.push(database.drop);
    const connections = mysqlConnections(database.url);

    onTestFinished(() => connections.destroy());
    const clock = new TestClock();

    clock.freeze();
    const disk = new MemoryDisk({
      name: 'uploads',
      visibility: 'private',
      url: undefined,
      temporaryUrls: NO_TEMPORARY_URLS,
      clock,
    });

    return { database, connections, clock, disk, uploads: mysqlUploads(connections, disk, clock, limits) };
  }

  const request = (session: string, size = 10): TargetRequest => ({
    route: 'avatar.update',
    field: 'avatar',
    rule: { maxBytes: 50 * MB, mime: undefined },
    session,
    name: 'a.png',
    size,
  });
  const idOf = (target: { token: string }) => target.token.slice(3, 39);
  const count = async (connections: Connections, where = sql`1 = 1`) =>
    Number(
      (
        await sql<{ n: string | number }>`select count(*) as n from ${sql.table(UPLOADS_TABLE)} where ${where}`.execute(
          connections.get<any>(),
        )
      ).rows[0]!.n,
    );

  it(
    'holds a session to maxOpen under 20 targets at once: exactly 5 rows and 15 answers of 429, no other error',
    { timeout: 120_000 },
    async () => {
      const { connections, uploads } = await setup({ maxOpen: 5 });
      const answers = await Promise.allSettled(Array.from({ length: 20 }, () => uploads.target(request('racing'))));
      const refused = answers.flatMap((answer) => (answer.status === 'rejected' ? [answer.reason as unknown] : []));

      for (const reason of refused) expect(reason).toBeInstanceOf(HttpError);
      expect(refused.map((reason) => (reason as HttpError).status)).toEqual(Array.from({ length: 15 }, () => 429));
      expect(answers.filter((answer) => answer.status === 'fulfilled')).toHaveLength(5);
      expect(await count(connections, sql`session = 'racing'`)).toBe(5);
    },
  );

  it('holds all sessions to maxOpenTotalBytes under targets at once', { timeout: 120_000 }, async () => {
    // Every open upload counts for at least 64 KiB: room for exactly three.
    const { connections, uploads } = await setup({ maxOpenTotalBytes: 3 * 64 * 1024 });
    const answers = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => uploads.target(request(`s${i % 4}`))));
    const refused = answers.flatMap((answer) => (answer.status === 'rejected' ? [answer.reason as unknown] : []));

    expect(refused.map((reason) => (reason as HttpError).status)).toEqual(Array.from({ length: 9 }, () => 429));
    expect(await count(connections)).toBe(3);
  });

  it(
    'counts the bytes of the open uploads as integers: a limit two uploads meet exactly holds, and one byte more is a 429',
    { timeout: 60_000 },
    async () => {
      // Above the 64 KiB every open upload counts for at least, so the sizes themselves are summed.
      const { connections, uploads } = await setup({ maxOpenBytes: 200_000 });

      await uploads.target(request('exact', 100_000));
      await uploads.target(request('exact', 100_000));
      await expect(uploads.target(request('exact', 100_000))).rejects.toMatchObject({ status: 429 });
      await uploads.target(request('over', 100_000));
      await expect(uploads.target(request('over', 100_001))).rejects.toMatchObject({ status: 429 });
      expect(await count(connections, sql`session = 'exact'`)).toBe(2);
      expect(await count(connections, sql`session = 'over'`)).toBe(1);
    },
  );

  it('answers a 429 with the time the first open upload that counts expires', { timeout: 60_000 }, async () => {
    const { uploads } = await setup({ maxOpen: 1 });

    await uploads.target(request('retry'));
    const error = await uploads.target(request('retry')).catch((caught: unknown) => caught as HttpError);

    expect(error).toMatchObject({ status: 429 });
    expect((error as HttpError).headers).toMatchObject({ 'retry-after': String(2 * 3600) });
  });

  it('lets exactly one of several consume() calls at once use the token up', { timeout: 60_000 }, async () => {
    const { uploads } = await setup();
    const id = idOf(await uploads.target(request('once')));
    const answers = await Promise.all(Array.from({ length: 8 }, () => uploads.consume(id)));

    expect(answers.filter(Boolean)).toHaveLength(1);
    expect(await uploads.consume(id)).toBe(false);
  });

  it(
    'compares a token byte by byte: another case of the id is no token, a number text is none either',
    { timeout: 60_000 },
    async () => {
      const { uploads } = await setup();
      const id = idOf(await uploads.target(request('exact')));

      expect(await uploads.consume(id.toUpperCase())).toBe(false);
      expect(await uploads.consume(`${id} `)).toBe(false);
      expect(await uploads.consume('0')).toBe(false);
      expect(await uploads.consume(id)).toBe(true);
    },
  );

  it('does not use a token up after it expired', { timeout: 60_000 }, async () => {
    const { uploads, clock } = await setup();
    const id = idOf(await uploads.target(request('late')));

    clock.travel({ hours: 3 });
    expect(await uploads.consume(id)).toBe(false);
  });

  it(
    'prune() deletes exactly the rows that expired unused or are old, and removes exactly their files',
    { timeout: 60_000 },
    async () => {
      const { connections, uploads, disk, clock } = await setup();
      const make = async (session: string) => {
        const id = idOf(await uploads.target(request(session)));

        await disk.put(id, new Blob(['x']).stream());

        return id;
      };
      const expiredUnused = await make('expired');

      clock.travel({ hours: 3 });
      const usedUp = await make('used');

      expect(await uploads.consume(usedUp)).toBe(true);
      // Older than `before`, unused and not expired: only the staging spares it.
      const staged = await make('staged');

      await connections.get<any>().updateTable(UPLOADS_TABLE).set({ route: 'staged:flow' }).where('id', '=', staged).execute();
      // Past the hour in which a used upload is spared (a store() may still be moving its file).
      clock.travel({ minutes: 61 });
      const before = clock.now() - 5 * 60_000;
      const fresh = await make('fresh');
      const outcome = await uploads.prune(before);

      expect(outcome).toMatchObject({ pruned: 2, failed: 0 });
      expect(outcome.elsewhere.size).toBe(0);
      const left = (await connections.get<any>().selectFrom(UPLOADS_TABLE).select('id').execute())
        .map((row: { id: string }) => row.id)
        .sort();

      expect(left).toEqual([fresh, staged].sort());
      for (const id of [expiredUnused, usedUp]) expect(await disk.exists(id), id).toBe(false);
      for (const id of [fresh, staged]) expect(await disk.exists(id), id).toBe(true);
    },
  );

  it('prune() while targets run loses no row but the pruned ones', { timeout: 60_000 }, async () => {
    const { connections, uploads, clock } = await setup();

    for (let i = 0; i < 30; i++) await uploads.target(request(`old${i}`));
    clock.travel({ hours: 3 });
    const [outcome, added] = await Promise.all([
      uploads.prune(clock.now() - 1000),
      Promise.all(Array.from({ length: 10 }, (_, i) => uploads.target(request(`new${i}`)))),
    ]);

    expect(outcome).toMatchObject({ pruned: 30, failed: 0 });
    expect(await count(connections)).toBe(added.length);
  });

  it(
    'prune() runs the delete of a row again that InnoDB picked as a deadlock victim, and removes exactly the rows and files that qualify',
    { timeout: 60_000 },
    async () => {
      const database = await freshMysql();

      drops.push(database.drop);
      const connections = mysqlConnections(database.url);

      onTestFinished(() => connections.destroy());
      const clock = new TestClock();

      clock.freeze();
      const disk = new MemoryDisk({
        name: 'uploads',
        visibility: 'private',
        url: undefined,
        temporaryUrls: NO_TEMPORARY_URLS,
        clock,
      });
      const deletes = { count: 0 };
      const uploads = mysqlUploads(
        connections,
        disk,
        clock,
        {},
        (db) =>
          around(db as never, {
            before(statement) {
              if (statement.startsWith('delete') && ++deletes.count === 2) throw deadlock();
            },
          }) as never,
      );
      const ids: string[] = [];

      for (let i = 0; i < 3; i++) {
        const id = idOf(await uploads.target(request(`s${i}`)));

        await disk.put(id, new Blob(['x']).stream());
        ids.push(id);
      }

      clock.travel({ hours: 3 });
      const keeper = idOf(await uploads.target(request('keeper')));

      await disk.put(keeper, new Blob(['x']).stream());
      expect(await uploads.prune(clock.now() - 1000)).toMatchObject({ pruned: 3, failed: 0 });
      // Three deletes and the one that ran again.
      expect(deletes.count).toBe(4);
      for (const id of ids) expect(await disk.exists(id), id).toBe(false);
      expect(await disk.exists(keeper)).toBe(true);
      expect(await count(connections)).toBe(1);
    },
  );

  /** A service whose statements pass through `hooks`, on a database of its own. */
  async function hooked(hooks: Parameters<typeof around>[1]) {
    const database = await freshMysql();

    drops.push(database.drop);
    const connections = mysqlConnections(database.url);

    onTestFinished(() => connections.destroy());
    const clock = new TestClock();

    clock.freeze();
    const disk = new MemoryDisk({
      name: 'uploads',
      visibility: 'private',
      url: undefined,
      temporaryUrls: NO_TEMPORARY_URLS,
      clock,
    });
    const uploads = mysqlUploads(connections, disk, clock, {}, (db) => around(db as never, hooks) as never);
    const make = async (session: string) => {
      const id = idOf(await uploads.target(request(session)));

      await disk.put(id, new Blob(['x']).stream());

      return id;
    };
    const rowIds = async () =>
      (await connections.get<any>().selectFrom(UPLOADS_TABLE).select('id').execute()).map((row: { id: string }) => row.id).sort();

    return { connections, clock, disk, uploads, make, rowIds };
  }

  it(
    'prune() that fails partway keeps the rows it did not finish marked, and the next prune finishes them',
    { timeout: 60_000 },
    async () => {
      const lock = { deletes: 0 };
      const { connections, uploads, make, rowIds, disk, clock } = await hooked({
        before(statement) {
          // A lock wait timeout is no deadlock: it is thrown, not tried again.
          if (statement.startsWith('delete') && ++lock.deletes === 2)
            throw Object.assign(new Error('Lock wait timeout exceeded'), { errno: 1205, sqlState: 'HY000' });
        },
      });
      const ids = [await make('a'), await make('b'), await make('c')];

      clock.travel({ hours: 3 });
      await expect(uploads.prune(clock.now())).rejects.toMatchObject({ errno: 1205 });
      // The first row and its file are gone; the second lost its file but keeps its row; the third waits with its file. None of the two rows resolves as a token.
      expect(await rowIds()).toHaveLength(2);
      expect(
        (await connections.get<any>().selectFrom(UPLOADS_TABLE).select(['field', 'consumed_at']).execute()).map(
          (row: { field: string; consumed_at: unknown }) => [row.field, row.consumed_at !== null],
        ),
      ).toEqual([
        [':pruning', true],
        [':pruning', true],
      ]);
      expect((await Promise.all(ids.map((id) => disk.exists(id)))).filter(Boolean)).toHaveLength(1);
      // A file that is gone already counts as deleted.
      expect(await uploads.prune(clock.now())).toMatchObject({ pruned: 2, failed: 0 });
      expect(await rowIds()).toEqual([]);
      for (const id of ids) expect(await disk.exists(id), id).toBe(false);
    },
  );

  it(
    'keep() makes the upload last for the minutes asked, and the minutes asked only up to the cap',
    { timeout: 60_000 },
    async () => {
      const { connections, uploads, clock } = await setup();
      const kept = async (minutes: number, wait?: { hours: number }) => {
        const contents = new TextEncoder().encode('a;b\n');
        const { token } = await uploads.target({
          ...request('keep', contents.byteLength),
          route: 'import.preview',
          field: 'file',
        });
        const id = idOf({ token });

        if (wait) clock.travel(wait);
        await uploads.receive(
          id,
          'keep',
          new ReadableStream({ start: (controller) => (controller.enqueue(contents), controller.close()) }),
          undefined,
        );
        const upload = await uploads.resolve(token, { session: 'keep', route: 'import.preview', field: 'file' });

        await (upload as TemporaryUpload).keep({ scope: 'flow', minutes });
        const { rows } = await sql<{
          expires_at: string;
          created_at: string;
        }>`select expires_at, created_at from ${sql.table(UPLOADS_TABLE)} where id = ${id}`.execute(connections.get<any>());

        return { expires: Number(rows[0]!.expires_at), created: Number(rows[0]!.created_at) };
      };
      const short = await kept(10);

      expect(short.expires).toBe(clock.now() + 10 * 60_000);
      // An hour passes between the target and the keep: without the cap the upload would last until created + 25 hours.
      const long = await kept(1440, { hours: 1 });

      expect(long.expires).toBe(long.created + 24 * 3_600_000);
      expect(long.expires).toBeLessThan(clock.now() + 1440 * 60_000);
    },
  );

  it('keeps a name with a NUL character out, and stores half of a surrogate pair as U+FFFD', { timeout: 60_000 }, async () => {
    const { connections, uploads } = await setup();

    await expect(uploads.target({ ...request('nul'), name: 'a\0.png' })).rejects.toMatchObject({ status: 400 });
    await uploads.target({ ...request('half'), name: '\ud83d.png' });
    const rows = await connections.get<any>().selectFrom(UPLOADS_TABLE).select('name').where('session', '=', 'half').execute();

    expect(rows).toEqual([{ name: '�.png' }]);
  });

  it('keeps a session apart from one that differs in case or by a trailing space', { timeout: 60_000 }, async () => {
    const { connections, uploads } = await setup({ maxOpen: 1 });

    await uploads.target(request('Session'));
    await uploads.target(request('session'));
    await uploads.target(request('session '));
    expect(await count(connections)).toBe(3);
  });

  it(
    'refuses a table whose session column compares loosely, before it writes anything, and works once it is put right',
    { timeout: 60_000 },
    async () => {
      const { connections, uploads } = await setup();

      await sql`alter table ${sql.table(UPLOADS_TABLE)} modify session varchar(64) not null collate utf8mb4_0900_ai_ci`.execute(
        connections.get<any>(),
      );
      const error = await uploads.target(request('loose')).then(
        () => undefined,
        (failure: unknown) => failure as Error,
      );

      expect(error?.message).toBe(
        '[marmeon:D6] The table temporary_uploads has the column session with the collation "utf8mb4_0900_ai_ci", not utf8mb4_0900_bin: another collation makes values that differ in case or trailing spaces one, ' +
          'and the uploads service on MySQL needs it exactly as the migration of `marmeon make:uploads-table` creates it. To make it so, run alter table temporary_uploads modify `session` varchar(64) not null collate utf8mb4_0900_bin.',
      );
      expect(await count(connections)).toBe(0);
      const statement = /To make it so, run (.+)\.$/.exec(error!.message)?.[1];

      expect(statement, error!.message).toBeDefined();
      await sql.raw(statement!).execute(connections.get<any>());
      await uploads.target(request('loose'));
      expect(await count(connections)).toBe(1);
    },
  );

  it('is what the stub migration creates: the golden shape equals information_schema, exactly', { timeout: 60_000 }, async () => {
    // The database's own default is not the binary collation: what the table has is what the Migrator gave it.
    const database = await freshMysql({ collation: 'utf8mb4_0900_ai_ci' });

    drops.push(database.drop);
    const connections = mysqlConnections(database.url);

    onTestFinished(() => connections.destroy());
    const db = connections.get<any>();
    const [shape] = UPLOADS_TABLE_SHAPES;
    const columns = (
      await sql<{
        column_name: string;
        column_type: string;
        character_set_name: string | null;
        collation_name: string | null;
        is_nullable: string;
        extra: string;
        column_default: string | null;
      }>`
        select column_name as column_name, column_type as column_type, character_set_name as character_set_name, collation_name as collation_name, is_nullable as is_nullable, extra as extra, column_default as column_default
        from information_schema.columns where table_schema = database() and table_name = ${UPLOADS_TABLE}`.execute(db)
    ).rows;

    expect(
      columns
        .map((row) => [
          row.column_name,
          row.column_type,
          row.character_set_name,
          row.collation_name,
          row.is_nullable,
          row.extra,
          row.column_default,
        ])
        .sort(),
    ).toEqual(
      shape!.columns
        .map((column) => [
          column.name,
          column.type,
          column.text ? 'utf8mb4' : null,
          column.text ? 'utf8mb4_0900_bin' : null,
          column.nullable ? 'YES' : 'NO',
          '',
          column.default ?? null,
        ])
        .sort(),
    );
    const engine = await sql<{
      engine: string;
    }>`select engine as engine from information_schema.tables where table_schema = database() and table_name = ${UPLOADS_TABLE}`.execute(
      db,
    );

    expect(engine.rows).toEqual([{ engine: 'InnoDB' }]);
    const statistics = (
      await sql<{ index_name: string; column_name: string; sub_part: number | null; non_unique: number | string }>`
        select index_name as index_name, column_name as column_name, sub_part as sub_part, non_unique as non_unique
        from information_schema.statistics where table_schema = database() and table_name = ${UPLOADS_TABLE} order by index_name, seq_in_index`.execute(
        db,
      )
    ).rows;
    const indexes = new Map<string, string[]>();

    for (const row of statistics) {
      expect(row.sub_part).toBeNull();
      // Only the primary key is unique.
      expect(Number(row.non_unique) === 0, row.index_name).toBe(row.index_name === 'PRIMARY');
      indexes.set(row.index_name, [...(indexes.get(row.index_name) ?? []), row.column_name]);
    }

    expect([...indexes].filter(([name]) => name === 'PRIMARY').map(([, parts]) => parts)).toEqual([[...shape!.unique]]);
    expect(
      [...indexes]
        .filter(([name]) => name !== 'PRIMARY')
        .map(([, parts]) => parts.join(','))
        .sort(),
    ).toEqual(
      shape!.indexes
        .map((index) =>
          (Array.isArray(index) ? (index as readonly string[]) : (index as { columns: readonly string[] }).columns).join(','),
        )
        .sort(),
    );
  });

  it('runs its migration up and down through the Migrator', { timeout: 60_000 }, async () => {
    const database = await freshMysql({ record: true });

    drops.push(database.drop);
    const connections = mysqlConnections(database.url, { managed: true, poolMax: 2 });

    onTestFinished(() => connections.destroy());
    const tables = async () =>
      (
        await sql<{
          name: string;
        }>`select table_name as name from information_schema.tables where table_schema = database() and table_name = ${UPLOADS_TABLE}`.execute(
          connections.get<any>(),
        )
      ).rows.map((row) => row.name);

    expect(await tables()).toEqual([UPLOADS_TABLE]);
    expect((await uploadsMigrator(connections).rollback({ steps: 1 })).length).toBe(1);
    expect(await tables()).toEqual([]);
    expect((await uploadsMigrator(connections).migrate()).length).toBe(1);
    expect(await tables()).toEqual([UPLOADS_TABLE]);
  });

  // The app selects MySQL itself: `DB_DRIVER=mysql` on the database of the test, and the provider builds the uploads store on the connection it makes.
  async function app() {
    const database = await freshMysql();

    drops.push(database.drop);
    const silent = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent } as unknown as Logger;
    const application = await createApplication(
      {
        root: freshDirectory(),
        discover: false,
        providers: [EncryptionServiceProvider, DatabaseServiceProvider, HttpServiceProvider, StorageServiceProvider],
      },
      {
        env: {
          APP_KEY: generateKey(),
          LOG_LEVEL: 'silent',
          DB_MANAGED: 'false',
          DB_DRIVER: 'mysql',
          DB_URL: database.url,
          UPLOADS_CONNECTION: 'default',
        },
        override: (container) => {
          container.instance(Logger, silent);
        },
      },
    );
    const connections = application.container.make(Connections);

    expect(connections.options().driver).toBe('mysql');

    return { application, connections };
  }

  it(
    'through the provider: a token used inside a transaction that rolls back is still used afterwards',
    { timeout: 60_000 },
    async () => {
      const { application, connections } = await app();

      await using _ = application;
      const uploads = application.container.make(TemporaryUploads);
      const { token } = await uploads.target(request('s'));
      const id = idOf({ token });

      await expect(
        connections.transaction(async () => {
          expect(await uploads.consume(id)).toBe(true);
          throw new Error('roll back');
        }),
      ).rejects.toThrow('roll back');
      expect(await uploads.consume(id)).toBe(false);
    },
  );

  it(
    'through the provider: 40 targets at once hold the default limit of 20 open uploads per session',
    { timeout: 120_000 },
    async () => {
      const { application, connections } = await app();

      await using _ = application;
      const uploads = application.container.make(TemporaryUploads);
      const answers = await Promise.allSettled(Array.from({ length: 40 }, () => uploads.target(request('racing'))));

      for (const answer of answers) if (answer.status === 'rejected') expect(answer.reason).toMatchObject({ status: 429 });
      const accepted = answers.filter((answer) => answer.status === 'fulfilled').length;

      expect(accepted).toBe(20);
      expect(await count(connections, sql`session = 'racing'`)).toBe(20);
    },
  );

  it(
    'through the provider: prune() deletes exactly the rows it should and removes exactly their files',
    { timeout: 60_000 },
    async () => {
      const { application, connections } = await app();

      await using _ = application;
      const uploads = application.container.make(TemporaryUploads);
      const make = async (session: string) => {
        const id = idOf(await uploads.target(request(session)));

        await uploads.disk.put(id, new Blob(['x']).stream());

        return id;
      };
      const [plain, used, expired, staged] = [
        await make('plain'),
        await make('used'),
        await make('expired'),
        await make('staged'),
      ] as [string, string, string, string];

      expect(await uploads.consume(used)).toBe(true);
      // Used long ago: a row used within the hour is spared (a store() may still be moving its file).
      await sql`update ${sql.table(UPLOADS_TABLE)} set consumed_at = 1 where id = ${used}`.execute(connections.get<any>());
      await sql`update ${sql.table(UPLOADS_TABLE)} set expires_at = 1 where id = ${expired}`.execute(connections.get<any>());
      await sql`update ${sql.table(UPLOADS_TABLE)} set route = 'staged:flow' where id = ${staged}`.execute(
        connections.get<any>(),
      );
      const left = async () =>
        (await sql<{ id: string }>`select id from ${sql.table(UPLOADS_TABLE)} order by id`.execute(connections.get<any>())).rows
          .map((row) => row.id)
          .sort();
      const files = async () =>
        (await Promise.all([plain, used, expired, staged].map(async (id) => ((await uploads.disk.exists(id)) ? id : []))))
          .flat()
          .sort();

      // Nothing is old: only the upload that expired unused goes.
      expect(await uploads.prune(0)).toMatchObject({ pruned: 1, failed: 0 });
      expect(await left()).toEqual([plain, used, staged].sort());
      expect(await files()).toEqual([plain, used, staged].sort());
      // Everything made so far is old: a kept upload that still waits stays.
      expect(await uploads.prune(Date.now() + 60_000)).toMatchObject({ pruned: 2, failed: 0 });
      expect(await left()).toEqual([staged]);
      expect(await files()).toEqual([staged]);
    },
  );

  it(
    'through the provider: keep() and staged() round-trip, the 24-hour cap holds, and another session finds nothing',
    { timeout: 60_000 },
    async () => {
      const { application, connections } = await app();

      await using _ = application;
      const uploads = application.container.make(TemporaryUploads);
      const contents = new TextEncoder().encode('a;b\n1;2\n');
      const { token } = await uploads.target({ ...request('s', contents.byteLength), route: 'import.preview', field: 'file' });
      const id = idOf({ token });

      await uploads.receive(
        id,
        's',
        new ReadableStream({ start: (controller) => (controller.enqueue(contents), controller.close()) }),
        undefined,
      );
      const upload = await uploads.resolve(token, { session: 's', route: 'import.preview', field: 'file' });

      expect(upload).toMatchObject({ id });
      await (upload as TemporaryUpload).keep({ scope: 'flow', minutes: 1440 });
      const staged = await uploads.staged('s', id, 'flow');

      expect(await staged!.bytes()).toEqual(contents);
      expect(await uploads.staged('other', id, 'flow')).toBeUndefined();
      const { rows } = await sql<{
        expires_at: string;
        created_at: string;
      }>`select expires_at, created_at from ${sql.table(UPLOADS_TABLE)} where id = ${id}`.execute(connections.get<any>());

      expect(Number(rows[0]!.expires_at)).toBeLessThanOrEqual(Number(rows[0]!.created_at) + 24 * 3_600_000);
      expect(await staged!.discard()).toBe(true);
      expect(await uploads.staged('s', id, 'flow')).toBeUndefined();
    },
  );
});
