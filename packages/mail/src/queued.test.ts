import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Clock, createApplication, Logger, providerJobs, type Application, type LogContext } from '@marmeon/core';
import { channels } from '@marmeon/core/diagnostics';
import { TestClock } from '@marmeon/core/testing';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import { Queue, QueueError, QueueServiceProvider } from '@marmeon/queue';
import { QueueFake } from '@marmeon/queue/testing';
import { Router } from '@marmeon/router';
import type { JobContext } from '@marmeon/queue';
import { describe, expect, it } from 'vitest';
import {
  calendarEvent,
  fromHtml,
  html,
  MailDeliveryError,
  MailError,
  Mailer,
  MailServiceProvider,
  MailTransport,
  type MailDeliveryReason,
  type MailReceipt,
  type MailSendOptions,
  type Mailable,
  type MailMessage,
} from './index.ts';
import { ArrayTransport } from './transports.ts';
import { MailFake } from './fake.ts';
import { MailPreviews } from './preview.ts';
import { SendQueuedMail, type QueuedMailPayload } from './queued.ts';
import { TransportMailer } from './mailer.ts';

const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';

class ResetMail implements Mailable {
  readonly #url: string;
  readonly #attachments: boolean;
  constructor(url: string, attachments = false) {
    this.#url = url;
    this.#attachments = attachments;
  }

  envelope() {
    return { to: { address: 'ada@example.com', name: 'Ada' }, subject: 'Reset your password', replyTo: 'help@app.test' };
  }

  content() {
    return fromHtml(html`<p><a href="${this.#url}">Choose a new password</a></p>`);
  }

  attachments() {
    return this.#attachments
      ? [
          { filename: 'a.bin', content: new Uint8Array([0, 1, 254, 255]), contentType: 'application/octet-stream' },
          { filename: 'b.txt', content: 'plain' },
        ]
      : [];
  }
}

/** A transport that fails until told otherwise — an SMTP server that is down. */
class FlakyTransport implements MailTransport {
  readonly sent: MailMessage[] = [];
  down = true;
  async send(message: MailMessage): Promise<MailReceipt> {
    if (this.down) throw new Error('connect ECONNREFUSED 127.0.0.1:587');
    this.sent.push(message);

    return { messageId: undefined };
  }
}

async function app(env: Record<string, string> = {}, transport: MailTransport = new ArrayTransport()): Promise<Application> {
  return createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, QueueServiceProvider, MailServiceProvider],
    },
    {
      env: { LOG_LEVEL: 'silent', APP_KEY: KEY, NODE_ENV: 'test', QUEUE_DRIVER: 'sync', QUEUE_FAILED_DRIVER: 'null', ...env },
      override: (c) => {
        c.instance(Clock, new TestClock());
        c.instance(MailTransport, transport);
        c.instance(Queue, new QueueFake(c));
      },
    },
  );
}

