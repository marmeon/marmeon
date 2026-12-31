import { cookieNames } from '@marmeon/auth/testing';
import { createHttpKernel } from '@marmeon/server';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from './factories/UserFactory.ts';
import { FakeTab, ORIGIN } from './fake-tab.ts';
import { WARM_UP_TIMEOUT, warmUpDatabase } from './warm-up.ts';

beforeAll(warmUpDatabase, WARM_UP_TIMEOUT);

// The client sends a form's real method. A browser follows a 302 of a PUT with the same PUT and its body, a 303 with a GET.
const credentials = { email: 'ada@example.com', password: 'password' };
const change = { email: 'new@example.com', current_password: 'password' };
// The query tells the form's page from the confirmation's own fallback, the security page without one.
const PAGE = '/settings/security?from=email';
const headers = { referer: ORIGIN + PAGE };

let app: TestApp;
beforeEach(async () => {
  app = await createTestApp(application, { database: 'refresh' });
  await app.factory(UserFactory).create({ email: credentials.email });
});
afterEach(() => app.close());

/** A tab signed in on the security page. */
async function signedInTab() {
  const tab = new FakeTab(createHttpKernel(app.application), { bfcache: true });
  await tab.open('/login');
  await tab.visit('/login', { method: 'post', data: credentials });
  await tab.visit(PAGE);
  expect(tab.visible.component).toBe('auth/Security');
  return tab;
}

describe('a form of the client that is turned away', () => {
  it('answers PUT /settings/email without a recent confirmation with a 303 to the confirmation page', async () => {
    const { session } = cookieNames(app);
    const login = await app.post('/login', { form: credentials });
    app.travel({ minutes: 16 });
    await app
      .withCookie(session, login.cookie(session)!)
      .put('/settings/email', { form: change, headers })
      .assertStatus(303)
      .assertHeader('location', '/confirm-password');
  });

  it('shows the confirmation page, comes back to the form after it, and saves the second time', async () => {
    const tab = await signedInTab();
    app.travel({ minutes: 16 });
    const save = () => tab.visit('/settings/email', { method: 'put', data: change, headers });

    let asked = tab.requests.length;
    await save();
    expect(tab.requests.slice(asked)).toEqual(['PUT /settings/email (visit)', 'GET /confirm-password (visit)']);
    expect(tab.visible.component).toBe('auth/ConfirmPassword');
    await app.assertDatabaseCount('email_changes', 0);

    await tab.visit('/confirm-password', { method: 'post', data: { password: credentials.password } });
    expect(tab.visible.component).toBe('auth/Security');
    expect(tab.entries[tab.index]!.url).toBe(ORIGIN + PAGE);

    asked = tab.requests.length;
    await save();
    expect(tab.requests.slice(asked)).toEqual(['PUT /settings/email (visit)', 'GET /settings/security (visit)']);
    expect(tab.visible.props).toMatchObject({ pendingEmail: change.email });
    await app.assertDatabaseHas('email_changes', { email: change.email });
  });

  it('shows the login page when the session ended while the form was open', async () => {
    const tab = await signedInTab();
    await tab.signOutElsewhere();

    const asked = tab.requests.length;
    await tab.visit('/settings/email', { method: 'put', data: change, headers });
    expect(tab.requests.slice(asked)).toEqual(['PUT /settings/email (visit)', 'GET /login (visit)']);
    expect(tab.visible.component).toBe('auth/Login');
  });
});
