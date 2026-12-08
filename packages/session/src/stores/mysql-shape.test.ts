import { TestClock } from '@marmeon/core/testing';
import { sql } from '@marmeon/database';
import { describe, expect, it } from 'vitest';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { shapeRows } from '../__fixtures__/mysql-on-sqlite.ts';
import { databaseConnections, freshMysql, LIFETIME } from '../__fixtures__/stores.ts';
import { DatabaseSessionStore } from './database.ts';

// Runs when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`): the store takes the table exactly as the migration creates it, or refuses.
describe.runIf(process.env.MARMEON_TEST_MYSQL_URL !== undefined)(
  'the database session store on MySQL, with a table that differs from the migration',
  () => {
    const withTable = async (
      change: string[],
      work: (
        store: DatabaseSessionStore,
        run: (statement: string) => Promise<unknown>,
        rows: () => Promise<number>,
      ) => Promise<void>,
    ) => {
      const fresh = await freshMysql({ root: workspaceTempDir('marmeon-sessions-shape-app-') });
      const connections = databaseConnections({ driver: 'mysql', url: fresh.url, poolMax: 2 });

      try {
        const db = connections.get<any>();
        const run = (statement: string) => sql.raw(statement).execute(db);

        for (const statement of change) await run(statement);
        const rows = async () =>
          Number((await sql<{ n: string | number }>`select count(*) as n from sessions`.execute(db)).rows[0]!.n);

        await work(new DatabaseSessionStore({ db, driver: 'mysql' }, LIFETIME, new TestClock()), run, rows);
      } finally {
        await connections.destroy();
        await fresh.close();
      }
    };
    const write = (store: DatabaseSessionStore) =>
      store.write('shaped', 'data', { expectedVersion: undefined, lifetimeSeconds: LIFETIME });

    const refused = (name: string, change: string[], message: string, fix?: string, passesAfter = true) =>
      it(name, { timeout: 60_000 }, () =>
        withTable(change, async (store, run, rows) => {
          const error = await write(store).then(
            () => undefined,
            (failure: unknown) => failure as Error,
          );

          expect(error?.message).toContain('[marmeon:D6] The table sessions ');
          expect(error?.message).toContain(message);
          expect(await rows()).toBe(0);
          const statement = /To make it so, run (.+)\.$/.exec(error!.message)?.[1];

          expect(statement, error!.message).toBeDefined();
          if (fix) expect(statement).toBe(fix);
          await run(statement!);
          if (passesAfter) expect(await write(store)).toBe('written');
        }),
      );

    const BIN = 'collate utf8mb4_0900_bin';

    refused(
      'refuses an extra column',
      ['alter table sessions add column note text'],
      'has a column, note, that the migration does not create',
      'alter table sessions drop column `note`',
    );
    refused(
      'renames a column that differs from the migration only in case, never drops it',
      ['alter table sessions rename column payload to Payload'],
      'has the column Payload, which is the column payload of the migration under another case',
      'alter table sessions rename column `Payload` to `payload`',
    );
    refused(
      'refuses an id that may be null',
      [`alter table sessions drop primary key, modify id varchar(64) null ${BIN}`],
      'has the column id nullable, where the migration makes it not null',
      `alter table sessions modify \`id\` varchar(64) not null ${BIN}`,
      false,
    );
    refused(
      'refuses an id that is a char',
      [`alter table sessions modify id char(64) not null ${BIN}`],
      'has the column id with the type "char(64)", not "varchar(64)"',
      `alter table sessions modify \`id\` varchar(64) not null ${BIN}`,
    );
    refused(
      'refuses a user id of the collation utf8mb4_0900_ai_ci',
      ['alter table sessions modify user_id varchar(255) null collate utf8mb4_0900_ai_ci'],
      'has the column user_id with the collation "utf8mb4_0900_ai_ci"',
      `alter table sessions modify \`user_id\` varchar(255) null ${BIN}`,
    );
    refused(
      'refuses a further unique index on the user id, and names it',
      ['alter table sessions add unique index sessions_user_unique (user_id)'],
      'has a further unique index, sessions_user_unique, besides PRIMARY',
      'alter table sessions drop index `sessions_user_unique`',
    );
    refused(
      'refuses an id that is no unique index at all',
      ['alter table sessions drop primary key'],
      'has no unique index on id',
      'alter table sessions add primary key (`id`)',
    );
    refused(
      'refuses a key of two columns whose columns are whole',
      ['alter table sessions drop primary key, add primary key (id, last_activity)'],
      'has the unique index PRIMARY on more than one column (`id`, `last_activity`)',
      'alter table sessions drop primary key, add primary key (`id`)',
    );
    refused(
      'refuses an AUTO_INCREMENT primary key beside a unique id',
      [
        'alter table sessions drop primary key, add column seq bigint not null auto_increment primary key, add unique index sessions_id_unique (id)',
      ],
      'has the column seq, which is AUTO_INCREMENT',
      'alter table sessions drop column `seq`',
    );
    refused(
      'refuses an index the migration does not create',
      ['alter table sessions add index sessions_payload_index (payload(50))'],
      'has an index, sessions_payload_index, on `payload` (a prefix), that the migration does not create',
      'alter table sessions drop index `sessions_payload_index`',
    );
    refused(
      'refuses a table without an index the migration creates',
      ['alter table sessions drop index sessions_last_activity_index'],
      'has no index on last_activity, which the migration creates',
      'alter table sessions add index (`last_activity`)',
    );

    refused(
      'refuses a trigger, and names it',
      ["create trigger sessions_before_insert before insert on sessions for each row set new.payload = 'changed'"],
      'has the trigger sessions_before_insert',
      'drop trigger `sessions_before_insert`',
    );
    refused(
      'refuses a column of the table that carries an extra, and puts it right without dropping it',
      [`alter table sessions modify payload longtext not null ${BIN} invisible`],
      'has the column payload with the extra "INVISIBLE"',
      `alter table sessions modify \`payload\` longtext not null ${BIN}`,
    );

    refused(
      'refuses a foreign key of the user id, and names it',
      [
        'create table app_users (id varchar(255) character set utf8mb4 collate utf8mb4_0900_bin primary key)',
        'alter table sessions add constraint sessions_user_fk foreign key (user_id) references app_users (id) on delete set null',
      ],
      'has the foreign key sessions_user_fk, which points at app_users',
      'alter table `sessions` drop foreign key `sessions_user_fk`',
    );
    refused(
      'refuses a foreign key of another table onto the id, and drops it on the table that owns it',
      [
        'create table app_logins (session_id varchar(64) character set utf8mb4 collate utf8mb4_0900_bin not null, constraint app_logins_fk foreign key (session_id) references sessions (id))',
      ],
      'is the target of the foreign key app_logins_fk of app_logins',
      'alter table `app_logins` drop foreign key `app_logins_fk`',
    );
    refused(
      'refuses a version without its default',
      ['alter table sessions alter column version drop default'],
      'has the column version with the default none, where the migration has 1',
      `alter table sessions modify \`version\` int not null default 1`,
    );

    it('refuses a table of another engine than InnoDB', { timeout: 60_000 }, () =>
      withTable(
        ['alter table sessions drop index sessions_user_id_index, drop index sessions_last_activity_index, engine = MyISAM'],
        async (store, run, rows) => {
          const error = await write(store).then(
            () => undefined,
            (failure: unknown) => failure as Error,
          );

          expect(error?.message).toContain('[marmeon:D6] The table sessions uses the engine "MyISAM", not InnoDB');
          expect(await rows()).toBe(0);
          const statement = /To make it so, run (.+)\.$/.exec(error!.message)?.[1];

          expect(statement).toBe('alter table sessions engine = InnoDB');
          await run(statement!);
          await expect(write(store)).rejects.toThrow(/has no index on user_id/);
        },
      ),
    );

    it('refuses every method, the ones that only look', { timeout: 60_000 }, () =>
      withTable(['alter table sessions add column note text'], async (store) => {
        for (const call of [
          () => store.read('x'),
          () => store.destroy('x'),
          () => store.destroyUser('x'),
          () => store.gc(1),
          () => write(store),
          () => store.write('x', 'y', { expectedVersion: 1, lifetimeSeconds: LIFETIME }),
        ]) {
          await expect(call()).rejects.toThrow(/^\[marmeon:D6\]/);
        }
      }),
    );

    it(
      'is what the stub migration creates: the golden shape equals information_schema, exactly',
      { timeout: 60_000 },
      async () => {
        const fresh = await freshMysql({ root: workspaceTempDir('marmeon-sessions-shape-app-') });
        const connections = databaseConnections({ driver: 'mysql', url: fresh.url, poolMax: 1 });

        try {
          const db = connections.get<any>();
          const tables = sql`table_schema = database() and table_name = 'sessions'`;
          const actual = {
            tables: (
              await sql`select table_name as table_name, engine as engine from information_schema.tables where ${tables}`.execute(
                db,
              )
            ).rows,
            columns: (
              await sql`select table_name as table_name, column_name as column_name, column_type as column_type, character_set_name as character_set_name, collation_name as collation_name, is_nullable as is_nullable, extra as extra, column_default as column_default from information_schema.columns where ${tables}`.execute(
                db,
              )
            ).rows,
            statistics: (
              await sql`select table_name as table_name, index_name as index_name, non_unique as non_unique, seq_in_index as seq_in_index, column_name as column_name, sub_part as sub_part from information_schema.statistics where ${tables}`.execute(
                db,
              )
            ).rows,
          };
          const key = (row: object) => JSON.stringify(Object.values(row));

          for (const [part, sqlName] of [
            ['tables', 'tables'],
            ['columns', 'columns'],
            ['statistics', 'statistics'],
          ] as const) {
            expect(actual[part].map((row) => key(row as object)).sort(), part).toEqual(
              shapeRows(`information_schema.${sqlName}`)!
                .rows.map((row) => key(row))
                .sort(),
            );
          }
        } finally {
          await connections.destroy();
          await fresh.close();
        }
      },
    );
  },
);