describe('mailer.queue()', () => {
  it('composes now, queues an encrypted marmeon.mail job, and a worker hands the message to the transport', async () => {
    const transport = new FlakyTransport();

    transport.down = false;
    const application = await app({}, transport);
    const url = 'https://app.test/reset-password?token=plain-reset-token-123&email=ada%40example.com';
    const message = await application.container.make(Mailer).queue(new ResetMail(url, true), { queue: 'mail', delay: 30 });

    expect(message.subject).toBe('Reset your password'); // composed now
    expect(transport.sent).toEqual([]);

    const queue = application.container.make(Queue) as QueueFake;
    const [dispatched] = queue.dispatched(SendQueuedMail);

    expect(dispatched).toMatchObject({ queue: 'mail', delaySeconds: 30, payload: { mailable: 'ResetMail' } });
    const stored = queue
      .pending()
      .map((entry) => entry.payload)
      .join('\n');

    expect(stored).toContain('"job":"marmeon.mail"');
    expect(stored).not.toContain('plain-reset-token-123'); // no plaintext link in the queue
    expect(stored).not.toContain('ada@example.com');

    expect(await queue.work()).toMatchObject({ processed: 0 }); // delayed by 30 s
    (application.container.make(Clock) as TestClock).travel({ seconds: 30 });
    expect(await queue.work()).toMatchObject({ processed: 1, failed: 0 });
    expect(transport.sent).toHaveLength(1);
    const [sent] = transport.sent;

    expect(sent).toEqual(message); // the composed message, attachments and all — binary ones survive the JSON
    expect(sent!.attachments[0]!.content).toEqual(new Uint8Array([0, 1, 254, 255]));
    expect(sent!.html).toContain('plain-reset-token-123');
  });

  it('on the sync queue connection sends each mail without its delay and warns once for all of them', async () => {
    const transport = new FlakyTransport();

    transport.down = false;
    const warned: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      error() {},
      warn: (message) => void warned.push(message),
      child: () => logger,
    };
    const application = await createApplication(
      {
        root: import.meta.dirname,
        discover: false,
        providers: [EncryptionServiceProvider, QueueServiceProvider, MailServiceProvider],
      },
      {
        env: { APP_KEY: KEY, NODE_ENV: 'test', QUEUE_DRIVER: 'sync', QUEUE_FAILED_DRIVER: 'null' },
        override: (c) => {
          c.instance(Clock, new TestClock());
          c.instance(MailTransport, transport);
          c.instance(Logger, logger);
        },
      },
    );

    try {
      const mailer = application.container.make(Mailer);

      await mailer.queue(new ResetMail('https://app.test/one'), { delay: 30 });
      await mailer.queue(new ResetMail('https://app.test/two'), { delay: 60 });
      expect(transport.sent).toHaveLength(2);
      expect(warned).toHaveLength(1);
      expect(warned[0]).toContain('marmeon.mail');
    } finally {
      await application.shutdown();
    }
  });

  it('retries a transport that fails (10 s, 1 min, 5 min, 5 min) and keeps the job, still encrypted, in the failed jobs after its five tries', async () => {
    const transport = new FlakyTransport();
    const application = await app({}, transport);

    await application.container.make(Mailer).queue(new ResetMail('https://app.test/reset'));
    const queue = application.container.make(Queue) as QueueFake;
    const clock = application.container.make(Clock) as TestClock;

    clock.freeze(); // 299 s must still be "not due yet": a running clock could pass the second in between
    // Five attempts, 10 s, 1 min, 5 min, 5 min apart (the last backoff repeats).
    for (const wait of [0, 10, 60, 300]) {
      clock.travel({ seconds: wait });
      expect(await queue.work()).toMatchObject({ released: 1, failed: 0 });
    }

    clock.travel({ seconds: 299 });
    expect(await queue.work()).toMatchObject({ processed: 0 }); // not due yet
    clock.travel({ seconds: 1 });
    expect(await queue.work()).toMatchObject({ released: 0, failed: 1 });
    expect(transport.sent).toEqual([]);
    expect(queue.pending()).toEqual([]);
    const [failed] = await queue.failed();

    expect(failed).toMatchObject({ job: 'marmeon.mail', queue: 'default' });
    expect(failed!.exception).toContain('ECONNREFUSED');
    expect(failed!.payload).not.toContain('ada@example.com'); // still encrypted in the failed jobs
  });

  it('needs @marmeon/queue — the error says what to do', async () => {
    const mailer = new TransportMailer(new ArrayTransport(), 'team@app.test');

    await expect(mailer.queue(new ResetMail('https://app.test/x'))).rejects.toThrow(
      'mailer.queue() needs @marmeon/queue (add it to the app: marmeon add queue; if the app does not boot yet: pnpm add -E @marmeon/queue@<version of your app>) — or send the mail now: mailer.send().',
    );
  });

  it('refuses relative links — a mail composed in a worker has no request to take a host from', async () => {
    const mailer = new MailFake();

    await expect(mailer.queue(new ResetMail('/reset-password?token=abc'))).rejects.toThrow(
      'ResetMail links to "/reset-password?token=abc" — a link in a mail must be absolute. Build it from APP_URL',
    );
    await expect(mailer.send(new ResetMail('../reset'))).rejects.toThrow(MailError);
    // Every link without a scheme is relative — not only the ones that start with / ./ ../ or ?.
    const passed: string[] = [];

    for (const link of ['notes/7', 'reset-password?token=abc', '//app.test/reset', 'www.app.test/reset', '']) {
      const error = await mailer.send(new ResetMail(link)).then(
        () => undefined,
        (failure: unknown) => failure,
      );

      if (
        !(error instanceof MailError) ||
        !error.message.startsWith(`ResetMail links to "${link}" — a link in a mail must be absolute.`)
      )
        passed.push(link);
    }

    expect(passed, `relative links that passed: ${JSON.stringify(passed)}`).toEqual([]);
    await expect(mailer.send(new ResetMail('#top'))).resolves.toBeDefined(); // a place in the mail itself
    await expect(mailer.send(new ResetMail('tel:+4930123'))).resolves.toBeDefined();
    await expect(mailer.send(new ResetMail('https://app.test/reset'))).resolves.toBeDefined();
    await expect(mailer.send(new ResetMail('mailto:help@app.test'))).resolves.toBeDefined();
  });
});

