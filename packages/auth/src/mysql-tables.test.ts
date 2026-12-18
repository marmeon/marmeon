import { ConsoleLogger, errorCodeOf, type Logger } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, sql } from '@marmeon/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshMysqlDatabase, migratedConnections, MYSQL_URL } from './__fixtures__/databases.ts';
import { newAppKit } from './__fixtures__/kit.ts';
import type { AuthConfig } from './config.ts';
import { DatabaseEmailChanges } from './email-changes.ts';
import { DatabasePasswordResetTokens } from './password-reset.ts';
import { DatabaseSignIns } from './sign-ins.ts';
import { StoreTableCheck } from './store-drivers.ts';
import { DatabaseAccessTokens } from './tokens.ts';

const silent: Logger = Object.assign(new ConsoleLogger(), { debug() {}, info() {} });
const FUTURE = new Date('2036-01-01T00:00:00Z');
const WINDOW = { idleSeconds: 3600, maxSeconds: 86_400 };
const TOKEN = 'T'.repeat(43);
const SIGN_IN = 'a'.repeat(22);
const SELECTOR = 's'.repeat(22);
const ADDRESS = 'a@example.test';

/** The operations of one store that a case runs: a read and a write that reach the table, a run that proves the values, and the calls that only delete. */
interface Operations {
  read(): Promise<unknown>;
  write(): Promise<unknown>;
  /** Writes and reads back, and checks what comes back. */
  exercise(): Promise<void>;
  readonly deletes: readonly {
    readonly name: string;
    readonly run: () => Promise<unknown>;
    readonly removes: boolean;
    readonly clearsSelector?: true;
  }[];
}

/** One store: the table it needs without its unique key, the key as a clause of `create table`, a row to delete, and the operations. */
interface Case {
  readonly store: string;
  readonly table: string;
  /** What the message names as the migration of the default table. */
  readonly command: string;
  readonly columns: string;
  readonly key: { readonly clause: string; readonly columns: string; readonly drop: string } | undefined;
  readonly seed: string;
  /** The names of the calls of `deletes`, listed here because the operations need a connection that only exists once the suite runs. */
  readonly deleteNames: readonly string[];
  readonly make: (connections: Connections, table?: string) => Operations;
}

