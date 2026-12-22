import { PasswordResetTokenStore, SignInStore, UserProvider } from '@marmeon/auth';
import { EventRegistry } from '@marmeon/core';
import { Connections } from '@marmeon/database';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import application from '../../bootstrap/app.ts';
import { AccountDeleted, AccountDeleting, AccountDeletion } from './AccountDeletion.ts';
import { UserFactory } from './factories/UserFactory.ts';
import type { User } from './users.ts';
import { UserRepository } from './UserRepository.ts';
import { WARM_UP_TIMEOUT, warmUp } from './warm-up.ts';

beforeAll(warmUp, WARM_UP_TIMEOUT);

// The web app's AccountDeletion (the same test as make:auth's) asks about one account at a time, after the accounts before it in the same
// call are gone. A listener that keeps the last administrator of a workspace therefore counts what is really left. It clears
// what hangs on an account with AccountSessions.forget(). Runs on SQLite and Postgres.

let app: TestApp;
afterEach(() => void vi.restoreAllMocks());
beforeEach(async () => {
  app = await createTestApp(application, { database: 'refresh' });
}, 30_000);

/** Two administrators of one workspace, and somebody who is no administrator. */
const accounts = async () => {
  const created: User[] = [];
  for (const name of ['first', 'second', 'other'])
    created.push((await app.factory(UserFactory).create({ email: `${name}@example.com` })) as User);
  const [first, second, other] = created;
  return { first: first!, second: second!, other: other! };
};
const exists = async (user: User) => (await app.make(UserRepository).find(user.id)) !== undefined;

/**
 * Refuses an administrator when no other administrator of the workspace is left, counting what is left within one call. The lock
 * across concurrent calls is the docs' (docs/verification.md#unconfirmed-accounts): on rows of a membership table, never on `users`.
 */
const keepLastAdministrator = (administrators: readonly number[], events: string[] = []) => {
  app.make(EventRegistry).listen(AccountDeleting, async (event: AccountDeleting) => {
    events.push(`deleting:${event.user.email}`);
    if (!administrators.includes(event.user.id)) return;
    const connections = app.make(Connections);
    const left = await connections
      .get<any>()
      .selectFrom('users')
      .select('id')
      .where('id', 'in', [...administrators])
      .execute();
    if (left.length === 1) event.refuse('This account is the last administrator of a workspace.');
  });
  app.make(EventRegistry).listen(AccountDeleted, (event: AccountDeleted) => {
    events.push(`deleted:${event.user.email}`);
  });
  return events;
};

describe('AccountDeletion asks about each account after the earlier ones of the call are gone', { timeout: 30_000 }, () => {
  it('deletes the first of the two last administrators and refuses the second', async () => {
    const { first, second } = await accounts();
    keepLastAdministrator([first.id, second.id]);
    const outcome = await app.make(AccountDeletion).delete([second.id, first.id]);
    expect(outcome.deleted.map((user) => user.id)).toEqual([first.id]);
    expect(outcome.refused).toMatchObject([
      { user: { id: second.id }, reasons: ['This account is the last administrator of a workspace.'] },
    ]);
    expect(await exists(first)).toBe(false);
    expect(await exists(second)).toBe(true);
  });

  it('dispatches AccountDeleted for an account before it asks about the next one', async () => {
    const { first, second, other } = await accounts();
    const events = keepLastAdministrator([first.id, second.id]);
    await app.make(AccountDeletion).delete([other.id, second.id, first.id]);
    expect(events).toEqual([
      'deleting:first@example.com',
      'deleted:first@example.com',
      'deleting:second@example.com',
      'deleting:other@example.com',
      'deleted:other@example.com',
    ]);
  });

  it('rolls the deletion of the first account back when a listener throws at the second', async () => {
    const { first, second } = await accounts();
    app.make(EventRegistry).listen(AccountDeleting, (event: AccountDeleting) => {
      if (event.user.id === second.id) throw new Error('a listener failed');
    });
    await expect(app.make(AccountDeletion).delete([first.id, second.id])).rejects.toThrow('a listener failed');
    expect(await exists(first)).toBe(true);
    expect(await exists(second)).toBe(true);
  });
});

