import { Cache } from '@marmeon/cache';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { drivers } from './__fixtures__/databases.ts';
import { EMAIL_CHANGES_TABLE } from './index.ts';
import { claimTransaction } from './mysql.ts';
import { PASSKEYS_TABLE } from './passkeys/store.ts';
import { softAuthenticator, twoFactorCode } from './testing.ts';
import { bootClaimsApp, ORIGIN, type ClaimsApp } from './test-helpers/claims-app.ts';
import { TWO_FACTOR_TABLE } from './two-factor/store.ts';

// On MySQL as well when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`).

type Method = 'begin' | 'confirm' | 'regenerate' | 'register' | 'request';

const NAMES: Record<Method, string> = {
  begin: 'TwoFactor.begin()',
  confirm: 'TwoFactor.confirm()',
  regenerate: 'TwoFactor.regenerateRecoveryCodes()',
  register: 'Passkeys.register()',
  request: 'EmailChange.request()',
};
const ALL: Method[] = ['begin', 'confirm', 'regenerate', 'register', 'request'];
const refusal = (name: string) => new RegExp(`^${name.replace(/[.()]/g, '\\$&')} must run outside a database transaction: `);

/** Does what `method` needs first, and returns the call to make. */
async function prepare(app: ClaimsApp, method: Method): Promise<{ action: string; body: Record<string, unknown> }> {
  const password = 'secret';

  if (method === 'begin') return { action: 'tf-begin', body: {} };
  if (method === 'request') return { action: 'email-request', body: { email: 'new@example.com', password } };
  if (method === 'register') {
    const device = softAuthenticator({ origin: ORIGIN, rpId: 'localhost', algorithm: 'ES256', synced: false });
    const response = device.register(await app.act('pk-options'));

    return { action: 'pk-register', body: { response, name: 'Phone', password } };
  }

  const { secret } = await app.act('tf-begin');
  const confirm = { code: twoFactorCode(secret), password };

  if (method === 'confirm') return { action: 'tf-confirm', body: confirm };
  expect(await app.act('tf-confirm', confirm)).toEqual({ ok: true });

  return { action: 'tf-regenerate', body: { password } };
}

/** Everything a refused call must leave as it was. */
async function stored(app: ClaimsApp) {
  return {
    sessionKey: await app.keyOfAccount(),
    passkeys: (await app.rows(PASSKEYS_TABLE)).map((row) => row.credential_id),
    authenticators: await app.rows(TWO_FACTOR_TABLE),
    recoveryCodes: await app.rows('two_factor_recovery_codes'),
    emailChanges: await app.rows(EMAIL_CHANGES_TABLE),
  };
}

/** A signed-in browser with nothing stored but the seed passkey, and no count or pause of an earlier test. */
async function reset(app: ClaimsApp) {
  app.users.connections = app.connections;
  app.world.delivered.length = 0;
  app.world.applied.length = 0;
  await app.application.container.make(Cache).flush();
  await app.connections.get<any>().updateTable('users').set({ session_key: null }).execute();
  for (const table of [TWO_FACTOR_TABLE, 'two_factor_recovery_codes', EMAIL_CHANGES_TABLE])
    await app.connections.get<any>().deleteFrom(table).execute();
  await app.signedIn();
}

/** The refused call changes nothing and takes nothing, so the same call works outside the transaction. */
async function refusesAndThenWorks(app: ClaimsApp, method: Method) {
  const { action, body } = await prepare(app, method);
  const before = await stored(app);

  // Refused before the password check: more wrong passwords than the throttle allows count for nothing.
  if ('password' in body)
    for (let attempt = 0; attempt < 6; attempt++) {
      const answer = await app.act(action, { ...body, password: 'wrong', inTransaction: true });

      expect(answer.threw).toMatch(refusal(NAMES[method]));
    }

  const answer = await app.act(action, { ...body, inTransaction: true });

  expect(answer.threw).toMatch(refusal(NAMES[method]));
  expect(await stored(app)).toEqual(before);
  expect(app.world.delivered).toEqual([]);
  expect(app.world.applied).toEqual([]);
  expect((await app.act('who')).id, 'the session stands').toBe(1);

  const outside = await app.act(action, body);

  if (method === 'begin') expect(outside.secret).toEqual(expect.any(String));
  else expect(outside).toMatchObject({ ok: true });
}

