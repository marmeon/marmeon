// A notification that comes from a package, delivered with the app's mail frame and in the recipient's language.
import { MailLayout, mjml, type Mailable } from '@marmeon/mail';
import * as v from 'valibot';
import { afterEach, describe, expect, it } from 'vitest';
import { notificationApp, type TestApp } from './__fixtures__/app.ts';
import { NotificationFake } from './fake.ts';
import { Notifications } from './notifications.ts';

class NoticeMail implements Mailable {
  readonly #layout: MailLayout;
  readonly #address: string;
  readonly #locale: string;

  constructor(layout: MailLayout, address: string, locale: string) {
    this.#layout = layout;
    this.#address = address;
    this.#locale = locale;
  }

  envelope() {
    return { to: this.#address, subject: 'Notice' };
  }

  content() {
    return this.#layout.frame({ locale: this.#locale, preview: 'Notice', body: mjml`<mj-text>BODY-NOTICE</mj-text>` });
  }
}

/** As a package would write it: no `implements`, its own injection list, and the recipient typed by what the class needs. */
class Notice {
  static readonly notification = 'package.notice';
  static readonly schema = v.object({});
  static readonly queue = { queue: 'mail' };
  static readonly inject = [MailLayout] as const;

  readonly #layout: MailLayout;

  constructor(layout: MailLayout) {
    this.#layout = layout;
  }

  via(_recipient: { readonly email: string }) {
    return ['mail'] as const;
  }

  toMail(recipient: { readonly email: string }, _data: object, t: { readonly locale: string }) {
    return new NoticeMail(this.#layout, recipient.email, t.locale);
  }
}

class SilentNotice {
  static readonly notification = 'package.silent';
  static readonly schema = v.object({});
  static readonly inject = [MailLayout] as const;

  readonly layout: MailLayout;

  constructor(layout: MailLayout) {
    this.layout = layout;
  }

  via(_recipient: { readonly email: string }) {
    return [] as const;
  }
}

/** The app's own frame, in place of the plain one. */
const ownFrame: MailLayout = {
  frame: ({ locale, preview, body }) => mjml`<mjml lang="${locale}">
  <mj-head><mj-preview>${preview}</mj-preview></mj-head>
  <mj-body>
    <mj-section><mj-column><mj-text>FRAME-MARKER</mj-text>${body}</mj-column></mj-section>
  </mj-body>
</mjml>`,
};

const ada = { type: 'member', id: 1 } as const;
const grace = { type: 'member', id: 3 } as const;

let app: TestApp;

afterEach(() => app.close());

async function boot(frame: 'own' | 'plain'): Promise<TestApp> {
  app = await notificationApp('sqlite', { notifications: [Notice, SilentNotice] });
  if (frame === 'own') app.container.instance(MailLayout, ownFrame);

  return app;
}

const paths = {
  worker: async (recipient: typeof ada | typeof grace) => {
    await app.container.make(Notifications).send(recipient, Notice, {});
    expect(await app.queue!.work()).toMatchObject({ processed: 1, failed: 0 });
  },
  sendNow: async (recipient: typeof ada | typeof grace) => {
    await app.container.make(Notifications).sendNow(recipient, Notice, {});
  },
  'fake deliver()': async (recipient: typeof ada | typeof grace) => {
    const fake = new NotificationFake(app.container);

    await fake.send(recipient, Notice, {});
    expect(await fake.deliver()).toMatchObject([{ outcome: 'delivered' }]);
  },
};

const cases = (['own', 'plain'] as const).flatMap((frame) =>
  (Object.keys(paths) as (keyof typeof paths)[]).map((path) => ({ frame, path })),
);

describe("a package's notification", () => {
  it.each(cases)('is mailed in the $frame frame and the recipient’s language through $path', async ({ frame, path }) => {
    await boot(frame);
    await paths[path](ada);
    const queued = app.mail.queued(NoticeMail);

    expect(queued).toHaveLength(1);
    expect(queued[0]!.options).toEqual({ queue: 'mail' });
    const { html } = queued[0]!.message;

    expect(html).toContain('BODY-NOTICE');
    expect(html).toContain('lang="de"');
    if (frame === 'own') {
      expect(html).toContain('FRAME-MARKER');
      expect(html).not.toContain('#f4f5f7');
    } else {
      expect(html).toContain('#f4f5f7');
      expect(html).not.toContain('FRAME-MARKER');
    }
  });

  it('is mailed in English to a recipient who reads English', async () => {
    await boot('own');
    await paths.sendNow(grace);
    const [mail] = app.mail.queued(NoticeMail);

    expect(mail!.message.html).toContain('lang="en"');
    expect(mail!.message.html).not.toContain('lang="de"');
  });

  it('is not built where MailLayout is not bound, even when via() names no mail', async () => {
    await boot('plain');
    app.container.unbind(MailLayout);

    await expect(app.container.make(Notifications).sendNow(ada, SilentNotice, {})).rejects.toThrow(
      '[MailLayout] (needed by SilentNotice)',
    );
  });
});
