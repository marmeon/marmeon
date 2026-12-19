import { ConsoleLogger, errorCodeOf, type Logger } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, sql } from '@marmeon/database';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { freshMysqlDatabase, hashShapeMigrations, migratedConnections, MYSQL_URL } from './__fixtures__/databases.ts';
import { newAppKit } from './__fixtures__/kit.ts';
import type { AuthConfig } from './config.ts';
import { DatabaseEmailChanges } from './email-changes.ts';
import { PasskeyStore } from './passkeys/store.ts';
import { DatabasePasswordResetTokens } from './password-reset.ts';
import { DatabaseSignIns } from './sign-ins.ts';
import { StoreTableCheck } from './store-drivers.ts';
import { DatabaseAccessTokens } from './tokens.ts';
import { TwoFactorStore } from './two-factor/store.ts';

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
  let hashShape: URL;
  const db = () => bad.get<any>();
  const run = (statement: string) => sql.raw(statement).execute(db());
  const count = async (table: string) =>
    Number((await sql<{ n: number }>`select count(*) as n from ${sql.id(table)}`.execute(db())).rows[0]!.n);

  beforeAll(async () => {
    kit = newAppKit();
    hashShape = hashShapeMigrations();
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
        // A change holds only under the account's session key, and an account without one takes none.
        const create = async () => {
          await sql`update users set session_key = 'key-1' where id = 1`.execute(connections.get<any>());

          return store.create(1, ADDRESS, FUTURE, 'key-1');
        };

        return {
          read: () => store.waiting(1),
          write: create,
          exercise: async () => {
            const value = await create();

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

        onTestFinished(close);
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

      onTestFinished(close);
      const store = new DatabaseAccessTokens(connections, config, clock);
      const { plainText, token } = await store.create(1, 'cli', { abilities: ['*'], expiresIn: null });

      expect(typeof token.id).toBe('string');
      expect((await store.find(plainText))?.id).toBe(token.id);
      expect(await store.list(1)).toHaveLength(1);
    }, 60_000);

    it('lets the stores run on the tables of a guard with its own prefix', async () => {
      const { connections, close } = await migratedConnections('mysql', undefined, undefined, true);

      onTestFinished(close);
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

  describe.each(CASES.filter((spec) => spec.columns.includes(' primary key') && spec.columns.startsWith('id ')))(
    '$store on a table whose id is only an index',
    (spec) => {
      const why =
        spec.table === 'sign_ins'
          ? 'a sign-in is read, written and ended by its id, which must name one row'
          : 'a token is touched and revoked by its id, which must name one row';
      const message = `[marmeon:D6] The table ${spec.table} has no unique index on id, and ${spec.store} on MySQL needs one: ${why}. To make it so, run alter table ${spec.table} add unique (\`id\`); it fails while two rows share those values.`;
      const remakeWithPlainId = async () => {
        await run(`drop table if exists \`${spec.table}\``);
        await run(
          `create table \`${spec.table}\` (${spec.columns.replace(' primary key', '')}, key ix_id (id)${spec.key ? `, ${spec.key.clause}` : ''}) engine = InnoDB`,
        );
      };

      it('refuses with the exact message, writes no row, and runs once the statement of the message has been run', async () => {
        await remakeWithPlainId();
        const store = spec.make(bad);

        expect(await refusedWith(() => store.write())).toBe(message);
        expect(await refusedWith(() => store.read())).toBe(message);
        expect(await count(spec.table)).toBe(0);
        await run(statementOf(message));
        await store.write();
        expect(await count(spec.table)).toBe(1);
      });
    },
  );

  describe.each(CASES.filter((spec) => spec.columns.includes(' primary key') && spec.columns.startsWith('id ')))(
    '$store, a removal for one account, on a table where two accounts share an id',
    (spec) => {
      it('leaves the row of the other account', async () => {
        await run(`drop table if exists \`${spec.table}\``);
        await run(
          `create table \`${spec.table}\` (${spec.columns.replace(' primary key', '')}, key ix_id (id)${spec.key ? `, ${spec.key.clause}` : ''}) engine = InnoDB`,
        );
        await run(spec.seed);
        await run(
          spec.table === 'sign_ins'
            ? `insert into sign_ins (id, user_id, signed_in_at, last_seen_at, created_at, updated_at) values ('${SIGN_IN}', 2, '2000-01-01', '2000-01-01', '2000-01-01', '2000-01-01')`
            : "insert into personal_access_tokens (id, user_id, name, token_hash, abilities, created_at, updated_at) values (1, 2, 'n', 'other', '[]', now(), now())",
        );
        const store = spec.make(bad);
        const entry = store.deletes.find((candidate) => candidate.name === (spec.table === 'sign_ins' ? 'endAll' : 'revokeAll'))!;

        await entry.run();
        expect(
          (await sql<{ user_id: number }>`select user_id from ${sql.id(spec.table)}`.execute(db())).rows.map((row) =>
            Number(row.user_id),
          ),
        ).toEqual([2]);
      });
    },
  );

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

  describe('the two-factor and passkey stores', () => {
    const FIXTURE = new URL('./__fixtures__/migrations/', import.meta.url);
    const passkey = (credentialId: string) => ({
      userId: 1,
      userHandle: 'h'.repeat(43),
      credentialId,
      publicKey: 'pk',
      algorithm: -7,
      signCount: 0,
      transports: ['internal'],
      aaguid: '0'.repeat(36),
      backupEligible: false,
      backedUp: false,
      name: 'key',
    });
    /** A migrated database with the account 1: the fixture's passkey tables (no hash), the same with the hash (`hash`), or the kit's. */
    const migrated = async (which: 'fixture' | 'hash' | 'kit') => {
      const { connections, close } = await migratedConnections('mysql', { fixture: FIXTURE, hash: hashShape, kit }[which]);

      onTestFinished(close);
      if (which === 'kit')
        await sql`insert into users (id, name, email, password, created_at, updated_at) values (1, 'Ada', 'ada@example.test', 'x', now(), now())`.execute(
          connections.get<any>(),
        );
      else await sql`insert into users (id, session_key) values (1, null)`.execute(connections.get<any>());

      return connections;
    };
    const stores = (connections: Connections) => ({
      twoFactor: new TwoFactorStore(connections, clock),
      passkeys: new PasskeyStore(connections, clock),
    });
    const rows = async (connections: Connections, table: string) =>
      Number((await sql<{ n: number }>`select count(*) as n from ${sql.id(table)}`.execute(connections.get<any>())).rows[0]!.n);
    /** The name of the unique index that covers only `column` of `table`. */
    const uniqueOn = async (connections: Connections, table: string, column: string) => {
      const found = (
        await sql<{ Key_name: string; Column_name: string; Non_unique: number }>`show index from ${sql.id(table)}`.execute(
          connections.get<any>(),
        )
      ).rows.filter((row) => row.Column_name === column && Number(row.Non_unique) === 0);

      expect(found, `a unique index on ${table}.${column}`).toHaveLength(1);

      return found[0]!.Key_name;
    };
    const dropUnique = async (connections: Connections, table: string, column: string) => {
      await sql
        .raw(`alter table \`${table}\` drop index \`${await uniqueOn(connections, table, column)}\``)
        .execute(connections.get<any>());
    };
    const refusal = (table: string, column: string, store: string) =>
      new RegExp(`^\\[marmeon:D6\\] The table ${table} has no unique index on ${column}, and ${store} on MySQL needs one`);

    it.each([
      ['the fixture migrations (a passkey is found by its whole credential id)', 'fixture'],
      ['the fixture migrations with the hash table', 'hash'],
      ['the starter kit migrations', 'kit'],
    ] as const)(
      'lets both stores write and read back on %s',
      async (_name, which) => {
        const connections = await migrated(which);
        const { twoFactor, passkeys } = stores(connections);

        await twoFactor.startSetup(1, 'encrypted');
        expect(await twoFactor.find(1)).toMatchObject({ confirmed: false });
        await twoFactor.replaceRecoveryCodes(1, ['a', 'b']);
        expect(await twoFactor.remainingRecoveryCodes(1)).toBe(2);
        const created = await passkeys.create(passkey('credential-1'));

        expect(created.ok).toBe(true);
        expect((await passkeys.findByCredentialId('credential-1'))?.credentialId).toBe('credential-1');
        expect(await passkeys.forUser(1)).toHaveLength(1);
        expect(await passkeys.create(passkey('credential-1'))).toMatchObject({ ok: false, error: { kind: 'duplicate' } });
      },
      60_000,
    );

    it('refuses the passkey store on a hash table without its unique index, naming credential_id_hash, and writes no row', async () => {
      const connections = await migrated('hash');
      const { passkeys } = stores(connections);

      await dropUnique(connections, 'passkeys', 'credential_id_hash');
      await expect(passkeys.create(passkey('credential-1'))).rejects.toThrow(
        refusal('passkeys', 'credential_id_hash', 'the passkey store'),
      );
      await expect(passkeys.forUser(1)).rejects.toThrow(/\[marmeon:D6\]/);
      expect(await rows(connections, 'passkeys')).toBe(0);
    }, 60_000);

    it('refuses the passkey store on a table without the hash and without a unique index on credential_id, naming credential_id', async () => {
      const connections = await migrated('fixture');
      const { passkeys } = stores(connections);

      await dropUnique(connections, 'passkeys', 'credential_id');
      await expect(passkeys.create(passkey('credential-1'))).rejects.toThrow(
        refusal('passkeys', 'credential_id', 'the passkey store'),
      );
      expect(await rows(connections, 'passkeys')).toBe(0);
    }, 60_000);

    it('asks again at the next call when the schema metadata is not settled (keep: false), and refuses what changed meanwhile', async () => {
      const connections = await migrated('hash');
      const { passkeys } = stores(connections);
      const fresh = vi.spyOn(connections.metadata('default'), 'fresh', 'get').mockReturnValue(false);

      try {
        await passkeys.forUser(1);
        await dropUnique(connections, 'passkeys', 'credential_id_hash');
        await expect(passkeys.forUser(1)).rejects.toThrow(refusal('passkeys', 'credential_id_hash', 'the passkey store'));
      } finally {
        fresh.mockRestore();
      }
    }, 60_000);

    it('does not ask again once the metadata is settled and the check passed (the counterpart of the keep: false test above)', async () => {
      const connections = await migrated('hash');
      const { passkeys } = stores(connections);

      await passkeys.forUser(1);
      await dropUnique(connections, 'passkeys', 'credential_id_hash');
      await expect(passkeys.forUser(1)).resolves.toEqual([]);
    }, 60_000);

    it('refuses the two-factor store without the unique index on user_id and writes no row', async () => {
      const connections = await migrated('fixture');
      const { twoFactor } = stores(connections);

      await dropUnique(connections, 'two_factor_authentications', 'user_id');
      await expect(twoFactor.startSetup(1, 'encrypted')).rejects.toThrow(
        refusal('two_factor_authentications', 'user_id', 'the two-factor store'),
      );
      await expect(twoFactor.find(1)).rejects.toThrow(/\[marmeon:D6\]/);
      expect(await rows(connections, 'two_factor_authentications')).toBe(0);
    }, 60_000);

    /** The primary key of `table` goes and its `id` stays as a plain index: two rows can then share an id. */
    const idOnlyIndexed = async (connections: Connections, table: string) => {
      await sql
        .raw(`alter table \`${table}\` modify id bigint unsigned not null auto_increment, drop primary key, add key ix_id (id)`)
        .execute(connections.get<any>());
    };
    const idRefusal = (table: string, store: string, why: string) =>
      `[marmeon:D6] The table ${table} has no unique index on id, and ${store} on MySQL needs one: ${why}. To make it so, run alter table ${table} add unique (\`id\`); it fails while two rows share those values.`;

    it.each([
      ['two_factor_authentications', 'a setup is replaced by its id, which must name one row'],
      ['two_factor_recovery_codes', 'a recovery code is deleted by its id, which must name one row'],
    ] as const)(
      'refuses the two-factor store when the id of %s is only an index, and writes no row',
      async (table, why) => {
        const connections = await migrated('fixture');
        const { twoFactor } = stores(connections);

        await idOnlyIndexed(connections, table);
        const message = idRefusal(table, 'the two-factor store', why);

        expect(await refusedWith(() => twoFactor.startSetup(1, 'encrypted'))).toBe(message);
        expect(await rows(connections, 'two_factor_authentications')).toBe(0);
        await sql.raw(statementOf(message)).execute(connections.get<any>());
        await twoFactor.startSetup(1, 'encrypted');
        expect(await rows(connections, 'two_factor_authentications')).toBe(1);
      },
      60_000,
    );

    it.each([
      ['passkeys', 'a passkey is updated and removed by its id, which must name one row'],
      ['two_factor_recovery_codes', 'a recovery code is deleted by its id, which must name one row'],
    ] as const)(
      'refuses the passkey store when the id of %s is only an index',
      async (table, why) => {
        const connections = await migrated('fixture');
        const { passkeys } = stores(connections);

        await idOnlyIndexed(connections, table);
        const message = idRefusal(table, 'the passkey store', why);

        expect(await refusedWith(() => passkeys.create(passkey('credential-1')))).toBe(message);
        expect(await rows(connections, 'passkeys')).toBe(0);
        await sql.raw(statementOf(message)).execute(connections.get<any>());
        expect((await passkeys.create(passkey('credential-1'))).ok).toBe(true);
      },
      60_000,
    );

    it('leaves the recovery codes and the passkey of another account alone when an id is shared, on a table the checks refuse', async () => {
      const connections = await migrated('fixture');
      const { twoFactor, passkeys } = stores(connections);

      await twoFactor.replaceRecoveryCodes(1, ['a']);
      expect((await passkeys.create(passkey('credential-1'))).ok).toBe(true);
      await idOnlyIndexed(connections, 'two_factor_recovery_codes');
      await idOnlyIndexed(connections, 'passkeys');
      await sql
        .raw("insert into two_factor_recovery_codes (id, user_id, code_hash) values (1, 2, 'b')")
        .execute(connections.get<any>());
      await sql
        .raw(
          "insert into passkeys (id, user_id, user_handle, credential_id, public_key, algorithm, sign_count, transports, aaguid, backup_eligible, backed_up, name) values (1, 2, 'h', 'credential-2', 'pk', -7, 0, '[]', '0', 0, 0, 'key')",
        )
        .execute(connections.get<any>());

      await twoFactor.removeTotp(1, { lastFactor: true });
      await passkeys.removeAll(1);
      const left = async (table: string) =>
        (await sql<{ user_id: number }>`select user_id from ${sql.id(table)}`.execute(connections.get<any>())).rows.map((row) =>
          Number(row.user_id),
        );

      expect(await left('two_factor_recovery_codes')).toEqual([2]);
      expect(await left('passkeys')).toEqual([2]);
    }, 60_000);

    it('refuses the two-factor store when the recovery codes table is not InnoDB, with the statement that mends it', async () => {
      const connections = await migrated('fixture');
      const { twoFactor } = stores(connections);

      await sql.raw('alter table two_factor_recovery_codes engine = MyISAM').execute(connections.get<any>());
      const message = await refusedWith(() => twoFactor.replaceRecoveryCodes(1, ['a']));

      expect(message).toMatch(
        /^\[marmeon:D6\] The table two_factor_recovery_codes uses the engine "MyISAM", not InnoDB, and the two-factor store on MySQL needs InnoDB's transactions and row locks\./,
      );
      expect(await rows(connections, 'two_factor_recovery_codes')).toBe(0);
      await sql.raw(statementOf(message)).execute(connections.get<any>());
      await twoFactor.replaceRecoveryCodes(1, ['a']);
      expect(await rows(connections, 'two_factor_recovery_codes')).toBe(1);
    }, 60_000);

    it('refuses the two-factor store with a table missing, naming the migration', async () => {
      const connections = await migrated('fixture');
      const { twoFactor } = stores(connections);

      await sql.raw('drop table two_factor_recovery_codes').execute(connections.get<any>());
      await expect(twoFactor.startSetup(1, 'encrypted')).rejects.toThrow(
        /^\[marmeon:D6\] The table two_factor_recovery_codes is missing, which the two-factor store needs: run the migration of `marmeon make:auth` \(marmeon migrate\)\.$/,
      );
    }, 60_000);

    it('lets the passkey store register and find a passkey while the two-factor tables are missing', async () => {
      const connections = await migrated('fixture');
      const { passkeys } = stores(connections);

      await sql.raw('drop table two_factor_authentications').execute(connections.get<any>());
      await sql.raw('drop table two_factor_recovery_codes').execute(connections.get<any>());
      expect((await passkeys.create(passkey('credential-1'))).ok).toBe(true);
      expect((await passkeys.findByCredentialId('credential-1'))?.credentialId).toBe('credential-1');
    }, 60_000);

    it('lets both stores delete on tables they refuse', async () => {
      const connections = await migrated('fixture');
      const { twoFactor, passkeys } = stores(connections);

      expect((await passkeys.create(passkey('credential-1'))).ok).toBe(true);
      await twoFactor.startSetup(1, 'encrypted');
      await twoFactor.replaceRecoveryCodes(1, ['a']);
      await dropUnique(connections, 'passkeys', 'credential_id');
      await dropUnique(connections, 'two_factor_authentications', 'user_id');
      // Refused, yet InnoDB: a server with GTID consistency refuses a MyISAM table in the transaction of removeAll().
      await idOnlyIndexed(connections, 'two_factor_recovery_codes');

      // Stores built anew: the ones above have passed their check and keep it.
      const refusing = stores(connections);

      await expect(refusing.passkeys.forUser(1)).rejects.toThrow(/\[marmeon:D6\]/);
      await expect(refusing.twoFactor.find(1)).rejects.toThrow(/\[marmeon:D6\]/);
      await refusing.passkeys.removeAll(1);
      await refusing.twoFactor.removeAll(1);
      expect(await rows(connections, 'passkeys')).toBe(0);
      expect(await rows(connections, 'two_factor_authentications')).toBe(0);
      expect(await rows(connections, 'two_factor_recovery_codes')).toBe(0);
    }, 60_000);

    describe('under table names of their own and on a table the passkey store judges as optional', () => {
      const OFFICE = {
        passkeys: 'office_passkeys',
        twoFactor: 'office_two_factor_authentications',
        recoveryCodes: 'office_two_factor_recovery_codes',
      } as const;
      const phrase =
        /run the migration that creates it, for a package's table the one `marmeon publish` copies into the app \(marmeon migrate\)\.$/;
      const officeStores = (connections: Connections) => ({
        twoFactor: new TwoFactorStore(connections, clock, { tables: OFFICE }),
        passkeys: new PasskeyStore(connections, clock, { tables: OFFICE }),
      });

      it('writes and reads back on the tables of a guard, and names the migration that creates a table of another name when one is dropped', async () => {
        const { connections, close } = await migratedConnections('mysql', undefined, undefined, true);

        onTestFinished(close);
        await sql`insert into users (id, session_key) values (1, null)`.execute(connections.get<any>());
        const { twoFactor, passkeys } = officeStores(connections);

        await twoFactor.startSetup(1, 'encrypted');
        expect(await twoFactor.find(1)).toMatchObject({ confirmed: false });
        expect((await passkeys.create(passkey('credential-1'))).ok).toBe(true);
        expect((await passkeys.findByCredentialId('credential-1'))?.credentialId).toBe('credential-1');
        expect(await rows(connections, 'office_passkeys')).toBe(1);

        await sql.raw('drop table office_passkeys').execute(connections.get<any>());
        await expect(officeStores(connections).passkeys.create(passkey('credential-2'))).rejects.toThrow(
          new RegExp(`^\\[marmeon:D6\\] The table office_passkeys is missing, which the passkey store needs: ${phrase.source}`),
        );
        await sql.raw('drop table office_two_factor_recovery_codes').execute(connections.get<any>());
        await expect(officeStores(connections).twoFactor.startSetup(1, 'encrypted')).rejects.toThrow(
          new RegExp(
            `^\\[marmeon:D6\\] The table office_two_factor_recovery_codes is missing, which the two-factor store needs: ${phrase.source}`,
          ),
        );
        await sql.raw('drop table office_two_factor_authentications').execute(connections.get<any>());
        await expect(officeStores(connections).twoFactor.startSetup(1, 'encrypted')).rejects.toThrow(
          new RegExp(
            `^\\[marmeon:D6\\] The table office_two_factor_authentications is missing, which the two-factor store needs: ${phrase.source}`,
          ),
        );
      }, 60_000);

      it('refuses passkey calls that write or decide while an existing two-factor table is not InnoDB, with the exact engine message', async () => {
        const connections = await migrated('fixture');
        const { passkeys } = stores(connections);

        await sql.raw('alter table two_factor_authentications engine = MyISAM').execute(connections.get<any>());
        const engine = new RegExp(
          `^\\[marmeon:D6\\] The table two_factor_authentications uses the engine "MyISAM", not InnoDB, and the passkey store on MySQL needs InnoDB's transactions and row locks\\. To make it so, run alter table two_factor_authentications engine = InnoDB\\.$`,
        );

        await expect(passkeys.create(passkey('credential-1'))).rejects.toThrow(engine);
        await expect(passkeys.remove(1, 1, { lastFactorAllowed: true })).rejects.toThrow(engine);
        expect(await rows(connections, 'passkeys')).toBe(0);
      }, 60_000);

      it.each([
        ['confirm', (s: ReturnType<typeof stores>) => s.twoFactor.confirm(1, 1, 'x', null)],
        ['useStep', (s: ReturnType<typeof stores>) => s.twoFactor.useStep(1, 1, 'x')],
        ['consumeRecoveryCode', (s: ReturnType<typeof stores>) => s.twoFactor.consumeRecoveryCode(1, 'h')],
        ['the passkey remove', (s: ReturnType<typeof stores>) => s.passkeys.remove(1, 1, { lastFactorAllowed: true })],
      ] as const)(
        'refuses %s on a refused table',
        async (name, call) => {
          const connections = await migrated('fixture');

          await dropUnique(
            connections,
            name === 'the passkey remove' ? 'passkeys' : 'two_factor_authentications',
            name === 'the passkey remove' ? 'credential_id' : 'user_id',
          );
          await expect(call(stores(connections))).rejects.toThrow(
            /^\[marmeon:D6\] The table (passkeys|two_factor_authentications) has no unique index on /,
          );
        },
        60_000,
      );
    });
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

    it('does not make a caller inside a transaction wait for a check another call started', async () => {
      const { connections, close } = await migratedConnections('mysql');

      onTestFinished(close);
      let release!: () => void;
      let asked = 0;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const check = new StoreTableCheck(connections, 'the access-token store', async () => {
        // The check of the call outside a transaction waits here: it has not started its queries.
        if (++asked === 1) await gate;

        return { tables: [{ table: 'personal_access_tokens', migration: 'a migration', unique: [] }], keep: true };
      });
      const outside = check.pass();
      const inside = connections.transaction(() => check.pass()).then(() => 'resolved');
      const timeout = new Promise<string>((resolve) => setTimeout(() => resolve('waited for the other check'), 3000).unref());

      try {
        expect(await Promise.race([inside, timeout])).toBe('resolved');
      } finally {
        release();
      }

      await outside;
      await check.pass();
      expect(asked).toBe(2);
    }, 30_000);

    it('is not failed by the transaction of another caller that started the check and ended first', async () => {
      const { connections, close } = await migratedConnections('mysql');

      onTestFinished(close);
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