describe.each(drivers)('storing something for the signed-in account inside a transaction, on %s', (driver) => {
  vi.setConfig({ testTimeout: 60_000 }); // a signed-in browser takes a password hash and several round trips; the server is shared

  describe('with a registry that does not ask for the address first', () => {
    let app: ClaimsApp;

    beforeAll(async () => {
      app = await bootClaimsApp(driver, { privateRegistration: false });
    }, 120_000);
    afterAll(() => app.stop(), 60_000);
    beforeEach(() => reset(app));

    it.each(ALL.filter((method) => method !== 'request'))(
      '%s: refused before anything happens, and the same call works outside',
      (method) => refusesAndThenWorks(app, method),
    );

    it.each(ALL)('%s: refused inside a transaction of another connection', async (method) => {
      const { action, body } = await prepare(app, method);
      const before = await stored(app);
      const answer = await app.act(action, { ...body, inTransaction: true, on: 'other' });

      expect(answer.threw).toMatch(refusal(NAMES[method]));
      expect(await stored(app)).toEqual(before);
      expect(app.world.applied).toEqual([]);
    });

    it('claimTransaction() rejects inside a transaction of any connection, and never calls the work', async () => {
      let called = false;
      const work = async () => {
        called = true;
      };

      for (const connections of [app.connections, app.other])
        await expect(connections.transaction(() => claimTransaction(app.connections, work))).rejects.toThrow(
          refusal('Storing something for the signed-in account'),
        );
      expect(called).toBe(false);
    });

    it('TwoFactor.begin() works from afterCommit()', async () => {
      expect(await app.act('tf-begin', { inTransaction: true, afterCommit: true })).toEqual({ secret: expect.any(String) });
      expect(await app.rows(TWO_FACTOR_TABLE)).toHaveLength(1);
    });

    it("TwoFactor.begin() works inside the isolation of a test (createTestApp's database: 'refresh')", async () => {
      const isolation = await app.connections.isolate();

      try {
        expect(await app.act('tf-begin')).toEqual({ secret: expect.any(String) });
      } finally {
        await isolation.rollback();
      }
    });
  });

  describe('with a registry that mails a link first, and a pause between two requests', () => {
    let app: ClaimsApp;

    beforeAll(async () => {
      app = await bootClaimsApp(driver, { privateRegistration: true, throttleSeconds: 3600 });
    }, 120_000);
    afterAll(() => app.stop(), 60_000);
    beforeEach(() => reset(app));

    it('request: refused before it sets the pause, and sends one link outside', async () => {
      await refusesAndThenWorks(app, 'request');
      expect(app.world.delivered).toHaveLength(1);
    });

    // The transaction's snapshot is older than the end of the session: a claim inside it would still see the session as valid.
    it.runIf(driver === 'pgsql').each(['repeatable read', 'serializable'])(
      'request: mails no link for a session that ended after a %s transaction took its snapshot',
      async (level) => {
        const answer = await app.act('email-request', {
          email: 'new@example.com',
          password: 'secret',
          inTransaction: true,
          level,
          end: 'before',
        });

        expect(app.world.delivered).toEqual([]);
        expect(await app.rows(EMAIL_CHANGES_TABLE)).toEqual([]);
        expect(answer.threw).toMatch(refusal(NAMES.request));
      },
    );
  });

  // The check "after the commit" of the call would run before the app's commit: a session that ends in between would keep what was stored.
  describe.runIf(driver === 'pgsql')('with the accounts on another connection', () => {
    let app: ClaimsApp;

    beforeAll(async () => {
      app = await bootClaimsApp(driver, { privateRegistration: false });
    }, 120_000);
    afterAll(() => app.stop(), 60_000);
    beforeEach(() => reset(app));

    it.each(ALL)('%s: stores nothing for a session that ends before the commit', async (method) => {
      const { action, body } = await prepare(app, method);
      const before = await stored(app);

      app.users.connections = app.other;
      const answer = await app.act(action, { ...body, inTransaction: true, end: 'after' });
      const after = await stored(app);

      expect(after.passkeys).toEqual(['seed-credential']);
      expect(after.authenticators).toEqual(before.authenticators); // for confirm: still unconfirmed
      expect(after.recoveryCodes).toEqual(before.recoveryCodes);
      expect(app.world.applied).toEqual([]);
      expect(answer.threw).toMatch(refusal(NAMES[method]));
    });
  });
});
