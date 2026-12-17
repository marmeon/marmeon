import { PasswordBroker, type PasswordHash } from '@marmeon/auth';
import { Connections, secret } from '@marmeon/database';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import application from '../../bootstrap/app.ts';
import { AccountDeletion } from './AccountDeletion.ts';
import { UserFactory, FACTORY_PASSWORD_HASH } from './factories/UserFactory.ts';
import { UserRepository } from './UserRepository.ts';
import { WARM_UP_TIMEOUT, warmUpDatabase } from './warm-up.ts';

beforeAll(warmUpDatabase, WARM_UP_TIMEOUT);

const EMAIL = 'sealed-link-ada@example.com';
const NEW_PASSWORD = 'a new password that is long enough';

/**
 * A request reads Ada's account to make her reset link; before it writes the link, her account is deleted with the starter kit's
 * `AccountDeletion` (which forgets her links) and the address is registered again. The link lands after both: it must open nothing.
 * The starter kit's `register()` gives the new account its own session key, so this proves the key half of the seal; the id half is
 * proved by the back office's test (an editor invited again has `null` as key and a new id).
 */
describe('a reset link written after the account was deleted and its address registered again', () => {
  let app: TestApp;
  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  const credentials = (id: number) =>
    app
      .make(Connections)
      .get()
      .selectFrom('users')
      .select((eb) => ['id', secret(eb, 'password'), secret(eb, 'session_key')])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
  const links = async () =>
    (
      await app
        .make(Connections)
        .get<any>()
        .selectFrom('password_reset_tokens')
        .select('email')
        .where('email', '=', EMAIL)
        .execute()
    ).length;

  it('opens not the account made later under the address (it has a session key of its own), and that account’s own link works', async () => {
    app = await createTestApp(application, { database: 'isolated' });
    const old = await app.factory(UserFactory).create({ email: EMAIL });
    const repository = app.make(UserRepository);
    const broker = app.make(PasswordBroker);
    const original = repository.findForSignIn.bind(repository);
    let newcomer: number | undefined;

    const spy = vi.spyOn(repository, 'findForSignIn').mockImplementationOnce(async (email) => {
      const found = await original(email); // read before the deletion

      expect((await app.make(AccountDeletion).delete([old.id])).deleted).toHaveLength(1);
      const registered = await repository.register({
        name: 'New Ada',
        email: EMAIL,
        password: FACTORY_PASSWORD_HASH as PasswordHash,
        locale: 'en',
      });

      if (!registered.ok) throw new Error('the address was not free');
      newcomer = registered.value.id;

      return found; // the link is written for the account read before
    });
    const created = await broker.createToken(EMAIL);

    if (!created.ok) throw new Error('no token');
    expect(await links(), 'the link was written after the deletion').toBe(1);
    expect(spy).toHaveBeenCalledOnce();
    expect(newcomer, 'the replaced lookup ran: the account was deleted and registered again').toBeDefined();
    expect(newcomer).not.toBe(old.id);
    const before = await credentials(newcomer!);

    expect(await broker.reset(EMAIL, created.value.token, NEW_PASSWORD)).toStrictEqual({
      ok: false,
      error: { kind: 'invalid-token' },
    });
    expect(await credentials(newcomer!), 'password and session key of the new account').toEqual(before);
    expect(await links(), 'the link is spent').toBe(0);

    const own = await broker.createToken(EMAIL);

    if (!own.ok) throw new Error('no token for the new account');
    expect((await broker.reset(EMAIL, own.value.token, NEW_PASSWORD)).ok).toBe(true);
    expect((await credentials(newcomer!)).session_key).not.toBe(before.session_key);
  });
});
