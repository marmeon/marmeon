import { TestClock } from '@marmeon/core/testing';
import { sql, type Connections } from '@marmeon/database';
import { databaseOf, Repository } from '@marmeon/database/query';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drivers, migratedConnections } from './__fixtures__/databases.ts';
import { credentialWriter } from './credential-writer.ts';
import type { PasswordHash } from './hashing.ts';

// Also runs on MySQL when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`).

const OLD = 'old-hash' as PasswordHash;
const NEW = 'new-hash' as PasswordHash;
const KEY = 'k'.repeat(40);
const OTHER_KEY = 'o'.repeat(40);
const NEXT_KEY = 'n'.repeat(40);

describe.each(drivers)('credentialWriter on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  const db = () => connections.get<any>();
  const row = async (id: number) =>
    (
      await sql<{
        password: string;
        session_key: string | null;
      }>`select password, session_key from accounts where id = ${id}`.execute(db())
    ).rows[0]!;
  const writer = () => credentialWriter(db(), { table: 'accounts' });
  const clock = new TestClock();
  // The column is text: MySQL writes a date in UTC without a zone, which `Date` would read as local time.
  const stamped = async (id: number) => {
    const { updated_at } = (await sql<{ updated_at: string }>`select updated_at from accounts where id = ${id}`.execute(db()))
      .rows[0]!;

    return new Date(driver === 'mysql' ? `${updated_at.replace(' ', 'T')}Z` : updated_at).getTime();
  };

  beforeAll(async () => {
    ({ connections, close } = await migratedConnections(driver, undefined, () => clock.now()));
    await sql`create table accounts (id integer primary key, password text not null, session_key text, updated_at text)`.execute(
      db(),
    );
  }, 120_000);
  afterAll(() => close(), 60_000);
  beforeEach(async () => {
    await sql`delete from accounts`.execute(db());
    await sql`insert into accounts (id, password, session_key) values (1, ${OLD}, ${KEY}), (2, ${OLD}, null)`.execute(db());
  });

  describe('updatePasswordHash', () => {
    it('writes regardless without expected, and says so', async () => {
      expect(await writer().updatePasswordHash(1, NEW)).toBe(true);
      expect(await row(1)).toMatchObject({ password: NEW, session_key: KEY });
    });

    it('writes with a matching expected and leaves the hash alone otherwise', async () => {
      expect(await writer().updatePasswordHash(1, NEW, { expected: 'other' as PasswordHash })).toBe(false);
      expect((await row(1)).password).toBe(OLD);
      expect(await writer().updatePasswordHash(1, NEW, { expected: OLD })).toBe(true);
      expect((await row(1)).password).toBe(NEW);
    });

    it('says false for an account that is gone', async () => {
      expect(await writer().updatePasswordHash(99, NEW)).toBe(false);
    });

    it('stores the session key in the same statement', async () => {
      expect(await writer().updatePasswordHash(1, NEW, { sessionKey: NEXT_KEY })).toBe(true);
      expect(await row(1)).toMatchObject({ password: NEW, session_key: NEXT_KEY });
    });

    it('writes neither hash nor key when the expected hash does not match', async () => {
      expect(await writer().updatePasswordHash(1, NEW, { expected: 'other' as PasswordHash, sessionKey: NEXT_KEY })).toBe(false);
      expect(await row(1)).toMatchObject({ password: OLD, session_key: KEY });
    });

    it('writes when expectedSessionKey is the stored key', async () => {
      expect(await writer().updatePasswordHash(1, NEW, { sessionKey: NEXT_KEY, expectedSessionKey: KEY })).toBe(true);
      expect(await row(1)).toMatchObject({ password: NEW, session_key: NEXT_KEY });
    });

    it('writes neither hash nor key when expectedSessionKey is not the stored key', async () => {
      expect(await writer().updatePasswordHash(1, NEW, { sessionKey: NEXT_KEY, expectedSessionKey: OTHER_KEY })).toBe(false);
      expect(await row(1)).toMatchObject({ password: OLD, session_key: KEY });
    });

    it('treats a null expectedSessionKey as "no key": matches an account without one only', async () => {
      expect(await writer().updatePasswordHash(1, NEW, { sessionKey: NEXT_KEY, expectedSessionKey: null })).toBe(false);
      expect(await row(1)).toMatchObject({ password: OLD, session_key: KEY });
      expect(await writer().updatePasswordHash(2, NEW, { sessionKey: NEXT_KEY, expectedSessionKey: null })).toBe(true);
      expect(await row(2)).toMatchObject({ password: NEW, session_key: NEXT_KEY });
    });

    it('does not take a stored key for null, nor a key for a stored null', async () => {
      expect(await writer().updatePasswordHash(2, NEW, { sessionKey: NEXT_KEY, expectedSessionKey: KEY })).toBe(false);
      expect(await row(2)).toMatchObject({ password: OLD, session_key: null });
    });

    it('checks the hash and the key together', async () => {
      expect(
        await writer().updatePasswordHash(1, NEW, { expected: OLD, sessionKey: NEXT_KEY, expectedSessionKey: OTHER_KEY }),
      ).toBe(false);
      expect(await row(1)).toMatchObject({ password: OLD, session_key: KEY });
      expect(await writer().updatePasswordHash(1, NEW, { expected: OLD, sessionKey: NEXT_KEY, expectedSessionKey: KEY })).toBe(
        true,
      );
    });

    it('refuses a session key of 31 characters and writes nothing, and takes one of 32', async () => {
      await expect(writer().updatePasswordHash(1, NEW, { sessionKey: 'x'.repeat(31) })).rejects.toThrow('at least 32');
      expect(await row(1)).toMatchObject({ password: OLD, session_key: KEY });
      expect(await writer().updatePasswordHash(1, NEW, { sessionKey: 'x'.repeat(32) })).toBe(true);
    });
  });

  describe('updateSessionKey', () => {
    it('compares and sets the key in one statement', async () => {
      expect(await writer().updateSessionKey(1, NEXT_KEY, OTHER_KEY)).toBe(false);
      expect((await row(1)).session_key).toBe(KEY);
      expect(await writer().updateSessionKey(1, NEXT_KEY, KEY)).toBe(true);
      expect((await row(1)).session_key).toBe(NEXT_KEY);
    });

    it('answers true for the stored key written over itself', async () => {
      expect(await writer().updateSessionKey(1, KEY, KEY)).toBe(true);
    });

    it('takes null as "no key", and undefined as "regardless"', async () => {
      expect(await writer().updateSessionKey(1, NEXT_KEY, null)).toBe(false);
      expect(await writer().updateSessionKey(2, NEXT_KEY, null)).toBe(true);
      expect(await writer().updateSessionKey(1, OTHER_KEY, undefined)).toBe(true);
      expect(await row(1)).toMatchObject({ session_key: OTHER_KEY });
    });

    it('refuses a key of 31 characters, and takes one of 32', async () => {
      await expect(writer().updateSessionKey(1, 'x'.repeat(31), undefined)).rejects.toThrow('at least 32');
      expect((await row(1)).session_key).toBe(KEY);
      expect(await writer().updateSessionKey(1, 'x'.repeat(32), undefined)).toBe(true);
    });
  });

  describe('updateEverySessionKey', () => {
    it('writes every account and names one that holds the key', async () => {
      const result = await writer().updateEverySessionKey(NEXT_KEY);

      expect(result.accounts).toBe(2);
      expect([1, 2]).toContain(result.sampleId);
      expect((await row(1)).session_key).toBe(NEXT_KEY);
      expect((await row(2)).session_key).toBe(NEXT_KEY);
    });

    it('answers no accounts and no sample for an empty table', async () => {
      await sql`delete from accounts`.execute(db());
      expect(await writer().updateEverySessionKey(NEXT_KEY)).toEqual({ accounts: 0, sampleId: undefined });
    });

    it('leaves updated_at alone: no account changed', async () => {
      await sql`update accounts set updated_at = 'sentinel'`.execute(db());
      await writer().updateEverySessionKey(NEXT_KEY);
      const rows = (await sql<{ updated_at: string }>`select updated_at from accounts`.execute(db())).rows;

      expect(rows.map((r) => r.updated_at)).toEqual(['sentinel', 'sentinel']);
    });

    it('refuses a key of 31 characters, and takes one of 32', async () => {
      await expect(writer().updateEverySessionKey('x'.repeat(31))).rejects.toThrow('at least 32');
      expect((await row(1)).session_key).toBe(KEY);
      expect((await writer().updateEverySessionKey('x'.repeat(32))).accounts).toBe(2);
    });
  });

  describe('updated_at', () => {
    const THEN = Date.parse('2031-03-04T05:06:07.089Z');

    it('is the app clock for a new hash, with or without a session key, and for a session key', async () => {
      clock.freeze(THEN);
      expect(await writer().updatePasswordHash(1, NEW)).toBe(true);
      expect(await stamped(1)).toBe(THEN);
      clock.travel({ days: 7 });
      expect(await writer().updatePasswordHash(2, NEW, { sessionKey: NEXT_KEY })).toBe(true);
      expect(await stamped(2)).toBe(THEN + 7 * 86_400_000);
      clock.travel({ hours: 1 });
      expect(await writer().updateSessionKey(1, NEXT_KEY, KEY)).toBe(true);
      expect(await stamped(1)).toBe(THEN + 7 * 86_400_000 + 3_600_000);
      clock.unfreeze();
    });

    it('is the app clock inside a transaction too', async () => {
      clock.freeze(THEN);
      await connections.transaction(async (trx) => {
        await credentialWriter(trx as never, { table: 'accounts' }).updatePasswordHash(1, NEW);
      });
      expect(await stamped(1)).toBe(THEN);
      clock.unfreeze();
    });
  });

  it('follows an enclosing transaction', async () => {
    await expect(
      db()
        .transaction()
        .execute(async (trx: any) => {
          await credentialWriter(trx, { table: 'accounts' }).updatePasswordHash(1, NEW);
          await trx.deleteFrom('accounts').where('id', '=', 2).execute();
          throw new Error('roll back');
        }),
    ).rejects.toThrow('roll back');
    expect((await row(1)).password).toBe(OLD);
    expect(await row(2)).toBeDefined();
  });

  it('joins the ambient transaction, so a write rolls back with it', async () => {
    const outside = writer();
    let wrote: boolean | undefined;

    await expect(
      connections.transaction(async () => {
        wrote = await outside.updatePasswordHash(1, NEW, { sessionKey: NEXT_KEY, expectedSessionKey: KEY });
        throw new Error('roll back');
      }),
    ).rejects.toThrow('roll back');
    expect(wrote).toBe(true);
    expect(await row(1)).toMatchObject({ password: OLD, session_key: KEY });
  });

  it('refuses a table name that is not a plain identifier', () => {
    for (const table of ['users; drop table users', 'Users', '"users"', 'a.b', '', '1users']) {
      expect(() => credentialWriter(db(), { table }), table).toThrow(TypeError);
    }
  });

  describe('on the Database of the query builder', () => {
    class Accounts extends Repository<'accounts', any> {
      static table = 'accounts' as const;
      writer() {
        return credentialWriter(this.db, { table: 'accounts' });
      }
    }

    it('writes what it writes on a connection', async () => {
      for (const on of [credentialWriter(databaseOf(connections), { table: 'accounts' }), new Accounts(connections).writer()]) {
        expect(await on.updatePasswordHash(1, NEW, { expected: OLD, sessionKey: NEXT_KEY, expectedSessionKey: KEY })).toBe(true);
        expect(await row(1)).toMatchObject({ password: NEW, session_key: NEXT_KEY });
        // The clock of the app, which is years ahead.
        expect(Math.abs((await stamped(1)) - clock.now())).toBeLessThan(60_000);
        expect(await on.updatePasswordHash(1, OLD, { expected: OLD })).toBe(false);
        expect(await on.updateSessionKey(2, OTHER_KEY, null)).toBe(true);
        expect(await on.updateEverySessionKey(KEY)).toMatchObject({ accounts: 2 });
        await sql`update accounts set password = ${OLD}, session_key = null where id = 2`.execute(db());
        await sql`update accounts set password = ${OLD} where id = 1`.execute(db());
      }
    });

    it('joins the transaction around it and the one the repository is bound to', async () => {
      const inside = async (write: () => Promise<unknown>) => {
        await write();
        expect((await row(1)).password).toBe(NEW);
        throw new Error('back');
      };

      await expect(
        connections.transaction(() => inside(() => new Accounts(connections).writer().updatePasswordHash(1, NEW))),
      ).rejects.toThrow('back');
      expect((await row(1)).password).toBe(OLD);
      await expect(
        db()
          .transaction()
          .execute(async (trx) => {
            await new Accounts(connections).using(trx).writer().updatePasswordHash(1, NEW);
            expect(
              (await sql<{ password: string }>`select password from accounts where id = 1`.execute(trx)).rows[0]!.password,
            ).toBe(NEW);
            throw new Error('back');
          }),
      ).rejects.toThrow('back');
      expect((await row(1)).password).toBe(OLD);
    });

    it('refuses what is no connection, before anything is written', () => {
      for (const given of [undefined, null, {}, connections, databaseOf(connections).from('accounts' as never), 'default'])
        expect(() => credentialWriter(given as never, { table: 'accounts' })).toThrow(
          'credentialWriter() takes the connection it writes on first: the `this.db` of a repository, a `Database`, or the trx of a transaction.',
        );
    });
  });
});
