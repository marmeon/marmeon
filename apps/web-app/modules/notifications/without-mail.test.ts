import { Mailer } from '@marmeon/mail';
import { Connections, sql } from '@marmeon/database';
import { NotificationChannels, Notifications } from '@marmeon/notifications';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { NewSignInNotification } from '../auth/index.ts';
import { UserFactory } from '../auth/factories/UserFactory.ts';
import type { User } from '../auth/users.ts';
import { WARM_UP_TIMEOUT, warmUpDatabase } from '../auth/warm-up.ts';
import { DigestSender } from './DigestSender.ts';

beforeAll(warmUpDatabase, WARM_UP_TIMEOUT);

let app: TestApp | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

/** The app of this file: `Mailer` removed before anything boots, so nothing in it can send mail. */
async function withoutMailer(): Promise<TestApp> {
  app = await createTestApp(application, { database: 'refresh', override: (container) => container.unbind(Mailer) });

  return app;
}

const data = { at: new Date().toISOString(), ip: null, agent: null };

async function bellRows(app: TestApp, user: User): Promise<number> {
  const { rows } = await sql<{
    id: string;
  }>`select id from notifications where recipient_type = 'user' and recipient_id = ${String(user.id)}`.execute(
    app.make(Connections).get(),
  );

  return rows.length;
}

describe('an app without a mailer', () => {
  it('has no Mailer and no mail channel', async () => {
    const app = await withoutMailer();

    expect(app.container.has(Mailer)).toBe(false);
    expect(app.make(NotificationChannels).has('mail')).toBe(false);
  });

  it('still delivers to the bell of an unconfirmed address', async () => {
    const app = await withoutMailer();
    const alan = await app.factory(UserFactory).state('unverified').create({ locale: 'en' });

    await app.make(Notifications).send({ type: 'user', id: alan.id }, NewSignInNotification, data);
    const outcomes = await app.notifications.deliver();

    expect(outcomes).toHaveLength(1);
    expect(await bellRows(app, alan)).toBe(1);
  });

  it('refuses to deliver to a confirmed address, because its notification asks for the mail channel', async () => {
    const app = await withoutMailer();
    const ada = await app.factory(UserFactory).create({ locale: 'en' });

    await app.make(Notifications).send({ type: 'user', id: ada.id }, NewSignInNotification, data);

    await expect(app.notifications.deliver()).rejects.toMatchObject({
      name: 'NotificationChannelError',
      message:
        'NewSignInNotification (auth.new-sign-in): via() returned "mail", which this app does not have (the mail channel needs @marmeon/mail in the app: marmeon add mail, or add MailServiceProvider to the app\'s providers). Channels: database, chat, live.',
    });
  });

  it('refuses to build a class that needs the Mailer, and names both', async () => {
    const app = await withoutMailer();

    expect(() => app.make(DigestSender)).toThrow(/No binding for \[Mailer\] \(needed by DigestSender\): unbind\(\) removed it\./);
  });

  it('says why app.mail is not in place', async () => {
    const app = await withoutMailer();

    expect(() => app.mail).toThrow(new Error('app.mail has no fake: Mailer is no longer bound (the test unbound it).'));
  });
});
