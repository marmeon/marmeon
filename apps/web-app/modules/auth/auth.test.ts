import { AccessTokenStore, Auth, authenticate, Hasher, PasswordHasher, TwoFactorState, type PasswordHash } from '@marmeon/auth';
import { RateLimiter } from '@marmeon/cache';
import { defineModule, Logger, type LogContext } from '@marmeon/core';
import { Controller, defineRoutes, everyone } from '@marmeon/http';
import { Connections } from '@marmeon/database';
import { Database, secret, type Row } from '@marmeon/database';
import { Mailer } from '@marmeon/mail';
import { createHttpKernel } from '@marmeon/server';
import { cookieNames } from '@marmeon/auth/testing';
import { createTestApp, type TestApp, type TestResponse } from '@marmeon/testing';
import { UserFactory } from './factories/UserFactory.ts';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import application from '../../bootstrap/app.ts';
import type { User } from './users.ts';
import { UserRepository } from './UserRepository.ts';
import type { ConfirmPasswordController } from './controllers/ConfirmPasswordController.ts';
import type { LoginController } from './controllers/LoginController.ts';
import type { RegisterController } from './controllers/RegisterController.ts';
import type { ResetPasswordController } from './controllers/ResetPasswordController.ts';
import { SendAccountExistsMailJob } from './jobs/SendAccountExistsMailJob.ts';
import { SendPasswordResetLinkJob } from './jobs/SendPasswordResetLinkJob.ts';
import { AccountExistsMail } from './mail/AccountExistsMail.ts';
import { ResetPasswordMail } from './mail/ResetPasswordMail.ts';
import { VerifyEmailMail } from './mail/VerifyEmailMail.ts';
import type { UpdatePasswordController } from './controllers/UpdatePasswordController.ts';
import type { ShowLoginController } from './controllers/ShowLoginController.ts';
import { WARM_UP_TIMEOUT, warmUp } from './warm-up.ts';

/** How many sign-ins hold a remember-me token (the token hangs on the row of its sign-in). */
const rememberTokens = async () =>
  (
    await app
      .make(Connections)
      .get<any>()
      .selectFrom('sign_ins')
      .select('id')
      .where('remember_selector', 'is not', null)
      .execute()
  ).length;

// Cold starts in a hook with its own time, not in the first test's 5 s (the worker's database, the queues, mjml, the mails).
beforeAll(warmUp, WARM_UP_TIMEOUT);

/** A route that ends the other sessions of the signed-in account through `auth.updateSessionKey()`. */
class EndOtherSessionsController extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }
  async handle() {
    await this.#auth.updateSessionKey();
    return { done: true };
  }
}

const fixtures = defineModule({
  name: 'session-key-fixtures',
  routes: defineRoutes((Route) => {
    Route.middleware(authenticate()).authorize(everyone).post('/fixtures/end-other-sessions', EndOtherSessionsController);
  }),
});

let app: TestApp;
let SESSION: string;
let REMEMBER: string;

/** A second-factor source that reports an authenticator for the one account `holder()` names. */
class TotpFor extends TwoFactorState {
  readonly #holder: () => unknown;

  constructor(holder: () => unknown) {
    super();
    this.#holder = holder;
  }

  async factors(id: unknown) {
    return id === this.#holder() ? (['totp'] as const) : [];
  }

  async enabledSince() {
    return undefined;
  }

  async removeAll() {}
}

beforeEach(async () => {
  app = await createTestApp({ ...application, modules: [...application.modules!, fixtures] }, { database: 'refresh' });
  ({ session: SESSION, remember: REMEMBER } = cookieNames(app));
});

