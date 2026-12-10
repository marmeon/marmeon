import { DeleteEditorAccount, OfficeAccountSessions, OfficeGuard, type OfficeUser } from '@fixtures/back-office';
import { AccountSessions } from '@marmeon/auth';
import { Connections, secret } from '@marmeon/database';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import application from '../../bootstrap/app.ts';
import { WARM_UP_TIMEOUT, warmUpDatabase } from '../auth/warm-up.ts';

beforeAll(warmUpDatabase, WARM_UP_TIMEOUT);

// The recipe of `docs/package-users.md#deleting-an-account-of-the-guard`: `end()` first, then the row and the reset links of its address. What it leaves behind, per table of the guard.
let app: TestApp;
let eve: OfficeUser;
beforeEach(async () => {
  app = await createTestApp(application, { database: 'refresh', seed: true });
  [eve] = (await app
    .make(Connections)
    .get()
    .selectFrom('office_users')
    .select(['id', 'name', 'email', 'role'])
    .orderBy('id')
    .execute()) as [OfficeUser, ...OfficeUser[]];
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
});

/** Runs `step` once the guard's `end()` has finished, before the recipe goes on: the state a request can make between the two steps. */
function afterBetween(step: () => Promise<void>) {
  const end = AccountSessions.prototype.end;
  let ran = 0;
  vi.spyOn(AccountSessions.prototype, 'end').mockImplementation(async function (this: AccountSessions, ...args) {
    const ended = await end.apply(this, args);
    ran += 1;
    await step();
    return ended;
  });

  return () => ran;
}

const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0';
const db = () => app.make(Connections).get<any>();
/** The address invited again, as a new account of the same address: whether a new reset link can be issued for it. */
const invitedAgain = async (email: string) => {
  await db().insertInto('office_users').values({ name: 'New Eve', email, role: 'viewer', password: 'hash' }).execute();
  return invite(email);
};
/** Whether the broker issues a new reset link for the address: it answers `unavailable` for an unknown address and while the resend lock of an open link holds. */
const invite = async (email: string) => (await app.make(OfficeGuard.PasswordBroker).createToken(email)).ok;
const count = async (table: string, where: [string, unknown]): Promise<number> =>
  (await db().selectFrom(table).selectAll().where(where[0], '=', where[1]).execute()).length;

/** Eve signed in (a sign-in row) with a reset link open under her address. */
async function signedInWithOpenLink() {
  const editor = app.keepingCookies().withHeaders({ 'user-agent': FIREFOX });
  await editor.post('/office/login', { form: { email: eve.email, password: 'password' } }).assertRedirect('/office');
  expect(await invite(eve.email)).toBe(true);
  expect(await count('office_sign_ins', ['user_id', eve.id])).toBe(1);
  await editor.navigating().get('/office').assertOk();
  return editor;
}

