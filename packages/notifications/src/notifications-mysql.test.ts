import { AsyncLocalStorage } from 'node:async_hooks';
import { TestClock } from '@marmeon/core/testing';
import { Connections, sql } from '@marmeon/database';
import { afterAll, describe, expect, it } from 'vitest';
import { freshMysql, notificationsMigrator, silent } from './__fixtures__/app.ts';
import { NOTIFICATION_PROOFS_SHAPES, NOTIFICATIONS_TABLE_SHAPES, NotificationStore } from './store.ts';
import { NotificationError } from './registry.ts';

// The cases that need a MySQL server: they run when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`). The contract of the store on every driver is in notifications.test.ts.
describe.runIf(process.env.MARMEON_TEST_MYSQL_URL !== undefined)('the notifications table on MySQL', () => {
  const opened: Connections[] = [];
  const drops: (() => Promise<void>)[] = [];
  const connect = (url: string, managed = false, poolMax = 3) => {
    const connections = new Connections({
      connections: { default: { driver: 'mysql', url, poolMax, managed }, inbox: { driver: 'mysql', url, poolMax, managed } },
      root: '/',
      logger: silent,
    });

    opened.push(connections);

    return connections;
  };

  afterAll(async () => {
    await Promise.all(opened.map((connections) => connections.destroy()));
    for (const drop of drops) await drop();
  });
  // Another database each, made in the test: a run without MySQL skips the suite and leaves nothing behind.
  const fresh = async (options: Parameters<typeof freshMysql>[0] = {}) => {
    const database = await freshMysql(options);

    drops.push(database.drop);

    return database;
  };

  const ada = { type: 'member', id: 'Ab' } as const;
  const lower = { type: 'member', id: 'ab' } as const;

  it('keeps recipients apart that differ in case or trailing spaces only', { timeout: 60_000 }, async () => {
    const { url } = await fresh();
    const store = new NotificationStore(connect(url), 'default', new TestClock());
    const id = crypto.randomUUID();

    await store.insert({ id, recipient: ada, type: 'shop.welcome', data: { code: 'a' } });
    for (const other of [lower, { type: 'member', id: 'Ab ' }, { type: 'Member', id: 'Ab' }]) {
      expect(await store.count(other), JSON.stringify(other)).toBe(0);
      expect(await store.list(other)).toEqual([]);
      expect(await store.markRead(other, id)).toBe(false);
      expect(await store.delete(other, id)).toBe(false);
      expect(await store.markAllRead(other)).toBe(0);
      expect(await store.deleteAll(other)).toBe(0);
    }

    expect(await store.count(ada)).toBe(1);
  });

  it(
    'refuses a recipient type that is a number, which MySQL would compare with every kind of recipient',
    { timeout: 60_000 },
    async () => {
      const { url } = await fresh();
      const connections = connect(url);
      const store = new NotificationStore(connections, 'default', new TestClock());

      await store.insert({ id: crypto.randomUUID(), recipient: ada, type: 'shop.welcome', data: {} });
      // Without the refusal `recipient_type = 0` is true for every text that does not start with a digit.
      expect(
        (
          await sql<{ n: string | number }>`select count(*) as n from notifications where recipient_type = ${0}`.execute(
            connections.get<any>(),
          )
        ).rows[0]!.n,
      ).toEqual(1);
      await expect(store.count({ type: 0, id: 'Ab' } as never)).rejects.toBeInstanceOf(NotificationError);
      await expect(store.deleteAll({ type: 0, id: 'Ab' } as never)).rejects.toBeInstanceOf(NotificationError);
      expect(await store.count(ada)).toBe(1);
    },
  );

  it(
    'refuses a table whose recipient column compares loosely, before any statement, and works once it is put right',
    { timeout: 60_000 },
    async () => {
      const { url } = await fresh();
      const connections = connect(url);

      await sql`alter table notifications modify recipient_id varchar(64) not null collate utf8mb4_0900_ai_ci`.execute(
        connections.get<any>(),
      );
      const store = new NotificationStore(connections, 'default', new TestClock());
      const error = await store.insert({ id: crypto.randomUUID(), recipient: ada, type: 'shop.welcome', data: {} }).then(
        () => undefined,
        (failure: unknown) => failure as Error,
      );

      expect(error?.message).toBe(
        '[marmeon:D6] The table notifications has the column recipient_id with the collation "utf8mb4_0900_ai_ci", not utf8mb4_0900_bin: another collation makes values that differ in case or trailing spaces one, ' +
          'and the database channel of notifications on MySQL needs it exactly as the migration of `marmeon make:notifications-table` creates it. To make it so, run alter table notifications modify `recipient_id` varchar(64) not null collate utf8mb4_0900_bin.',
      );
      expect(
        (await sql<{ n: string | number }>`select count(*) as n from notifications`.execute(connections.get<any>())).rows[0]!.n,
      ).toEqual(0);
      const statement = /To make it so, run (.+)\.$/.exec(error!.message)?.[1];

      expect(statement, error!.message).toBeDefined();
      await sql.raw(statement!).execute(connections.get<any>());
      await store.insert({ id: crypto.randomUUID(), recipient: ada, type: 'shop.welcome', data: {} });
      expect(await store.count(lower)).toBe(0);
    },
  );

  it(
    'refuses a table whose recipient kind compares loosely, with the reason, before any statement',
    { timeout: 60_000 },
    async () => {
      const { url } = await fresh();
      const connections = connect(url);

      await sql`alter table notifications modify recipient_type varchar(64) not null collate utf8mb4_0900_ai_ci`.execute(
        connections.get<any>(),
      );
      const store = new NotificationStore(connections, 'default', new TestClock());
      const error = await store.insert({ id: crypto.randomUUID(), recipient: ada, type: 'shop.welcome', data: {} }).then(
        () => undefined,
        (failure: unknown) => failure as Error,
      );

      expect(error?.message).toBe(
        '[marmeon:D6] The table notifications has the column recipient_type with the collation "utf8mb4_0900_ai_ci", not utf8mb4_0900_bin: another collation makes values that differ in case or trailing spaces one, ' +
          'and the database channel of notifications on MySQL needs it exactly as the migration of `marmeon make:notifications-table` creates it. To make it so, run alter table notifications modify `recipient_type` varchar(64) not null collate utf8mb4_0900_bin.',
      );
      expect(
        (await sql<{ n: string | number }>`select count(*) as n from notifications`.execute(connections.get<any>())).rows[0]!.n,
      ).toEqual(0);
    },
  );

  it.each(['default', 'inbox'])(
    'does not make a call inside a transaction wait for the table check of a call that waits for the connection it holds: %s',
    { timeout: 60_000 },
    async (connection) => {
      const { url } = await fresh();
      const connections = connect(url, false, 1);
      const store = new NotificationStore(connections, connection, new TestClock());
      const entered = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const inside = connections.transaction(
        async () => {
          entered.resolve();
          await started.promise;

          return store.count(ada);
        },
        { connection },
      );

      await entered.promise;
      const outside = store.count(ada); // starts the check, and waits for the one connection of the pool

      started.resolve();
      const timeout = new Promise<string>((resolve) => setTimeout(() => resolve('waited for the other check'), 15_000).unref());

      expect(await Promise.race([inside, timeout])).toBe(0);
      expect(await outside).toBe(0);
    },
  );

  it(
    'does not fail a call with the finished transaction of another call that started the check',
    { timeout: 60_000 },
    async () => {
      const { url } = await fresh();
      const connections = connect(url);
      const store = new NotificationStore(connections, 'default', new TestClock());
      // Work a transaction started and nobody waited for: it goes on in the call chain of a transaction that has ended.
      const leftBehind = await connections.transaction(async () => AsyncLocalStorage.snapshot());
      const first = leftBehind(() => store.count(ada));
      const second = store.count(ada);

      await expect(first).rejects.toThrow(/transaction/i);
      expect(await second).toBe(0);
    },
  );

  it('refuses a proofs table that differs, on first use', { timeout: 60_000 }, async () => {
    const { url } = await fresh();
    const connections = connect(url);

    await sql`alter table notification_delivery_proofs modify id char(36) not null collate utf8mb4_0900_ai_ci`.execute(
      connections.get<any>(),
    );
    const store = new NotificationStore(connections, 'default', new TestClock());

    await expect(store.keepsProofs()).rejects.toThrow(
      /^\[marmeon:D6\] The table notification_delivery_proofs has the column id with the collation "utf8mb4_0900_ai_ci"/,
    );
  });

  it('delivers without proofs when the table is missing', { timeout: 60_000 }, async () => {
    const { url } = await fresh({ proofs: false });
    const store = new NotificationStore(connect(url), 'default', new TestClock());

    expect(await store.keepsProofs()).toBe(false);
    await store.insert({ id: crypto.randomUUID(), recipient: ada, type: 'shop.welcome', data: {} });
    expect(await store.count(ada)).toBe(1);
  });

  it.each(['id', 'delivered_at'])(
    'refuses a proofs table without %s instead of taking it for a missing one',
    { timeout: 60_000 },
    async (column) => {
      const { url } = await fresh();
      const connections = connect(url);

      await sql`alter table notification_delivery_proofs drop column ${sql.id(column)}`.execute(connections.get<any>());
      const store = new NotificationStore(connections, 'default', new TestClock());

      await expect(store.keepsProofs()).rejects.toThrow(/^\[marmeon:D6\] The table notification_delivery_proofs /);
    },
  );

  const loosen = (connections: Connections, table: string) =>
    sql`alter table ${sql.id(table)} convert to character set utf8mb4 collate utf8mb4_0900_ai_ci`.execute(connections.get<any>());

  it('checks the notifications table although the check of the proofs table passed', { timeout: 60_000 }, async () => {
    const { url } = await fresh();
    const connections = connect(url);
    const store = new NotificationStore(connections, 'default', new TestClock());

    expect(await store.keepsProofs()).toBe(true);
    await loosen(connections, 'notifications');
    await expect(store.count(ada)).rejects.toThrow(/^\[marmeon:D6\] The table notifications /);
  });

  it('checks the proofs table although the check of the notifications table passed', { timeout: 60_000 }, async () => {
    const { url } = await fresh();
    const connections = connect(url);
    const store = new NotificationStore(connections, 'default', new TestClock());

    expect(await store.count(ada)).toBe(0);
    await loosen(connections, 'notification_delivery_proofs');
    await expect(store.keepsProofs()).rejects.toThrow(/^\[marmeon:D6\] The table notification_delivery_proofs /);
  });

  it.each([...NOTIFICATIONS_TABLE_SHAPES, ...NOTIFICATION_PROOFS_SHAPES])(
    '$table is what its stub migration creates: the golden shape equals information_schema, exactly',
    { timeout: 60_000 },
    async (shape) => {
      // The database's own default is not the binary collation: what the table has is what the Migrator gave it.
      const { url } = await fresh({ collation: 'utf8mb4_0900_ai_ci' });
      const db = connect(url).get<any>();
      const engine = await sql<{
        engine: string;
      }>`select engine as engine from information_schema.tables where table_schema = database() and table_name = ${shape.table}`.execute(
        db,
      );

      expect(engine.rows).toEqual([{ engine: 'InnoDB' }]);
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
        from information_schema.columns where table_schema = database() and table_name = ${shape.table}`.execute(db)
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
        shape.columns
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
      const statistics = (
        await sql<{
          index_name: string;
          non_unique: number | string;
          seq_in_index: number | string;
          column_name: string;
          sub_part: number | null;
        }>`
      select index_name as index_name, non_unique as non_unique, seq_in_index as seq_in_index, column_name as column_name, sub_part as sub_part
      from information_schema.statistics where table_schema = database() and table_name = ${shape.table} order by index_name, seq_in_index`.execute(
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

      expect([...indexes].filter(([name]) => name === 'PRIMARY').map(([, parts]) => parts)).toEqual([[...shape.unique]]);
      expect(
        [...indexes]
          .filter(([name]) => name !== 'PRIMARY')
          .map(([, parts]) => parts.join(','))
          .sort(),
      ).toEqual(
        shape.indexes
          .map((index) =>
            (Array.isArray(index) ? (index as readonly string[]) : (index as { columns: readonly string[] }).columns).join(','),
          )
          .sort(),
      );
    },
  );

  it('runs its migrations up and down through the Migrator', { timeout: 60_000 }, async () => {
    const { url } = await fresh({ record: true });
    const connections = connect(url, true);
    const tables = async () =>
      (
        await sql<{
          name: string;
        }>`select table_name as name from information_schema.tables where table_schema = database() and table_name like 'notification%' order by table_name`.execute(
          connections.get<any>(),
        )
      ).rows.map((row) => row.name);
    const both = ['notification_delivery_proofs', 'notifications'];

    expect(await tables()).toEqual(both);
    // One batch: `migrate` ran both, one step each takes back the later one first.
    expect((await notificationsMigrator(connections).rollback({ steps: 1 })).length).toBe(1);
    expect(await tables()).toEqual(['notifications']);
    expect((await notificationsMigrator(connections).rollback({ steps: 1 })).length).toBe(1);
    expect(await tables()).toEqual([]);
    expect((await notificationsMigrator(connections).migrate()).length).toBe(2);
    expect(await tables()).toEqual(both);
  });
});