describe('auth module', () => {
  const credentials = (user: User, password = 'password') => ({ form: { email: user.email, password } });

  it('signs in with e-mail and password in a regenerated session (303 to the profile)', async () => {
    const grace = await app.factory(UserFactory).create({ name: 'Grace Hopper' });
    const planted = await app.get('/login'); // a session id handed out before login …
    const response = await app
      .withCookie(SESSION, planted.cookie(SESSION)!)
      .post('/login', credentials(grace))
      .assertStatus(303)
      .assertRedirect('/users/me')
      .assertValid()
      .assertAuthenticated(grace);

    // … does not survive it: the planted cookie is a guest's, the new one is signed in.
    expect(response.cookie(SESSION)).not.toBe(planted.cookie(SESSION));
    await app.withCookie(SESSION, planted.cookie(SESSION)!).get('/users/me').assertRedirect('/login');
    await app.withCookie(SESSION, response.cookie(SESSION)!).get('/users/me').assertRedirect(`/users/${grace.public_id}`);
  });

  it('normalizes the e-mail in the request — never the password', async () => {
    const ada = await app.factory(UserFactory).create({ email: 'ada@example.com' });
    await app
      .post('/login', { form: { email: '  ADA@Example.COM ', password: 'password' } })
      .assertRedirect('/users/me')
      .assertAuthenticated(ada);
    await app
      .post('/login', { form: { email: 'ada@example.com', password: ' password ' } })
      .assertInvalid<LoginController>(['email'])
      .assertGuest();
  });

  it('validates the login (LoginRequest) next to the fields', async () => {
    await app
      .post('/login', { form: { email: 'nope', password: '' } })
      .assertRedirect('/')
      .assertInvalid<LoginController>({
        email: 'Enter a valid e-mail address.',
        password: 'Enter your password.',
      });
    await app
      .expectingJson()
      .post('/login', { json: {} })
      .assertUnprocessable()
      .assertInvalid<LoginController>(['email', 'password']);
  });

  it('enumeration: an unknown e-mail is answered exactly like a wrong password', async () => {
    const ada = await app.factory(UserFactory).create();
    const answer = async (email: string) => {
      const response = await app.post('/login', {
        form: { email, password: 'wrong' },
        headers: { referer: 'http://localhost/login' },
      });
      return { status: response.status, location: response.headers.get('location'), errors: response.session().errors };
    };
    const wrongPassword = await answer(ada.email);
    expect(wrongPassword).toEqual({
      status: 303,
      location: '/login',
      errors: { email: ['These credentials do not match our records.'] },
    });
    expect(await answer('nobody@example.com')).toEqual(wrongPassword);
    await app
      .expectingJson()
      .post('/login', { json: { email: 'nobody@example.com', password: 'x' } })
      .assertUnprocessable()
      .assertExactJson({
        message: 'These credentials do not match our records.',
        errors: { email: ['These credentials do not match our records.'] },
      });
  });

  it('the password is never flashed — the form comes back with the e-mail only', async () => {
    const response = await app
      .post('/login', {
        form: { email: 'nobody@example.com', password: 'hunter2' },
        headers: { referer: 'http://localhost/login' },
      })
      .assertSessionHas('_old_input', { email: 'nobody@example.com' });
    expect(JSON.stringify(response.session())).not.toContain('hunter2');
    await app
      .withCookie(SESSION, response.cookie(SESSION)!)
      .navigating()
      .get('/login')
      .assertPage<ShowLoginController>('auth/Login', {
        old: { email: 'nobody@example.com' },
        errors: { email: ['These credentials do not match our records.'] },
      });
  });

  it('signs out: a guest again, a new session, and a message on the login page', async () => {
    const ada = await app.factory(UserFactory).create();
    // The redirect delivers no message: it waits in the new session for the page that is shown.
    const response = await app.actingAs(ada).post('/logout').assertRedirect('/login').assertGuest().assertNoFlash();
    await app
      .withCookie(SESSION, response.cookie(SESSION)!)
      .navigating()
      .get('/login')
      .assertPage<ShowLoginController>('auth/Login', { auth: { user: null } })
      .assertFlash('toast', { kind: 'success', message: 'You have been signed out.' });
    await app.post('/logout').assertRedirect('/login'); // guests cannot sign out
  });

  it('signs in, reads a protected page and signs out as one browser, keeping the cookies between requests', async () => {
    const ada = await app.factory(UserFactory).create();
    const browser = app.keepingCookies();
    await browser.get('/users/me').assertRedirect('/login');
    await browser.post('/login', credentials(ada)).assertRedirect('/users/me').assertAuthenticated(ada);
    await browser.get('/users/me').assertRedirect(`/users/${ada.public_id}`);
    await browser.get(`/users/${ada.public_id}`).assertOk();
    await browser.post('/logout').assertRedirect('/login').assertGuest();
    await browser.get('/users/me').assertRedirect('/login');
  });

  it('keeps signed-in people away from the login page, and brings guests back where they wanted to go', async () => {
    const ada = await app.factory(UserFactory).create();
    await app.actingAs(ada).get('/login').assertRedirect('/users/me');
    await app.actingAs(ada).post('/login', credentials(ada)).assertRedirect('/users/me');

    const away = await app.get(`/users/${ada.public_id}/edit`, { headers: { accept: 'text/html' } }).assertRedirect('/login');
    await app
      .withCookie(SESSION, away.cookie(SESSION)!)
      .post('/login', credentials(ada))
      .assertRedirect(`/users/${ada.public_id}/edit`);
  });

  it('a password changed elsewhere ends the other sessions', async () => {
    const ada = await app.factory(UserFactory).create();
    const signedIn = await app.post('/login', credentials(ada)).assertAuthenticated(ada);
    const laptop = app.withCookie(SESSION, signedIn.cookie(SESSION)!).expectingJson();
    await laptop.get('/users/me').assertRedirect(`/users/${ada.public_id}`);
    // A new password writes a new session key with it; a hash alone would end nothing (a rehash at sign-in writes one).
    const users = app.make(UserRepository);
    await users.updatePasswordHash(ada.id, await app.make(Hasher).make('changed on the phone'));
    await laptop.get('/users/me').assertRedirect(`/users/${ada.public_id}`);
    await users.updatePasswordHash(ada.id, await app.make(Hasher).make('changed on the phone, again'), {
      sessionKey: 'n'.repeat(43),
    });
    await laptop.get('/users/me').assertUnauthorized();
  });

  it('rehashes a password made with other costs at the next login', async () => {
    const legacy = await new PasswordHasher({
      driver: 'scrypt',
      argon2: { memory: 1024, time: 1, parallelism: 1 },
      scrypt: { cost: 10, blockSize: 8, parallelism: 1 },
    }).make('password');
    const ada = await app.factory(UserFactory).create({ password: legacy });
    await app.post('/login', credentials(ada)).assertAuthenticated(ada);
    expect(await storedHash(ada.id)).toMatch(/^\$argon2id\$v=19\$m=1024,t=1,p=1\$/);
  });

  it('a rehash at sign-in ends no other session', async () => {
    const legacy = await new PasswordHasher({
      driver: 'scrypt',
      argon2: { memory: 1024, time: 1, parallelism: 1 },
      scrypt: { cost: 10, blockSize: 8, parallelism: 1 },
    }).make('password');
    const ada = await app.factory(UserFactory).create();
    const phone = await app.post('/login', credentials(ada)).assertAuthenticated(ada);
    // The costs moved on since: the next sign-in with the password writes the hash anew — and leaves the phone signed in.
    await app.make(UserRepository).updatePasswordHash(ada.id, legacy);
    await app.post('/login', credentials(ada)).assertAuthenticated(ada);
    expect(await storedHash(ada.id)).toMatch(/^\$argon2id\$v=19\$m=1024,t=1,p=1\$/);
    await app
      .withCookie(SESSION, phone.cookie(SESSION)!)
      .expectingJson()
      .get('/users/me')
      .assertRedirect(`/users/${ada.public_id}`);
  });

  it("CSRF: a guest signs in by the browser's word — no session, no token; from elsewhere 403; without any word the token decides", async () => {
    await app.close(); // one database app per test
    const protectedApp = await createTestApp(application, { csrf: true, database: 'refresh' });
    const ada = await protectedApp.factory(UserFactory).create();
    // The login page of a guest: no token, no cookie — nothing kept for a visitor.
    const page = await protectedApp.navigating().get('/login');
    expect(page.page()!.csrf).toBeUndefined();
    expect(page.headers.getSetCookie()).toEqual([]);
    // From another site: refused before anything else (stage 1 Fetch Metadata, stage 2 Origin).
    await protectedApp.post('/login', { ...credentials(ada), headers: { 'sec-fetch-site': 'cross-site' } }).assertStatus(403);
    await protectedApp
      .post('/login', { ...credentials(ada), headers: { 'sec-fetch-site': 'same-site', origin: 'https://blog.localhost' } })
      .assertStatus(403);
    await protectedApp.post('/login', { ...credentials(ada), headers: { origin: 'https://evil.example' } }).assertStatus(403);
    // Neither header (an old client, a script): the token — a guest has none.
    await protectedApp.post('/login', credentials(ada)).assertStatus(419);
    // The app's own page: in.
    const response = await protectedApp
      .post('/login', { ...credentials(ada), headers: { 'sec-fetch-site': 'same-origin' } })
      .assertRedirect('/users/me')
      .assertAuthenticated(ada);
    // Signed in: the session has a token (the XSRF-TOKEN cookie, its pages); without the browser's word, only it works.
    const signedIn = protectedApp.withCookie(SESSION, response.cookie(SESSION)!);
    await signedIn.post('/logout').assertStatus(419);
    await signedIn
      .post('/logout', { form: { _token: decodeURIComponent(response.cookie('XSRF-TOKEN')!) } })
      .assertRedirect('/login')
      .assertGuest();
  });

  it('throttles failed logins per e-mail and address — five a minute, keyed on the validated e-mail', async () => {
    const ada = await app.factory(UserFactory).create({ email: 'ada@example.com' });
    for (let attempt = 1; attempt <= 5; attempt++) {
      await app
        .post('/login', credentials(ada, 'wrong'))
        .assertInvalid<LoginController>({ email: 'These credentials do not match our records.' });
    }
    // Writing the e-mail differently does not open a new budget (the key is the normalized e-mail) …
    await app
      .post('/login', { form: { email: ' ADA@example.com', password: 'password' } })
      .assertInvalid<LoginController>({ email: /^Too many login attempts\. Please try again in \d+ seconds\.$/ })
      .assertGuest();
    // … and even the right password waits.
    await app.post('/login', credentials(ada)).assertInvalid<LoginController>({ email: /^Too many login attempts/ });
    // Another person's budget is their own; a success clears it.
    const alan = await app.factory(UserFactory).create();
    await app.post('/login', credentials(alan, 'wrong')).assertInvalid<LoginController>(['email']);
    await app.post('/login', credentials(alan)).assertAuthenticated(alan);
    for (let attempt = 1; attempt <= 5; attempt++) await app.post('/login', credentials(alan, 'wrong'));
    await app.post('/login', credentials(alan, 'wrong')).assertInvalid<LoginController>({ email: /^Too many login attempts/ });
  });

  describe('a sign-in limit counts a client, not an address', () => {
    /** A JSON sign-in as it arrives from `remote` (the connection's peer; no proxy is trusted, so X-Forwarded-For counts for nothing). */
    const signInFrom = async (remote: string, email: string, headers: Record<string, string> = {}) => {
      const response = await createHttpKernel(app.application).request(
        '/login',
        {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json', ...headers },
          body: JSON.stringify({ email, password: 'wrong' }),
        },
        { remoteAddress: remote },
      );
      const errors = response.status === 422 ? ((await response.json()) as { errors: { email: string[] } }).errors.email[0]! : '';
      return { status: response.status, throttled: errors.startsWith('Too many login attempts') };
    };

    it('six wrong passwords from addresses of one IPv6 /64 are throttled at the sixth', async () => {
      const ada = await app.factory(UserFactory).create({ email: 'ada@example.com' });
      const answers = [];
      for (let i = 1; i <= 6; i++) answers.push(await signInFrom(`2001:db8::${i}`, ada.email));
      expect(answers.map((answer) => answer.throttled)).toEqual([false, false, false, false, false, true]);
    });

    it('treats an IPv4-mapped peer as its IPv4 address, and another /64 as another client', async () => {
      const ada = await app.factory(UserFactory).create({ email: 'ada@example.com' });
      for (const remote of ['203.0.113.9', '::ffff:203.0.113.9', '203.0.113.9', '::ffff:203.0.113.9', '203.0.113.9'])
        expect((await signInFrom(remote, ada.email)).throttled).toBe(false);
      expect((await signInFrom('::ffff:203.0.113.9', ada.email)).throttled).toBe(true);
      expect((await signInFrom('2001:db8:0:1::1', ada.email)).throttled).toBe(false);
    });

    it('does not let X-Forwarded-For open a budget when no proxy is trusted', async () => {
      const ada = await app.factory(UserFactory).create({ email: 'ada@example.com' });
      const answers = [];
      for (let i = 1; i <= 6; i++)
        answers.push(await signInFrom('203.0.113.9', ada.email, { 'x-forwarded-for': `2001:db8:${i}::1` }));
      expect(answers.map((answer) => answer.throttled)).toEqual([false, false, false, false, false, true]);
    });

    it('stops a client at 30 sign-ins a minute whatever e-mail addresses it names', async () => {
      const statuses = [];
      for (let i = 1; i <= 31; i++)
        statuses.push((await signInFrom(`2001:db8:5:5::${i.toString(16)}`, `nobody${i}@example.com`)).status);
      expect(statuses.slice(0, 30).every((status) => status === 422)).toBe(true);
      expect(statuses[30]).toBe(429);
      // Another client is not held up by it.
      expect((await signInFrom('2001:db8:6:6::1', 'nobody@example.com')).status).toBe(422);
    });
  });

  it('an account with a second factor is not signed in: on to the code, and the throttle budget is not spent', async () => {
    let withFactor: unknown;
    await app.close(); // one database app per test
    app = await createTestApp(application, {
      database: 'refresh',
      override: (c) => c.instance(TwoFactorState, new TotpFor(() => withFactor)),
    });
    ({ session: SESSION, remember: REMEMBER } = cookieNames(app));
    const ada = await app.factory(UserFactory).create({ email: 'ada@example.com' });
    withFactor = ada.id;
    for (let attempt = 1; attempt <= 4; attempt++)
      await app
        .post('/login', credentials(ada, 'wrong'))
        .assertInvalid<LoginController>({ email: 'These credentials do not match our records.' });
    const held = await app.post('/login', credentials(ada)).assertRedirect('/two-factor-challenge').assertGuest();
    // The waiting sign-in is a guest for the pages too: the shared props, and a route behind authenticate().
    const session = held.cookie(SESSION)!;
    await app
      .withCookie(SESSION, session)
      .navigating()
      .get('/login')
      .assertPage<ShowLoginController>('auth/Login', { auth: { user: null } });
    await app.withCookie(SESSION, session).get('/users/me').assertRedirect('/login');
    // The budget was cleared (as after a sign-in): five wrong guesses more are answered as failures, none as throttled.
    for (let attempt = 1; attempt <= 5; attempt++)
      await app
        .post('/login', credentials(ada, 'wrong'))
        .assertInvalid<LoginController>({ email: 'These credentials do not match our records.' });
  });

  it('ignores forged session cookies', async () => {
    await app.withUnencryptedCookie(SESSION, 'x'.repeat(40)).expectingJson().get('/users/me').assertUnauthorized();
  });

  it('injects the validated app config (from .env.test under Vitest)', async () => {
    await app.navigating().get('/login').assertPage<ShowLoginController>('auth/Login', { appName: 'Marmeon (test)' });
  });
});