describe('MailFake: queued apart from sent', () => {
  it('records queued mails (composed, with their options) and points at the other list when an assertion misses', async () => {
    const mail = new MailFake();

    await mail.queue(new ResetMail('https://app.test/r'), { queue: 'mail' });
    mail
      .assertQueued(ResetMail)
      .assertQueued(
        ResetMail,
        (_mail, message, options) => message.to[0]!.address === 'ada@example.com' && options.queue === 'mail',
      )
      .assertQueuedCount(ResetMail, 1);
    mail.assertNothingSent().assertNotSent(ResetMail);
    expect(() => mail.assertSent(ResetMail)).toThrow(
      'Expected a ResetMail to be sent (ResetMail was queued, not sent now — assertQueued). Sent: nothing.',
    );
    await mail.send(new ResetMail('https://app.test/s'));
    expect(() => mail.assertNothingQueued()).toThrow('Expected no queued mail, queued ResetMail.');
    const fresh = new MailFake();

    await fresh.send(new ResetMail('https://app.test/s'));
    expect(() => fresh.assertQueued(ResetMail)).toThrow(
      'Expected a ResetMail to be queued (ResetMail was sent now, not queued — assertSent). Queued: nothing.',
    );
  });
});

describe('MailFake: message ids and failNext()', () => {
  it('gives every sent mail its own message id', async () => {
    const mail = new MailFake();
    const first = await mail.send(new ResetMail('https://app.test/a'));
    const second = await mail.send(new ResetMail('https://app.test/b'));

    expect(first.messageId).toMatch(/^<fake-\d+@marmeon\.test>$/);
    expect(second.messageId).toMatch(/^<fake-\d+@marmeon\.test>$/);
    expect(second.messageId).not.toBe(first.messageId);
  });

  it('fails the next send() with the given error, records nothing, and succeeds again afterwards', async () => {
    const mail = new MailFake();

    mail.failNext(new Error('smtp down'));
    await expect(mail.send(new ResetMail('https://app.test/a'))).rejects.toThrow('smtp down');
    mail.assertNothingSent();
    await expect(mail.send(new ResetMail('https://app.test/a'))).resolves.toMatchObject({ messageId: expect.any(String) });
    mail.assertSentCount(ResetMail, 1);
  });

  it('fails the next n sends, with a default error', async () => {
    const mail = new MailFake();

    mail.failNext(undefined, 2);
    await expect(mail.send(new ResetMail('https://app.test/a'))).rejects.toThrow('The fake mailer failed this send.');
    await expect(mail.send(new ResetMail('https://app.test/a'))).rejects.toThrow('The fake mailer failed this send.');
    await expect(mail.send(new ResetMail('https://app.test/a'))).resolves.toBeDefined();
  });

  it('reports a failed send on the mail.send channel as a failure', async () => {
    const application = await app();
    const fake = new MailFake('team@app.test', application);
    const errors: unknown[] = [];
    const off = channels.subscribe(application, 'mail.send', { error: (message) => errors.push(message.error) });

    try {
      fake.failNext(new Error('smtp down'));
      await expect(fake.send(new ResetMail('https://app.test/a'))).rejects.toThrow('smtp down');
    } finally {
      off();
    }

    expect(errors).toEqual([new Error('smtp down')]);
  });
});

