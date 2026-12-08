import { ConsoleLogger, ok, type Logger } from '@marmeon/core';
import { Connections, sql } from '@marmeon/database';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { freshMysqlDatabase, freshPgsqlDatabase, MYSQL_URL, PGSQL_URL } from './__fixtures__/databases.ts';
import { claimTransaction } from './mysql.ts';
import { rotateSessionKey } from './account-sessions.ts';
import type { AuthUser, Credentials, UserProvider } from './index.ts';

interface AccountsTable {
  accounts: { id: number; session_key: string | null };
}

const silent: Logger = Object.assign(new ConsoleLogger(), { debug() {}, info() {} });
const user: AuthUser = { id: 1, name: 'Ada', email: 'ada@example.com' };

/** Accounts in a `session_key` column, written by compare-and-set in one statement — as an app's repository does it. */
class Accounts implements UserProvider {
  readonly #connections: Connections;
  constructor(connections: Connections) {
    this.#connections = connections;
  }

  #db() {
    return this.#connections.get<AccountsTable>();
  }

  async findById(id: number): Promise<Credentials | undefined> {
    const row = await this.#db().selectFrom('accounts').select('session_key').where('id', '=', Number(id)).executeTakeFirst();

    return row && { user, passwordHash: null, sessionKey: row.session_key };
  }

  async findForSignIn(): Promise<Credentials | undefined> {
    return undefined;
  }

  async updatePasswordHash(): Promise<boolean> {
    return false;
  }

  async updateEverySessionKey(): Promise<{ accounts: number; sampleId: undefined }> {
    return { accounts: 0, sampleId: undefined };
  }

  async updateSessionKey(id: number, key: string, expected: string | null | undefined): Promise<boolean> {
    let update = this.#db().updateTable('accounts').set({ session_key: key }).where('id', '=', Number(id));

    if (expected !== undefined)
      update = expected === null ? update.where('session_key', 'is', null) : update.where('session_key', '=', expected);

    return (await update.executeTakeFirst()).numUpdatedRows > 0n;
  }
}

// Postgres and MySQL (`pnpm test:pgsql`, and `pnpm test:mysql` when MARMEON_TEST_MYSQL_URL is set): the row lock is what makes `Auth[CLAIM_ACCOUNT]` hold an ending back until the factor is stored.
const targets = [...(PGSQL_URL ? (['pgsql'] as const) : []), ...(MYSQL_URL ? (['mysql'] as const) : [])];

describe.skipIf(targets.length === 0)('the account row while a factor is stored', () => {
  describe.each(targets)('on %s', (driver) => {
    let connections: Connections;
    let other: Connections;
    let drop: () => Promise<void>;
    let freshUrl = '';

    beforeAll(async () => {
      const fresh = await (driver === 'pgsql' ? freshPgsqlDatabase() : freshMysqlDatabase());

      drop = fresh.drop;
      freshUrl = fresh.url;
      connections = new Connections({
        connections: { default: { driver, url: fresh.url, poolMax: 3, managed: false } },
        root: '/',
        logger: silent,
      });
      // A second pool: what it does is never part of a transaction of `connections`.
      other = new Connections({
        connections: { default: { driver, url: fresh.url, poolMax: 2, managed: false } },
        root: '/',
        logger: silent,
      });
      await sql`create table accounts (id integer primary key, session_key ${sql.raw(driver === 'pgsql' ? 'text' : 'varchar(64)')})`.execute(
        connections.get(),
      );
    }, 60_000);

    beforeEach(async () => {
      await sql`delete from accounts`.execute(connections.get());
      await sql`insert into accounts (id, session_key) values (1, 'first-key')`.execute(connections.get());
    });

    afterAll(async () => {
      await other.destroy();
      await connections.destroy();
      await drop();
    }, 60_000);

    it('holds AccountSessions.end() back until the transaction that stores the factor has committed', async () => {
      const users = new Accounts(connections);
      let locked!: () => void;
      const holding = new Promise<void>((resolve) => (locked = resolve));
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));

      const storing = connections.transaction(async () => {
        expect(await users.updateSessionKey(1, 'first-key', 'first-key')).toBe(true); // the claim: same key, row locked until the commit
        locked();
        await released;

        return ok(undefined);
      });

      await holding;

      let ended = false;
      const ending = rotateSessionKey(users, 1, undefined, 'AccountSessions.end()').then((result) => {
        ended = true;

        return result;
      });

      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(ended, 'the ending waits for the row').toBe(false);

      release();
      await storing;
      expect((await ending).kind).toBe('rotated');
      expect((await users.findById(1))?.sessionKey).not.toBe('first-key');
    });

    it('makes the claim fail when the ending came first', async () => {
      const users = new Accounts(connections);

      await rotateSessionKey(users, 1, undefined, 'AccountSessions.end()');
      const claimed = await connections.transaction(async () => users.updateSessionKey(1, 'first-key', 'first-key'));

      expect(claimed).toBe(false);
    });

    // The server's default is stricter than the claim needs: on Postgres the outermost claim still runs at READ COMMITTED.
    it.runIf(driver === 'pgsql')(
      'runs the outermost claim at read committed although the server default is repeatable read, and joins an open transaction as a savepoint',
      async () => {
        const url = new URL(freshUrl);

        url.searchParams.set('options', '-c default_transaction_isolation=repeatable\\ read');
        const strict = new Connections({
          connections: { default: { driver: 'pgsql', url: url.href, poolMax: 2, managed: false } },
          root: '/',
          logger: silent,
        });

        try {
          const level = async () =>
            (await sql<{ level: string }>`select current_setting('transaction_isolation') as level`.execute(strict.get()))
              .rows[0]!.level;

          expect(await strict.transaction(level), 'the control: the server default').toBe('repeatable read');
          expect(await claimTransaction(strict, level)).toBe('read committed');
          const joined = await strict.transaction(() =>
            claimTransaction(strict, async () => ({ level: await level(), depth: strict.inTransaction() })),
          );

          expect(joined).toEqual({ level: 'repeatable read', depth: true });
        } finally {
          await strict.destroy();
        }
      },
    );

    // The claim of an account without a session key takes no lock: its decision is the re-read of the account (`#fits`), which must see an ending that
    // committed after the transaction began — on MySQL a plain read of a REPEATABLE READ transaction keeps the snapshot of the first read.
    it.runIf(driver === 'mysql')(
      "sees a session that ended after the claim's transaction began, when the account has no key to lock",
      async () => {
        await sql`update accounts set session_key = null where id = 1`.execute(connections.get());
        const users = new Accounts(connections);
        const ending = new Accounts(other);
        const seen = await claimTransaction(connections, async () => {
          expect((await users.findById(1))?.sessionKey, 'the first read of the request').toBeNull();
          expect((await rotateSessionKey(ending, 1, undefined, 'AccountSessions.end()')).kind).toBe('rotated');

          return (await users.findById(1))?.sessionKey; // the re-read of the claim
        });

        expect(seen).not.toBeNull();
      },
    );
  });
});