describe('registration', () => {
  const register = (form: Record<string, string>) =>
    app.post('/register', {
      form: {
        name: 'Ada Lovelace',
        email: 'ada@example.com',
        password: 'correct horse',
        password_confirmation: 'correct horse',
        ...form,
      },
      headers: { referer: 'http://localhost/register' },
    });

  it('creates the user with a hashed password — and signs nobody in (private registration)', async () => {
    const response = await register({ email: '  Ada@Example.COM ' }).assertRedirect('/register/sent');
    expect(response.headers.getSetCookie()).toEqual([]); // no session: the same answer as for a known address
    await app.assertDatabaseHas('users', { name: 'Ada Lovelace', email: 'ada@example.com', email_verified_at: null });
    const ada = await app
      .make(Database)
      .selectFrom('users')
      .select('id')
      .where('email', '=', 'ada@example.com')
      .executeTakeFirstOrThrow();
    expect(await app.make(Hasher).verify('correct horse', await storedHash(ada.id))).toBe(true);
    await app.post('/login', { form: { email: 'ada@example.com', password: 'correct horse' } }).assertRedirect('/users/me');
  });

  it('an e-mail that exists — in any case — gets the answer a new one gets: no field error, one account, a note to its owner', async () => {
    const ada = await app.factory(UserFactory).create({ email: 'ada@example.com', locale: 'de' });
    await register({ email: 'ADA@example.com' }).assertRedirect('/register/sent').assertNoFlash();
    await app.assertDatabaseCount('users', 1);
    app.queue.assertDispatched(SendAccountExistsMailJob, { email: 'ada@example.com' });
    app.mail.assertNothingQueued(); // composed by a worker, never in the request (the time would show it)
    await app.queue.work();
    app.mail.assertQueued(
      AccountExistsMail,
      (_mail, message) =>
        message.to[0]!.address === ada.email &&
        message.subject === 'Du hast schon ein Konto' &&
        message.text.includes('http://localhost/forgot-password'),
    );
    app.mail.assertNotQueued(VerifyEmailMail);
  });

  it('mails the owner of a known address at most once an hour — five sign-ups, one mail, the same answer each time', async () => {
    await app.factory(UserFactory).create({ email: 'ada@example.com' });
    const answers = [];
    for (const email of ['ada@example.com', 'ADA@example.com', ' ada@example.com ', 'Ada@Example.com', 'ada@example.com']) {
      answers.push(await register({ email }).assertRedirect('/register/sent'));
    }
    for (const each of answers)
      expect([each.status, each.headers.get('location'), each.body]).toEqual([
        answers[0]!.status,
        answers[0]!.headers.get('location'),
        answers[0]!.body,
      ]);
    await app.queue.work();
    app.mail.assertQueuedCount(AccountExistsMail, 1);
    app.travel({ minutes: 61 });
    await register({ email: 'ada@example.com' }).assertRedirect('/register/sent');
    await app.queue.work();
    app.mail.assertQueuedCount(AccountExistsMail, 2);
  });

  it('lets the retry send the note when queueing the mail failed — a failure does not use up the hour', async () => {
    await app.factory(UserFactory).create({ email: 'ada@example.com' });
    const job = app.make(SendAccountExistsMailJob);
    const queue = vi.spyOn(app.make(Mailer), 'queue').mockRejectedValueOnce(new Error('mail queue down'));
    await expect(job.handle({ email: 'ada@example.com', locale: 'en' })).rejects.toThrow('mail queue down');
    queue.mockRestore();
    await job.handle({ email: 'ada@example.com', locale: 'en' });
    app.mail.assertQueuedCount(AccountExistsMail, 1);
  });

  it('answers a new and a known address byte for byte alike — status, headers, body; no cookie either way', async () => {
    await app.factory(UserFactory).create({ email: 'ada@example.com' });
    const answer = (response: { status: number; headers: Headers; body: string }) => ({
      status: response.status,
      // What differs per request anyway: the time, its id — and the sign-ups this client has left (the same for both kinds).
      headers: [...response.headers].filter(([name]) => !['date', 'x-request-id', 'x-ratelimit-remaining'].includes(name)),
      body: response.body,
    });
    for (const visit of [false, true]) {
      const client = visit ? app.navigating() : app;
      const send = (email: string) =>
        client.post('/register', {
          form: { name: 'Ada Lovelace', email, password: 'correct horse', password_confirmation: 'correct horse' },
          headers: { referer: 'http://localhost/register' },
        });
      const fresh = answer(await send(visit ? 'grace@example.com' : 'alan@example.com'));
      const known = answer(await send('ada@example.com'));
      expect(known, 'a known address is answered differently from a new one').toEqual(fresh);
      expect(fresh.headers.filter(([name]) => name === 'set-cookie')).toEqual([]);
    }
  });

  it('opens the app only for a confirmed address: signed in, a new account reaches the notice, the link and sign-out — nothing else', async () => {
    await register({ email: 'grace@example.com' }).assertRedirect('/register/sent');
    const login = await app
      .post('/login', { form: { email: 'grace@example.com', password: 'correct horse' } })
      .assertRedirect('/users/me');
    const session = app.withCookie(SESSION, login.cookie(SESSION)!);
    for (const path of ['/users/me', '/people', '/dashboard', '/notifications', '/settings/security', '/settings/tokens'])
      await session.get(path).assertRedirect('/email/verify');
    await session.expectingJson().get('/people').assertForbidden();
    await session.navigating().get('/email/verify').assertPage('auth/VerifyEmail');
    await app.queue.work();
    const sent = app.mail.queued(VerifyEmailMail, (_mail, message) => message.to[0]!.address === 'grace@example.com').at(-1)!;
    const link = new URL(/https?:\/\/\S+\/email\/verify\/\S+(?=\))/.exec(sent.message.text)![0]);
    await session.get(link.pathname + link.search).assertRedirect('/users/me');
    await session.navigating().get('/people').assertOk();
    await session.post('/logout').assertRedirect('/login');
  });

  describe('with AUTH_PRIVATE_REGISTRATION=false', () => {
    beforeEach(async () => {
      await app.close();
      app = await createTestApp(application, { database: 'refresh', env: { AUTH_PRIVATE_REGISTRATION: 'false' } });
      ({ session: SESSION, remember: REMEMBER } = cookieNames(app));
    });

    it('signs a new account in at once and mails the verification link — no "check your inbox" page', async () => {
      const response = await register({ email: 'grace@example.com' }).assertRedirect('/users/me');
      const grace = await app.make(UserRepository).findByEmail('grace@example.com');
      // Signed in, unconfirmed: the security settings stay open (a typo in the address can be fixed) — the profile pages ask for a confirmed address.
      const session = app.withCookie(SESSION, response.cookie(SESSION)!);
      expect((await session.get('/settings/security', { headers: { accept: 'text/html' } })).headers.get('location')).not.toBe(
        '/email/verify',
      );
      await session.get('/users/me').assertRedirect('/email/verify');
      expect(grace).toMatchObject({ email_verified_at: null });
      await app.queue.work();
      app.mail.assertQueued(VerifyEmailMail, (_mail, message) => message.to[0]!.address === 'grace@example.com');
      await app.get('/register/sent').assertNotFound();
    });

    it('says that an address is taken on submit — never when the field is checked live; no note to the owner', async () => {
      await app.factory(UserFactory).create({ email: 'ada@example.com' });
      await register({ email: 'ADA@example.com' })
        .assertInvalid({ email: 'This e-mail address is already registered.' })
        .assertGuest();
      // The schema asks no database: checked live, a taken and a free address get the same answer — the submit tells, behind the throttle.
      await app
        .validating('email')
        .post('/register', { json: { email: 'ada@example.com' } })
        .assertLiveValid('email');
      await app
        .validating('email')
        .post('/register', { json: { email: 'grace@example.com' } })
        .assertLiveValid('email');
      app.queue.assertNotDispatched(SendAccountExistsMailJob);
      await app.assertDatabaseCount('users', 1);
    });
  });

  it('checks the password: length, confirmation — and never flashes it', async () => {
    const short = await register({ password: 'short', password_confirmation: 'short' }).assertInvalid<RegisterController>({
      password: 'The password needs at least 8 characters.',
    });
    expect(JSON.stringify(short.session())).not.toContain('short"');
    await register({ password_confirmation: 'correct house' }).assertInvalid<RegisterController>({
      password_confirmation: 'The passwords do not match.',
    });
    await register({ name: 'A' }).assertInvalid<RegisterController>(['name']);
  });

  it('is for guests only', async () => {
    const ada = await app.factory(UserFactory).create();
    await app.actingAs(ada).get('/register').assertRedirect('/users/me');
  });

  it('a password in the query string of the POST is never taken — 422 at the field, no account', async () => {
    // A link (or a log line, a Referer) carrying the password must not be able to fill in the form's fields.
    const url = '/register?password=geheim123&password_confirmation=geheim123';
    await app
      .post(url, { form: { name: 'Ada Lovelace', email: 'ada@example.com' }, headers: { referer: 'http://localhost/register' } })
      .assertRedirect('/register')
      .assertInvalid<RegisterController>(['password'])
      .assertGuest();
    await app
      .expectingJson()
      .post(url, { json: { name: 'Ada Lovelace', email: 'ada@example.com' } })
      .assertUnprocessable()
      .assertInvalid<RegisterController>(['password']);
    await app.assertDatabaseCount('users', 0);
  });
});