describe('MailServiceProvider', () => {
  it('builds the transport only when a mail is sent — a process that never sends closes none at shutdown', async () => {
    const children: LogContext[] = [];
    const logger: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: (context) => (children.push(context), logger) };
    const quiet = await createApplication(
      { root: import.meta.dirname, discover: false, providers: [MailServiceProvider] },
      { env: {}, override: (c) => c.instance(Logger, logger) },
    );

    await quiet.shutdown();
    expect(children).toEqual([]); // the log transport (channel mail) was never built

    const used = await createApplication(
      { root: import.meta.dirname, discover: false, providers: [MailServiceProvider] },
      { env: {}, override: (c) => c.instance(Logger, logger) },
    );

    await used.container.make(Mailer).send(new ResetMail('https://app.test/r'));
    await used.shutdown();
    expect(children).toEqual([{ channel: 'mail' }]);
  });

  it('registers marmeon.mail as a framework job when the app has the queue', async () => {
    const application = await app();
    const { JobRegistry } = await import('@marmeon/queue');

    expect(application.container.make(JobRegistry).get('marmeon.mail')).toBe(SendQueuedMail);
  });
});

describe('calendarEvent() (.ics)', () => {
  it('writes an RFC 5545 event: CRLF lines, UTC times, escaped text, folded long lines', () => {
    const attachment = calendarEvent({
      uid: 'booking-42@app.test',
      summary: 'Consultation, room 2; bring\\notes',
      description: `Line one\nLine two — ${'ä'.repeat(60)}`,
      start: new Date('2026-12-24T17:00:00Z'),
      end: new Date('2026-12-24T18:30:00Z'),
      stamp: new Date('2026-10-03T08:00:00Z'),
      url: 'https://app.test/bookings/42',
      organizer: { address: 'team@app.test', name: 'The "Team"' },
      method: 'REQUEST',
    });

    expect(attachment.filename).toBe('event.ics');
    expect(attachment.contentType).toBe('text/calendar; charset=utf-8; method=REQUEST');
    const content = attachment.content as string;

    expect(content.endsWith('END:VCALENDAR\r\n')).toBe(true);
    expect(content).toContain('\r\nDTSTART:20261224T170000Z\r\nDTEND:20261224T183000Z\r\n');
    expect(content).toContain('DTSTAMP:20261003T080000Z');
    expect(content).toContain('SUMMARY:Consultation\\, room 2\\; bring\\\\notes');
    expect(content).toContain('ORGANIZER;CN="The Team":mailto:team@app.test');
    for (const line of content.split('\r\n')) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75);
    // Unfolded, the description is whole again — and its line break is the escaped \n, not a new property.
    const unfolded = content.replace(/\r\n /g, '');

    expect(unfolded).toContain(`DESCRIPTION:Line one\\nLine two — ${'ä'.repeat(60)}\r\n`);
  });

  it('all-day events use dates; a line break where one line belongs is refused — no property smuggled in', () => {
    const content = calendarEvent({
      uid: 'day@app.test',
      summary: 'Holiday',
      start: new Date('2026-12-25T00:00:00Z'),
      allDay: true,
      stamp: new Date(0),
    }).content as string;

    expect(content).toContain('DTSTART;VALUE=DATE:20261225\r\nDTEND;VALUE=DATE:20261226\r\n');
    const unfolded = calendarEvent({
      uid: 'x@app.test',
      summary: 'Evil\r\nATTENDEE:mailto:victim@example.com',
      start: new Date(0),
      end: new Date(1000),
    }).content as string;

    expect(unfolded).not.toMatch(/\r\nATTENDEE/);
    expect(() =>
      calendarEvent({ uid: 'x\r\nATTENDEE:mailto:v@example.com', summary: 's', start: new Date(0), end: new Date(1000) }),
    ).toThrow(MailError);
    expect(() => calendarEvent({ uid: 'x', summary: 's', start: new Date(0), end: new Date(1000), url: '/relative' })).toThrow(
      'absolute http(s) link',
    );
    expect(() => calendarEvent({ uid: 'x', summary: 's', start: new Date(1000), end: new Date(0) })).toThrow(
      'ends after it starts',
    );
    expect(() => calendarEvent({ uid: 'x', summary: 's', start: new Date(0), end: new Date(1000), method: 'REQUEST' })).toThrow(
      'needs an organizer',
    );
  });
});

