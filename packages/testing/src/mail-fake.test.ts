import { defineModule, listen, type ApplicationDefinition } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { fromHtml, html, MailSent, Mailer, MailServiceProvider, MailTransport, type Mailable } from '@marmeon/mail';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { createTestApp } from './index.ts';

class WelcomeMail implements Mailable {
  envelope() {
    return { to: 'ada@example.com', subject: 'Welcome' };
  }

  content() {
    return fromHtml(html`<p>Welcome</p>`);
  }
}

const definition: ApplicationDefinition = {
  root: tempDir('marmeon-testing-mail-'),
  discover: false,
  providers: [EncryptionServiceProvider, MailServiceProvider],
  modules: [defineModule({ name: 'mail-fake' })],
};

const env = { APP_KEY: generateKey(), MAIL_FROM: 'team@example.com' };

describe('app.mail', () => {
  it('returns a message id and fails the next send after failNext()', async () => {
    await using app = await createTestApp(definition, { env });
    const sent = await app.mail.send(new WelcomeMail());

    expect(sent.messageId).toMatch(/^<fake-\d+@marmeon\.test>$/);
    app.mail.failNext();
    await expect(app.mail.send(new WelcomeMail())).rejects.toThrow('The fake mailer failed this send.');
    await expect(app.mail.send(new WelcomeMail())).resolves.toBeDefined();
    app.mail.assertSentCount(WelcomeMail, 2);
  });

  it('leaves a MailTransport the app binds itself alone', async () => {
    const own: MailTransport = { send: async () => ({ messageId: undefined }) };

    await using app = await createTestApp(definition, { env, override: (c) => c.instance(MailTransport, own) });
    expect(app.make(MailTransport)).toBe(own);
  });

  it('dispatches no MailSent for a sent or a queued mail; the send() of the real mailer does', async () => {
    const heard: MailSent[] = [];

    class Hear {
      handle(event: MailSent): void {
        heard.push(event);
      }
    }
    const listening: ApplicationDefinition = {
      ...definition,
      modules: [defineModule({ name: 'mail-fake', listeners: [listen(MailSent, Hear)] })],
    };

    await using fake = await createTestApp(listening, { env });
    await fake.mail.send(new WelcomeMail());
    await fake.mail.queue(new WelcomeMail());
    fake.mail.assertSent(WelcomeMail);
    fake.mail.assertQueued(WelcomeMail);
    expect(heard).toHaveLength(0);

    // The same listener hears the real mailer: it is registered the way an app registers it.
    await using real = await createTestApp(listening, { env: { ...env, MAIL_DRIVER: 'array' }, mail: 'real' });
    await real.make(Mailer).send(new WelcomeMail());
    expect(heard).toHaveLength(1);
  });
});