describe('remember me', () => {
  const rememberLogin = (user: User) => app.post('/login', { form: { email: user.email, password: 'password', remember: 'on' } });

  it('signs in by the cookie after the session is gone, and rotates it', async () => {
    const ada = await app.factory(UserFactory).create();
    const login = await rememberLogin(ada).assertAuthenticated(ada);
    const cookie = login.cookie(REMEMBER)!;
    expect(cookie).toMatch(/^[\w-]{22}\.[\w-]{43}$/);
    expect(await rememberTokens(), 'sign-ins holding a remember-me token').toBe(1);

    const later = await app
      .withCookie(REMEMBER, cookie)
      .get('/users/me')
      .assertRedirect(`/users/${ada.public_id}`)
      .assertAuthenticated(ada);
    expect(later.cookie(REMEMBER)).not.toBe(cookie);
    expect(later.cookie(REMEMBER)!.split('.')[0]).toBe(cookie.split('.')[0]);
  });

  it('does nothing without the checkbox', async () => {
    const ada = await app.factory(UserFactory).create();
    const login = await app.post('/login', credentialsOf(ada));
    expect(login.cookie(REMEMBER)).toBeUndefined();
    expect(await rememberTokens(), 'sign-ins holding a remember-me token').toBe(0);
  });

  it('offers the checkbox by default', async () => {
    await app.navigating().get('/login').assertPage<ShowLoginController>('auth/Login', { remember: true });
  });

  describe('with AUTH_REMEMBER_DAYS=0', () => {
    beforeEach(async () => {
      await app.close();
      app = await createTestApp(application, { database: 'refresh', env: { AUTH_REMEMBER_DAYS: '0' } });
      ({ session: SESSION, remember: REMEMBER } = cookieNames(app));
    });

    it('hides the checkbox, and a form that sends it anyway gets no cookie and no token', async () => {
      await app.navigating().get('/login').assertPage<ShowLoginController>('auth/Login', { remember: false });
      const ada = await app.factory(UserFactory).create();
      const login = await rememberLogin(ada).assertAuthenticated(ada);
      expect(login.cookie(REMEMBER)).toBeUndefined();
      expect(await rememberTokens(), 'sign-ins holding a remember-me token').toBe(0);
    });
  });

  it('a copied cookie used by someone else first ends every remember-me sign-in of the user', async () => {
    const ada = await app.factory(UserFactory).create();
    const copied = (await rememberLogin(ada)).cookie(REMEMBER)!;
    const otherDevice = (await rememberLogin(ada)).cookie(REMEMBER)!;
    await app.withCookie(REMEMBER, copied).get('/users/me').assertAuthenticated(ada); // the thief, first
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 });
    try {
      await app.withCookie(REMEMBER, copied).expectingJson().get('/users/me').assertUnauthorized(); // the owner, later
      await app.withCookie(REMEMBER, otherDevice).expectingJson().get('/users/me').assertUnauthorized();
    } finally {
      vi.useRealTimers();
    }
    expect(await rememberTokens(), 'sign-ins holding a remember-me token').toBe(0);
  });

  it('signing out forgets this device only', async () => {
    const ada = await app.factory(UserFactory).create();
    const laptop = await rememberLogin(ada);
    const phone = await rememberLogin(ada);
    await app
      .withCookie(SESSION, laptop.cookie(SESSION)!)
      .withCookie(REMEMBER, laptop.cookie(REMEMBER)!)
      .post('/logout')
      .assertGuest();
    expect(await rememberTokens(), 'sign-ins holding a remember-me token').toBe(1);
    await app.withCookie(REMEMBER, phone.cookie(REMEMBER)!).get('/users/me').assertAuthenticated(ada);
  });
});

describe('security settings', () => {
  it('asks for the password first ("sudo mode") and comes back to the page', async () => {
    const ada = await app.factory(UserFactory).create();
    const away = await app
      .actingAs(ada)
      .get('/settings/security', { headers: { accept: 'text/html' } })
      .assertRedirect('/confirm-password');
    const session = app.withCookie(SESSION, away.cookie(SESSION)!);
    const wrong = await session.post('/confirm-password', {
      form: { password: 'wrong' },
      headers: { referer: 'http://localhost/confirm-password' },
    });
    wrong.assertInvalid<ConfirmPasswordController>({ password: 'The password is incorrect.' });
    const right = await app
      .withCookie(SESSION, wrong.cookie(SESSION)!)
      .post('/confirm-password', { form: { password: 'password' } });
    right.assertRedirect('/settings/security');
    await app
      .withCookie(SESSION, right.cookie(SESSION)!)
      .navigating()
      .get('/settings/security')
      .assertPage('auth/Security', { viaRemember: false });
  });

  it('a form sent to the confirmation does not end on a page left unconfirmed before', async () => {
    const ada = await app.factory(UserFactory).create();
    const html = { headers: { accept: 'text/html' } };
    const visit = await app.actingAs(ada).get('/settings/tokens?from=link', html).assertRedirect('/confirm-password');
    const form = await app
      .withCookie(SESSION, visit.cookie(SESSION)!)
      .post('/settings/sign-ins/none/end', html)
      .assertRedirect('/confirm-password');

    await app
      .withCookie(SESSION, form.cookie(SESSION) ?? visit.cookie(SESSION)!)
      .post('/confirm-password', { form: { password: 'password' } })
      .assertRedirect('/settings/security');
  });

  it('an action refused with a 423 does not leave the confirmation to end on a page left unconfirmed before', async () => {
    const ada = await app.factory(UserFactory).create();
    const visit = await app
      .actingAs(ada)
      .get('/settings/tokens?from=link', { headers: { accept: 'text/html' } })
      .assertRedirect('/confirm-password');
    const revoke = await app
      .withCookie(SESSION, visit.cookie(SESSION)!)
      .acting()
      .delete('/settings/tokens/1', { headers: { referer: 'http://localhost/settings/tokens' } })
      .assertStatus(423);

    await app
      .withCookie(SESSION, revoke.cookie(SESSION) ?? visit.cookie(SESSION)!)
      .post('/confirm-password', { form: { password: 'password' } })
      .assertRedirect('/settings/security');
  });

  it('a fresh sign-in counts as confirmation', async () => {
    const ada = await app.factory(UserFactory).create();
    const login = await app.post('/login', credentialsOf(ada));
    await app.withCookie(SESSION, login.cookie(SESSION)!).navigating().get('/settings/security').assertOk();
  });

  it('a new password signs out the other sessions and every remember-me device — the old password is dead', async () => {
    const ada = await app.factory(UserFactory).create();
    const phone = await app.post('/login', { form: { ...credentialsOf(ada).form, remember: 'on' } });
    const laptop = await app.post('/login', credentialsOf(ada));
    const here = app.withCookie(SESSION, laptop.cookie(SESSION)!);

    await here
      .put('/settings/password', {
        form: { current_password: 'wrong', password: 'a new password', password_confirmation: 'a new password' },
      })
      .assertInvalid<UpdatePasswordController>({
        current_password: 'The password is incorrect.',
      });
    const changed = await here.put('/settings/password', {
      form: { current_password: 'password', password: 'a new password', password_confirmation: 'a new password' },
    });
    changed
      .assertRedirect()
      .assertFlashed('toast', { message: 'Password changed. You were signed out everywhere else.' })
      .assertAuthenticated(ada);

    await app.withCookie(SESSION, phone.cookie(SESSION)!).expectingJson().get('/users/me').assertUnauthorized();
    await app.withCookie(REMEMBER, phone.cookie(REMEMBER)!).expectingJson().get('/users/me').assertUnauthorized();
    await app.withCookie(SESSION, changed.cookie(SESSION)!).get('/users/me').assertRedirect(`/users/${ada.public_id}`);
    await app.post('/login', credentialsOf(ada)).assertGuest();
    await app.post('/login', { form: { email: ada.email, password: 'a new password' } }).assertAuthenticated(ada);
  });

  it('two password changes of one session at once run one after the other (block()): the second finds its session replaced', async () => {
    const ada = await app.factory(UserFactory).create();
    const laptop = await app.post('/login', credentialsOf(ada));
    const here = app.withCookie(SESSION, laptop.cookie(SESSION)!).expectingJson();
    const change = (password: string) =>
      here.put('/settings/password', { form: { current_password: 'password', password, password_confirmation: password } });
    const responses = await Promise.all([change('the first new one'), change('the second new one')]);
    // Without the lock both would check the old password and both would write — the session then keeps whichever fingerprint saved
    // last, the database whichever hash it got last: a mismatch signs the session out.
    // The right password of the first gave the session a new id: the second still sends the old one and is a guest.
    expect(responses.map((response) => response.status).toSorted()).toEqual([303, 401]);
    // The winner's session has a new id (typing the password gives it one) and a new key: it is still signed in — hash and fingerprint are a pair.
    const kept = responses.find((response) => response.status === 303)!.cookie(SESSION)!;
    await app.withCookie(SESSION, kept).expectingJson().get('/users/me').assertRedirect(`/users/${ada.public_id}`);
    const winner = responses[0]!.status === 303 ? 'the first new one' : 'the second new one';
    await app.post('/login', { form: { email: ada.email, password: winner } }).assertAuthenticated(ada);
  });

  it('signs out the other devices with the password', async () => {
    const ada = await app.factory(UserFactory).create();
    const phone = await app.post('/login', { form: { ...credentialsOf(ada).form, remember: 'on' } });
    const laptop = await app.post('/login', credentialsOf(ada));
    const done = await app
      .withCookie(SESSION, laptop.cookie(SESSION)!)
      .post('/settings/devices/logout', { form: { password: 'password' } });
    done.assertFlashed('toast', { message: 'Signed out on all other devices.' });
    await app.withCookie(SESSION, done.cookie(SESSION)!).get('/users/me').assertRedirect(`/users/${ada.public_id}`);
    await app.withCookie(SESSION, phone.cookie(SESSION)!).expectingJson().get('/users/me').assertUnauthorized();
    await app.withCookie(REMEMBER, phone.cookie(REMEMBER)!).expectingJson().get('/users/me').assertUnauthorized();
  });

  it('also stops a slow guesser: twenty checks an hour, though the minute is cleared by a right password', async () => {
    const ada = await app.factory(UserFactory).create();
    const login = await app.post('/login', credentialsOf(ada));
    let cookie = login.cookie(SESSION)!;
    const session = () => app.withCookie(SESSION, cookie);
    // Four wrong and one right, four times: the right one clears the minute each time, the hour counts all twenty.
    for (let round = 0; round < 4; round++) {
      for (let attempt = 0; attempt < 4; attempt++) await session().post('/confirm-password', { form: { password: 'wrong' } });
      cookie = (await session().post('/confirm-password', { form: { password: 'password' } })).cookie(SESSION) ?? cookie; // a right password gives the session a new id
    }
    await session()
      .post('/confirm-password', { form: { password: 'password' } })
      .assertInvalid<ConfirmPasswordController>({ password: /^Too many attempts/ });
  });

  it('throttles password checks of a signed-in user — a stolen session is no guessing oracle', async () => {
    const ada = await app.factory(UserFactory).create();
    const login = await app.post('/login', credentialsOf(ada));
    const session = app.withCookie(SESSION, login.cookie(SESSION)!);
    for (let attempt = 1; attempt <= 5; attempt++)
      await session.post('/confirm-password', { form: { password: `guess ${attempt}` } });
    await session
      .post('/confirm-password', { form: { password: 'password' } })
      .assertInvalid<ConfirmPasswordController>({ password: /^Too many attempts/ });
  });

  it('names the reset when the account used up its password checks of a day, also after a typed sign-in', async () => {
    const ada = await app.factory(UserFactory).create();
    const login = await app.post('/login', credentialsOf(ada));
    const limiter = app.make(RateLimiter);
    for (let attempt = 0; attempt < 100; attempt++) await limiter.hit(`password-check-day:account:${ada.id}`, 86_400);
    await app
      .withCookie(SESSION, login.cookie(SESSION)!)
      .post('/confirm-password', { form: { password: 'password' } })
      .assertInvalid<ConfirmPasswordController>({ password: /sign out and reset your password/ });
  });

  // Each form checks the password through `auth.checkPassword()`: the sixth try of a minute shows the wait, whatever the password.
  type Session = ReturnType<typeof app.withCookie>;
  const forms = [
    {
      name: 'a new password',
      field: 'current_password',
      send: (s: Session, password: string) =>
        s.put('/settings/password', {
          form: { current_password: password, password: 'a new password', password_confirmation: 'a new password' },
        }),
    },
    {
      name: 'a new API token',
      field: 'current_password',
      send: (s: Session, password: string) =>
        s.post('/settings/tokens', { json: { current_password: password, name: 'CLI', abilities: ['users:read'] } }),
    },
    {
      name: 'turning the authenticator off',
      field: 'password',
      send: (s: Session, password: string) => s.post('/settings/two-factor/disable', { form: { password } }),
    },
    {
      name: 'signing out the other devices',
      field: 'password',
      send: (s: Session, password: string) => s.post('/settings/devices/logout', { form: { password } }),
    },
  ];
  for (const { name, field, send } of forms) {
    it(`holds up the sixth wrong try of ${name}`, async () => {
      const ada = await app.factory(UserFactory).create();
      const login = await app.post('/login', credentialsOf(ada));
      const session = app.withCookie(SESSION, login.cookie(SESSION)!);
      for (let attempt = 0; attempt < 5; attempt++)
        await send(session, 'wrong').assertInvalid({ [field]: /^The password is incorrect/ });
      await send(session, 'password').assertInvalid({ [field]: /^Too many attempts/ });
    });
  }
});

