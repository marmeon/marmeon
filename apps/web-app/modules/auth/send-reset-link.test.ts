import { AuthConfig } from '@marmeon/auth';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from './factories/UserFactory.ts';
import { ResetPasswordMail } from './mail/ResetPasswordMail.ts';
import { WARM_UP_TIMEOUT, warmUp } from './warm-up.ts';

beforeAll(warmUp, WARM_UP_TIMEOUT);

let app: TestApp;
beforeEach(async () => {
  app = await createTestApp(application, { database: 'refresh' });
});

describe('marmeon auth:send-reset-link', () => {
  const run = (args: string[]) => app.command('auth:send-reset-link', { args });
  const USAGE = 'Usage: marmeon auth:send-reset-link <email>';
  /** The link of the last reset mail, as a browser would open it. */
  const linkInMail = () => {
    const [sent] = app.mail.queued(ResetPasswordMail).slice(-1);
    const url = new URL(/https?:\/\/\S+\/reset-password\?\S+(?=\))/.exec(sent!.message.text)![0]);

    return { url, path: url.pathname + url.search, token: url.searchParams.get('token')! };
  };

  it('says so for an address without an account, and sends nothing', async () => {
    expect(await run(['send-reset-link-nobody@example.com'])).toEqual({
      code: 1,
      lines: ['✗ No account has the address send-reset-link-nobody@example.com.'],
    });
    app.mail.assertNothingQueued();
  });

  it('queues a mail with a live link on the mail queue, and prints no token', async () => {
    const ada = await app.factory(UserFactory).create({ email: 'send-reset-link-ada@example.com' });
    const done = await run([ada.email]);

    expect(done).toEqual({ code: 0, lines: [`✓ Sent a reset link to ${ada.email}.`] });
    app.mail
      .assertQueuedCount(ResetPasswordMail, 1)
      .assertQueued(
        ResetPasswordMail,
        (_mail, message, options) => message.to[0]!.address === ada.email && options.queue === 'mail',
      );
    const { url, path, token } = linkInMail();

    expect(url.pathname).toBe('/reset-password');
    expect(url.searchParams.get('email')).toBe(ada.email);
    expect(done.lines.join('\n')).not.toContain(token);

    // The token is live: the link opens the reset page, and a new password signs in.
    const cookie = (await app.get(path).assertRedirect('/reset-password')).cookie('password_reset')!;

    await app
      .withCookie('password_reset', cookie)
      .post('/reset-password', {
        form: { password: 'brand new password', password_confirmation: 'brand new password' },
        headers: { referer: 'http://localhost/reset-password' },
      })
      .assertRedirect('/login');
    await app.post('/login', { form: { email: ada.email, password: 'brand new password' } }).assertAuthenticated(ada);
  });

  it('asks to wait when a link went out moments ago, and sends no second mail', async () => {
    const bob = await app.factory(UserFactory).create({ email: 'send-reset-link-bob@example.com' });
    const seconds = app.make(AuthConfig).resetThrottleSeconds;

    expect((await run([bob.email])).code).toBe(0);
    expect(await run([bob.email])).toEqual({
      code: 1,
      lines: [
        `✗ A link went out to ${bob.email} less than ${seconds} seconds ago (AUTH_RESET_THROTTLE_SECONDS). Try again then.`,
      ],
    });
    app.mail.assertQueuedCount(ResetPasswordMail, 1);
  });

  it('finds the same account for a padded, upper-case address', async () => {
    const cy = await app.factory(UserFactory).create({ email: 'send-reset-link-cy@example.com' });

    expect((await run(['  SEND-RESET-LINK-CY@Example.com '])).code).toBe(0);
    expect(app.mail.queued(ResetPasswordMail)[0]!.message.to[0]!.address).toBe(cy.email);
  });

  it('writes the mail in the language of the account, and in the default one without', async () => {
    await app.factory(UserFactory).create({ email: 'send-reset-link-de@example.com', locale: 'de' });
    await app.factory(UserFactory).create({ email: 'send-reset-link-none@example.com', locale: null });

    expect((await run(['send-reset-link-de@example.com'])).code).toBe(0);
    expect((await run(['send-reset-link-none@example.com'])).code).toBe(0);
    const [german, fallback] = app.mail.queued(ResetPasswordMail);

    expect(german!.message.subject).toBe('Passwort zurücksetzen');
    expect(fallback!.message.subject).toBe('Reset your password');
  });

  it('wants exactly one address', async () => {
    expect(await run([])).toEqual({ code: 1, lines: [`✗ ${USAGE}`] });
    expect(await run(['a@example.com', 'b@example.com'])).toEqual({ code: 1, lines: [`✗ ${USAGE}`] });
    expect(await run(['  '])).toEqual({ code: 1, lines: [`✗ ${USAGE}`] });
    app.mail.assertNothingQueued();
  });
});
