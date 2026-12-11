import { createApplication, Logger, type LogContext, type ServiceProviderClass } from '@marmeon/core';
import { FetchServiceProvider, HttpClient } from '@marmeon/fetch';
import { HttpClientFake } from '@marmeon/fetch/testing';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { Mailer, MailServiceProvider, MailTransport, type Mailable, type MailDriverFactory } from '../index.ts';
import { fromDefaultWarning, LOG_MAILER_WARNING, POSTMARK_TEST_TOKEN_WARNING } from '../config.ts';
import { PostmarkTransport } from './postmark.ts';
import { ResendTransport } from './resend.ts';

const TOKEN = ['pm', 'server', 'token', '0123456789'].join('-');
const ENDPOINT = 'https://api.postmarkapp.com/email';
const KEY = ['re', 'test', 'key', '0123456789'].join('_');
const RESEND_ENDPOINT = 'https://api.resend.com/emails';

/**
 * A log method that fails the way a bad sink does: it throws, or returns a promise that rejects. A plain function, not a `vi.fn`:
 * a spy attaches a handler to the promise it returns, which would hide the unhandled rejection.
 */
function brokenSink(mode: 'throws' | 'rejects') {
  const sink = Object.assign(
    () => {
      sink.calls++;
      if (mode === 'throws') throw new Error('logger down');

      return Promise.reject(new Error('logger down'));
    },
    { calls: 0 },
  );

  return sink;
}

/** The rejections nobody handled until the test ends; read it after `settle()`. */
function collectUnhandledRejections(): unknown[] {
  const seen: unknown[] = [];
  const collect = (reason: unknown) => void seen.push(reason);

  process.on('unhandledRejection', collect);
  onTestFinished(() => void process.off('unhandledRejection', collect));

  return seen;
}

/** Lets a rejection that nobody handled surface (Node reports it after the microtasks of the turn). */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

class Welcome implements Mailable {
  envelope() {
    return { to: 'ada@example.com', subject: 'Welcome' };
  }

  content() {
    return { html: '<p>Hello</p>', text: 'Hello' };
  }
}

const plugin = (name: string, mailDrivers: Record<string, MailDriverFactory>): ServiceProviderClass =>
  ({
    [name]: class {
      static mailDrivers = mailDrivers;
    },
  })[name]!;
const boot = (
  env: Record<string, string>,
  providers: ServiceProviderClass[] = [FetchServiceProvider],
  http = new HttpClientFake(),
) =>
  createApplication(
    { root: import.meta.dirname, discover: false, providers: [MailServiceProvider, ...providers] },
    {
      env: { LOG_LEVEL: 'silent', MAIL_FROM_ADDRESS: 'team@app.test', ...env },
      override: (container) => container.instance(HttpClient, http),
    },
  );