describe('password reset', () => {
  const SENT = 'If an account exists for that address, we sent a link to reset its password.';
  const INVALID = 'This password reset link is invalid or has expired. Ask for a new one.';
  const ask = (email: string) =>
    app.post('/forgot-password', { form: { email }, headers: { referer: 'http://localhost/forgot-password' } });
  /** The link from the last reset mail — path and query, as a browser would open it. */
  const linkInMail = () => {
    const [sent] = app.mail.queued(ResetPasswordMail).slice(-1);
    const url = new URL(/https?:\/\/\S+\/reset-password\?\S+(?=\))/.exec(sent!.message.text)![0]);
    return { path: url.pathname + url.search, token: url.searchParams.get('token')! };
  };
  /** Lets the worker run what the request queued, then opens the link of the mail. */
  const open = async () => {
    await app.queue.work();
    return (await app.get(linkInMail().path).assertRedirect('/reset-password')).cookie('password_reset')!;
  };
  const resetWith = (cookie: string, password = 'brand new password') =>
    app.withCookie('password_reset', cookie).post('/reset-password', {
      form: { password, password_confirmation: password },
      headers: { referer: 'http://localhost/reset-password' },
    });

  it('mails a link, takes the token out of the URL, sets the new password — once', async () => {
    const ada = await app.factory(UserFactory).create({ name: 'Ada', email: 'ada@example.com' });
    await ask(' ADA@example.com ').assertRedirect('/forgot-password').assertFlashed('toast', { message: SENT });
    // The request queued a job (the same for every address); the job made the token and queued the mail.
    app.queue.assertDispatched(SendPasswordResetLinkJob, { email: 'ada@example.com' });
    // The queue comes from the job class, not from the controller.
    expect(app.queue.dispatched(SendPasswordResetLinkJob)[0]!.queue).toBe('mail');
    app.mail.assertNothingQueued();
    await app.queue.work();
    app.mail
      .assertQueuedCount(ResetPasswordMail, 1)
      .assertQueued(
        ResetPasswordMail,
        (_mail, message, options) => message.to[0]!.address === 'ada@example.com' && options.queue === 'mail',
      );
    const [mail] = app.mail.queued(ResetPasswordMail);
    expect(mail!.message.html).toContain('<!--[if mso'); // MJML: built for mail clients
    expect(mail!.message.html).not.toContain('fonts.googleapis.com');
    expect(mail!.message.text).toContain('Hello Ada,');

    const cookie = await open();
    // The page knows the address, not the token: it is in neither the URL nor the props.
    const page = await app
      .withCookie('password_reset', cookie)
      .navigating()
      .get('/reset-password')
      .assertPage('auth/ResetPassword', { email: 'ada@example.com' });
    expect(page.body).not.toContain(linkInMail().token);

    await resetWith(cookie)
      .assertRedirect('/login')
      .assertFlashed('toast', { message: 'Your password has been reset. Sign in with the new one.' })
      .assertCookieExpired('password_reset');
    await app.post('/login', credentialsOf(ada)).assertGuest();
    await app.post('/login', { form: { email: ada.email, password: 'brand new password' } }).assertAuthenticated(ada);
    await resetWith(cookie, 'yet another password').assertInvalid<ResetPasswordController>({ password: INVALID });
  });

  it('an account without a password is not signed in by any password, and a reset link gives it one', async () => {
    const users = app.make(UserRepository);
    const made = await users.register({ name: 'No Password', email: 'none@example.com', password: null, locale: 'en' });
    if (!made.ok) throw new Error('the account was not made');
    const none = made.value;
    await users.markEmailVerified(none.id, new Date());
    expect((await users.findForSignIn(none.email))?.passwordHash).toBeNull();

    // Nothing signs it in: whatever is typed, the answer is the one a wrong password gets.
    const ada = await app.factory(UserFactory).create();
    const answer = (response: TestResponse) => ({
      status: response.status,
      location: response.headers.get('location'),
      errors: response.session().errors,
    });
    const login = (email: string, password: string) =>
      app.post('/login', { form: { email, password }, headers: { referer: 'http://localhost/login' } });
    const wrong = answer(await login(ada.email, 'wrong').assertGuest());
    for (const password of ['password', 'null', 'wrong', ' '])
      expect(answer(await login(none.email, password).assertGuest()), password).toEqual(wrong);

    // The reset link sets a password.
    await ask(none.email).assertRedirect('/forgot-password');
    await resetWith(await open()).assertRedirect('/login');
    expect(await app.make(Hasher).verify('brand new password', (await storedHash(none.id)) as PasswordHash)).toBe(true);
    await app.post('/login', { form: { email: none.email, password: 'brand new password' } }).assertAuthenticated(none);
  });

  it('asks a signed-in account without a password to confirm like a wrong password does, not with a server error', async () => {
    const users = app.make(UserRepository);
    const made = await users.register({ name: 'No Password', email: 'none@example.com', password: null, locale: 'en' });
    if (!made.ok) throw new Error('the account was not made');
    await users.markEmailVerified(made.value.id, new Date());
    const ada = await app.factory(UserFactory).create();
    const answer = (response: TestResponse) => ({
      status: response.status,
      location: response.headers.get('location'),
      errors: response.session().errors,
    });
    const confirm = (user: User, password: string) =>
      app
        .actingAs(user)
        .post('/confirm-password', { form: { password }, headers: { referer: 'http://localhost/confirm-password' } });
    const wrong = await confirm(ada, 'wrong');
    const none = await confirm(made.value, 'password');
    expect(wrong.status).toBeLessThan(500);
    wrong.assertInvalid<ConfirmPasswordController>({ password: /^The password is incorrect/ });
    none.assertInvalid<ConfirmPasswordController>({ password: /^The password is incorrect/ });
    expect(answer(none)).toEqual(answer(wrong));
  });

  it('resetting the password of an account with a second factor signs nobody in', async () => {
    let withFactor: unknown;
    await app.close(); // one database app per test
    app = await createTestApp(application, {
      database: 'refresh',
      override: (c) => c.instance(TwoFactorState, new TotpFor(() => withFactor)),
    });
    ({ session: SESSION, remember: REMEMBER } = cookieNames(app));
    const ada = await app.factory(UserFactory).create({ email: 'ada@example.com' });
    withFactor = ada.id;
    await ask('ada@example.com').assertRedirect('/forgot-password');
    const cookie = await open();
    await resetWith(cookie).assertRedirect('/login').assertGuest();
    await app.post('/login', { form: { email: ada.email, password: 'brand new password' } }).assertGuest(); // the new password only gets as far as the waiting state
  });

  it('enumeration: an unknown address gets the same answer — and no mail', async () => {
    await app.factory(UserFactory).create({ email: 'ada@example.com' });
    const known = await ask('ada@example.com');
    const unknown = await ask('nobody@example.com');
    expect([unknown.status, unknown.headers.get('location'), unknown.session().status]).toEqual([
      known.status,
      known.headers.get('location'),
      known.session().status,
    ]);
    app.queue.assertDispatchedTimes(SendPasswordResetLinkJob, 2); // the request did the same for both
    await app.queue.work();
    app.mail.assertQueuedCount(ResetPasswordMail, 1);
  });

  it('enumeration by timing: the request only queues a job — token and mail are made by the worker', async () => {
    await app.close(); // one database app per test
    let mailed = 0;
    const mailer = Promise.withResolvers<void>(); // sending is held back: a request that waited for it would never answer
    app = await createTestApp(application, { database: 'refresh' });
    const queue = app.mail!.queue.bind(app.mail);
    vi.spyOn(app.mail!, 'queue').mockImplementation(async (mailable, options) => {
      await mailer.promise; // slow work for a known address
      mailed++;
      return queue(mailable, options);
    });
    ({ session: SESSION, remember: REMEMBER } = cookieNames(app));
    await app.factory(UserFactory).create({ email: 'ada@example.com' });
    const kernel = createHttpKernel(app.application); // its own kernel: TestApp waits for deferred work, a browser does not
    const forgot = async (email: string) => {
      const response = await kernel.request('/forgot-password', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `email=${email}`,
      });
      expect(response.status).toBe(303);
    };
    await forgot('ada@example.com');
    await forgot('nobody@example.com');
    await kernel.settle();
    expect(mailed).toBe(0);
    mailer.resolve();
    await app.queue.work();
    expect(mailed).toBe(1);
  });

  it('an expired link, another address’s token, no cookie — one answer', async () => {
    await app.factory(UserFactory).create({ email: 'ada@example.com' });
    await app.factory(UserFactory).create({ email: 'alan@example.com' });
    await ask('ada@example.com');
    const cookie = await open();
    const forAlan = JSON.stringify({ ...JSON.parse(cookie), email: 'alan@example.com' });
    await resetWith(forAlan).assertInvalid<ResetPasswordController>({ password: INVALID });
    await app
      .post('/reset-password', { form: { password: 'brand new password', password_confirmation: 'brand new password' } })
      .assertInvalid<ResetPasswordController>({ password: INVALID });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61 * 60_000 });
    try {
      await resetWith(cookie).assertInvalid<ResetPasswordController>({ password: INVALID });
    } finally {
      vi.useRealTimers();
    }
    await app.navigating().get('/reset-password').assertPage('auth/ResetPassword', { email: null });
  });

  it('the token is only in the mail — not in the database, not in the request log', async () => {
    await app.close();
    const lines: string[] = [];
    const record = (message: string, context?: LogContext) => {
      lines.push(`${message} ${JSON.stringify(context ?? {})}`);
    };
    const capture: Logger = { debug: record, info: record, warn: () => {}, error: () => {}, child: () => capture };
    app = await createTestApp(application, { database: 'refresh', override: (c) => c.instance(Logger, capture) });
    ({ session: SESSION, remember: REMEMBER } = cookieNames(app));
    await app.factory(UserFactory).create({ email: 'ada@example.com' });
    await ask('ada@example.com');
    await app.queue.work();
    const { token } = linkInMail();
    await open();
    const rows = await app
      .make(Database)
      .selectFrom('password_reset_tokens')
      .select(['email', (eb) => secret(eb, 'token_hash')])
      .execute();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(lines.some((line) => line.includes('GET /reset-password'))).toBe(true); // the request was logged …
    expect(lines.join('\n')).not.toContain(token); // … without its query
  });

  it('ends every session and remember-me device of the user', async () => {
    const ada = await app.factory(UserFactory).create({ email: 'ada@example.com' });
    const phone = await app.post('/login', { form: { ...credentialsOf(ada).form, remember: 'on' } });
    await ask('ada@example.com');
    await resetWith(await open()).assertRedirect('/login');
    await app.withCookie(SESSION, phone.cookie(SESSION)!).expectingJson().get('/users/me').assertUnauthorized();
    await app.withCookie(REMEMBER, phone.cookie(REMEMBER)!).expectingJson().get('/users/me').assertUnauthorized();
  });

  it('throttles: one link per address a minute, five requests a minute per IP', async () => {
    await app.factory(UserFactory).create({ email: 'ada@example.com' });
    await ask('ada@example.com');
    await ask('ada@example.com');
    await app.queue.work();
    app.mail.assertQueuedCount(ResetPasswordMail, 1);
    for (let i = 0; i < 3; i++) await ask(`someone${i}@example.com`);
    await ask('ada@example.com').assertStatus(429);
  });
});

