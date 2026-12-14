import { MailLayout, fromMjml, mjml } from '@marmeon/mail';
import { Translators } from '@marmeon/i18n';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { AppMailLayout } from './mail/AppMailLayout.ts';
import { WARM_UP_TIMEOUT, warmUp } from './warm-up.ts';

beforeAll(warmUp, WARM_UP_TIMEOUT);

// The frame the app lends to packages: the layout of its own mails, around a body that arrives as plain MJML.
let app: TestApp;
beforeEach(async () => {
  app = await createTestApp(application, { database: 'refresh' });
});
afterEach(() => app.close());

describe('the app’s MailLayout', () => {
  it('is the app’s own frame', () => {
    expect(app.make(MailLayout)).toBeInstanceOf(AppMailLayout);
  });

  it('puts a body in the layout of the app’s mails, with the footer and the recipient’s language', async () => {
    const frame = await app.make(MailLayout).frame({ locale: 'de', preview: 'Vorschau', body: mjml`<mj-text>Body</mj-text>` });
    const content = await fromMjml(frame);

    expect(content.html).toContain('Body');
    expect(content.html).toContain(app.make(Translators).for('de').get('app.name'));
    expect(content.html).toContain('#f4f5f7');
    expect(content.html).toContain('lang="de"');
    expect(content.html).toContain('Vorschau');
  });

  it('sets the language of the mail from the locale it is given', async () => {
    const frame = await app.make(MailLayout).frame({ locale: 'en', preview: 'Preview', body: mjml`<mj-text>Body</mj-text>` });
    const content = await fromMjml(frame);

    expect(content.html).toContain('lang="en"');
    expect(content.html).not.toContain('lang="de"');
  });
});
