import { isUniqueViolation, sql, uniqueViolationColumns, type Connections } from '@marmeon/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drivers, migratedConnections, migratorOf } from '../__fixtures__/databases.ts';

// Also runs on MySQL: the variable MARMEON_TEST_MYSQL_URL of `pnpm test:mysql`; this mention selects the file for it.

describe.each(drivers)('the social_accounts stub migration on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  /** Whether the table can be read: 1 when it can, 0 when the database has no such table. */
  const tables = async () => {
    try {
      await connections.get<any>().selectFrom('social_accounts').select('id').limit(1).execute();

      return 1;
    } catch {
      return 0;
    }
  };

  beforeAll(async () => {
    ({ connections, close } = await migratedConnections(driver));
  });
  afterAll(() => close());

  it.runIf(driver !== 'sqlite')(
    'runs down and up again through the Migrator, and the table comes back with both unique indexes',
    async () => {
      const migrator = migratorOf(connections);

      expect(await tables()).toBe(1);
      const down = await migrator.rollback({ steps: 1 });

      expect(down.map((run) => run.name)).toEqual(['0001_01_01_000000_create_social_accounts_table']);
      expect(await tables()).toBe(0);
      await migrator.migrate();
      expect(await tables()).toBe(1);
      const db = connections.get<any>();

      await db.insertInto('users').values({ id: 1 }).execute();
      const row = { user_id: 1, provider: 'github', provider_id: 'gh-1' };

      await db.insertInto('social_accounts').values(row).execute();
      // Both unique indexes are back: a second account at one provider and the same provider account of another user are each refused by the index that carries the rule.
      const violation = (values: object) =>
        db
          .insertInto('social_accounts')
          .values(values)
          .execute()
          .then(
            () => undefined,
            (error: unknown) => error,
          );
      const second = await violation({ ...row, provider_id: 'gh-2' });

      expect(isUniqueViolation(second)).toBe(true);
      expect(uniqueViolationColumns(second)).toContain('user_id');
      await db.insertInto('users').values({ id: 2 }).execute();
      const taken = await violation({ ...row, user_id: 2 });

      expect(isUniqueViolation(taken)).toBe(true);
      expect(uniqueViolationColumns(taken)).toContain('provider_id');
      expect(await db.selectFrom('social_accounts').select('id').execute()).toHaveLength(1);
      await db.deleteFrom('social_accounts').execute();
      await db.deleteFrom('users').execute();
    },
  );

  it.runIf(driver === 'mysql')(
    'compares the keys byte by byte: provider and provider_id are utf8mb4_0900_bin columns',
    async () => {
      const found = await sql<{
        name: string;
        collation: string;
      }>`select column_name as name, collation_name as collation from information_schema.columns where table_schema = database() and table_name = 'social_accounts' and column_name in ('provider', 'provider_id')`.execute(
        connections.get<any>(),
      );

      expect(found.rows.map((row) => `${row.name}:${row.collation}`).sort()).toEqual([
        'provider:utf8mb4_0900_bin',
        'provider_id:utf8mb4_0900_bin',
      ]);
    },
  );
});