describe('MAIL_DRIVER=postmark', () => {
  it("builds the Postmark transport and sends through the app's HttpClient, with the message id of the answer", async () => {
    const http = new HttpClientFake().respond(ENDPOINT, Response.json({ MessageID: 'id-42', ErrorCode: 0 }));
    const app = await boot({ MAIL_DRIVER: 'postmark', MAIL_POSTMARK_TOKEN: TOKEN }, [FetchServiceProvider], http);

    expect(app.container.make(MailTransport)).toBeInstanceOf(PostmarkTransport);
    const sent = await app.container.make(Mailer).send(new Welcome());

    expect(sent.messageId).toBe('id-42');
    http.assertSentCount(1);
    expect(http.requests[0]!.headers.get('x-postmark-server-token')).toBe(TOKEN);
  });

  it('stops the start without a token, and the message names the variable, not a value', async () => {
    const error = await boot({ MAIL_DRIVER: 'postmark' }).catch((caught: unknown) => caught);

    expect(String(error)).toContain('[marmeon:Q8] MAIL_DRIVER=postmark needs MAIL_POSTMARK_TOKEN');
    const filled = await boot({ MAIL_DRIVER: 'postmark', MAIL_POSTMARK_TOKEN: '' }).catch((caught: unknown) => caught);

    expect(String(filled)).toContain('needs MAIL_POSTMARK_TOKEN');
    // the request header is trimmed, so a token of whitespace is no token
    const blank = await boot({ MAIL_DRIVER: 'postmark', MAIL_POSTMARK_TOKEN: ' \n' }).catch((caught: unknown) => caught);

    expect(String(blank)).toContain('[marmeon:Q8] MAIL_DRIVER=postmark needs MAIL_POSTMARK_TOKEN');
  });

  it('stops the start when the app has no HttpClient, and says marmeon discover', async () => {
    const app = await createApplication(
      { root: import.meta.dirname, discover: false, providers: [MailServiceProvider] },
      { env: { LOG_LEVEL: 'silent', MAIL_DRIVER: 'postmark', MAIL_POSTMARK_TOKEN: TOKEN } },
    ).catch((caught: unknown) => caught);

    expect(String(app)).toContain(
      '[marmeon:Q8] MAIL_DRIVER=postmark sends through the HttpClient of @marmeon/fetch, which this app does not register. Add @marmeon/fetch to the app: marmeon add fetch',
    );
    expect(String(app)).not.toContain(TOKEN);
  });

  it("refuses an app's own driver named postmark: the name is built in", async () => {
    const mine: MailDriverFactory = () => ({ send: async () => ({ messageId: undefined }) });
    const error = await boot({ MAIL_DRIVER: 'postmark', MAIL_POSTMARK_TOKEN: TOKEN }, [
      FetchServiceProvider,
      plugin('MyProvider', { postmark: mine }),
    ]).catch((caught: unknown) => caught);

    expect(String(error)).toContain(
      'MyProvider brings a mail driver named "postmark", but that name belongs to the built-in one',
    );
    expect(String(error)).not.toContain(TOKEN);
  });

  it('a name that is an Object.prototype member is no driver: the exact Known list', async () => {
    const error = await boot({ MAIL_DRIVER: 'constructor' }).catch((caught: unknown) => caught);

    expect(String(error)).toContain(
      '[marmeon:Q8] MAIL_DRIVER=constructor is not a mail driver. Known: log, array, smtp, postmark, resend.',
    );
  });

  it('lists postmark among the known drivers', async () => {
    const error = await boot({ MAIL_DRIVER: 'nope' }).catch((caught: unknown) => caught);

    expect(String(error)).toContain('Known: log, array, smtp, postmark, resend.');
  });

  it('says so when the transport is resolved before the mail provider booted, and does not send anyone to install a package', async () => {
    class Early {
      boot(app: { container: { make(token: typeof MailTransport): unknown } }) {
        app.container.make(MailTransport);
      }
    }
    const first = await createApplication(
      {
        root: import.meta.dirname,
        discover: false,
        providers: [Early as unknown as ServiceProviderClass, MailServiceProvider, FetchServiceProvider],
      },
      {
        env: { LOG_LEVEL: 'silent', MAIL_DRIVER: 'postmark', MAIL_POSTMARK_TOKEN: TOKEN },
        override: (container) => container.instance(HttpClient, new HttpClientFake()),
      },
    ).catch((caught: unknown) => caught);

    expect(String(first)).toContain('[marmeon:Q8] The mail transport was resolved before MailServiceProvider booted');
    expect(String(first)).not.toContain('marmeon add fetch');
    expect(String(first)).not.toContain(TOKEN);
  });
});

describe('a credential that is no header value stops the start', () => {
  it('refuses a zero-width space, a NUL or an inner space in either credential, naming the setting and not the value', async () => {
    for (const [MAIL_DRIVER, setting] of [
      ['postmark', 'MAIL_POSTMARK_TOKEN'],
      ['resend', 'MAIL_RESEND_API_KEY'],
    ] as const) {
      for (const bad of ['abc\u200bdef', 'abc\u0000def', 'abc def', 'schlüssel']) {
        const error = await boot({ MAIL_DRIVER, [setting]: bad }).catch((caught: unknown) => caught);

        expect(String(error), `${MAIL_DRIVER} ${JSON.stringify(bad)}`).toContain(
          `[marmeon:Q8] ${setting} must be printable ASCII without spaces`,
        );
        expect(String(error)).not.toContain('abc');
      }
    }
  });

  it('accepts a credential with a trailing newline (a mounted secret)', async () => {
    const http = new HttpClientFake().respond(RESEND_ENDPOINT, Response.json({ id: 'id-1' }));
    const app = await boot({ MAIL_DRIVER: 'resend', MAIL_RESEND_API_KEY: `${KEY}\n` }, [FetchServiceProvider], http);

    await app.container.make(Mailer).send(new Welcome());
    expect(http.requests[0]!.headers.get('authorization')).toBe(`Bearer ${KEY}`);
  });

  it('accepts a credential of the edge characters ! and ~', async () => {
    const http = new HttpClientFake().respond(RESEND_ENDPOINT, Response.json({ id: 'id-1' }));
    const app = await boot({ MAIL_DRIVER: 'resend', MAIL_RESEND_API_KEY: '!~' }, [FetchServiceProvider], http);

    await app.container.make(Mailer).send(new Welcome());
    expect(http.requests[0]!.headers.get('authorization')).toBe('Bearer !~');
  });
});