describe('e-mail verification', () => {
  /** The link of the last verification mail (to `address`) — path and query. */
  const verificationLink = (address?: string) => {
    const sent = app.mail
      .queued(VerifyEmailMail, (_mail, message) => address === undefined || message.to[0]!.address === address)
      .at(-1);
    const url = new URL(/https?:\/\/\S+\/email\/verify\/\S+(?=\))/.exec(sent!.message.text)![0]);
    return url.pathname + url.search;
  };
  /** Registers — and lets the worker run what the registration queued (the verification listener, which queues the mail). */
  const register = async (email = 'kj@example.com') => {
    const response = await app.post('/register', {
      form: { name: 'Katherine Johnson', email, password: 'orbital mechanics', password_confirmation: 'orbital mechanics' },
    });
    await app.queue.work();
    return response;
  };
  const userBy = (email: string) =>
    app.make(UserRepository).query().selectAll().where('email', '=', email).executeTakeFirstOrThrow() as Promise<User>;

  it('mails a signed link after registration; signed in, the link verifies — then links may be published', async () => {
    (await register()).assertRedirect('/register/sent');
    app.mail.assertQueued(
      VerifyEmailMail,
      (_mail, message, options) => message.to[0]!.address === 'kj@example.com' && options.queue === 'mail',
    );
    const kj = await userBy('kj@example.com');
    expect(kj.email_verified_at).toBeNull();
    // Private registration signs nobody in: the new account signs in like any other.
    const login = await app
      .post('/login', { form: { email: 'kj@example.com', password: 'orbital mechanics' } })
      .assertRedirect('/users/me');
    const session = app.withCookie(SESSION, login.cookie(SESSION)!);

    await session
      .post(`/users/${kj.public_id}/links`, { form: { label: 'Blog', url: 'https://kj.example' } })
      .assertRedirect('/email/verify');
    await session
      .expectingJson()
      .post(`/users/${kj.public_id}/links`, { json: { label: 'Blog', url: 'https://kj.example' } })
      .assertForbidden();
    const verifiedResponse = await session
      .get(verificationLink())
      .assertRedirect('/users/me')
      .assertFlashed('toast', { message: 'Your e-mail address is verified.' });
    // The message waits through the hop via /users/me (a redirect takes none) and shows on the profile.
    const hop = await app
      .withCookie(SESSION, verifiedResponse.cookie(SESSION)!)
      .get('/users/me')
      .assertRedirect(`/users/${kj.public_id}`)
      .assertNoFlash();
    await app
      .withCookie(SESSION, hop.cookie(SESSION)!)
      .navigating()
      .get(`/users/${kj.public_id}`)
      .assertPage('user-profile/Show')
      .assertFlash('toast', { message: 'Your e-mail address is verified.' });
    expect((await userBy('kj@example.com')).email_verified_at).toMatch(/Z$/);
    await session
      .post(`/users/${kj.public_id}/links`, { form: { label: 'Blog', url: 'https://kj.example' } })
      .assertRedirect(`/users/${kj.public_id}`);
  });

  it("the link stamps the confirmation with the app's clock — app.travel() moves it", async () => {
    await register();
    const kj = await userBy('kj@example.com');
    const login = await app
      .post('/login', { form: { email: 'kj@example.com', password: 'orbital mechanics' } })
      .assertRedirect('/users/me');
    app.freeze(); // one instant, so the stamps can be compared exactly
    app.travel({ minutes: 30 });
    await app.withCookie(SESSION, login.cookie(SESSION)!).get(verificationLink()).assertRedirect('/users/me');
    const stamp = new Date(app.clock.now()).toISOString();
    await app.assertDatabaseHas('users', { id: kj.id, email_verified_at: stamp, first_verified_at: stamp, updated_at: stamp });
  });

  it('a changed parameter, a changed expiry, another user’s link, an expired link — 403', async () => {
    await register('kj@example.com');
    await register('dv@example.com');
    const kj = await userBy('kj@example.com');
    const dv = await userBy('dv@example.com');
    const link = new URL(verificationLink('kj@example.com'), 'http://localhost');
    const asKj = app.actingAs(kj).expectingJson();
    const tampered = (change: (url: URL) => void) => {
      const copy = new URL(link);
      change(copy);
      return asKj.get(copy.pathname + copy.search);
    };
    await tampered((url) => (url.pathname = url.pathname.replace(`/${kj.id}/`, `/${dv.id}/`))).assertForbidden(); // id changed
    await tampered((url) =>
      url.searchParams.set('expires', String(Number(url.searchParams.get('expires')) + 86_400)),
    ).assertForbidden();
    // Dorothy's own, validly signed link — opened while signed in as Katherine:
    await asKj
      .get(verificationLink('dv@example.com'))
      .assertForbidden()
      .assertExactJson({ message: 'This verification link is not for your account.' });
    // Katherine's signature on Dorothy's path:
    const dvPath = new URL(verificationLink('dv@example.com'), 'http://localhost').pathname;
    await app.actingAs(dv).expectingJson().get(`${dvPath}${link.search}`).assertForbidden();
    app.travel({ minutes: 61 }); // signed links expire by the app clock
    await asKj.get(link.pathname + link.search).assertForbidden();
    expect((await userBy('kj@example.com')).email_verified_at).toBeNull();
  });

  it('a guest opening the link signs in first and comes back to it', async () => {
    await register();
    const kj = await userBy('kj@example.com');
    const away = await app.get(verificationLink(), { headers: { accept: 'text/html' } }).assertRedirect('/login');
    const login = await app
      .withCookie(SESSION, away.cookie(SESSION)!)
      .post('/login', { form: { email: kj.email, password: 'orbital mechanics' } });
    const back = new URL(login.headers.get('location')!, 'http://localhost');
    expect(back.pathname).toBe(new URL(verificationLink(), 'http://localhost').pathname);
    await app
      .withCookie(SESSION, login.cookie(SESSION)!)
      .get(back.pathname + back.search)
      .assertRedirect('/users/me');
    expect((await userBy('kj@example.com')).email_verified_at).not.toBeNull();
  });

  it('sends the link again on request — three times a minute', async () => {
    const kj = await app.factory(UserFactory).state('unverified').create();
    for (let i = 0; i < 3; i++) await app.actingAs(kj).post('/email/verification-notification').assertRedirect();
    app.mail.assertQueuedCount(VerifyEmailMail, 3);
    await app.actingAs(kj).post('/email/verification-notification').assertStatus(429);
  });

  it('changing the address needs a confirmed address and the password again — then it is pending (email-change.test.ts)', async () => {
    await register('kj@example.com');
    const kj = await userBy('kj@example.com');
    await app
      .actingAs(kj)
      .expectingJson()
      .put('/settings/email', { json: { current_password: 'password', email: 'katherine@nasa.example' } })
      .assertForbidden(); // unconfirmed
    await app.actingAs(kj).get(verificationLink('kj@example.com')).assertRedirect('/users/me'); // confirmed: the app opens
    await app
      .actingAs(kj)
      .expectingJson()
      .put('/settings/email', { json: { current_password: 'password', email: 'katherine@nasa.example' } })
      .assertStatus(423); // no recent confirmation
    const login = await app.post('/login', { form: { email: kj.email, password: 'orbital mechanics' } });
    const session = app.withCookie(SESSION, login.cookie(SESSION)!);
    await session
      .put('/settings/email', { form: { current_password: 'orbital mechanics', email: ' Katherine@NASA.example ' } })
      .assertFlashed('toast', {
        message:
          'We sent a link to the new address. Your address changes once you click it there — within 60 minutes, signed in.',
      });
    expect(await userBy('kj@example.com')).toMatchObject({ id: kj.id, email: 'kj@example.com' });
    await app.assertDatabaseHas('email_changes', { user_id: kj.id, email: 'katherine@nasa.example' });
  });
});

