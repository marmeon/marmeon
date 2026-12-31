import { cookieNames } from '@marmeon/auth/testing';
import { Cache } from '@marmeon/cache';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from './factories/UserFactory.ts';
import { WARM_UP_TIMEOUT, warmUp } from './warm-up.ts';

beforeAll(warmUp, WARM_UP_TIMEOUT);

let app: TestApp;
let SESSION: string;
beforeEach(async () => {
  app = await createTestApp(application, { database: 'refresh' });
  ({ session: SESSION } = cookieNames(app));
});

describe("a session's lock that somebody else holds", () => {
  const signIn = async (email: string, client: Pick<TestApp, 'post'> = app) => {
    const response = await client.post('/login', { form: { email, password: 'password' } }).assertRedirect('/users/me');
    return response.cookie(SESSION)!;
  };
  const signOutOtherDevices = (client: ReturnType<TestApp['withCookie']>, password: string) =>
    client.post('/settings/devices/logout', { form: { password } });
  // `/users/me` sends a user to their page and answers a guest 401.
  const assertSignedIn = (session: string) => app.withCookie(SESSION, session).expectingJson().get('/users/me').assertStatus(302);
  const assertGuest = (session: string) => app.withCookie(SESSION, session).expectingJson().get('/users/me').assertUnauthorized();

  // A blocked request waits its full 10 seconds before it answers 423; the timeout leaves room for a second one that should not wait.
  it(
    "signing out does not wait for the session's lock, and the next sign-in has a lock of its own",
    { timeout: 60_000 },
    async () => {
      const ada = await app.factory(UserFactory).create();
      const shared = await signIn(ada.email);
      const phone = await signIn(ada.email);

      // The lock's name, as a blocked route asks for it. A wrong password keeps the session under its id.
      const cache = app.make(Cache);
      const locks = vi.spyOn(cache, 'lock');
      await signOutOtherDevices(app.withCookie(SESSION, shared).expectingJson(), 'not the password').assertStatus(422);
      const name = locks.mock.calls.map(([asked]) => asked).find((asked) => asked.startsWith('session:'))!;

      const held = cache.lock(name, 60);
      expect(await held.get()).toBe(true);
      try {
        await signOutOtherDevices(app.withCookie(SESSION, shared).expectingJson(), 'password').assertStatus(423);
        await assertSignedIn(shared);
        await assertSignedIn(phone);

        const signedOut = await app.withCookie(SESSION, shared).post('/logout').assertStatus(303).assertRedirect('/login');
        await assertGuest(shared);

        // The browser signs in again with the cookie that the sign-out left it.
        const browser = app.withCookie(SESSION, signedOut.cookie(SESSION)!);
        const next = await signIn(ada.email, browser);
        await signOutOtherDevices(app.withCookie(SESSION, next), 'password')
          .assertStatus(303)
          .assertRedirect('/settings/security');
        await assertGuest(phone);

        expect(await held.owned()).toBe(true);
      } finally {
        await held.release();
      }
    },
  );
});