describe('MAIL_DRIVER=resend', () => {
  it("builds the Resend transport and sends through the app's HttpClient, with the id of the answer", async () => {
    const http = new HttpClientFake().respond(RESEND_ENDPOINT, Response.json({ id: 'id-42' }));
    const app = await boot({ MAIL_DRIVER: 'resend', MAIL_RESEND_API_KEY: KEY }, [FetchServiceProvider], http);

    expect(app.container.make(MailTransport)).toBeInstanceOf(ResendTransport);
    const sent = await app.container.make(Mailer).send(new Welcome());

    expect(sent.messageId).toBe('id-42');
    http.assertSentCount(1);
    expect(http.requests[0]!.headers.get('authorization')).toBe(`Bearer ${KEY}`);
  });

  it('stops the start without a key, and the message names the variable, not a value', async () => {
    const error = await boot({ MAIL_DRIVER: 'resend' }).catch((caught: unknown) => caught);

    expect(String(error)).toContain('[marmeon:Q8] MAIL_DRIVER=resend needs MAIL_RESEND_API_KEY');
    // the postmark token is no key for resend
    const other = await boot({ MAIL_DRIVER: 'resend', MAIL_POSTMARK_TOKEN: KEY }).catch((caught: unknown) => caught);

    expect(String(other)).toContain('needs MAIL_RESEND_API_KEY');
    expect(String(other)).not.toContain(KEY);
    const blank = await boot({ MAIL_DRIVER: 'resend', MAIL_RESEND_API_KEY: ' \n' }).catch((caught: unknown) => caught);

    expect(String(blank)).toContain('[marmeon:Q8] MAIL_DRIVER=resend needs MAIL_RESEND_API_KEY');
  });

  it('stops the start when the app has no HttpClient, and says marmeon discover', async () => {
    const app = await createApplication(
      { root: import.meta.dirname, discover: false, providers: [MailServiceProvider] },
      { env: { LOG_LEVEL: 'silent', MAIL_DRIVER: 'resend', MAIL_RESEND_API_KEY: KEY } },
    ).catch((caught: unknown) => caught);

    expect(String(app)).toContain(
      '[marmeon:Q8] MAIL_DRIVER=resend sends through the HttpClient of @marmeon/fetch, which this app does not register. Add @marmeon/fetch to the app: marmeon add fetch',
    );
    expect(String(app)).not.toContain(KEY);
  });

  it("refuses an app's own driver named resend: the name is built in", async () => {
    const mine: MailDriverFactory = () => ({ send: async () => ({ messageId: undefined }) });
    const error = await boot({ MAIL_DRIVER: 'resend', MAIL_RESEND_API_KEY: KEY }, [
      FetchServiceProvider,
      plugin('MyProvider', { resend: mine }),
    ]).catch((caught: unknown) => caught);

    expect(String(error)).toContain('MyProvider brings a mail driver named "resend", but that name belongs to the built-in one');
    expect(String(error)).not.toContain(KEY);
  });

  it('says so when the transport is resolved before the mail provider booted, and does not send anyone to install a package', async () => {
    class Early {
      boot(app: { container: { make(token: typeof MailTransport): unknown } }) {
        app.container.make(MailTransport);
      }
    }
    const first = await createApplication(
      {
        root: import.meta.dirname,
        discover: false,
        providers: [Early as unknown as ServiceProviderClass, MailServiceProvider, FetchServiceProvider],
      },
      {
        env: { LOG_LEVEL: 'silent', MAIL_DRIVER: 'resend', MAIL_RESEND_API_KEY: KEY },
        override: (container) => container.instance(HttpClient, new HttpClientFake()),
      },
    ).catch((caught: unknown) => caught);

    expect(String(first)).toContain('[marmeon:Q8] The mail transport was resolved before MailServiceProvider booted');
    expect(String(first)).not.toContain('marmeon add fetch');
    expect(String(first)).not.toContain(KEY);
  });

  it('puts the key into no log line at boot', async () => {
    const lines: string[] = [];
    const record = (message: string, context?: LogContext) => void lines.push(JSON.stringify([message, context]));
    const logger: Logger = { debug: record, info: record, warn: record, error: record, child: () => logger };

    await createApplication(
      { root: import.meta.dirname, discover: false, providers: [MailServiceProvider, FetchServiceProvider] },
      {
        env: { LOG_LEVEL: 'silent', MAIL_DRIVER: 'resend', MAIL_RESEND_API_KEY: KEY, NODE_ENV: 'production' },
        override: (container) => {
          container.instance(HttpClient, new HttpClientFake());
          container.instance(Logger, logger);
        },
      },
    );
    expect(lines.join('\n')).not.toContain(KEY);
  });
});