describe('mail previews', () => {
  const root = join(import.meta.dirname, '__fixtures__', 'preview-app');
  const previewApp = (environment = 'development', override: (c: import('@marmeon/core').Container) => void = () => {}) =>
    createApplication(
      { root, discover: false, providers: [MailServiceProvider] },
      { env: environment ? { NODE_ENV: environment } : {}, override: (c) => (c.instance(Router, new Router()), override(c)) },
    );

  it('lists the mails with static preview() and shows one — header, the HTML in a sandboxed frame, ?text, ?raw, ?locale', async () => {
    const application = await previewApp();
    const previews = application.container.make(MailPreviews);

    expect([...(await previews.all()).keys()]).toEqual(['shop/OrderShippedMail']);
    expect(await (await previews.index()).text()).toContain(
      '<a href="/_marmeon/mail/shop/OrderShippedMail">shop/OrderShippedMail</a>',
    );

    const page = await previews.show(
      'shop/OrderShippedMail',
      new URL('http://localhost/_marmeon/mail/shop/OrderShippedMail?locale=de'),
    );

    expect(page.headers.get('cache-control')).toBe('no-store');
    // Its own policy: no script at all — an app's contentSecurityPolicy() leaves it alone; the srcdoc frame inherits it.
    expect(page.headers.get('content-security-policy')).toMatch(
      /^default-src 'none'; style-src 'unsafe-inline'; .*frame-ancestors 'self'$/,
    );
    expect(page.headers.get('content-security-policy')).not.toContain('script-src');
    // The template's markup sits in `srcdoc`, escaped; none of it is markup of the page.
    expect(await page.text()).toBe(
      [
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>shop/OrderShippedMail — mail preview</title>',
        '<style>:root{color-scheme:light}body{font:14px/1.5 system-ui,sans-serif;margin:0 auto;max-width:960px;padding:16px;background:#fff;color:#111}a{color:#1d4ed8}th{text-align:left;padding-right:12px;color:#555}iframe{width:100%;height:75vh;border:1px solid #ccc;border-radius:6px;margin-top:12px;background:#fff}</style>',
        '</head><body><p><a href="/_marmeon/mail">All previews</a> · <a href="?text&locale=de">Text</a> · <a href="?raw&locale=de">HTML only</a></p><h1>shop/OrderShippedMail</h1><table><tr><th>Subject</th><td>Deine Bestellung ist unterwegs</td></tr><tr><th>From</th><td>hello@example.com</td></tr><tr><th>To</th><td>Ada &lt;ada@example.com&gt;</td></tr></table><iframe sandbox title="Deine Bestellung ist unterwegs" srcdoc="&lt;p&gt;Hello Ada &amp;lt;script&amp;gt;&lt;/p&gt;&lt;p&gt;&lt;a href=&quot;https://shop.test/orders/1&quot;&gt;Track it&lt;/a&gt;&lt;/p&gt;&lt;script&gt;alert(1)&lt;/script&gt;"></iframe></body></html>',
      ].join('\n'),
    );
    expect(await (await previews.show('shop/OrderShippedMail', new URL('http://localhost/x?text'))).text()).toContain(
      'Hello Ada <script>',
    );
    const raw = await previews.show('shop/OrderShippedMail', new URL('http://localhost/x?raw'));

    expect(raw.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(raw.headers.get('content-security-policy')).toBe('sandbox'); // opened alone: still no script of the template
    expect((await previews.show('../../package.json', new URL('http://localhost/x'))).status).toBe(404);
    expect((await previews.show('shop/InternalMail', new URL('http://localhost/x'))).status).toBe(404);

    const paths = application.container.make(Router).routes.map((route) => route.path);

    expect(paths).toEqual(expect.arrayContaining(['/_marmeon/mail', '/_marmeon/mail/:module/:mail']));
  });

  // Development only — not "anything but production" (a test, production or a server without NODE_ENV).
  it.each([['production'], ['test'], ['']])('is not registered with NODE_ENV=%j (empty: unset)', async (environment) => {
    const application = await previewApp(environment);

    expect(application.container.make(Router).routes.map((route) => route.path)).not.toContain('/_marmeon/mail');
    expect(application.container.has(MailPreviews)).toBe(false);
  });
});

describe('a provider that lists SendQueuedMail in static [providerJobs]', () => {
  it('stops the start: names under marmeon. belong to the framework, whoever lists the class', async () => {
    class Thief {
      static [providerJobs] = [SendQueuedMail];
      register(): void {}
    }
    await expect(
      createApplication(
        {
          root: import.meta.dirname,
          discover: false,
          providers: [EncryptionServiceProvider, QueueServiceProvider, MailServiceProvider, Thief as never],
        },
        { env: { LOG_LEVEL: 'silent', APP_KEY: KEY, NODE_ENV: 'test', QUEUE_DRIVER: 'sync', QUEUE_FAILED_DRIVER: 'null' } },
      ),
    ).rejects.toThrow(
      /SendQueuedMail \(provider Thief\) is named "marmeon\.mail" — names under "marmeon\." belong to the framework/,
    );
  });
});

describe('the payload of marmeon.mail as the queue keeps it', () => {
  it('reads every fixture of the format', async () => {
    const directory = new URL('./__fixtures__/formats/queued-mail/', import.meta.url);
    const names = readdirSync(directory);

    expect(names).toContain('v1.json');
    for (const name of names) {
      const result = await SendQueuedMail.schema['~standard'].validate(
        JSON.parse(readFileSync(new URL(name, directory), 'utf8')),
      );

      expect(result.issues, name).toBeUndefined();
    }
  });
});

// Never called: only the types matter.
export function queuedTypes(payload: QueuedMailPayload): void {
  void payload.message.attachments[0]?.encoding;
}

describe('SendQueuedMail delivery errors', () => {
  const payload = async (): Promise<QueuedMailPayload> => {
    const { toQueued } = await import('./queued.ts');
    const { compose } = await import('./mailer.ts');

    return { mailable: 'ResetMail', message: toQueued(await compose(new ResetMail('https://app.test/reset'), 'hello@app.test')) };
  };

  function context(id = 'job-7') {
    const calls = { released: [] as unknown[], failed: [] as unknown[] };
    const controller = new AbortController();
    const job: JobContext = {
      id,
      name: 'marmeon.mail',
      attempt: 1,
      tries: 5,
      queue: 'default',
      connection: 'sync',
      signal: controller.signal,
      batch: undefined,
      children: async () => [],
      childResults: async () => [],
      discard: () => undefined,
      release: (delay) => void calls.released.push(delay),
      fail: (reason) => void calls.failed.push(reason),
      once: async () => true,
    };

    return { job, calls };
  }

  /** Throws what it is told to and counts the calls. */
  function failing(error: Error) {
    const seen: (MailSendOptions | undefined)[] = [];
    const transport: MailTransport = {
      async send(_message, options) {
        seen.push(options);
        throw error;
      },
    };

    return { transport, seen };
  }

  it('hands the transport the job signal and a key that stays the same over the attempts of one job', async () => {
    const seen: (MailSendOptions | undefined)[] = [];
    const transport: MailTransport = {
      async send(_message, options) {
        seen.push(options);

        return { messageId: undefined };
      },
    };
    const first = context('job-7');
    const second = context('job-7');
    const other = context('job-8');
    const job = new SendQueuedMail(transport);

    await job.handle(await payload(), first.job);
    await job.handle(await payload(), second.job);
    await job.handle(await payload(), other.job);
    expect(seen[0]?.signal).toBe(first.job.signal);
    expect(seen.map((options) => options?.idempotencyKey)).toEqual([
      'marmeon-mail-job-7',
      'marmeon-mail-job-7',
      'marmeon-mail-job-8',
    ]);
  });

  it.each<MailDeliveryReason>(['rejected', 'unauthorized', 'refused'])(
    'fails the job at once after one transport call for %s',
    async (reason) => {
      const error = new MailDeliveryError(reason, 'no');
      const { transport, seen } = failing(error);
      const { job: ctx, calls } = context();

      await new SendQueuedMail(transport).handle(await payload(), ctx);
      expect(seen).toHaveLength(1);
      expect(calls).toEqual({ released: [], failed: [error] });
    },
  );

  it.each<MailDeliveryReason>(['throttled', 'unavailable'])(
    'releases the job for the seconds the provider named when it is %s and longer than the backoff',
    async (reason) => {
      const { transport } = failing(new MailDeliveryError(reason, 'later', { retryAfterSeconds: 90 }));
      const { job: ctx, calls } = context();

      await new SendQueuedMail(transport).handle(await payload(), ctx);
      expect(calls).toEqual({ released: [90], failed: [] });
    },
  );

  it.each([
    [1, 1, 10],
    [2, 1, 60],
    [3, 5, 300],
    [4, 1, 300],
  ])('on attempt %s a wait of %s s is raised to the backoff of %s s', async (attempt, seconds, expected) => {
    const { transport } = failing(new MailDeliveryError('throttled', 'later', { retryAfterSeconds: seconds }));
    const { job, calls } = context();

    await new SendQueuedMail(transport).handle(await payload(), { ...job, attempt });
    expect(calls).toEqual({ released: [expected], failed: [] });
  });

  it("rethrows unavailable without seconds, for the job's own retries", async () => {
    const error = new MailDeliveryError('unavailable', 'down');
    const { transport } = failing(error);
    const { job: ctx, calls } = context();

    await expect(new SendQueuedMail(transport).handle(await payload(), ctx)).rejects.toBe(error);
    expect(calls).toEqual({ released: [], failed: [] });
  });

  it('rethrows any other error unchanged', async () => {
    const error = new Error('connect ECONNREFUSED 127.0.0.1:587');
    const { transport } = failing(error);
    const { job: ctx, calls } = context();

    await expect(new SendQueuedMail(transport).handle(await payload(), ctx)).rejects.toBe(error);
    expect(calls).toEqual({ released: [], failed: [] });
  });
});

describe('a queued mail whose transport throws a MailDeliveryError, through the worker', () => {
  /** Throws what `error()` returns for the call, counting calls and keeping the options. */
  function counting(error: () => Error) {
    const keys: (string | undefined)[] = [];
    const transport: MailTransport = {
      async send(_message, options) {
        keys.push(options?.idempotencyKey);
        throw error();
      },
    };

    return { transport, keys };
  }

  async function queued(error: () => Error) {
    const { transport, keys } = counting(error);
    const application = await app({}, transport);

    await application.container.make(Mailer).queue(new ResetMail('https://app.test/reset'));
    const queue = application.container.make(Queue) as QueueFake;
    const clock = application.container.make(Clock) as TestClock;

    clock.freeze();

    return { queue, clock, keys };
  }

  const delivery = (reason: MailDeliveryReason, retryAfterSeconds?: number) => () =>
    new MailDeliveryError(
      reason,
      `Provider said ${reason}.`,
      retryAfterSeconds === undefined ? undefined : { retryAfterSeconds },
    );

  it.each<MailDeliveryReason>(['rejected', 'unauthorized', 'refused'])(
    'fails the job after one transport call for %s, its payload still encrypted',
    async (reason) => {
      const { queue, keys } = await queued(delivery(reason));

      expect(await queue.work()).toMatchObject({ released: 0, failed: 1 });
      expect(keys).toHaveLength(1);
      expect(queue.pending()).toEqual([]);
      const [failed] = await queue.failed();

      expect(failed!.exception).toContain(`Provider said ${reason}.`);
      expect(failed!.payload).not.toContain('ada@example.com');
    },
  );

  it("holds a throttled mail back for the job's 10 s backoff when the provider names 1 s", async () => {
    const { queue, clock } = await queued(delivery('throttled', 1));

    expect(await queue.work()).toMatchObject({ released: 1 });
    clock.travel({ seconds: 9 });
    expect(await queue.work()).toMatchObject({ processed: 0 });
    clock.travel({ seconds: 1 });
    expect(await queue.work()).toMatchObject({ processed: 1 });
  });

  it('releases a throttled mail for the seconds the provider named, not 10', async () => {
    const { queue, clock } = await queued(delivery('throttled', 90));

    expect(await queue.work()).toMatchObject({ released: 1 });
    clock.travel({ seconds: 89 });
    expect(await queue.work()).toMatchObject({ processed: 0 });
    clock.travel({ seconds: 1 });
    expect(await queue.work()).toMatchObject({ processed: 1 });
  });

  it('retries throttled without seconds after the ordinary 10 s backoff', async () => {
    const { queue, clock } = await queued(delivery('throttled'));

    expect(await queue.work()).toMatchObject({ released: 1 });
    clock.travel({ seconds: 9 });
    expect(await queue.work()).toMatchObject({ processed: 0 });
    clock.travel({ seconds: 1 });
    expect(await queue.work()).toMatchObject({ processed: 1 });
  });

  it.each([
    [0, 10],
    [1.5, 10],
    [11.5, 12],
    [86_400, 3600],
  ])('holds a wait of %s s back for %s s (rounded up, at least the 10 s backoff, at most an hour)', async (seconds, expected) => {
    const { queue, clock } = await queued(delivery('unavailable', seconds));

    expect(await queue.work()).toMatchObject({ released: 1 });
    clock.travel({ milliseconds: (expected - 0.25) * 1000 });
    expect(await queue.work()).toMatchObject({ processed: 0 });
    clock.travel({ milliseconds: 250 });
    expect(await queue.work()).toMatchObject({ processed: 1 });
  });

  it.each([Number.NaN, -1, Number.POSITIVE_INFINITY])(
    'keeps the delivery error and the 10 s backoff for a wait of %s',
    async (seconds) => {
      const { queue, clock } = await queued(delivery('throttled', seconds));

      expect(await queue.work()).toMatchObject({ released: 1 });
      clock.travel({ seconds: 9 });
      expect(await queue.work()).toMatchObject({ processed: 0 });
      clock.travel({ seconds: 1 });
      expect(await queue.work()).toMatchObject({ processed: 1 });
      // not a QueueError for a release the job never made: the failure of the last try names the delivery
      for (const wait of [60, 300, 300]) {
        clock.travel({ seconds: wait });
        await queue.work();
      }

      const [failed] = await queue.failed();

      expect(failed!.exception).toContain('Provider said throttled.');
    },
  );

  it.each<MailDeliveryReason>(['throttled', 'unavailable'])(
    'fails the last attempt of a %s mail with the delivery error, after four waits and one key',
    async (reason) => {
      const { queue, clock, keys } = await queued(delivery(reason, 7));

      for (const wait of [10, 60, 300, 300]) {
        expect(await queue.work()).toMatchObject({ released: 1, failed: 0 });
        clock.travel({ seconds: wait });
      }

      expect(await queue.work()).toMatchObject({ released: 0, failed: 1 });
      expect(keys).toHaveLength(5);
      expect(new Set(keys).size).toBe(1);
      expect(keys[0]).toMatch(/^marmeon-mail-./);
      const [failed] = await queue.failed();

      expect(failed!.exception).toContain(`Provider said ${reason}.`);
      expect(failed!.exception).not.toContain('released on its last attempt');
    },
  );

  it('reaches the caller of mailer.queue() as a QueueError on the sync connection, which runs a job once', async () => {
    const { transport } = counting(delivery('throttled', 30));
    const application = await createApplication(
      {
        root: import.meta.dirname,
        discover: false,
        providers: [EncryptionServiceProvider, QueueServiceProvider, MailServiceProvider],
      },
      {
        env: { LOG_LEVEL: 'silent', APP_KEY: KEY, NODE_ENV: 'test', QUEUE_DRIVER: 'sync', QUEUE_FAILED_DRIVER: 'null' },
        override: (c) => {
          c.instance(Clock, new TestClock());
          c.instance(MailTransport, transport);
        },
      },
    );

    try {
      const error = await application.container
        .make(Mailer)
        .queue(new ResetMail('https://app.test/reset'))
        .then(
          () => undefined,
          (caught: unknown) => caught,
        );

      expect(error).toBeInstanceOf(QueueError);
      expect(error).not.toBeInstanceOf(MailDeliveryError);
    } finally {
      await application.shutdown();
    }
  });
});