describe('deleting an account of the guard of a package', () => {
  it('leaves no row, no sign-in and no reset link, and the address can be invited again at once', async () => {
    const editor = await signedInWithOpenLink();

    expect((await app.make(DeleteEditorAccount).delete(eve.id)).ok).toBe(true);

    expect(await count('office_users', ['id', eve.id])).toBe(0);
    expect(await count('office_password_reset_tokens', ['email', eve.email])).toBe(0);
    expect(await count('office_sign_ins', ['user_id', eve.id])).toBe(0);
    await editor.get('/office').assertRedirect('/office/login');
    // The resend lock would refuse a new link if the old one had stayed.
    expect(await invitedAgain(eve.email)).toBe(true);
  });

  it('removes a reset link that is created between end() and the delete, so it opens no new account of the address', async () => {
    await signedInWithOpenLink();
    let stale = '';
    const ran = afterBetween(async () => {
      // The reset link `end()` has just forgotten is asked for again, as a forgotten-password request would.
      const created = await app.make(OfficeGuard.PasswordBroker).createToken(eve.email);
      expect(created.ok).toBe(true);
      if (created.ok) stale = created.value.token;
    });

    expect((await app.make(DeleteEditorAccount).delete(eve.id)).ok).toBe(true);

    expect(ran()).toBe(1);
    expect(await count('office_password_reset_tokens', ['email', eve.email])).toBe(0);
    // A new account of the address: the old link must not set its password.
    await db()
      .insertInto('office_users')
      .values({ name: 'New Eve', email: eve.email, role: 'viewer', password: 'hash' })
      .execute();
    expect(await app.make(OfficeGuard.PasswordBroker).reset(eve.email, stale, 'a-new-password-1')).toEqual({
      ok: false,
      error: { kind: 'invalid-token' },
    });
    const stored = await db()
      .selectFrom('office_users')
      .select((eb) => (secret as any)(eb, 'password'))
      .where('email', '=', eve.email)
      .executeTakeFirstOrThrow();
    expect((stored as { password: string }).password).toBe('hash');
  });

  it('leaves no sign-in row that is inserted between end() and the delete', async () => {
    await signedInWithOpenLink();
    const ran = afterBetween(async () => {
      const now = new Date();
      await db()
        .insertInto('office_sign_ins')
        .values({ id: 'b'.repeat(22), user_id: eve.id, signed_in_at: now, last_seen_at: now, created_at: now, updated_at: now })
        .execute();
    });

    expect((await app.make(DeleteEditorAccount).delete(eve.id)).ok).toBe(true);

    expect(ran()).toBe(1);
    expect(await count('office_sign_ins', ['user_id', eve.id])).toBe(0);
  });

  it('answers missing for a deleted account, and after end() alone the account stands, is signed out, has no link, and the flow runs again', async () => {
    const editor = await signedInWithOpenLink();
    expect((await app.make(OfficeAccountSessions).end(eve.id)).ok).toBe(true);

    // The delete after `end()` failed: signed out everywhere, no link, and the password still signs in.
    expect(await count('office_users', ['id', eve.id])).toBe(1);
    await editor.get('/office').assertRedirect('/office/login');
    expect(await count('office_sign_ins', ['user_id', eve.id])).toBe(0);
    expect(await count('office_password_reset_tokens', ['email', eve.email])).toBe(0);
    await app
      .keepingCookies()
      .withHeaders({ 'user-agent': FIREFOX })
      .post('/office/login', { form: { email: eve.email, password: 'password' } })
      .assertRedirect('/office');

    expect((await app.make(DeleteEditorAccount).delete(eve.id)).ok).toBe(true);
    expect(await count('office_users', ['id', eve.id])).toBe(0);
    expect(await count('office_sign_ins', ['user_id', eve.id])).toBe(0);
    expect(await app.make(DeleteEditorAccount).delete(eve.id)).toEqual({ ok: false, error: { kind: 'missing' } });
    expect(await app.make(DeleteEditorAccount).delete(999_999)).toEqual({ ok: false, error: { kind: 'missing' } });
  });

  it('removes the links of both forms of the address, as stored and trimmed in lower case', async () => {
    await signedInWithOpenLink();
    const stored = ' Eve@Office.Example.com ';
    const normalized = 'eve@office.example.com';
    await db().updateTable('office_users').set({ email: stored }).where('id', '=', eve.id).execute();
    const ran = afterBetween(async () => {
      // `end()` has forgotten both forms; a request stores one link under each.
      const now = new Date();
      await db()
        .insertInto('office_password_reset_tokens')
        .values([stored, normalized].map((email) => ({ email, token_hash: 'h'.repeat(64), created_at: now })))
        .execute();
    });

    expect((await app.make(DeleteEditorAccount).delete(eve.id)).ok).toBe(true);

    expect(ran()).toBe(1);
    expect(await count('office_password_reset_tokens', ['email', stored])).toBe(0);
    expect(await count('office_password_reset_tokens', ['email', normalized])).toBe(0);
  });

  it('counter-test: a raw delete of the row leaves the reset link, which is why the recipe deletes it, and `end()` after it answers missing', async () => {
    await signedInWithOpenLink();

    await db().deleteFrom('office_users').where('id', '=', eve.id).execute();

    expect(await app.make(OfficeAccountSessions).end(eve.id)).toEqual({ ok: false, error: { kind: 'missing' } });
    expect(await count('office_password_reset_tokens', ['email', eve.email])).toBe(1);
    expect(await invitedAgain(eve.email)).toBe(false);
  });
});
