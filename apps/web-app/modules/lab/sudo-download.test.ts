import { UserRepository, type User } from '#modules/auth';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UserFactory } from '../auth/factories/UserFactory.ts';
import application from '../../bootstrap/app.ts';
import { WARM_UP_TIMEOUT, warmUp } from '../auth/warm-up.ts';

/** `/lab/sudo-download`: sudo mode that asks after the policy — the administrator is asked, another account is refused. */

beforeAll(warmUp, WARM_UP_TIMEOUT);

const PATH = '/lab/sudo-download';
const html = { accept: 'text/html' };
const json = { accept: 'application/json' };

let app: TestApp;
let ada: User, alan: User;

beforeEach(async () => {
  app = await createTestApp(application, { database: 'refresh', seed: true, env: { LAB_PAGES: 'true' } });
  const [first, second] = (await app.make(UserRepository).query().selectAll().orderBy('id').execute()) as User[];
  ada = first!;
  alan = second!;
});
afterEach(async () => app?.close());

const SESSION = 'marmeon_session';

describe('the lab download behind sudo mode, asked after the policy', () => {
  it('asks an administrator for the password, lets the download through inside the window, and asks again once it is over', async () => {
    const away = await app.actingAs(ada).get(PATH, { headers: html }).assertRedirect('/confirm-password');
    const confirmed = await app
      .withCookie(SESSION, away.cookie(SESSION)!)
      .post('/confirm-password', { form: { password: 'password' } })
      .assertRedirect(PATH);
    const session = () => app.withCookie(SESSION, confirmed.cookie(SESSION)!);
    const download = await session().get(PATH, { headers: html });

    download.assertOk();
    expect(download.headers.get('content-disposition')).toMatch(/^attachment/);
    expect(download.body).toContain('ada@example.com');
    app.travel({ minutes: 20 });
    (await session().get(PATH, { headers: html })).assertRedirect('/confirm-password');
    (await session().get(PATH, { headers: json })).assertStatus(423);
  });

  it('answers an account without the right with the 403 and no confirmation page, once the window is over as before', async () => {
    const acting = app.actingAs(alan);

    (await acting.get(PATH, { headers: html })).assertForbidden();
    app.travel({ minutes: 20 });
    const refused = await acting.get(PATH, { headers: html });

    refused.assertForbidden();
    expect(refused.headers.get('location')).toBeNull();
    (await acting.get(PATH, { headers: json })).assertForbidden();
  });

  it('sends a guest to the sign-in page, not to the confirmation page', async () => {
    (await app.get(PATH, { headers: html })).assertRedirect('/login');
  });

  it('leaves an unverified address to verified(), whose answer comes before the password is asked', async () => {
    const unverified = await app.factory(UserFactory).state('unverified').create();
    const acting = app.actingAs(unverified);

    app.travel({ minutes: 20 });
    const answer = await acting.get(PATH, { headers: html });

    answer.assertRedirect('/email/verify');
  });

  it('is a 404 while the lab is off, before anybody is asked for anything', async () => {
    await app.close();
    app = await createTestApp(application, { database: 'refresh', env: { LAB_PAGES: 'false' } });
    // The old users are gone with the refreshed database: this one is made in the new app.
    const admin = await app.factory(UserFactory).create({ email: 'ada@example.com' });
    (await app.actingAs(admin).get(PATH, { headers: html })).assertNotFound();
  });
});