describe("Postmark's test token in a protected app", () => {
  const warningsWith = async (env: Record<string, string>) => {
    const warnings: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn: (message: string, _context?: LogContext) => void warnings.push(message),
      error() {},
      child: () => logger,
    };

    await createApplication(
      { root: import.meta.dirname, discover: false, providers: [MailServiceProvider, FetchServiceProvider] },
      {
        env: { LOG_LEVEL: 'silent', MAIL_FROM_ADDRESS: 'team@app.test', MAIL_DRIVER: 'postmark', ...env },
        override: (container) => {
          container.instance(HttpClient, new HttpClientFake());
          container.instance(Logger, logger);
        },
      },
    );

    return warnings;
  };

  it('warns once at boot in production and with no NODE_ENV, and says that no mail is delivered', async () => {
    expect(await warningsWith({ NODE_ENV: 'production', MAIL_POSTMARK_TOKEN: 'POSTMARK_API_TEST' })).toEqual([
      POSTMARK_TEST_TOKEN_WARNING,
    ]);
    expect(await warningsWith({ NODE_ENV: '', MAIL_POSTMARK_TOKEN: 'POSTMARK_API_TEST' })).toEqual([POSTMARK_TEST_TOKEN_WARNING]);
    // what is sent is the trimmed value (a file-mounted secret ends in a newline)
    expect(await warningsWith({ NODE_ENV: 'production', MAIL_POSTMARK_TOKEN: 'POSTMARK_API_TEST ' })).toEqual([
      POSTMARK_TEST_TOKEN_WARNING,
    ]);
    expect(await warningsWith({ NODE_ENV: 'production', MAIL_POSTMARK_TOKEN: 'POSTMARK_API_TEST\n' })).toEqual([
      POSTMARK_TEST_TOKEN_WARNING,
    ]);
    expect(POSTMARK_TEST_TOKEN_WARNING).toContain('delivers none');
  });

  it('is quiet in development and tests, and for any other token', async () => {
    expect(await warningsWith({ NODE_ENV: 'test', MAIL_POSTMARK_TOKEN: 'POSTMARK_API_TEST' })).toEqual([]);
    expect(await warningsWith({ NODE_ENV: 'development', MAIL_POSTMARK_TOKEN: 'POSTMARK_API_TEST' })).toEqual([]);
    expect(await warningsWith({ NODE_ENV: 'production', MAIL_POSTMARK_TOKEN: TOKEN })).toEqual([]);
  });
});