describe('AccountDeletion clears what hangs on the account', { timeout: 30_000 }, () => {
  it('deletes a reset link that is stored while the deletion runs, once it commits', async () => {
    const { first, other } = await accounts();
    const links = app.make(PasswordResetTokenStore);
    await links.create(first.email, 0);
    await links.create(other.email, 0);
    const stored = async () =>
      (await app.make(Connections).get<any>().selectFrom('password_reset_tokens').select('email').execute()).map(
        (row) => row.email,
      );
    const during: string[][] = [];
    app.make(EventRegistry).listen(AccountDeleted, async (event: AccountDeleted) => {
      during.push(await stored());
      await links.create(event.user.email, 0); // stands for a request that read the account before it was deleted
      during.push((await stored()).sort());
    });
    await app.make(AccountDeletion).delete([first.id]);
    expect(during).toEqual([[other.email], [first.email, other.email]]);
    expect(await stored()).toEqual([other.email]);
  });

  it('on Postgres, locks the sign-ins and then the passkeys of all its accounts before it asks about the first one', async () => {
    const { first, second } = await accounts();
    for (const user of [first, second]) await app.make(SignInStore).create({ userId: user.id, userAgent: undefined });
    const seen: { sql: string; parameters: readonly unknown[] }[] = [];
    const note = (sql: string, parameters: readonly unknown[] = []) => void seen.push({ sql, parameters });
    app.make(EventRegistry).listen(AccountDeleting, (event: AccountDeleting) => {
      note('asked');
      if (event.user.id === second.id) event.refuse('This account stays.');
    });
    const connections = app.make(Connections);
    const stop = connections.onQuery((query) => note(query.sql, query.parameters));
    await app.make(AccountDeletion).delete([first.id, second.id, second.id + 1000]); // no account has the third id
    stop();
    const at = (statement: RegExp) => seen.findIndex((entry) => statement.test(entry.sql));
    const lockOf = (table: string) =>
      new RegExp(`^select ["\x60]id["\x60] from ["\x60]${table}["\x60] where ["\x60]user_id["\x60] in `);
    if (connections.options().driver === 'pgsql') {
      const users = at(/^select .* from "users" .* for update$/);
      const signIns = at(lockOf('sign_ins'));
      const passkeys = at(lockOf('passkeys'));
      expect(users).toBeGreaterThanOrEqual(0);
      expect(signIns).toBeGreaterThan(users);
      expect(passkeys).toBeGreaterThan(signIns);
      expect(at(/^asked$/)).toBeGreaterThan(passkeys);
      expect(at(/^delete from "users"/)).toBeGreaterThan(passkeys);
      for (const lock of [seen[signIns]!, seen[passkeys]!]) {
        expect(lock.sql).toMatch(/ order by "id"( asc)? for update$/);
        expect(lock.parameters).toEqual([first.id, second.id]); // the accounts found, not the ids asked for
      }
    } else {
      // Without `for update` in the pattern: a driver that has no row locks leaves it out of the statement.
      expect([at(lockOf('sign_ins')), at(lockOf('passkeys'))]).toEqual([-1, -1]);
    }
    // Locking deletes nothing: the refused account keeps its sign-in, the deleted one's is gone.
    const left = await connections.get<any>().selectFrom('sign_ins').select('user_id').execute();
    expect(left.map((row) => Number(row.user_id))).toEqual([second.id]);
  });

  it('rolls the deletion back when the user provider still finds the account', async () => {
    const { first } = await accounts();
    const users = app.make(UserProvider);
    const found = await users.findById(first.id);
    vi.spyOn(Object.getPrototypeOf(users), 'findById').mockResolvedValue(found);
    await expect(app.make(AccountDeletion).delete([first.id])).rejects.toThrow('the UserProvider still finds it');
    expect(await exists(first)).toBe(true);
  });
});