describe('API tokens', () => {
  const sudo = async (user: User) => {
    const login = await app.post('/login', credentialsOf(user));
    return app.withCookie(SESSION, login.cookie(SESSION)!);
  };
  const createToken = async (user: User, abilities: string[] = ['users:read']) => {
    const page = await (
      await sudo(user)
    )
      .navigating()
      .post('/settings/tokens', { json: { current_password: 'password', name: 'CLI', abilities } })
      .assertOk();
    return (page.page()!.props as { plainText: string }).plainText;
  };
  /** The id of the user's one token — the token itself holds none. */
  const idOf = async (user: User) => (await app.make(AccessTokenStore).list(user.id))[0]!.id;
  const api = (token?: string) =>
    app.withHeaders(token === undefined ? {} : { authorization: `Bearer ${token}` }).expectingJson();

  it('offers the handbook ability on the token form and issues a token that holds it', async () => {
    const ada = await app.factory(UserFactory).create();
    const form = await (await sudo(ada)).layer('auth.tokens.create').assertOk().assertLayer('auth/CreateAccessToken');
    expect(Object.keys((form.page()!.props as { abilities: Record<string, string> }).abilities)).toEqual([
      'users:read',
      'handbook:read',
    ]);

    await createToken(ada, ['handbook:read']);
    expect((await app.make(AccessTokenStore).list(ada.id))[0]!.abilities).toEqual(['handbook:read']);
  });

  it('creates a token in a layer over the list — its plain text is that answer only, a layer shown once — and the API takes it', async () => {
    const ada = await app.factory(UserFactory).create();
    const session = await sudo(ada);
    // The form: a layer over the list, its base the list (for a deep link).
    await session.layer('auth.tokens.create').assertOk().assertLayer('auth/CreateAccessToken');
    // Its answer, sent as the layer's request: the same layer key (it replaces the form), shown once — a POST answered it.
    const created = await session
      .layering()
      .post('/settings/tokens', { json: { current_password: 'password', name: 'Backup script', abilities: ['users:read'] } })
      .assertOk()
      .assertLayer('auth/NewAccessToken');
    expect(created.page()!.layer).toEqual({ key: 'tokens.create', base: '/settings/tokens', once: true });
    const plainText = (created.page()!.props as { plainText: string }).plainText;
    expect(plainText).toMatch(/^marmeon_[A-Za-z0-9]{40}[0-9a-f]{8}$/);
    expect(JSON.stringify(created.session())).not.toContain(plainText); // not flashed
    expect(created.headers.get('cache-control')).toContain('no-store');
    // Typing the password gave the session a new id: the list is asked with that one.
    await app
      .withCookie(SESSION, created.cookie(SESSION)!)
      .navigating()
      .get('/settings/tokens')
      .assertPage('auth/AccessTokens', (props) => {
        expect(JSON.stringify(props)).not.toContain(plainText.slice(-48));
        expect((props as { tokens: { name: string }[] }).tokens.map((token) => token.name)).toEqual(['Backup script']);
      });
    await api(plainText).get('/api/users').assertOk();
  });

  it('a failed token form stays in its layer: back to the form, with the errors', async () => {
    const ada = await app.factory(UserFactory).create();
    const session = await sudo(ada);
    await session
      .layering()
      .post('/settings/tokens', {
        json: { current_password: 'password', name: '', abilities: [] },
        headers: { referer: 'http://localhost/settings/tokens/create' },
      })
      .assertRedirect('/settings/tokens/create');
  });

  it('no token, a revoked one, a missing ability, a session cookie — 401 / 403', async () => {
    const ada = await app.factory(UserFactory).create();
    const plainText = await createToken(ada);
    await api().get('/api/users').assertUnauthorized().assertHeader('www-authenticate', 'Bearer');
    const noAbility = await createToken(ada, []).catch(() => undefined); // abilities are required by the form …
    expect(noAbility).toBeUndefined();
    await app
      .actingAs(ada, { guard: 'api', abilities: ['something:else'] })
      .expectingJson()
      .get('/api/users')
      .assertForbidden()
      .assertExactJson({ message: 'This token may not: users:read.' });
    // A signed-in browser is no API client: the api group has no session.
    const login = await app.post('/login', credentialsOf(ada));
    await app.withCookie(SESSION, login.cookie(SESSION)!).expectingJson().get('/api/users').assertUnauthorized();
    // Revoked: dead at once.
    const id = Number(await idOf(ada));
    // An action: JSON back, never cached.
    await (
      await sudo(ada)
    )
      .acting()
      .delete(`/settings/tokens/${id}`)
      .assertOk()
      .assertExactJson({ revoked: id })
      .assertHeader('cache-control', 'no-store');
    await api(plainText).get('/api/users').assertUnauthorized();
  });

  it('a forged token, a broken checksum, one of the first form and an unknown one get the same 401 through the same one lookup', async () => {
    const alan = await app.factory(UserFactory).create();
    const alansToken = await createToken(alan);
    const { crc32 } = await import('node:zlib');
    const withChecksum = (body: string) => `${body}${crc32(body).toString(16).padStart(8, '0')}`;
    const secret = alansToken.slice('marmeon_'.length, -8);
    const typo = alansToken.slice(0, -9) + (alansToken.at(-9) === 'a' ? 'b' : 'a') + alansToken.slice(-8);
    const presented = [
      withChecksum(`marmeon_${'x'.repeat(40)}`),
      typo,
      withChecksum(`marmeon_${await idOf(alan)}|${secret}`),
      alansToken.slice(0, -1),
    ];

    const lookups: string[] = [];
    const stop = app.make(Connections).onQuery((query) => {
      if (query.sql.includes('token_hash')) lookups.push(query.sql);
    });
    const bodies = new Set<string>();
    for (const token of presented) {
      const response = await api(token).get('/api/users').assertUnauthorized();
      bodies.add(JSON.stringify(response.json()) + response.headers.get('www-authenticate'));
    }
    expect(lookups).toHaveLength(presented.length);
    expect(new Set(lookups).size).toBe(1);
    // The answer of a token that is none of ours is the same.
    const unknown = await api().get('/api/users').assertUnauthorized();
    bodies.add(JSON.stringify(unknown.json()) + unknown.headers.get('www-authenticate'));
    // Not one of the app's tokens (another prefix): no lookup at all.
    await api(alansToken.replace('marmeon_', 'other_')).get('/api/users').assertUnauthorized();
    stop();
    expect(lookups).toHaveLength(presented.length);
    expect(bodies.size).toBe(1);
  });

  it('revokes only your own tokens — someone else’s id is a 404', async () => {
    const ada = await app.factory(UserFactory).create();
    const alan = await app.factory(UserFactory).create();
    const alansToken = await createToken(alan);
    const id = await idOf(alan);
    await (await sudo(ada)).expectingJson().delete(`/settings/tokens/${id}`).assertNotFound();
    await api(alansToken).get('/api/users').assertOk();
  });

  it('revokes by number; anything else, a UUID included, is a 404 without a query', async () => {
    const ada = await app.factory(UserFactory).create();
    await createToken(ada);
    const session = (await sudo(ada)).expectingJson();
    const queries: string[] = [];
    const stop = app.make(Connections).onQuery((query) => queries.push(query.sql));
    await session.delete('/settings/tokens/not-an-id').assertNotFound();
    await session.delete('/settings/tokens/1%20or%201=1').assertNotFound();
    expect(queries.filter((sql) => /personal_access_tokens/.test(sql))).toEqual([]);
    await session.delete('/settings/tokens/0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b').assertNotFound();
    expect(queries.filter((sql) => /personal_access_tokens/.test(sql))).toEqual([]);
    stop();
    expect(await app.make(AccessTokenStore).list(ada.id)).toHaveLength(1);
    await session.delete(`/settings/tokens/${await idOf(ada)}`).assertOk();
  });

  it('the token page is sudo mode', async () => {
    const ada = await app.factory(UserFactory).create();
    await app
      .actingAs(ada)
      .get('/settings/tokens', { headers: { accept: 'text/html' } })
      .assertRedirect('/confirm-password');
  });
});

const credentialsOf = (user: User) => ({ form: { email: user.email, password: 'password' } });

/** The stored hash — read the one deliberate way. */
const storedHash = async (id: number) =>
  (
    await app
      .make(Database)
      .selectFrom('users')
      .select((eb) => secret(eb, 'password'))
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  ).password as PasswordHash;

