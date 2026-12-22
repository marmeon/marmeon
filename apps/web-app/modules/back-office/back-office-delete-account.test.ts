import {
  DeleteEditorAccount,
  OfficeAccountSessions,
  OfficeGuard,
  OfficeUserRepository,
  type OfficeUser,
} from '@fixtures/back-office';
import { AccountSessions } from '@marmeon/auth';
import { Connections, secret } from '@marmeon/database';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import application from '../../bootstrap/app.ts';
import { WARM_UP_TIMEOUT, warmUpDatabase } from '../auth/warm-up.ts';

beforeAll(warmUpDatabase, WARM_UP_TIMEOUT);

// The recipe of `docs/package-users.md#deleting-an-account-of-the-guard`: the row and `forget()` in one transaction. What it leaves behind, per table of the guard.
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
  it('leaves no row, no sign-in and no reset link, the editor is sent to the sign-in, and the address can be invited again at once', async () => {
    const editor = await signedInWithOpenLink();

    expect((await app.make(DeleteEditorAccount).delete(eve.id)).ok).toBe(true);

    expect(await count('office_users', ['id', eve.id])).toBe(0);
    // The sign-in goes with the row through the foreign key's cascade.
    expect(await count('office_sign_ins', ['user_id', eve.id])).toBe(0);
    expect(await count('office_password_reset_tokens', ['email', eve.email])).toBe(0);
    await editor.get('/office').assertRedirect('/office/login');
    // The resend lock would refuse a new link if the old one had stayed.
    expect(await invitedAgain(eve.email)).toBe(true);
  });

  it('removes the links of both forms of the address, as stored and trimmed in lower case', async () => {
    await signedInWithOpenLink();
    const stored = ' Eve@Office.Example.com ';
    const normalized = 'eve@office.example.com';
    await db().updateTable('office_users').set({ email: stored }).where('id', '=', eve.id).execute();
    // Replace the link of `signedInWithOpenLink()` by one under each form.
    await db().deleteFrom('office_password_reset_tokens').where('email', '=', eve.email).execute();
    const now = new Date();
    await db()
      .insertInto('office_password_reset_tokens')
      .values([stored, normalized].map((email) => ({ email, token_hash: 'h'.repeat(64), created_at: now })))
      .execute();

    expect((await app.make(DeleteEditorAccount).delete(eve.id)).ok).toBe(true);

    expect(await count('office_password_reset_tokens', ['email', stored])).toBe(0);
    expect(await count('office_password_reset_tokens', ['email', normalized])).toBe(0);
  });

  it('keeps the row, the sign-in and the reset link, and the editor stays signed in, when forget() throws', async () => {
    const editor = await signedInWithOpenLink();
    const forget = AccountSessions.prototype.forget;
    const marker = new Error('forget failed after its own work');
    const spy = vi.spyOn(AccountSessions.prototype, 'forget').mockImplementation(async function (this: AccountSessions, ...args) {
      await forget.apply(this, args);
      throw marker;
    });

    await expect(app.make(DeleteEditorAccount).delete(eve.id)).rejects.toBe(marker);

    expect(spy).toHaveBeenCalledOnce();

    expect(await count('office_users', ['id', eve.id])).toBe(1);
    expect(await count('office_sign_ins', ['user_id', eve.id])).toBe(1);
    expect(await count('office_password_reset_tokens', ['email', eve.email])).toBe(1);
    await editor.navigating().get('/office').assertOk();
  });

  it('throws and keeps the row, the sign-in and the reset link when forget() answers exists', async () => {
    const editor = await signedInWithOpenLink();
    const spy = vi.spyOn(AccountSessions.prototype, 'forget').mockResolvedValue({ ok: false, error: { kind: 'exists' } });

    await expect(app.make(DeleteEditorAccount).delete(eve.id)).rejects.toThrow(/still finds the deleted editor/);

    expect(spy).toHaveBeenCalledOnce();
    expect(await count('office_users', ['id', eve.id])).toBe(1);
    expect(await count('office_sign_ins', ['user_id', eve.id])).toBe(1);
    expect(await count('office_password_reset_tokens', ['email', eve.email])).toBe(1);
    await editor.navigating().get('/office').assertOk();
  });

  it('removes a reset link that is stored inside the transaction after forget(), once the delete commits', async () => {
    await signedInWithOpenLink();
    const forget = AccountSessions.prototype.forget;
    vi.spyOn(AccountSessions.prototype, 'forget').mockImplementation(async function (this: AccountSessions, ...args) {
      const forgotten = await forget.apply(this, args);
      // A request that read the row before the delete stores a link now; the broker itself refuses for the deleted row.
      expect((await app.make(OfficeGuard.PasswordBroker).createToken(eve.email)).ok).toBe(false);
      await db()
        .insertInto('office_password_reset_tokens')
        .values({ email: eve.email, token_hash: 'h'.repeat(64), created_at: new Date() })
        .execute();
      return forgotten;
    });

    expect((await app.make(DeleteEditorAccount).delete(eve.id)).ok).toBe(true);

    expect(await count('office_password_reset_tokens', ['email', eve.email])).toBe(0);
    expect(await invitedAgain(eve.email)).toBe(true);
  });

  it('makes no link when the editor is deleted and invited again under the address meanwhile, and the invitation’s own link works', async () => {
    const broker = app.make(OfficeGuard.PasswordBroker);
    const original = OfficeUserRepository.prototype.findForSignIn;
    let invited: number | undefined;

    // A request read Eve's row; the delete commits, the address is invited again, then the request stores its link.
    const spy = vi.spyOn(OfficeUserRepository.prototype, 'findForSignIn').mockImplementationOnce(async function (
      this: OfficeUserRepository,
      email,
    ) {
      const found = await original.call(this, email);

      expect((await app.make(DeleteEditorAccount).delete(eve.id)).ok).toBe(true);
      await db().insertInto('office_users').values({ name: 'New Eve', email, role: 'viewer', password: 'hash' }).execute();
      invited = (await db().selectFrom('office_users').select('id').where('email', '=', email).executeTakeFirstOrThrow()).id;

      return found;
    });
    const created = await broker.createToken(eve.email);

    expect(spy, 'the lookup and the read after the lost key write').toHaveBeenCalledTimes(2);
    expect(invited, 'the replaced lookup ran: the editor was deleted and invited again').toBeDefined();
    expect(invited).not.toBe(eve.id);
    expect(created, 'no link leaves for the account that was read').toStrictEqual({ ok: false, error: { kind: 'unavailable' } });
    expect(await count('office_password_reset_tokens', ['email', eve.email]), 'the link written meanwhile is removed').toBe(0);
    const read = () =>
      app
        .make(Connections)
        .get()
        .selectFrom('office_users')
        .select((eb) => ['id', secret(eb, 'password'), secret(eb, 'session_key')])
        .where('id', '=', invited!)
        .executeTakeFirstOrThrow();

    expect((await read()).session_key, 'the invited editor has no key written for it').toBeNull();

    const invitation = await broker.createTokenForTrustedCaller(eve.email);

    if (!invitation.ok) throw new Error('no link for the invitation');
    expect((await broker.reset(eve.email, invitation.value.token, 'a new password that is long enough')).ok).toBe(true);
  });

  it('cleans up after a raw delete of the row: end() answers missing and writes nothing, forget() removes the link', async () => {
    await signedInWithOpenLink();
    await db().deleteFrom('office_users').where('id', '=', eve.id).execute();

    expect(await app.make(OfficeAccountSessions).end(eve.id)).toEqual({ ok: false, error: { kind: 'missing' } });
    expect(await count('office_password_reset_tokens', ['email', eve.email])).toBe(1);

    expect(await app.make(OfficeAccountSessions).forget({ id: eve.id, email: eve.email })).toEqual({
      ok: true,
      value: undefined,
    });

    expect(await count('office_password_reset_tokens', ['email', eve.email])).toBe(0);
    expect(await invitedAgain(eve.email)).toBe(true);
  });

  it('answers exists for forget() on an editor who still exists, and writes nothing', async () => {
    const editor = await signedInWithOpenLink();

    expect(await app.make(OfficeAccountSessions).forget({ id: eve.id, email: eve.email })).toEqual({
      ok: false,
      error: { kind: 'exists' },
    });

    expect(await count('office_password_reset_tokens', ['email', eve.email])).toBe(1);
    expect(await count('office_sign_ins', ['user_id', eve.id])).toBe(1);
    await editor.navigating().get('/office').assertOk();
  });

  it('answers missing for an account deleted twice and for an id that never existed', async () => {
    await signedInWithOpenLink();

    expect((await app.make(DeleteEditorAccount).delete(eve.id)).ok).toBe(true);
    expect(await app.make(DeleteEditorAccount).delete(eve.id)).toEqual({ ok: false, error: { kind: 'missing' } });
    expect(await app.make(DeleteEditorAccount).delete(999_999)).toEqual({ ok: false, error: { kind: 'missing' } });
  });

  it('on Postgres, locks the sign-ins and the passkeys of the editor before it deletes the row', async () => {
    const connections = app.make(Connections);
    const seen: string[] = [];
    const stop = connections.onQuery((query) => seen.push(query.sql));

    expect((await app.make(DeleteEditorAccount).delete(eve.id)).ok).toBe(true);
    stop();
    const deleted = seen.findIndex((sql) => /^delete from ["`]office_users["`]/.test(sql));

    expect(deleted).toBeGreaterThan(0);
    // Before the delete only: `forget()` locks the passkeys again after it.
    const locks = seen.slice(0, deleted).filter((sql) => /^select ["`]id["`] from ["`]office_(sign_ins|passkeys)["`] /.test(sql));

    if (connections.options().driver === 'pgsql')
      expect(locks).toEqual([
        'select "id" from "office_sign_ins" where "user_id" = $1 order by "id" for update',
        'select "id" from "office_passkeys" where "user_id" = $1 order by "id" for update',
      ]);
    else expect(locks).toEqual([]);
  });
});
