import { UserFactory } from '#modules/auth';
import { ServiceAttentionMail, ServiceAttentionNotification } from '@fixtures/status-board';
import { Translators } from '@marmeon/i18n';
import { Notifications } from '@marmeon/notifications';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { WARM_UP_TIMEOUT, warmUp } from '../auth/warm-up.ts';

// The status board package brings a notification; the dashboard module lists it, and its mail takes the app's frame.
beforeAll(warmUp, WARM_UP_TIMEOUT);

let app: TestApp;
afterEach(() => app.close());

const deliveries = {
  'a worker': async (id: number, service: string) => {
    await app.make(Notifications).send({ type: 'user', id }, ServiceAttentionNotification, { service });
    expect(await app.queue.work()).toMatchObject({ processed: 1, failed: 0 });
  },
  'sendNow()': async (id: number, service: string) => {
    await app.make(Notifications).sendNow({ type: 'user', id }, ServiceAttentionNotification, { service });
  },
};

describe("the package's notification", () => {
  it.each(['a worker', 'sendNow()'] as const)('is mailed in the app’s frame and the user’s language through %s', async (path) => {
    app = await createTestApp(application, { database: 'refresh', notifications: 'real' });
    const ada = await app.factory(UserFactory).create({ email: 'ada@example.com', locale: 'de' });

    await deliveries[path](ada.id, '<b>Mail</b>');
    const queued = app.mail.queued(ServiceAttentionMail);

    expect(queued).toHaveLength(1);
    const [{ message, options }] = queued as [(typeof queued)[number]];

    expect(message.to.map((to) => to.address)).toEqual(['ada@example.com']);
    expect(options).toMatchObject({ queue: 'mail' });
    expect(message.subject).toBe('<b>Mail</b> braucht Aufmerksamkeit');
    expect(message.html).toContain('Die Tafel meldet ein Problem mit &lt;b&gt;Mail&lt;/b&gt;.');
    expect(message.html).toContain('lang="de"');
    // Only the app's `Layout` prints the app's name; the plain frame does not.
    expect(message.html).toContain(app.make(Translators).for('de').get('app.name'));
    expect(message.html).not.toContain('<b>Mail');
  });

  it('is recorded by the fake and delivered for real, in English to a user who reads English', async () => {
    app = await createTestApp(application, { database: 'refresh' });
    const grace = await app.factory(UserFactory).create({ email: 'grace@example.com', locale: 'en' });

    await app.make(Notifications).send({ type: 'user', id: grace.id }, ServiceAttentionNotification, { service: 'Mail' });
    app.notifications.assertSent({ type: 'user', id: grace.id }, ServiceAttentionNotification, { service: 'Mail' });
    await app.notifications.deliver();
    const [mail] = app.mail.queued(ServiceAttentionMail);

    expect(mail!.message.subject).toBe('Mail needs attention');
    expect(mail!.message.html).toContain('lang="en"');
    expect(mail!.message.html).toContain('The status board reports a problem with Mail.');
  });
});