describe('the session key', () => {
  it('a new key signs out every session of the account but leaves other accounts alone', async () => {
    // An account from before registrations gave a key: its key is NULL, and its first sign-in writes one.
    const ada = await app.factory(UserFactory).create({ session_key: null });
    const grace = await app.factory(UserFactory).create();
    const phone = await app.post('/login', credentialsOf(ada));
    const other = await app.post('/login', credentialsOf(grace));
    await app.withCookie(SESSION, phone.cookie(SESSION)!).expectingJson().get('/dashboard').assertOk();
    await app.make(UserRepository).updateSessionKey(ada.id, 'a-new-key-of-at-least-32-characters', undefined);
    await app.withCookie(SESSION, phone.cookie(SESSION)!).expectingJson().get('/dashboard').assertUnauthorized();
    await app.withCookie(SESSION, other.cookie(SESSION)!).expectingJson().get('/dashboard').assertOk();
    // The account signs in again: its fingerprint carries the new key.
    const again = await app.post('/login', credentialsOf(ada));
    await app.withCookie(SESSION, again.cookie(SESSION)!).expectingJson().get('/dashboard').assertOk();
  });

  it("auth.updateSessionKey() in a signed-in request signs out the account's other sessions and remember-me devices", async () => {
    const ada = await app.factory(UserFactory).create();
    const phone = await app.post('/login', { form: { ...credentialsOf(ada).form, remember: 'on' } });
    expect(phone.cookie(REMEMBER)).toBeDefined();
    const laptop = await app.post('/login', credentialsOf(ada));
    await app.withCookie(SESSION, laptop.cookie(SESSION)!).post('/fixtures/end-other-sessions').assertOk();
    await app.withCookie(SESSION, laptop.cookie(SESSION)!).expectingJson().get('/dashboard').assertOk();
    await app.withCookie(SESSION, phone.cookie(SESSION)!).expectingJson().get('/dashboard').assertUnauthorized();
    await app.withCookie(REMEMBER, phone.cookie(REMEMBER)!).expectingJson().get('/dashboard').assertUnauthorized();
  });

  it('compares and sets: a key replaces only the one that was read, and says whether it did', async () => {
    const ada = await app.factory(UserFactory).create({ session_key: null });
    const users = app.make(UserRepository);
    const first = 'a-first-key-of-at-least-32-characters-x';
    expect(await users.updateSessionKey(ada.id, first, 'not-the-stored-key'), 'wrong expectation on a fresh account').toBe(false);
    expect((await users.findById(ada.id))?.sessionKey).toBeNull();
    expect(await users.updateSessionKey(ada.id, first, null)).toBe(true);
    expect(await users.updateSessionKey(ada.id, 'a-second-key-of-at-least-32-characters', null), 'null no longer matches').toBe(
      false,
    );
    expect(await users.updateSessionKey(ada.id, 'a-second-key-of-at-least-32-characters', 'another-key')).toBe(false);
    expect((await users.findById(ada.id))?.sessionKey).toBe(first);
    expect(await users.updateSessionKey(ada.id, 'a-second-key-of-at-least-32-characters', first)).toBe(true);
    expect((await users.findById(ada.id))?.sessionKey).toBe('a-second-key-of-at-least-32-characters');
    expect(
      await users.updateSessionKey(ada.id, 'a-third-key-of-at-least-32-characters-x', undefined),
      'undefined writes regardless',
    ).toBe(true);
    expect((await users.findById(ada.id))?.sessionKey).toBe('a-third-key-of-at-least-32-characters-x');
  });

  it('compares and sets the password hash: with an expectation it writes only over the stored hash, and says whether it did', async () => {
    const ada = await app.factory(UserFactory).create({ session_key: null });
    const users = app.make(UserRepository);
    const stored = async () => (await users.findForSignIn(ada.email))?.passwordHash;
    const h1 = (await stored())!;
    expect(await users.updatePasswordHash(ada.id, 'h2' as never, { expected: 'h0' as never }), 'a hash that is not stored').toBe(
      false,
    );
    expect(await stored()).toBe(h1);
    expect(await users.updatePasswordHash(ada.id, 'h2' as never, { expected: h1 })).toBe(true);
    expect(await stored()).toBe('h2');
    expect(await users.updatePasswordHash(ada.id, 'h3' as never, { expected: h1 }), 'h1 no longer matches').toBe(false);
    expect(await stored()).toBe('h2');
    expect(await users.updatePasswordHash(ada.id, 'h4' as never), 'without an expectation it writes regardless').toBe(true);
    expect(await stored()).toBe('h4');
    const key = 'a-key-written-with-the-hash-of-at-least-32-characters';
    expect(
      await users.updatePasswordHash(ada.id, 'h5' as never, { expected: 'h0' as never, sessionKey: key }),
      'a hash that is not stored writes neither',
    ).toBe(false);
    expect((await users.findById(ada.id))?.sessionKey).toBeNull();
    expect(
      await users.updatePasswordHash(ada.id, 'h5' as never, { expected: 'h4' as never, sessionKey: key }),
      'the hash and the key in one statement',
    ).toBe(true);
    expect(await stored()).toBe('h5');
    expect((await users.findById(ada.id))?.sessionKey).toBe(key);
    await expect(users.updatePasswordHash(ada.id, 'h6' as never, { sessionKey: 'too-short' })).rejects.toThrow(
      /at least 32 characters/,
    );
    expect(await stored()).toBe('h5');
  });

  it('compares and sets the session key together with the hash: expectedSessionKey, null included, in the one statement', async () => {
    const none = await app.factory(UserFactory).create({ session_key: null });
    const users = app.make(UserRepository);
    const kept = 'a-key-that-stays-of-at-least-32-characters-x';
    const next = 'a-key-written-with-the-hash-of-at-least-32-characters';
    expect(
      await users.updatePasswordHash(none.id, 'h1' as never, { sessionKey: next, expectedSessionKey: kept }),
      'the account has none',
    ).toBe(false);
    expect((await users.findById(none.id))?.sessionKey).toBeNull();
    expect(
      await users.updatePasswordHash(none.id, 'h1' as never, { sessionKey: next, expectedSessionKey: null }),
      'NULL matches IS NULL',
    ).toBe(true);
    expect((await users.findById(none.id))?.sessionKey).toBe(next);
    expect(
      await users.updatePasswordHash(none.id, 'h2' as never, { sessionKey: kept, expectedSessionKey: null }),
      'a key is there now',
    ).toBe(false);
    expect((await users.findById(none.id))?.passwordHash).toBe('h1');
    expect(await users.updatePasswordHash(none.id, 'h2' as never, { sessionKey: kept, expectedSessionKey: next })).toBe(true);
    // A registration gives its account a key, as the factory does.
    const created = await users.register({ name: 'New', email: 'new@example.com', password: 'h' as never, locale: 'en' });
    expect(created.ok && (await users.findById(created.value.id))?.sessionKey).toMatch(/^[\w-]{43}$/);
  });

  it('is a secret column: not in a select-all result, handed back by the provider as sessionKey', async () => {
    const ada = await app.factory(UserFactory).create({ session_key: null });
    const users = app.make(UserRepository);
    expect((await users.findById(ada.id))?.sessionKey).toBeNull();
    await users.updateSessionKey(ada.id, 'a-new-key-of-at-least-32-characters', null);
    expect((await users.findById(ada.id))?.sessionKey).toBe('a-new-key-of-at-least-32-characters');
    expect((await users.findForSignIn(ada.email))?.sessionKey).toBe('a-new-key-of-at-least-32-characters');
    expect(await users.find(ada.id)).not.toHaveProperty('session_key');
    expect(await users.findById(ada.id)).not.toHaveProperty('user.session_key');
    await expect(users.updateSessionKey(ada.id, '', null)).rejects.toThrow(/at least 32/);
  });
});

describe('passwords', () => {
  it('factory users have the password `password`, hashed at the test costs (no rehash needed)', async () => {
    const user = await app.factory(UserFactory).create();
    expect(user).not.toHaveProperty('password'); // create() returns the row — without its secret
    const hasher = app.make(Hasher);
    expect(await hasher.verify('password', await storedHash(user.id))).toBe(true);
    expect(hasher.needsRehash(await storedHash(user.id))).toBe(false);
  });

  it('seeds the demo people with `password`, hashed by the configured Hasher', async () => {
    await app.close(); // one database app per test
    app = await createTestApp(application, { database: 'refresh', seed: true });
    ({ session: SESSION, remember: REMEMBER } = cookieNames(app));
    const ada = await app
      .make(Database)
      .selectFrom('users')
      .select('id')
      .where('email', '=', 'ada@example.com')
      .executeTakeFirstOrThrow();
    const hash = await storedHash(ada.id);
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=1024,t=1,p=1\$/); // .env.test
    expect(await app.make(Hasher).verify('password', hash)).toBe(true);
  });

  // A table made by the migrations from scratch: that the upgrade keeps the hashes of existing accounts is proven by the kit's own
  // migration test (`password-optional-migration.test.ts` in the auth package).
  it("a NULL password is stored in the migrated users table, and the hash stays out of Row<'users'>", async () => {
    const db = app.make(Database);
    const user = await app.factory(UserFactory).create();
    // A hash is stored and read back …
    expect(await storedHash(user.id)).toMatch(/^\$argon2id\$/);
    // … and the column takes NULL.
    await db.updateTable('users').set({ password: null }).where('id', '=', user.id).execute();
    const row = await db
      .selectFrom('users')
      .select((eb) => secret(eb, 'password'))
      .where('id', '=', user.id)
      .executeTakeFirstOrThrow();
    expect(row.password).toBeNull();
    // The hash is secret still: select-all never returns it, and `Row<'users'>` does not have it.
    const all = await db.selectFrom('users').selectAll().where('id', '=', user.id).executeTakeFirstOrThrow();
    expect(all).not.toHaveProperty('password');
    const typed: Row<'users'> = all as Row<'users'>;
    // @ts-expect-error — the hash is not part of a row of `users`: it is read with secret()
    void typed.password;
  });
});

// --- Type guarantees (never called) -----------------------------------------------------------

declare const user: User;

export function userTypes() {
  // @ts-expect-error — the hash is not part of a user: it travels separately, read with secret()
  void user.password;
  // @ts-expect-error — actingAs() takes the app's user type (AuthTypes), not any object with an id
  app.actingAs({ id: 1 });
}