describe('a log sink that fails at boot', () => {
  // Each protected boot warning on its own: the sender is set except where its default is the warning.
  const cases: [string, Record<string, string>][] = [
    ['the log mailer', { MAIL_DRIVER: 'log', MAIL_FROM_ADDRESS: 'team@app.test' }],
    [
      'the Postmark test token',
      { MAIL_DRIVER: 'postmark', MAIL_POSTMARK_TOKEN: 'POSTMARK_API_TEST', MAIL_FROM_ADDRESS: 'team@app.test' },
    ],
    ['the default sender', { MAIL_DRIVER: 'array' }],
  ];

  it.each(cases.flatMap(([name, env]) => (['throws', 'rejects'] as const).map((mode) => [mode, name, env] as const)))(
    'does not stop the start or leave a rejection behind when it %s on the warning about %s',
    async (mode, name, env) => {
      const sink = brokenSink(mode);
      const rejections = collectUnhandledRejections();
      const logger: Logger = { debug() {}, info() {}, warn: sink, error() {}, child: () => logger };
      const app = await createApplication(
        { root: import.meta.dirname, discover: false, providers: [MailServiceProvider, FetchServiceProvider] },
        {
          env: { LOG_LEVEL: 'silent', NODE_ENV: 'production', ...env },
          override: (container) => {
            container.instance(HttpClient, new HttpClientFake());
            container.instance(Logger, logger);
          },
        },
      );

      onTestFinished(() => app.shutdown());
      await settle();

      expect(sink.calls, name).toBe(1);
      expect(rejections).toEqual([]);
    },
  );
});

describe('the boot warnings when the log sink fails', () => {
  // The fallback is for the two security warnings only; the default sender has none.
  const cases = [
    ['the log mailer', { MAIL_DRIVER: 'log', MAIL_FROM_ADDRESS: 'team@app.test' }, LOG_MAILER_WARNING, 1],
    [
      'the Postmark test token',
      { MAIL_DRIVER: 'postmark', MAIL_POSTMARK_TOKEN: 'POSTMARK_API_TEST', MAIL_FROM_ADDRESS: 'team@app.test' },
      POSTMARK_TEST_TOKEN_WARNING,
      1,
    ],
    ['the default sender', { MAIL_DRIVER: 'array' }, fromDefaultWarning('array'), 0],
  ] as const;

  /** Boots in production with a failing sink and returns the lines on `console.error` that carry `text`, and the sink. */
  async function bootWritingToConsole(mode: 'throws' | 'rejects', env: Record<string, string>, text: string) {
    const lines: string[] = [];
    const sink = brokenSink(mode);
    const logger: Logger = { debug() {}, info() {}, warn: sink, error() {}, child: () => logger };
    const spy = vi
      .spyOn(console, 'error')
      .mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(' ')));

    try {
      const app = await createApplication(
        { root: import.meta.dirname, discover: false, providers: [MailServiceProvider, FetchServiceProvider] },
        {
          env: { LOG_LEVEL: 'silent', NODE_ENV: 'production', ...env },
          override: (container) => {
            container.instance(HttpClient, new HttpClientFake());
            container.instance(Logger, logger);
          },
        },
      );

      onTestFinished(() => app.shutdown());
      await settle();
    } finally {
      spy.mockRestore();
    }

    return { sink, lines: lines.filter((line) => line.includes(text)) };
  }

  it.each(cases)(
    'writes the warning about %s to stderr once when the sink throws (the default sender: never)',
    async (name, env, text, expected) => {
      const { sink, lines } = await bootWritingToConsole('throws', env, text);

      expect(lines, name).toHaveLength(expected);
      expect(sink.calls, name).toBe(1);
    },
  );

  it.each(cases)(
    'writes the warning about %s to stderr once when the sink rejects (the default sender: never)',
    async (name, env, text, expected) => {
      const { sink, lines } = await bootWritingToConsole('rejects', env, text);

      expect(lines, name).toHaveLength(expected);
      expect(sink.calls, name).toBe(1);
    },
  );
});

describe('the logger at boot', () => {
  it('is not resolved when no warning is due, so a logger that cannot be built does not stop the start', async () => {
    let resolutions = 0;
    const app = await createApplication(
      { root: import.meta.dirname, discover: false, providers: [MailServiceProvider] },
      {
        env: { LOG_LEVEL: 'silent', NODE_ENV: 'production', MAIL_DRIVER: 'array', MAIL_FROM_ADDRESS: 'team@app.test' },
        override: (container) => {
          container.singleton(Logger, () => {
            resolutions++;
            throw new Error('logger cannot be built');
          });
        },
      },
    );

    expect(resolutions).toBe(0);

    // The shutdown flushes the error reports, which need a logger: bind one that can be built.
    const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };

    app.container.instance(Logger, quiet);
    await app.shutdown();
  });
});