// The cases that need a MySQL server: they run when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`). Each database store checks its tables on its first use: that the table
// exists, is InnoDB and has the unique keys the store relies on. Nothing else is judged, so the tables of an app in any other form (UUID ids, a guard's prefix, no foreign key) pass.
describe.runIf(MYSQL_URL !== undefined)('the tables of the auth stores on MySQL', () => {
  const clock = new TestClock();
  const config = { tokenPrefix: 'mar' } as unknown as AuthConfig;
  let bad: Connections;
  let dropBad: () => Promise<void>;
  let kit: URL;
  const closers: (() => Promise<void>)[] = [];
  const db = () => bad.get<any>();
  const run = (statement: string) => sql.raw(statement).execute(db());
  const count = async (table: string) =>
    Number((await sql<{ n: number }>`select count(*) as n from ${sql.id(table)}`.execute(db())).rows[0]!.n);

  beforeAll(async () => {
    kit = newAppKit();
    clock.freeze(Date.now());
    const fresh = await freshMysqlDatabase();

    dropBad = fresh.drop;
    bad = new Connections({
      connections: { default: { driver: 'mysql', url: fresh.url, poolMax: 3 } },
      root: '/',
      logger: silent,
    });
  }, 60_000);
  afterAll(async () => {
    await bad.destroy();
    await dropBad();
    for (const close of closers) await close();
  }, 60_000);

  /** The message an operation is refused with. */
  const refusedWith = async (operation: () => Promise<unknown>): Promise<string> => {
    const error = await operation().then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(errorCodeOf(error)).toBe('D6');

    return (error as Error).message;
  };
  /** The statement a refusal tells the developer to run. */
  const statementOf = (message: string): string => {
    const found = /run (alter table [^;]+?)(?:;|\.$)/.exec(message);

    expect(found, message).not.toBeNull();

    return found![1]!;
  };

  const CASES: readonly Case[] = [
    {
      store: 'the sign-in store',
      table: 'sign_ins',
      deleteNames: ['end', 'endAll', 'endEveryone', 'prune', 'dropToken', 'forgetToken'],
      command: 'marmeon make:sign-ins-table',
      columns:
        'id varchar(22) not null primary key, user_id bigint not null, user_agent varchar(255) null, remember_selector varchar(32) null, remember_until timestamp null, signed_in_at timestamp null, last_seen_at timestamp null, created_at timestamp null, updated_at timestamp null, remember_validator_hash varchar(64) null, remember_previous_validator_hash varchar(64) null, remember_rotated_at timestamp null, remember_created_at timestamp null, remember_fingerprint varchar(64) null',
      key: undefined,
      seed: `insert into sign_ins (id, user_id, remember_selector, signed_in_at, last_seen_at, created_at, updated_at) values ('${SIGN_IN}', 1, '${SELECTOR}', '2000-01-01', '2000-01-01', '2000-01-01', '2000-01-01')`,
      make: (connections, table) => {
        const store = new DatabaseSignIns(connections, clock, table === undefined ? {} : { table });

        return {
          read: () => store.seen(1, SIGN_IN, false),
          write: () => store.create({ userId: 1, userAgent: undefined }),
          exercise: async () => {
            const id = await store.create({ userId: 1, userAgent: undefined });

            expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
            expect(await store.seen(1, id, false)).toBe(true);
            expect((await store.list(1, WINDOW)).map((row) => row.id)).toContain(id);
          },
          deletes: [
            { name: 'end', run: () => store.end(1, SIGN_IN), removes: true },
            { name: 'endAll', run: () => store.endAll(1), removes: true },
            { name: 'endEveryone', run: () => store.endEveryone(), removes: true },
            { name: 'prune', run: () => store.prune(WINDOW, 1), removes: true },
            { name: 'dropToken', run: () => store.dropToken(1, SIGN_IN), removes: false, clearsSelector: true },
            { name: 'forgetToken', run: () => store.forgetToken(`${SELECTOR}.${'v'.repeat(43)}`), removes: true },
          ],
        };
      },
    },
    {
      store: 'the password-reset store',
      table: 'password_reset_tokens',
      deleteNames: ['forget', 'forgetEveryone', 'prune'],
      command: 'marmeon make:auth',
      columns: 'email varchar(190) not null, token_hash varchar(64) not null, created_at timestamp null',
      key: { clause: 'unique key uk (email)', columns: 'email', drop: 'drop index uk' },
      seed: `insert into password_reset_tokens (email, token_hash, created_at) values ('${ADDRESS}', 'h', '2000-01-01')`,
      make: (connections, table) => {
        const store = new DatabasePasswordResetTokens(connections, clock, table === undefined ? {} : { table });

        return {
          read: () => store.consume(ADDRESS, TOKEN, 60),
          write: () => store.create(ADDRESS, 0),
          exercise: async () => {
            const created = await store.create(ADDRESS, 0);

            expect(created.ok).toBe(true);
            expect(await store.consume(ADDRESS, TOKEN, 60)).toMatchObject({ ok: false, error: { kind: 'invalid-token' } });
            expect(await store.consume(ADDRESS, (created as { value: string }).value, 60)).toMatchObject({ ok: true });
          },
          deletes: [
            { name: 'forget', run: () => store.forget(ADDRESS), removes: true },
            { name: 'forgetEveryone', run: () => store.forgetEveryone(), removes: true },
            { name: 'prune', run: () => store.prune(60), removes: true },
          ],
        };
      },
    },
    {
      store: 'the access-token store',
      table: 'personal_access_tokens',
      deleteNames: ['revoke', 'revokeAll', 'revokeEveryone', 'prune'],
      command: 'marmeon make:auth',
      columns:
        'id bigint not null auto_increment primary key, user_id bigint not null, name varchar(255) not null, token_hash varchar(64) not null, abilities json not null, last_used_at timestamp null, expires_at timestamp null, created_at timestamp null, updated_at timestamp null',
      key: { clause: 'unique key uk (token_hash)', columns: 'token_hash', drop: 'drop index uk' },
      seed: "insert into personal_access_tokens (user_id, name, token_hash, abilities, expires_at, created_at, updated_at) values (1, 'n', 'h', '[]', '2000-01-01', now(), now())",
      make: (connections, table) => {
        const store = new DatabaseAccessTokens(connections, config, clock, table === undefined ? {} : { table });

        return {
          read: () => store.list(1),
          write: () => store.create(1, 'cli', { abilities: ['*'], expiresIn: null }),
          exercise: async () => {
            const { plainText, token } = await store.create(1, 'cli', { abilities: ['*'], expiresIn: null });

            expect(token).toMatchObject({ name: 'cli', abilities: ['*'] });
            expect((await store.find(plainText))?.id).toBe(token.id);
            expect((await store.list(1)).map((row) => row.id)).toEqual([token.id]);
          },
          deletes: [
            { name: 'revoke', run: () => store.revoke(1, 1), removes: true },
            { name: 'revokeAll', run: () => store.revokeAll(1), removes: true },
            { name: 'revokeEveryone', run: () => store.revokeEveryone(), removes: true },
            { name: 'prune', run: () => store.prune(), removes: true },
          ],
        };
      },
    },
    {
      store: 'the email-change store',
      table: 'email_changes',
      deleteNames: ['forget', 'forgetEveryone', 'prune'],
      command: 'marmeon make:auth',
      columns:
        'user_id bigint not null, email varchar(255) not null, token_hash varchar(64) not null, session_key varchar(64) null, expires_at timestamp null, created_at timestamp null',
      key: { clause: 'unique key uk (user_id)', columns: 'user_id', drop: 'drop index uk' },
      seed: `insert into email_changes (user_id, email, token_hash, session_key, expires_at, created_at) values (1, '${ADDRESS}', 'h', null, '2000-01-01', now())`,
      make: (connections) => {
        const store = new DatabaseEmailChanges(connections, clock);

        return {
          read: () => store.waiting(1),
          write: () => store.create(1, ADDRESS, FUTURE, null),
          exercise: async () => {
            const value = await store.create(1, ADDRESS, FUTURE, null);

            expect(typeof value).toBe('string');
            expect(await store.waiting(1)).toMatchObject({ email: ADDRESS });
            expect(await store.claim(1, value!, new Date(clock.now()))).toBe(ADDRESS);
          },
          deletes: [
            { name: 'forget', run: () => store.forget(1), removes: true },
            { name: 'forgetEveryone', run: () => store.forgetEveryone(), removes: true },
            { name: 'prune', run: () => store.prune(FUTURE), removes: true },
          ],
        };
      },
    },
  ];

  /** The table of `spec` made again in the database of the refusals: with its key (`withKey`) or without, in `engine`; and the `users` the email-change store joins. */
  const remake = async (spec: Case, withKey: boolean, engine = 'InnoDB', table = spec.table) => {
    await run(`drop table if exists \`${table}\``);
    await run(
      `create table \`${table}\` (${spec.columns}${withKey && spec.key ? `, ${spec.key.clause}` : ''}) engine = ${engine}`,
    );
    await run('drop table if exists users');
    await run('create table users (id bigint primary key, session_key varchar(64) null) engine = InnoDB');
    await run('insert into users (id, session_key) values (1, null)');
  };

  describe('a table the stores can run on', () => {
    it.each([
      ['the fixture migrations', 'fixture'],
      ['the starter kit migrations', 'kit'],
    ] as const)(
      'lets every store write and read back on %s',
      async (_name, which) => {
        const { connections, close } = await migratedConnections('mysql', which === 'kit' ? kit : undefined);

        closers.push(close);
        if (which === 'kit')
          await sql`insert into users (id, name, email, password, created_at, updated_at) values (1, 'Ada', 'ada@example.test', 'x', now(), now())`.execute(
            connections.get<any>(),
          );
        else await sql`insert into users (id, session_key) values (1, null)`.execute(connections.get<any>());

        for (const spec of CASES) await spec.make(connections).exercise();
      },
      60_000,
    );

    it('lets the access-token store run on a table with UUID ids', async () => {
      const { connections, close } = await migratedConnections(
        'mysql',
        new URL('./__fixtures__/uuid-migrations/', import.meta.url),
      );

      closers.push(close);
      const store = new DatabaseAccessTokens(connections, config, clock);
      const { plainText, token } = await store.create(1, 'cli', { abilities: ['*'], expiresIn: null });

      expect(typeof token.id).toBe('string');
      expect((await store.find(plainText))?.id).toBe(token.id);
      expect(await store.list(1)).toHaveLength(1);
    }, 60_000);

    it('lets the stores run on the tables of a guard with its own prefix', async () => {
      const { connections, close } = await migratedConnections('mysql', undefined, undefined, true);

      closers.push(close);
      const signIns = new DatabaseSignIns(connections, clock, { table: 'office_sign_ins' });
      const resets = new DatabasePasswordResetTokens(connections, clock, { table: 'office_password_reset_tokens' });
      const tokens = new DatabaseAccessTokens(connections, config, clock, {
        table: 'office_personal_access_tokens',
        guard: 'office',
      });
      const id = await signIns.create({ userId: 1, userAgent: undefined });
      const reset = await resets.create(ADDRESS, 0);
      const { plainText, token } = await tokens.create(1, 'cli', { abilities: ['*'], expiresIn: null });

      expect(await signIns.seen(1, id, false)).toBe(true);
      expect(reset.ok).toBe(true);
      expect(await resets.consume(ADDRESS, (reset as { value: string }).value, 60)).toMatchObject({ ok: true });
      expect((await tokens.find(plainText))?.id).toBe(token.id);
    }, 60_000);
  });

  describe.each(CASES.filter((spec) => spec.key))('$store without its unique key', (spec) => {
    const key = spec.key!;
    const refusal = new RegExp(`^\\[marmeon:D6\\] The table ${spec.table} has no unique index on ${key.columns}`);

    it('refuses both a read and a write, and writes no row', async () => {
      await remake(spec, false);
      const store = spec.make(bad);

      await expect(store.write()).rejects.toThrow(refusal);
      await expect(store.read()).rejects.toThrow(refusal);
      expect(await count(spec.table)).toBe(0);
    });

    it('runs once the statement of the message has made the key, on the same instance', async () => {
      await remake(spec, false);
      const store = spec.make(bad);
      const statement = statementOf(await refusedWith(() => store.write()));

      expect(statement).toBe(`alter table ${spec.table} add unique (\`${key.columns}\`)`);
      await run(statement);
      await store.write();
      expect(await count(spec.table)).toBe(1);
      await run(`delete from \`${spec.table}\``);
      await store.exercise();
    });

    it('does not check again once the table has passed, until a store is built anew', async () => {
      await remake(spec, true);
      const store = spec.make(bad);

      await store.read();
      await run(`alter table ${spec.table} ${key.drop}`);
      await store.write();
      expect(await count(spec.table)).toBe(1);
      await expect(spec.make(bad).write()).rejects.toThrow(refusal);
    });
  });

  describe.each(CASES)('$store on a table that is not InnoDB', (spec) => {
    const engine = new RegExp(
      `^\\[marmeon:D6\\] The table ${spec.table} uses the engine "MyISAM", not InnoDB, and ${spec.store} on MySQL needs InnoDB's transactions and row locks\\. To make it so, run alter table ${spec.table} engine = InnoDB\\.$`,
    );

    it('refuses before it writes or decides, and runs once the table is InnoDB', async () => {
      await remake(spec, true, 'MyISAM');
      const store = spec.make(bad);

      await expect(store.write()).rejects.toThrow(engine);
      await expect(store.read()).rejects.toThrow(engine);
      expect(await count(spec.table)).toBe(0);
      await run(statementOf(await refusedWith(() => store.write())));
      await store.write();
      expect(await count(spec.table)).toBe(1);
      await run(`delete from \`${spec.table}\``);
      await store.exercise();
    });
  });

  describe.each(CASES)('$store with its table missing', (spec) => {
    it('refuses with the migration that creates the table', async () => {
      await remake(spec, true);
      await run(`drop table \`${spec.table}\``);

      await expect(spec.make(bad).write()).rejects.toThrow(
        new RegExp(
          `^\\[marmeon:D6\\] The table ${spec.table} is missing, which ${spec.store} needs: run the migration of \`${spec.command}\` \\(marmeon migrate\\)\\.$`,
        ),
      );
    });
  });

  describe.each(CASES)('$store on a table it refuses', (spec) => {
    it.each(spec.deleteNames.map((name) => [name] as const))('still lets %s delete', async (name) => {
      // The table has no key (or, without one to drop, is MyISAM), so every call that writes or decides is refused.
      await remake(spec, false, spec.key ? 'InnoDB' : 'MyISAM');
      await run(spec.seed);
      const store = spec.make(bad);
      const entry = store.deletes.find((candidate) => candidate.name === name)!;

      await expect(store.write()).rejects.toThrow(/\[marmeon:D6\]/);
      await expect(entry.run()).resolves.not.toThrow();
      if (entry.removes) expect(await count(spec.table), `${name} removed the row`).toBe(0);
      if (entry.clearsSelector)
        expect(
          (await sql<{ s: string | null }>`select remember_selector as s from sign_ins`.execute(db())).rows,
          `${name} cleared the selector`,
        ).toEqual([{ s: null }]);
    });
  });

  it('names the migration that creates a table of another name, and judges a guard-prefixed table too', async () => {
    const spec = CASES.find((candidate) => candidate.table === 'password_reset_tokens')!;

    await remake(spec, true, 'MyISAM', 'office_resets');

    await expect(spec.make(bad, 'office_resets').write()).rejects.toThrow(
      /^\[marmeon:D6\] The table office_resets uses the engine "MyISAM"/,
    );
    await run('drop table office_resets');
    await expect(spec.make(bad, 'office_resets').write()).rejects.toThrow(
      /run the migration that creates it, for a package's table the one `marmeon publish` copies into the app \(marmeon migrate\)\./,
    );
  });

  describe('the first call of a store', () => {
    it('shares one check between calls that arrive together', async () => {
      const spec = CASES.find((candidate) => candidate.table === 'personal_access_tokens')!;
      let asked = 0;
      const check = new StoreTableCheck(bad, 'the access-token store', () => {
        asked++;

        return { tables: [{ table: spec.table, migration: 'a migration', unique: [] }], keep: true };
      });

      await remake(spec, true);
      await Promise.all([check.pass(), check.pass(), check.pass()]);
      await check.pass();
      expect(asked).toBe(1);
    });

    it('is not failed by the transaction of another caller that started the check and ended first', async () => {
      const { connections, close } = await migratedConnections('mysql');

      closers.push(close);
      let release!: () => void;
      let asked = 0;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const check = new StoreTableCheck(connections, 'the access-token store', async () => {
        // The first check waits here, so that its transaction is over before it queries; the second one does not wait.
        if (++asked === 1) await gate;

        return { tables: [{ table: 'personal_access_tokens', migration: 'a migration', unique: [] }], keep: true };
      });
      let first!: Promise<void>;

      await expect(
        connections.transaction(async () => {
          first = check.pass();
          first.catch(() => {});
          throw new Error('the first caller gives up');
        }),
      ).rejects.toThrow('the first caller gives up');
      const second = check.pass(); // another request, outside any transaction, joins the check that is still running

      release();

      await expect(second).resolves.toBeUndefined();
      await expect(first).rejects.toThrow(/transaction/i);
      expect(asked).toBe(2);
    }, 30_000);
  });
});
