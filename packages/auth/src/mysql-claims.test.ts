import { sql } from '@marmeon/database';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MYSQL_URL } from './__fixtures__/databases.ts';
import { EMAIL_CHANGES_TABLE } from './index.ts';
import { PASSKEYS_TABLE } from './passkeys/store.ts';
import { softAuthenticator, twoFactorCode } from './testing.ts';
import { bootClaimsApp, ORIGIN, type ClaimsApp } from './test-helpers/claims-app.ts';
import { TWO_FACTOR_TABLE } from './two-factor/store.ts';

// The cases that need a MySQL server: they run when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`).
describe.runIf(MYSQL_URL !== undefined)('the claims of the services on MySQL', () => {
  vi.setConfig({ testTimeout: 60_000 }); // a signed-in browser takes a password hash and several round trips; the server is shared
  let app: ClaimsApp;

  async function boot(privateRegistration: boolean) {
    app = await bootClaimsApp('mysql', { privateRegistration });
    // What was written in a transaction stays in the trace if that transaction commits, however soon after it the factor is taken out again.
    const db = app.connections.get<any>();

    await sql`create table claim_trace (what varchar(32) not null)`.execute(db);
    await sql`create trigger trace_two_factor after update on ${sql.id(TWO_FACTOR_TABLE)} for each row insert into claim_trace values ('two-factor')`.execute(
      db,
    );
    await sql`create trigger trace_passkey after insert on ${sql.id(PASSKEYS_TABLE)} for each row insert into claim_trace values ('passkey')`.execute(
      db,
    );
  }

  async function signedIn() {
    await app.signedIn();
    await sql`delete from claim_trace`.execute(app.connections.get<any>());
  }

  const act = (method: string, json: unknown = {}) => app.act(method, json);
  const rows = (table: string) => app.rows(table);
  const clear = async (table?: string) => {
    app.world.delivered.length = 0;
    app.world.applied.length = 0;
    app.hooks.afterFirstRead = undefined;
    await app.connections.get<any>().updateTable('users').set({ session_key: null }).execute();
    if (table !== undefined) await app.connections.get<any>().deleteFrom(table).execute();
    await signedIn();
  };

  describe('with a registry that does not ask for the address first', () => {
    beforeAll(() => boot(false), 120_000);
    afterAll(() => app.stop(), 60_000);
    beforeEach(() => clear(TWO_FACTOR_TABLE));
    afterEach(() => {
      app.hooks.afterFirstRead = undefined;
    });

    it('EmailChange.request() writes nothing for an account that ended after the transaction took its snapshot', async () => {
      app.hooks.afterFirstRead = app.ending;
      const answer = await act('email-request', { email: 'new@example.com', password: 'secret' });

      expect(answer.threw).toMatch(/needs a signed-in user/);
      expect(app.world.applied, 'the address was not written').toEqual([]);
      expect((await act('who')).id).toBeNull();
    });

    // Not a snapshot case: the confirmation renews the session key first, and the compare-and-set of the claim on that key decides (with or without READ COMMITTED).
    it('TwoFactor.confirm() stores no authenticator for an account whose sessions ended after the key was renewed', async () => {
      const { secret } = await act('tf-begin');

      app.hooks.afterFirstRead = app.ending;
      const answer = await act('tf-confirm', { code: twoFactorCode(secret), password: 'secret' });

      expect(answer).toEqual({ ok: false, kind: 'signed-out' });
      // Not stored and taken out again after the commit: never stored. The claim saw the ending and rolled the transaction back.
      expect(await rows('claim_trace')).toEqual([]);
    });

    it('Passkeys.register() stores no passkey for an account that ended after the transaction took its snapshot', async () => {
      const device = softAuthenticator({ origin: ORIGIN, rpId: 'localhost', algorithm: 'ES256', synced: false });
      const options = await act('pk-options');

      app.hooks.afterFirstRead = app.ending;
      const answer = await act('pk-register', { response: device.register(options), name: 'Phone', password: 'secret' });

      expect(answer).toMatchObject({ ok: false, kind: 'signed-out' });
      expect(((await rows(PASSKEYS_TABLE)) as any[]).map((row) => row.credential_id)).toEqual(['seed-credential']);
      expect(await rows('claim_trace'), 'never stored, not even to be taken out again after the commit').toEqual([]);
    });

    it('lets the same calls through when nothing ended', async () => {
      const { secret } = await act('tf-begin');

      expect(await act('tf-confirm', { code: twoFactorCode(secret), password: 'secret' })).toEqual({ ok: true });
      const device = softAuthenticator({ origin: ORIGIN, rpId: 'localhost', algorithm: 'ES256', synced: false });

      expect(
        await act('pk-register', { response: device.register(await act('pk-options')), name: 'Phone', password: 'secret' }),
      ).toEqual({ ok: true });
      expect(await act('email-request', { email: 'new@example.com', password: 'secret' })).toMatchObject({ ok: true });
      expect(app.world.applied).toEqual(['new@example.com']);
    });
  });

  describe('with a registry that mails a link first', () => {
    beforeAll(() => boot(true), 120_000);
    afterAll(() => app.stop(), 60_000);
    beforeEach(() => clear(EMAIL_CHANGES_TABLE));

    // Not a snapshot case: the key check is part of the statement that writes, which reads what is committed.
    it('EmailChange.request() stores no change and mails nothing for an account whose sessions ended meanwhile', async () => {
      app.hooks.afterFirstRead = app.ending;
      const answer = await act('email-request', { email: 'new@example.com', password: 'secret' });

      expect(answer.threw).toMatch(/needs a signed-in user/);
      expect(await rows(EMAIL_CHANGES_TABLE)).toEqual([]);
      expect(app.world.delivered).toEqual([]);
    });

    it('EmailChange.confirm() works inside a transaction of the app', async () => {
      expect(await act('email-request', { email: 'new@example.com', password: 'secret' })).toMatchObject({ ok: true });
      const token = app.world.delivered[0]!.token;

      expect(await act('email-confirm', { user: '1', token, inTransaction: true })).toEqual({ ok: true });
      expect(app.world.applied).toEqual(['new@example.com']);
      expect(await rows(EMAIL_CHANGES_TABLE), 'the link is used up').toEqual([]);
    });

    it('EmailChange.confirm() inside a transaction of the app: a taken address rolls the spent link back with it', async () => {
      expect(await act('email-request', { email: 'taken@example.com', password: 'secret' })).toMatchObject({ ok: true });
      const token = app.world.delivered[0]!.token;

      app.world.taken.add('taken@example.com');
      try {
        expect(await act('email-confirm', { user: '1', token, inTransaction: true, rollback: true })).toMatchObject({
          ok: false,
          kind: 'taken',
        });
      } finally {
        app.world.taken.clear();
      }

      expect(await rows(EMAIL_CHANGES_TABLE), 'the link is back with the rollback').toHaveLength(1);
    });

    it('EmailChange.request() twice at once for an account with no change leaves one row and mails both', async () => {
      const [first, second] = await Promise.all([
        act('email-request', { email: 'first@example.com', password: 'secret' }),
        act('email-request', { email: 'second@example.com', password: 'secret' }),
      ]);

      expect(first).toMatchObject({ ok: true });
      expect(second).toMatchObject({ ok: true });
      expect(await rows(EMAIL_CHANGES_TABLE)).toHaveLength(1);
      expect(app.world.delivered).toHaveLength(2);
    });

    // Not a snapshot case: the link is claimed by locking reads, which see what is committed.
    it('EmailChange.confirm() applies nothing for an account whose sessions ended meanwhile, and keeps the link', async () => {
      expect(await act('email-request', { email: 'new@example.com', password: 'secret' })).toMatchObject({ ok: true });
      const token = app.world.delivered[0]!.token;

      app.hooks.afterFirstRead = app.ending;
      const answer = await act('email-confirm', { user: '1', token });

      expect(answer).toMatchObject({ ok: false });
      expect(app.world.applied).toEqual([]);
      expect(await rows(EMAIL_CHANGES_TABLE)).toHaveLength(1);
    });
  });
});
