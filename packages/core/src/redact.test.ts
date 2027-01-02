import { randomBytes } from 'node:crypto';
import { getHeapStatistics } from 'node:v8';
import { describe, expect, it, vi } from 'vitest';
import { Container } from './container.ts';
import {
  describeError,
  ENCRYPTED,
  maskedFor,
  maskUrlPasswords,
  MAX_ENTRY_BYTES,
  REDACTED,
  Redactor,
  redactText,
} from './redact.ts';
import { usedHeap } from './test-helpers/used-heap.ts';

const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaA';
const SCRYPT = '$scrypt$ln=15,r=8,p=1$c2FsdA$aGFzaA';
const TOKEN = 'marmeon_q8Fz0kZb3T5wYvLp9nR2xCj7mHs4dGa1eKoU6iQt0f3c7a9e';

describe('redactText: the password of a URL', () => {
  it.each([
    ['postgres://app:p@ss@db/app', 'postgres://app:***@db/app'],
    ['postgres://app:p@ss/w0rd@db/app', 'postgres://app:***@db/app'],
    ['postgres://app:pa/ss@db/app', 'postgres://app:***@db/app'],
    ['postgres://app:a@b@c/d@db:5432/app', 'postgres://app:***@db:5432/app'],
    ['postgres://app:p%40ss%2Fw0rd@db/app', 'postgres://app:***@db/app'],
    ['postgres://app:pa:ss:word@db/app', 'postgres://app:***@db/app'],
    ['redis://:p@ss/w0rd@[::1]:6379/0', 'redis://:***@[::1]:6379/0'],
    ['smtp://:p@ss@smtp.example.com:587', 'smtp://:***@smtp.example.com:587'],
    ['postgres://app:p@ss@db/app?password=x9&sslmode=require', 'postgres://app:***@db/app?password=[redacted]&sslmode=require'],
  ])('masks %s whole', (input, expected) => {
    expect(redactText(input)).toBe(expected);
  });

  it.each(['"', '?', '#', "'", '<'])('masks a password with a %s in it, which ends the first form', (char) => {
    expect(redactText(`postgres://app:pa${char}ss@db/app`)).toBe('postgres://app:***@db/app');
  });

  it('keeps a rest of a password that has a raw / and a raw ? in it: the ? ends the URL for any parser', () => {
    expect(redactText('postgres://app:7/K?x@db/app')).toBe('postgres://app:7/K?x@db/app');
  });

  it('masks two URLs in a line, each on its own', () => {
    expect(redactText('db postgres://a:p@ss/w0rd@h1/x and cache redis://:q/r@h2:6379')).toBe(
      'db postgres://a:***@h1/x and cache redis://:***@h2:6379',
    );
  });

  it('stops at the query string: an address behind the host stays', () => {
    expect(redactText('postgres://app:secret@db/app?email=a@b.c')).toBe('postgres://app:***@db/app?email=a@b.c');
    expect(redactText('https://example.com/cb?email=a@b.c')).toBe('https://example.com/cb?email=a@b.c');
  });

  it('leaves a URL without a password as it is', () => {
    for (const text of [
      'postgres://host:5432/db',
      'postgres://user@host/db',
      'postgres://host',
      'mailto:user@host',
      'user@host',
      'ssh://git@example.com/org/repo',
    ]) {
      expect(redactText(text)).toBe(text);
    }
  });

  it('takes a path after host:port with an @ in it for a password: too much is better than a rest of a password', () => {
    expect(redactText('https://example.com:8080/users/@ada')).toBe('https://example.com:***@ada');
  });

  it('ends at quotes and angle brackets', () => {
    expect(redactText('"postgres://a:p@ss/w0rd@h/db" and <redis://:x/y@h>')).toBe('"postgres://a:***@h/db" and <redis://:***@h>');
  });

  it('is applied by Redactor.log under any key and in errors', () => {
    const shown = JSON.stringify(
      new Redactor().log({
        target: 'postgres://app:p@ss/w0rd@db/app',
        error: new Error('connect postgres://app:p@ss/w0rd@db/app failed'),
      }),
    );

    expect(shown).not.toMatch(/p@ss|w0rd/);
    expect(shown).toContain('app:***@db/app');
  });
});

describe('maskUrlPasswords', () => {
  it('masks the password only: a user or host with token or pass in its name keeps its address', () => {
    expect(maskUrlPasswords('postgres://token_svc:pw@db:5432/shop')).toBe('postgres://token_svc:***@db:5432/shop');
    expect(maskUrlPasswords('redis://:p@ss/w0rd@password-cache.internal:6379')).toBe('redis://:***@password-cache.internal:6379');
  });
});

describe('redactText', () => {
  it('masks password hashes and API tokens wherever they appear', () => {
    expect(redactText(`hash ${HASH} and ${SCRYPT}.`)).toBe('hash [redacted] and [redacted].');
    expect(redactText(`Authorization failed for ${TOKEN}`)).toBe('Authorization failed for marmeon_[redacted]');
    // Under another prefix too (AUTH_TOKEN_PREFIX).
    expect(redactText(`my_app_${'a'.repeat(40)}0123abcd.`)).toBe('my_app_[redacted].');
    // Only a token of exactly this shape: a 64-character hex digest keeps its look, and so does a longer word.
    expect(redactText(`digest ${'ab12'.repeat(16)}`)).toBe(`digest ${'ab12'.repeat(16)}`);
    expect(redactText(`marmeon_${'a'.repeat(50)}`)).toBe(`marmeon_${'a'.repeat(50)}`);
    expect(redactText(`password_hash: ${HASH}`)).toBe('password_hash: [redacted]');
  });
});

describe('redactText: tokens without a key in front', () => {
  const jwt =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  // Token-shaped test values are joined at run time, so no literal in the source looks like a real key to a secret scanner.
  const github = ['ghp', 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bD1fH3jL5'].join('_');
  const stripe = ['sk', 'live', '4eC39HqLyjWDarjtT1zdp7dc'].join('_');
  const slack = ['xoxb', '1234567890', 'abcdefghijklmnop'].join('-');
  const aws = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
  const word = 'Xq3v9Lr2pK8sT1uW4yZ6bN0cM5dF7gH2';

  it('masks a JWT, and keeps a dotted name that only starts alike', () => {
    expect(redactText(`bad token ${jwt}.`)).toBe('bad token [redacted].');
    expect(redactText('eyJ.short.parts and eyJhbGciOiJIUzI1NiJ9 without dots')).toBe(
      'eyJ.short.parts and eyJhbGciOiJIUzI1NiJ9 without dots',
    );
  });

  it.each([
    ['GitHub', github],
    ['Stripe', stripe],
    ['Slack', slack],
    ['AWS', aws],
    ['GitLab', ['glpat', 'aB3dE5gH7jK9mN1pQ3sT'].join('-')],
    ['Stripe restricted', ['rk', 'live', '4eC39HqLyjWDarjtT1zdp7dc'].join('_')],
    ['Stripe webhook', ['whsec', 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9b'].join('_')],
    ['npm', ['npm', 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bD1fH3jL5'].join('_')],
    ['Google', ['AIza', 'SyA-aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bD'].join('')],
    ['APP_KEY', 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY='],
  ])('masks the %s key by its prefix, and keeps a word that merely starts like it', (_, key) => {
    expect(redactText(`failed with ${key}!`)).toBe('failed with [redacted]!');
    expect(redactText(`${key.slice(0, 6)} is fine`)).toBe(`${key.slice(0, 6)} is fine`);
  });

  it('masks a free word of 32 or more characters that reads like random base64, and keeps names, slugs and digests', () => {
    expect(redactText(`value "${word}" rejected`)).toBe('value "[redacted]" rejected');
    expect(redactText(`value "${word}_-${word}" rejected`)).toBe('value "[redacted]" rejected');
    const kept = [
      'a-b-c-d-e-f-g-h-i-j-k-l-m-n-o-p-q-r-s-t-u-v-w',
      'MY_LONG_CONSTANT_NAME_FOR_THE_THING_AAAA',
      '550e8400-e29b-41d4-a716-446655440000',
      'ab12'.repeat(16),
      'abcdefghijklmnopqrstuvwxyzabcdef',
      'Xq3v9Lr2pK8sT1uW4yZ6bN0cM5dF7g',
      'recursivelyTraverseReconnectPassiveEffects',
      'AuthenticationExtensionsClientInputsJSON',
      'optimizeDepsDisabledBackwardCompatibility',
      'warnAboutUpdateOnNotYetMountedFiberInDEV',
    ];

    for (const text of kept) expect(redactText(`got ${text} here`), text).toBe(`got ${text} here`);
    // Stack frames and module names stay readable.
    const react =
      '    at recursivelyTraverseReconnectPassiveEffects (file:///app/node_modules/react-dom/cjs/react-dom-client.development.js:1:1)';

    expect(redactText(react)).toBe(react);
    const frame =
      '    at handler (file:///app/node_modules/.pnpm/some-package@1.2.3/node_modules/some-package/dist/index.js:12:3)';

    expect(redactText(frame)).toBe(frame);
  });

  it('masks the values of APP_KEY and APP_PREVIOUS_KEYS by their names', () => {
    const key = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';

    expect(redactText(`APP_PREVIOUS_KEYS=${key},${key}`)).toBe('APP_PREVIOUS_KEYS=[redacted],[redacted]');
    expect(new Redactor().isSensitive('APP_PREVIOUS_KEYS')).toBe(true);
  });

  it('masks the secrets that foreign error messages quote', () => {
    const redactor = new Redactor();

    for (const [message, expected] of [
      [`Headers.append: "${stripe}" is an invalid header value.`, 'Headers.append: "[redacted]" is an invalid header value.'],
      [`Unexpected token 'e', "${jwt}" is not valid JSON`, `Unexpected token 'e', "[redacted]" is not valid JSON`],
      [`invalid input syntax for type uuid: "${word}"`, 'invalid input syntax for type uuid: "[redacted]"'],
      [`Bad credentials for ${github}`, 'Bad credentials for [redacted]'],
      [`"${jwt}" is not valid JSON`, '"[redacted]" is not valid JSON'],
    ] as const) {
      expect(redactor.text(message)).toBe(expected);
      expect(describeError(new Error(message), redactor)).toContain(expected);
    }
  });
});

describe('Redactor', () => {
  it('replaces sensitive keys at any depth — cookies, set-cookie, x-xsrf-token, _token, password, authorization — and the names added', () => {
    const redactor = new Redactor().addKeys('marmeon_session');
    const value = redactor.value({
      email: 'ada@example.com',
      password: 'hunter2',
      _token: 'csrf-1',
      nested: {
        headers: { 'set-cookie': 'a=b', 'x-xsrf-token': 'x', authorization: 'Bearer abc' },
        list: [{ new_password: 'p' }],
      },
      marmeon_session: 's3ss10n',
      note: `marmeon_session=s3ss10n; theme=dark`,
    });

    expect(value).toEqual({
      email: 'ada@example.com',
      password: REDACTED,
      _token: REDACTED,
      nested: {
        headers: { 'set-cookie': REDACTED, 'x-xsrf-token': REDACTED, authorization: REDACTED },
        list: [{ new_password: REDACTED }],
      },
      marmeon_session: REDACTED,
      note: 'marmeon_session=[redacted]; theme=dark',
    });
    expect(JSON.stringify(value)).not.toMatch(/hunter2|csrf-1|s3ss10n|Bearer abc/);
  });

  it('shows files and bytes only by their size, errors by name, message and stack — plain data out', () => {
    const redactor = new Redactor();
    const shown = redactor.value({
      avatar: new File(['12345'], 'me.png', { type: 'image/png' }),
      bytes: new Uint8Array(3),
      when: new Date('2026-10-03T12:00:00Z'),
      failure: new Error(`login failed with password=hunter2 for ${TOKEN}`),
      big: 10n,
    }) as Record<string, unknown>;

    expect(shown.avatar).toBe('[file me.png, 5 bytes, image/png]');
    expect(shown.bytes).toBe('[3 bytes]');
    expect(shown.when).toBe('2026-10-03T12:00:00.000Z');
    expect(shown.failure).toMatchObject({
      name: 'Error',
      message: 'login failed with password=[redacted] for marmeon_[redacted]',
    });
    expect(shown.big).toBe('10');
  });

  it('redacts headers by name and statements touching secret columns completely', () => {
    const redactor = new Redactor().addKeys('marmeon_session');

    expect(
      redactor.headers(
        new Headers({ cookie: 'marmeon_session=abc', authorization: 'Basic eDp5', accept: 'text/html', 'x-xsrf-token': 't' }),
      ),
    ).toEqual({
      accept: 'text/html',
      authorization: REDACTED,
      cookie: REDACTED,
      'x-xsrf-token': REDACTED,
    });
    expect(
      redactor.query({ sql: 'select * from users where email = ?', parameters: ['ada@example.com'], secret: false }),
    ).toEqual({
      sql: 'select * from users where email = ?',
      parameters: ['ada@example.com'],
    });
    expect(redactor.query({ sql: 'update users set password = ? where id = ?', parameters: [HASH, 7], secret: true })).toEqual({
      sql: 'update users set password = ? where id = ?',
      parameters: [REDACTED, REDACTED],
    });
    // Without `secret`, a hash or a token among the parameters is still masked.
    expect(
      redactor.query({ sql: 'insert into log (line) values (?)', parameters: [`token ${TOKEN}`, HASH], secret: false })
        .parameters,
    ).toEqual(['token marmeon_[redacted]', REDACTED]);
  });

  it('cuts every string at 64 KB', () => {
    const shown = new Redactor().text('x'.repeat(MAX_ENTRY_BYTES + 10));

    expect(shown.length).toBeLessThan(MAX_ENTRY_BYTES + 60);
    expect(shown).toMatch(/… \[cut: 10 more characters\]$/);
  });
});

describe('Redactor — what the devtools record', () => {
  const token = 'Xq3v9Lr2_pK8sT1uW4yZ6bN0cM5dF7gH-jA2eR9tY1u';

  it('masks token-like path segments — a reset link in a mail, a log line, a Referer — but not slugs, words or ids', () => {
    expect(redactText(`Reset: http://localhost/reset-password/${token}?email=ada%40example.com`)).toBe(
      'Reset: http://localhost/reset-password/[redacted]?email=ada%40example.com',
    );
    expect(redactText(`GET /reset-password/${token} 200`)).toBe('GET /reset-password/[redacted] 200');
    // A hash in a signed link's path (hex).
    expect(redactText('/verify-email/7/2f9a6b1c0d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a')).toBe('/verify-email/7/[redacted]');
    for (const kept of [
      '/posts/my-very-long-article-title-about-redaction-2026',
      '/notifications/550e8400-e29b-41d4-a716-446655440000',
      '/users/7/profile',
      '/assets/index-BQx7aN2c.js',
    ]) {
      expect(redactText(kept)).toBe(kept);
    }
  });

  it('masks every long random token — one without a digit, one with many - and _ — never a lower-case slug', () => {
    // Two reset tokens (32 random bytes, base64url) that a test for a digit and few separators lets through.
    const noDigit = 'xcTSGsRRdFsBwbUDGMbH_yNyUBMgdklqlolrXjzXiiI';
    const separators = '-RHB_4z_ytbJPF7qzYPGUQq_an-dByze2Kb-EN8Rp_o';

    for (const secret of [noDigit, separators]) {
      expect(redactText(`Reset: http://localhost/reset-password/${secret}?email=ada%40example.com`), secret).toBe(
        'Reset: http://localhost/reset-password/[redacted]?email=ada%40example.com',
      );
      expect(new Redactor().path(`/email/change/7/${secret}`), secret).toBe('/email/change/7/[redacted]');
    }

    // Every random token of a thousand: the length alone decides, not luck.
    for (let i = 0; i < 1000; i++) {
      const random = randomBytes(32).toString('base64url');

      expect(redactText(`/reset-password/${random}`), random).toBe('/reset-password/[redacted]');
    }

    // What stays: slugs (lower case, also with many separators), words and shorter names in both cases.
    for (const kept of [
      '/posts/a-b-c-d-e-f-g-h-i-j-k-l-m-n-o-p-q-r-s-t-u-v-w',
      '/posts/my_long_article_title_about_redaction_twenty',
      '/wiki/TheQuickBrownFoxJumpsOverTheLazyDog',
    ]) {
      expect(redactText(kept), kept).toBe(kept);
    }
  });

  it('shows encrypted payloads only as [encrypted]', () => {
    const redactor = new Redactor();

    expect(redactor.payload({ code: 'secret-code', password: 'x' }, true)).toBe(ENCRYPTED);
    expect(redactor.payload({ userId: 7, password: 'x' }, false)).toEqual({ userId: 7, password: REDACTED });
  });

  it('redacts sensitive route parameters by the route pattern, and query values by key', () => {
    const redactor = new Redactor();

    expect(redactor.path('/reset/abc', '/reset/:token')).toBe('/reset/[redacted]');
    expect(redactor.path('/users/7', '/users/:user')).toBe('/users/7');
    expect(redactor.path(`/reset-password/${token}`)).toBe('/reset-password/[redacted]');
    expect(redactor.url('http://localhost/reset/abc?email=a%40b.c&token=t0k3n&page=2', '/reset/:token')).toBe(
      'http://localhost/reset/[redacted]?email=a%40b.c&token=[redacted]&page=2',
    );
    expect(redactor.url('/search?q=hello')).toBe('/search?q=hello');
  });

  it('fits a value into 64 KB of JSON — long strings and lists first, a preview at last', () => {
    const redactor = new Redactor();
    const small = { a: 1, b: 'two' };

    expect(redactor.fit(small)).toBe(small);
    const fitted = redactor.fit({
      html: 'h'.repeat(100_000),
      text: 't'.repeat(100_000),
      rows: Array.from({ length: 5000 }, (_, i) => i),
    });

    expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(MAX_ENTRY_BYTES);
    expect((fitted as { html: string }).html).toMatch(/^h{8192}… \[cut: 91808 more characters\]$/);
    const huge = redactor.fit(Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`key${i}`, i])));

    expect(Buffer.byteLength(JSON.stringify(huge))).toBeLessThanOrEqual(MAX_ENTRY_BYTES);
    expect(huge).toMatchObject({ cut: expect.stringMatching(/bytes$/) });
  });
});

describe('Redactor.log — the log path', () => {
  it('redacts inside lists, nested lists, maps and sets', () => {
    const shown = new Redactor().log({
      users: [{ email: 'ada@example.com', password: 'hunter2' }, [{ api_key: 'k-1' }]],
      sessions: new Map<string, unknown>([
        ['token', 't0k3n'],
        ['owner', { remember_web: 'sel.val' }],
      ]),
      tags: new Set([{ secret: 's' }, 'plain']),
      when: new Date('2026-10-04T12:00:00Z'),
    });

    expect(shown).toEqual({
      users: [{ email: 'ada@example.com', password: REDACTED }, [{ api_key: REDACTED }]],
      sessions: { token: REDACTED, owner: { remember_web: REDACTED } },
      tags: [{ secret: REDACTED }, 'plain'],
      when: new Date('2026-10-04T12:00:00Z'),
    });
    expect(JSON.stringify(shown)).not.toMatch(/hunter2|k-1|t0k3n|sel\.val|"s"/);
  });

  it('writes an error under any key as its type, message and stack with the causes — masked, own fields redacted by key', () => {
    class HttpError extends Error {
      override name = 'HttpError';
    }
    const cause = Object.assign(new Error('socket token=y'), { config: { headers: { authorization: 'Basic z' } } });
    const error = Object.assign(new HttpError('auth failed for password=x', { cause }), {
      code: 'EAUTH',
      response: { data: [{ access_token: 'a-1' }] },
    });
    const aggregate = new AggregateError([new Error('one secret=s1')], 'two failed');
    const shown = new Redactor().log({ err: error, failure: { last: error }, aggregate }) as Record<
      string,
      Record<string, unknown>
    >;
    const written = {
      type: 'HttpError',
      message: 'auth failed for password=[redacted]: socket token=[redacted]',
      stack: expect.stringMatching(
        /^HttpError: auth failed for password=\[redacted\]\n {4}at [^]*\ncaused by: Error: socket token=\[redacted\]\n {4}at /,
      ),
      // A class field is an own field.
      name: 'HttpError',
      code: 'EAUTH',
      response: { data: [{ access_token: REDACTED }] },
    };

    expect(shown.err).toEqual(written);
    expect(shown.failure).toEqual({ last: written });
    expect(shown.aggregate).toMatchObject({
      type: 'AggregateError',
      message: 'two failed',
      aggregateErrors: [{ type: 'Error', message: 'one secret=[redacted]' }],
    });
    // The original is untouched.
    expect(error.message).toBe('auth failed for password=x');
    // Plain data: JSON writes all of it, and no secret.
    expect(JSON.stringify(shown)).not.toMatch(/password=x|token=y|Basic z|a-1|s1/);
    expect(JSON.stringify(shown)).toContain('"type":"HttpError"');
  });

  it("redacts the names an app's Redactor adds, by key and in an error's text", () => {
    const redactor = new Redactor({ keys: ['marmeon_session'] });
    const shown = redactor.log({
      MARMEON_SESSION: 's1',
      nested: [{ marmeon_session: 's2' }],
      err: new Error('rejected marmeon_session=s3'),
    });

    expect(shown).toMatchObject({
      MARMEON_SESSION: REDACTED,
      nested: [{ marmeon_session: REDACTED }],
      err: { message: 'rejected marmeon_session=[redacted]' },
    });
    expect(JSON.stringify(new Redactor().log({ marmeon_session: 's1' }))).toContain('s1');
  });

  it('survives cycles and leaves out what is nested deeper than six levels', () => {
    const error = new Error('loop') as Error & { self?: unknown };

    error.cause = error;
    const deep = { a: { b: { c: { d: { e: { f: { g: { h: { note: 'deep' } } } } } } } } };

    expect(() => new Redactor().log({ error })).not.toThrow();
    expect(JSON.stringify(new Redactor().log(deep as Record<string, unknown>))).not.toContain('deep');
  });

  it('masks a string cause and the string items of an aggregate error like a message', () => {
    const redactor = new Redactor().addKeys('marmeon_session');
    const leak = 'Cookie: a=1; marmeon_session=s3ss10nvalue';
    const shown = redactor.log({
      error: new Error('failed', { cause: leak }),
      aggregate: new AggregateError([leak, new Error('one'), 'plain'], 'two failed'),
    }) as Record<string, Record<string, unknown>>;

    expect(JSON.stringify(shown)).not.toContain('s3ss10nvalue');
    expect(String(shown.error?.cause)).toContain(REDACTED);
    const items = shown.aggregate?.aggregateErrors as unknown[];

    expect(String(items[0])).toContain(REDACTED);
    expect(items[2]).toBe('plain');
    // Cut at the same length as a message.
    const long = 'x'.repeat(MAX_ENTRY_BYTES + 10);
    const bounded = redactor.log({
      error: new Error('failed', { cause: long }),
      aggregate: new AggregateError([long], 'two failed'),
    }) as Record<string, Record<string, unknown>>;

    expect(String(bounded.error?.cause)).toMatch(/… \[cut: 10 more characters\]$/);
    const boundedItems = bounded.aggregate?.aggregateErrors as unknown[];

    expect(String(boundedItems[0])).toMatch(/… \[cut: 10 more characters\]$/);
    // A plain string under another key is not an error's message: it stays as it is.
    expect(redactor.log({ note: leak })).toEqual({ note: leak });
  });

  it('writes an enumerable errors field once, masked', () => {
    const leak = 'Cookie: a=1; marmeon_session=s3ss10nvalue';
    const error = Object.assign(new Error('failed'), { errors: [leak] });
    const shown = new Redactor().addKeys('marmeon_session').log({ error }) as Record<string, Record<string, unknown>>;

    expect(JSON.stringify(shown)).not.toContain('s3ss10nvalue');
    expect(shown.error).not.toHaveProperty('errors');
  });

  it('describes a non-error cause or a thrown object redacted by key, also inside lists', () => {
    const text = describeError(new Error('failed', { cause: { attempts: [{ token: 'abc' }] } }), new Redactor());

    expect(text).toContain('Caused by: {"attempts":[{"token":"[redacted]"}]}');
    expect(describeError({ users: [{ password: 'hunter2' }] }, new Redactor())).not.toContain('hunter2');
  });
});

describe('Redactor.text — the shortcut for text without anything to mask', () => {
  it('returns a plain path as it is, and masks the same as redactText wherever a pattern could match', () => {
    const redactor = new Redactor({ keys: ['marmeon_session'] });
    const token = 'Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z';
    const texts = [
      '/users/7/edit',
      '/people',
      '/lab/errors/table',
      '/docs/packages/core',
      '/a-slug-of-thirty-one-characters',
      `/reset-password/${token}`,
      `/files/${'a'.repeat(31)}b`,
      '/x?password=hunter2',
      '/x;password:hunter2',
      'Bearer abc',
      '$argon2id$v=19$m=1,t=1,p=1$c2FsdA$aGFzaA',
      'marmeon_' + token + 'Zq9Xw3Vb0123abcd',
      'postgres://u:secret@host/db',
      'marmeon_session=abc',
      'a b',
    ];

    for (const text of texts) {
      const expected = redactText(text).replace(/(\bmarmeon_session)(\s*[:=]\s*"?)([^\s"'&,;}]+)/gi, '$1$2[redacted]');

      expect(redactor.text(text), text).toBe(expected);
    }

    expect(redactor.text('/users/7/edit')).toBe('/users/7/edit');
    expect(redactor.text(`/reset-password/${token}`)).toBe('/reset-password/[redacted]');
    expect(redactor.path(`/reset-password/${token}`)).toBe('/reset-password/[redacted]');
    expect(redactor.text('marmeon_session=abc')).toBe('marmeon_session=[redacted]');
  });
});

describe('Redactor: a value in quotes, for the names of the core and the added ones', () => {
  const iban = new Redactor({ keys: ['iban'] });

  it('masks an added name in JSON, with spaces in the value', () => {
    expect(iban.text('Error: 422 {"iban":"DE89 3704 0044 0532 0130 00","x":1}')).toBe('Error: 422 {"iban":"[redacted]","x":1}');
    expect(iban.text("{ iban: 'DE89 3704', other: 1 }")).toBe("{ iban: '[redacted]', other: 1 }");
    expect(iban.text('iban=DE89')).toBe('iban=[redacted]');
    expect(iban.text('iban: DE89,')).toBe('iban: [redacted],');
  });

  it("masks a value of the core's names in quotes up to the closing quote", () => {
    expect(redactText('{"password":"correct horse battery","user":"ada"}')).toBe('{"password":"[redacted]","user":"ada"}');
    expect(redactText("{ password: 'correct horse', user: 'ada' }")).toBe("{ password: '[redacted]', user: 'ada' }");
    expect(redactText('password = "a b c" and more')).toBe('password = "[redacted]" and more');
    expect(redactText('"authorization":"Bearer abc def"')).toBe('"authorization":"Bearer [redacted]"');
  });

  it('does not end a JSON string at an escaped quote, and does not run past the line', () => {
    expect(redactText('{"password":"a \\"b\\" c","user":"ada"}')).toBe('{"password":"[redacted]","user":"ada"}');
    expect(redactText('password: "abc\nnext line stays')).toBe('password: "[redacted]\nnext line stays');
    expect(redactText('password: "abc def\nnext line stays')).toBe('password: "[redacted]\nnext line stays');
    expect(redactText('password: "abc"\n"x def" ok')).toBe('password: "[redacted]"\n"x def" ok');
    expect(iban.text('{"iban":"a \\" b","x":"y z"}')).toBe('{"iban":"[redacted]","x":"y z"}');
  });

  it('masks a cut-off value to the end of the line', () => {
    expect(redactText('Request failed: {"password":"correct horse batt')).toBe('Request failed: {"password":"[redacted]');
    expect(redactText("token: 'a b c")).toBe("token: '[redacted]");
    expect(redactText('password: "abc\\')).toBe('password: "[redacted]\\');
    expect(iban.text('{"iban":"DE89 3704')).toBe('{"iban":"[redacted]');
    expect(redactText('password: "')).toBe('password: "');
    expect(redactText('password: ""')).toBe('password: ""');
  });

  it('keeps a placeholder only when it is the whole quoted value', () => {
    expect(redactText('{"password":"?secret value"}')).toBe('{"password":"[redacted]"}');
    expect(redactText('{"password":"$1abc def"}')).toBe('{"password":"[redacted]"}');
    expect(redactText('{"password":"$1"}')).toBe('{"password":"$1"}');
    expect(redactText('{"password":"?"}')).toBe('{"password":"?"}');
  });

  it('masks a name inside a JSON string that holds JSON', () => {
    const line = '{"error":"{\\"password\\":\\"x y\\",\\"user\\":\\"ada\\"}","n":1}';

    expect(redactText(line)).toBe('{"error":"{\\"password\\":\\"[redacted]\\",\\"user\\":\\"ada\\"}","n":1}');
    expect(iban.text('{"e":"{\\"iban\\":\\"DE89 37\\\\\\"04\\",\\"k\\":1}"}')).toBe(
      '{"e":"{\\"iban\\":\\"[redacted]\\",\\"k\\":1}"}',
    );
    expect(redactText('{"error":"{\\"password\\":\\"[redacted]\\"}"}')).toBe('{"error":"{\\"password\\":\\"[redacted]\\"}"}');
    expect(redactText(redactText(line))).toBe(redactText(line));
  });

  it('masks the whole value of a stringified name that holds escapes of the outer JSON', () => {
    const q = '\\"';
    const nest = (value: string) => `{"e":"{${q}password${q}:${q}${value}${q},${q}user${q}:${q}ada${q}}"}`;

    for (const value of ['caf\\u00e9 x y', '\\u00e9abc def', 'a\\/b c', 'tab\\there x', 'a\\\\\\/b c', 'abc\\ndef ghi']) {
      expect(redactText(nest(value)), value).toBe(nest('[redacted]'));
    }

    expect(redactText(`{"e":"{${q}password${q}:${q}abc\\ndef ghi`)).toBe(`{"e":"{${q}password${q}:${q}[redacted]`);
  });

  it('does not stop a quoted value at a backslash before a carriage return or a line separator', () => {
    expect(redactText('password: "a b\\\u2028c d" ok')).toBe('password: "[redacted]" ok');
    expect(redactText('password: "a b\\\rc d" ok')).toBe('password: "[redacted]" ok');
  });

  it('keeps an unquoted placeholder only when it is the whole value', () => {
    expect(redactText('password=?secret')).toBe('password=[redacted]');
    expect(redactText('password=$1secret')).toBe('password=[redacted]');
    for (const text of [
      'password = ?',
      'password = $1',
      'password = $12, x',
      'insert (password) values (password=?)',
      'password=? and x',
      'password=$1&b=2',
    ])
      expect(redactText(text), text).toBe(text);
  });

  it('masks auth and x-auth as whole names only', () => {
    expect(redactText('x-auth: abc123')).toBe('x-auth: [redacted]');
    expect(redactText('Auth=abc123&a=1')).toBe('Auth=[redacted]&a=1');
    expect(redactText('{"x-auth":"abc 123"}')).toBe('{"x-auth":"[redacted]"}');
    for (const text of ['author: Ada', 'oauth_state=xyz', 'authority=example.org', 'my-auth: x', 'x-author: Ada'])
      expect(redactText(text), text).toBe(text);
  });

  it('masks an added name that starts with punctuation, but not inside a longer name', () => {
    const redactor = new Redactor({ keys: ['.iban', '$token', 'iban'] });

    expect(redactor.text('{".iban":"DE89 3704 0044"}')).toBe('{".iban":"[redacted]"}');
    expect(redactor.text('$token=abc')).toBe('$token=[redacted]');
    expect(redactor.text('xiban: DE89')).toBe('xiban: DE89');
    expect(redactor.text('ibanx: DE89')).toBe('ibanx: DE89');
    expect(redactor.text('my-iban=DE89')).toBe('my-iban=[redacted]');
    expect(redactor.text('user_iban=DE89')).toBe('user_iban=DE89');
    expect(redactor.text('iban=DE89')).toBe('iban=[redacted]');
  });

  it('answers with [redacted] instead of throwing when a value is too long for the regex engine', () => {
    const huge = `{"token":"${'a b '.repeat(2_800_000)}"}`;

    expect(() => redactText(huge)).not.toThrow();
    expect(() => iban.text(huge)).not.toThrow();
    expect(`${redactText(huge)}${iban.text(huge)}`).not.toContain('a b a b');
  });

  it('answers with [redacted] when a text overflows the regex engine', () => {
    const word = 'a'.repeat(32 * 1024 * 1024);

    expect(redactText(word)).toBe('[redacted]');
    expect(iban.text(word)).toBe('[redacted]');
  });

  it('leaves placeholders, masked values and empty strings as they are', () => {
    for (const text of [
      'where password = ?',
      'password=$1',
      '{"password":"[redacted]"}',
      "{ password: '[redacted]' }",
      'password: ""',
      '{"password":"?"}',
    ]) {
      expect(redactText(text)).toBe(text);
      expect(redactText(redactText(text))).toBe(redactText(text));
    }

    expect(iban.text('{"iban":"[redacted]"}')).toBe('{"iban":"[redacted]"}');
  });
});

describe('Redactor.headers — a header given more than once', () => {
  it('redacts set-cookie as a list and joins other lists', () => {
    const shown = new Redactor().headers({
      'set-cookie': ['a=1', 'b=2'],
      'x-forwarded-for': ['1.2.3.4', '5.6.7.8'],
      accept: 'text/html',
      missing: undefined,
    });

    expect(shown).toEqual({ 'set-cookie': REDACTED, 'x-forwarded-for': '1.2.3.4, 5.6.7.8', accept: 'text/html' });
  });
});

describe('Redactor.headers — URL headers by a route pattern', () => {
  it('masks the listed header by its pattern, others as text, and the code in a query', () => {
    const redactor = new Redactor();
    const shown = redactor.headers(
      { referer: 'http://localhost/invite/483920?code=abc', 'x-other': 'http://localhost/invite/483920?code=abc' },
      { referer: '/invite/:code' },
    );

    expect(shown.referer).toBe('http://localhost/invite/[redacted]?code=[redacted]');
    expect(shown['x-other']).not.toContain('abc');
    expect(shown['x-other']).toContain('483920');
    expect(redactor.headers({ referer: 'http://localhost/x' }, { referer: undefined }).referer).toBe('http://localhost/x');
  });

  it('url() masks code= in the query, with or without a pattern', () => {
    const redactor = new Redactor();

    expect(redactor.url('/cb?code=abc')).not.toContain('abc');
    expect(redactor.url('/cb?code=abc', '/cb')).not.toContain('abc');
  });

  it('url() keeps the host of a URL that leaves the app, however it is written, and never the userinfo', () => {
    const redactor = new Redactor();

    expect(redactor.url('//evil.example/a')).toBe('//evil.example/a');
    for (const written of [
      '/\\evil.example/a',
      '\\\\evil.example\\a',
      '\\/evil.example/a',
      ' //evil.example/a',
      '\t//evil.example/a',
      '/\t/evil.example/a',
    ]) {
      expect(redactor.url(written), written).toBe('//evil.example/a');
    }

    const shown = redactor.url('https://user:pw@evil.example:8443/a?code=1&page=2#frag');

    expect(shown).toBe('https://evil.example:8443/a?code=[redacted]&page=2');
    expect(shown).not.toMatch(/user|pw|frag/);
    expect(redactor.url('//user:pw@evil.example/a')).toBe('//evil.example/a');
    expect(redactor.url('javascript:alert(1)')).toMatch(/^javascript:/);
    expect(redactor.url('/local/path?token=x')).toBe('/local/path?token=[redacted]');
    expect(redactor.url('/reset/abc', '/reset/:token')).toBe('/reset/[redacted]');
    expect(redactor.url('http://localhost/x')).toBe('http://localhost/x');
    expect(redactor.url('http:evil.example/x')).toBe('http://evil.example/x');
    expect(redactor.url('com.example.app:/cb#code=SECRET')).toBe('com.example.app:/cb');
    expect(redactor.url('javascript:x#access_token=abc')).toBe('javascript:x');
    expect(redactor.url('a_b:foo')).toBe('/a_b:foo');
    expect(redactor.url('http://')).not.toContain('localhost');
  });
});

describe('URL objects', () => {
  const RESET = 'Q7mZ2xLk9TcV4bN8rW1yH6sD3fG5jA0pE2uI7oK9qMz';

  it('are masked like text on the log path — a query token and a token-like path segment never pass as the object', () => {
    const link = new URL(`https://example.com/reset-password/${RESET}?email=ada%40example.com&token=t0k3n-abc&page=2`);
    const shown = new Redactor().log({
      link,
      nested: { at: [new URL('https://example.com/callback?signature=s1gn3d')] },
      query: new URLSearchParams('token=t0k3n-abc&page=2'),
    });

    expect(shown.link, String(shown.link)).toBe(
      'https://example.com/reset-password/[redacted]?email=ada%40example.com&token=[redacted]&page=2',
    );
    expect(shown.nested).toEqual({ at: ['https://example.com/callback?signature=[redacted]'] });
    expect(shown.query).toBe('token=[redacted]&page=2');
    expect(JSON.stringify(shown)).not.toMatch(/t0k3n|s1gn3d|Q7mZ2xLk9/);
    // A URL without anything to hide stays readable.
    expect(new Redactor().log({ link: new URL('https://example.com/users/7?page=2') }).link).toBe(
      'https://example.com/users/7?page=2',
    );
  });

  it('are masked by the Redactor too (devtools, error page, spans) — its URL rules, not an empty object', () => {
    const redactor = new Redactor();
    const shown = redactor.value({
      link: new URL(`https://example.com/reset-password/${RESET}?token=t0k3n-abc`),
      query: new URLSearchParams('signature=s1gn3d'),
    }) as Record<string, unknown>;

    expect(shown.link).toBe('https://example.com/reset-password/[redacted]?token=[redacted]');
    expect(shown.query).toBe('signature=[redacted]');
  });
});

describe('the secret names the logging page promises', () => {
  const redactor = new Redactor();
  const names = [
    'password',
    'new_password',
    'secret',
    'client_secret',
    'token',
    'authorization',
    'cookie',
    'remember',
    'apikey',
    'api-key',
    'api_key',
    'signature',
    'credentials',
    'credential',
    'privateKey',
    'private_key',
    'APP_KEY',
    'appKey',
    'otp',
    'totp_code',
    'otpCode',
    'user_otp',
    'userOtp',
    'mfaCode',
    'mfa_code',
    'recovery_code',
    'recoveryCodes',
    'recoveryCode',
    'auth',
    'x-auth',
    'encryption_key',
    'encryptionKey',
    'cvv',
    'cvc',
    'card_number',
    'cardNumber',
    'code',
    'session_id',
    'sessionId',
    'jwt',
    'dsn',
    'SENTRY_DSN',
  ];

  it.each(names)('hides the value under %s', (name) => {
    expect(redactor.log({ [name]: 'hunter2' })).toEqual({ [name]: REDACTED });
    expect(redactor.value({ [name]: 'hunter2' })).toEqual({ [name]: REDACTED });
    expect(redactor.headers({ [name]: 'hunter2' })).toEqual({ [name]: REDACTED });
  });

  it('keeps harmless names, `code` inside a longer name and the own `code` of an error', () => {
    for (const name of ['footprint', 'postcode', 'status_code', 'email', 'codes', 'author'])
      expect(redactor.log({ [name]: 'ok' })).toEqual({ [name]: 'ok' });
    const failure = Object.assign(new Error('refused'), { code: 'ECONNREFUSED', otp: '123456' });

    expect(redactor.log({ err: failure }).err).toMatchObject({ code: 'ECONNREFUSED', otp: REDACTED });
  });

  it('masks the names as text, too', () => {
    const masked = redactText(
      'APP_KEY=base64:abc credentials=u:p private_key: "-----BEGIN" otp=123456 user_otp=654321 session_id=s3ss sentry_dsn=https://k@o.ingest/1 jwt=a.b.c recovery_code=rec0v cvv=987 card_number=4111',
    );

    expect(masked).not.toMatch(/base64:abc|u:p|BEGIN|123456|654321|s3ss|ingest|a\.b\.c|rec0v|987|4111/);
    expect(redactText('footprint=big')).toBe('footprint=big');
  });

  it('masks `code` in text only as a query parameter or a JSON key, and a private key in PEM form entirely', () => {
    expect(redactText('GET /cb?state=s&code=999111&x=1')).toBe('GET /cb?state=[redacted]&code=[redacted]&x=1');
    expect(redactText('body {"code":"999111","n":1} and {"code": 42}')).toBe(
      'body {"code":"[redacted]","n":1} and {"code": "[redacted]"}',
    );
    expect(redactText('the postcode=1234 and status code stay')).toBe('the postcode=1234 and status code stay');
    const pem = 'before -----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\nabc123\n-----END RSA PRIVATE KEY----- after';

    expect(redactText(pem)).toBe('before [redacted] after');
    expect(redactText('cut -----BEGIN PRIVATE KEY-----\nMIIEvQIBADAN')).toBe('cut [redacted]');
  });

  it('masks state= in a query string, alone and after other parameters', () => {
    expect(redactText('GET /cb?state=abc123')).toBe('GET /cb?state=[redacted]');
    expect(redactText('GET /authorize?client_id=x&state=abc123&scope=a')).toBe(
      'GET /authorize?client_id=x&state=[redacted]&scope=a',
    );
    expect(redactText('GET /cb?STATE=abc123')).toBe('GET /cb?STATE=[redacted]');
  });

  it('masks state= in a Referer and a Location header', () => {
    const shown = new Redactor().headers({
      referer: 'http://localhost/cb?code=c&state=abc123',
      location: 'https://idp.example/authorize?client_id=x&state=abc123',
    });

    expect(shown.referer).toBe('http://localhost/cb?code=[redacted]&state=[redacted]');
    expect(shown.location).toBe('https://idp.example/authorize?client_id=x&state=[redacted]');
    expect(new Redactor().url('/cb?state=abc123&page=2')).toBe('/cb?state=[redacted]&page=2');
  });

  it('keeps a JSON key or a log field named state readable', () => {
    expect(redactText('{"state":"open","n":1}')).toBe('{"state":"open","n":1}');
    expect(redactText('state=open')).toBe('state=open');
    expect(new Redactor().log({ state: 'open' })).toEqual({ state: 'open' });
  });

  it('does not mask a parameter that only ends in state (?prestate=…), and masks the state next to it', () => {
    expect(redactText('GET /x?prestate=open&poststate=a')).toBe('GET /x?prestate=open&poststate=a');
    expect(redactText('GET /x?x=1&prestate=a&state=b')).toBe('GET /x?x=1&prestate=a&state=[redacted]');
  });

  it('masks state= and code= after # and ;, and so after the ; of an HTML &amp;', () => {
    expect(redactText('GET /cb#state=abc123&code=c0de')).toBe('GET /cb#state=[redacted]&code=[redacted]');
    expect(redactText('GET /cb?x=1;state=abc123;code=c0de')).toBe('GET /cb?x=1;state=[redacted]');
    expect(redactText('<a href="/cb?x=1&amp;state=abc123&amp;code=c0de">')).toBe(
      '<a href="/cb?x=1&amp;state=[redacted]&amp;code=[redacted]">',
    );
  });

  it('masks a value to the end of the parameter: a comma, a semicolon and a brace belong to it', () => {
    expect(redactText('GET /cb?state=abc,def;ghi}jkl&x=1')).toBe('GET /cb?state=[redacted]&x=1');
    expect(redactText('GET /cb?code=abc,def;ghi}jkl&x=1')).toBe('GET /cb?code=[redacted]&x=1');
    expect(redactText('GET /cb?state=[redacted]tail')).toBe('GET /cb?state=[redacted]');
  });

  it('masks the first parameter of a URLSearchParams, as a log field and as a value', () => {
    const redactor = new Redactor();

    expect(redactor.log({ params: new URLSearchParams('state=abc123&page=2') })).toEqual({ params: 'state=[redacted]&page=2' });
    expect(redactor.log({ params: new URLSearchParams('code=c0de&page=2') })).toEqual({ params: 'code=[redacted]&page=2' });
    expect(redactor.value(new URLSearchParams('state=abc123&page=2'))).toBe('state=[redacted]&page=2');
    expect(redactor.value(new URLSearchParams('code=c0de&page=2'))).toBe('code=[redacted]&page=2');
  });

  it('lets a pattern of the app that is anchored to the start match the first parameter of a query', () => {
    const redactor = new Redactor({ patterns: [/^email=[^&]+/] });
    const params = new URLSearchParams('email=ada@example.com&page=2');

    expect(redactor.value(params)).toBe('[redacted]&page=2');
    expect(redactor.log({ params })).toEqual({ params: '[redacted]&page=2' });
    expect(redactor.queryText('email=ada%40example.com&page=2')).toBe('[redacted]&page=2');
    expect(redactor.queryText('state=abc123&page=2')).toBe('state=[redacted]&page=2');
  });

  it('masks state= in a URL under a harmless log field, and in a Referer by its route pattern', () => {
    const redactor = new Redactor();

    expect(redactor.log({ target: 'https://idp.example/cb?state=abc123' })).toEqual({
      target: 'https://idp.example/cb?state=[redacted]',
    });
    expect(redactor.headers({ referer: 'http://localhost/cb?state=abc123&page=2' }, { referer: '/cb' }).referer).toBe(
      'http://localhost/cb?state=[redacted]&page=2',
    );
  });

  it('names code and state, in any case, as sensitive query names beside the sensitive keys', () => {
    const redactor = new Redactor();

    for (const name of ['state', 'STATE', 'code', 'Code', 'token']) expect(redactor.isSensitiveQueryName(name)).toBe(true);
    for (const name of ['prestate', 'states', 'page']) expect(redactor.isSensitiveQueryName(name)).toBe(false);
    expect(redactor.isSensitive('state')).toBe(false);
  });

  it('keeps the own code of an error in the text of a stored error although `"code"` is masked in text', () => {
    const failure = Object.assign(new Error('refused'), { code: 'ECONNREFUSED', otp: '1' });
    const text = describeError(failure, new Redactor());

    expect(text).toContain('"code":"ECONNREFUSED"');
    expect(text).toContain('"otp":"[redacted]"');
  });

  it('masks names that carry a sensitive word, and a JSON code with an escaped quote', () => {
    expect(redactText('my_password=hunter2 user_otp=1 userOtp=2 auth_code=3 oauth_code=4 mfa_code=5')).toBe(
      'my_password=[redacted] user_otp=[redacted] userOtp=[redacted] auth_code=[redacted] oauth_code=[redacted] mfa_code=[redacted]',
    );
    expect(redactText('{"code":"a\\"b"} x')).toBe('{"code":"[redacted]"} x');
  });

  it('masks a URL in the middle of a string, too', () => {
    const shown = redactor.log({ note: 'connecting to postgres://u:pw0rd@h/db failed' });

    expect(JSON.stringify(shown)).not.toContain('pw0rd');
  });

  it('masks a URL under a harmless key: the password of its userinfo and the sensitive values of its query', () => {
    const shown = redactor.log({
      target: 'postgres://u:p4ss@h/db?password=x9&sslmode=require',
      note: 'plain text',
      other: { url: 'https://h/cb?token=t0k&page=2' },
    });

    expect(JSON.stringify(shown)).not.toMatch(/p4ss|x9|t0k/);
    expect(shown).toMatchObject({ note: 'plain text' });
    expect(String(shown.target)).toContain('sslmode=require');
  });
});

describe('Redactor: the patterns of an app', () => {
  // A key format of a partner, built at run time (a literal would look like a token to a scanner); lower case, so the core's own rules leave it.
  const partnerKey = ['wa', 'live', 'q8fz0kzb3t5wyvlp9nr2xcj7'].join('_');
  const PARTNER = /\bwa_live_[A-Za-z0-9]{24}\b/;

  it('masks a match in text(), value(), headers(), describeError() and a log context', () => {
    const redactor = new Redactor({ patterns: [PARTNER] });

    expect(redactor.text(`partner said ${partnerKey}.`)).toBe('partner said [redacted].');
    expect(redactor.value({ note: `key ${partnerKey}`, list: [partnerKey] })).toEqual({
      note: 'key [redacted]',
      list: ['[redacted]'],
    });
    expect(redactor.headers({ 'x-partner': `k ${partnerKey}` })).toEqual({ 'x-partner': 'k [redacted]' });
    expect(describeError(new Error(`rejected ${partnerKey}`), redactor)).not.toContain(partnerKey);
    expect(redactor.log({ note: `key ${partnerKey}`, nested: { list: [partnerKey] } })).toEqual({
      note: 'key [redacted]',
      nested: { list: ['[redacted]'] },
    });
    // An error's text and an own field of it pass as well.
    expect(
      JSON.stringify(redactor.log({ err: Object.assign(new Error(`bad ${partnerKey}`), { detail: partnerKey }) })),
    ).not.toContain(partnerKey);
  });

  it('leaves a string of a log context as it is without a pattern (the core masks a URL there, not other text)', () => {
    expect(new Redactor().log({ note: `key ${partnerKey}` })).toEqual({ note: `key ${partnerKey}` });
  });

  it('masks what the core has no character for: an IBAN has no `:`, no `=` and no space', () => {
    const iban = 'DE89370400440532013000';

    expect(new Redactor().text(iban)).toBe(iban);
    expect(new Redactor({ patterns: [/\bDE\d{20}\b/] }).text(iban)).toBe('[redacted]');
  });

  it('adds to the core and never takes from it', () => {
    const redactor = new Redactor({ patterns: [PARTNER] });

    expect(redactor.text('password=hunter2')).toBe('password=[redacted]');
    expect(redactor.text(`Authorization: Bearer abc ${TOKEN}`)).not.toContain(TOKEN);
  });

  it("is not moved by the lastIndex of the app's object, and gives the same twice", () => {
    const pattern = new RegExp(PARTNER.source, 'g');

    pattern.lastIndex = 5;
    const redactor = new Redactor({ patterns: [pattern] });
    const text = `${partnerKey} and ${partnerKey}`;

    expect(redactor.text(text)).toBe('[redacted] and [redacted]');
    expect(redactor.text(text)).toBe('[redacted] and [redacted]');
    expect(pattern.lastIndex).toBe(5);
  });

  it('ignores a match of length 0 (a lookaround)', () => {
    const redactor = new Redactor({ patterns: [/(?<=zz)(?=yy)/] });

    expect(redactor.text('zzyy is fine')).toBe('zzyy is fine');
    expect(redactor.log({ note: 'zzyy' })).toEqual({ note: 'zzyy' });
  });

  it('adds patterns later, from a package', () => {
    const redactor = new Redactor();

    expect(redactor.addPatterns(PARTNER)).toBe(redactor);
    expect(redactor.text(partnerKey)).toBe('[redacted]');
  });

  it.each([
    ['an empty match', /a*/, /empty string/],
    ['a sticky flag', /x/y, /sticky/],
    ['a back-reference', /(a)\1/, /back-reference/],
    ['a named back-reference', /(?<n>a)\k<n>/, /back-reference/],
    ['a group that repeats a group that repeats', /(a+)+$/, /repeats without limit/],
    ['the same with a lazy quantifier', /(a+?)+?$/, /repeats without limit/],
    ['a group of a class and an optional that repeats', /(?:\w+\s?)+$/, /repeats without limit/],
    ['a bounded repeat of an unbounded one', /(?:a*b){2,5}c/, /repeats without limit/],
    ['a fixed repeat of an unbounded one', /(a+){3}$/, /repeats without limit/],
    ['a repeat with long digits', /(?:a+){00000000000000000000001,}$/, /repeats without limit/],
    ['a bound beyond any number', new RegExp(`(?:a+){2,${'9'.repeat(22)}}$`), /repeats without limit/],
    ['an unbounded repeat two groups deep', /((a+)b)+c/, /repeats without limit/],
    ['no RegExp at all', 'text' as unknown as RegExp, /not a RegExp/],
  ])('refuses %s with K15, naming the pattern and the page', (_, pattern, reason) => {
    expect(() => new Redactor({ patterns: [pattern] })).toThrow(/^\[marmeon:K15\]/);
    expect(() => new Redactor().addPatterns(pattern)).toThrow(reason);
    expect(() => new Redactor().addPatterns(pattern)).toThrow(/docs\/logging\.md#patterns-of-your-own/);
  });

  it('refuses a group that repeats and may match nothing (`(?:\\w+\\s?)*$`), and keeps none of the patterns when one is refused', () => {
    const redactor = new Redactor();

    expect(() => redactor.addPatterns(PARTNER, /(?:\w+\s?)*$/)).toThrow(/\[marmeon:K15\]/);
    expect(redactor.text(partnerKey)).toBe(partnerKey);
  });

  it('shortens a long pattern in the message', () => {
    const long = new RegExp(`(?:${'abcdefghij'.repeat(20)})*`);

    expect(() => new Redactor().addPatterns(long)).toThrow(/…/);
    expect(() => new Redactor().addPatterns(long)).not.toThrow(/abcdefghij(?:abcdefghij){9}/);
  });

  it.each([
    /(ab)+/,
    /[a+]+/,
    /\(a+\)+/,
    /(a{2})+/,
    /(?:ab|cd)+x/,
    /a+b*c?/,
    /(?<![\w-])AKX[0-9]{8,}/,
    /\bacme_(?:live|test)_[A-Za-z0-9]{32}\b/,
  ])('accepts %s', (pattern) => {
    expect(() => new Redactor({ patterns: [pattern] })).not.toThrow();
  });

  it('runs an accepted pattern in linear time on a long hostile input', () => {
    const redactor = new Redactor({ patterns: [PARTNER] });
    const started = performance.now();

    redactor.text('wa_live_ '.repeat(20_000));
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it('keeps the text without a pattern on its fast path: unchanged, as before', () => {
    expect(new Redactor().text('/users/7/edit')).toBe('/users/7/edit');
    expect(new Redactor().log({ note: 'key wa_live_x' })).toEqual({ note: 'key wa_live_x' });
  });
});

describe('redactText: where an unquoted value ends', () => {
  const URL = 'http://localhost:3000/notes/7/shared?expires=1796040000';
  const TAIL = '</a></p><p style="color:#888">Sent by Notes</p>';
  const added = new Redactor({ keys: ['pin', 'iban'] });
  const both = (text: string): string[] => [redactText(text), added.text(text)];

  it('keeps a closing tag after a signed link written as visible text (the href and the text copy)', () => {
    const out = redactText(`<a href="${URL}&amp;signature=abc123">${URL}&amp;signature=abc123${TAIL}`);

    expect(out).toBe(`<a href="${URL}&amp;signature=[redacted]">${URL}&amp;signature=[redacted]${TAIL}`);
  });

  it('keeps the closing parenthesis of `label (href)` at the end of a line, of the text or before a tag', () => {
    expect(redactText(`Open the note (${URL}&signature=abc123)`)).toBe(`Open the note (${URL}&signature=[redacted])`);
    expect(redactText(`Open (${URL}&signature=abc123)\n\nSent by Notes`)).toBe(
      `Open (${URL}&signature=[redacted])\n\nSent by Notes`,
    );
    expect(redactText(`<p>Open (${URL}&amp;signature=abc123)</p>`)).toBe(`<p>Open (${URL}&amp;signature=[redacted])</p>`);
  });

  it('keeps the closing angle bracket of `<href>`', () => {
    expect(redactText(`<${URL}&signature=abc123>`)).toBe(`<${URL}&signature=[redacted]>`);
    expect(redactText(`See <${URL}&signature=abc123> now`)).toBe(`See <${URL}&signature=[redacted]> now`);
  });

  it('over-redacts a link followed directly by punctuation or text, never leaving a tail', () => {
    expect(redactText(`(${URL}&signature=x).`)).toBe(`(${URL}&signature=[redacted]`);
    expect(redactText(`Verify (${URL}&signature=x)Sent by`)).toBe(`Verify (${URL}&signature=[redacted] by`);
    expect(redactText('callback (https://app.test/cb?code=ab)cd&state=s1)')).toBe(
      'callback (https://app.test/cb?code=[redacted]&state=[redacted])',
    );
    expect(redactText('(https://app.test/cb?code=ab)cd')).toBe('(https://app.test/cb?code=[redacted]');
  });

  it.each([
    ['password=</x>secret', 'password=[redacted]'],
    ['password=?</secret', 'password=[redacted]'],
    ['password=$1</secret', 'password=[redacted]'],
    ['password=ab</cd', 'password=[redacted]'],
    ['Authorization: Bearer abc</x>def', 'Authorization: Bearer [redacted]'],
    ['api_key=ab</c', 'api_key=[redacted]'],
    ['(password=pa)ss', '(password=[redacted]'],
    ['retrying (password=hunter)2)', 'retrying (password=[redacted]'],
    ['<password=pa>ss', '<password=[redacted]'],
    ['password: (a:b)c', 'password: [redacted]'],
    ['secret: <a:b>c', 'secret: [redacted]'],
    ['{password: (a=b)SECRETTAIL}', '{password: [redacted]}'],
    ['Authorization: Bearer (a:b)c', 'Authorization: Bearer [redacted]'],
    ['Host=h;Password=ab</cd', 'Host=h;Password=[redacted]'],
    ['password=pa)ss', 'password=[redacted]'],
    ['password=pa)', 'password=[redacted]'],
    ['password=)abc', 'password=[redacted]'],
    ['password=pa<ss', 'password=[redacted]'],
    ['password=pa<br>x', 'password=[redacted]'],
    ['password=x=(abc)', 'password=[redacted]'],
    ['password=(a:b)c', 'password=[redacted]'],
    ['password=x(a:b)c', 'password=[redacted]'],
    ['password=<a:b>c', 'password=[redacted]'],
    ['password=a>(b:c)d', 'password=[redacted]'],
    ['token=a>b', 'token=[redacted]'],
    ['?token=</a>', '?token=[redacted]'],
    ['x?password=pa)ss&a=1', 'x?password=[redacted]&a=1'],
    ['x?authorization=Bearer abc</c', 'x?authorization=Bearer [redacted]'],
  ])('fails closed: %s is masked whole, to the exact text', (input, expected) => {
    expect(redactText(input)).toBe(expected);
    expect(added.text(input)).toBe(expected);
  });

  it.each([
    ['pin=ab</cd', 'pin=[redacted]'],
    ['(iban=DE12)345', '(iban=[redacted]'],
    ['iban: (a:b)c', 'iban: [redacted]'],
    ['pin=</x>secret', 'pin=[redacted]'],
  ])('fails closed for an added key: %s', (input, expected) => {
    expect(added.text(input)).toBe(expected);
  });

  it('masks the password of a URL before any query pass looks at it', () => {
    expect(redactText('postgres://app:pa&secret=x@db/app')).toBe('postgres://app:***@db/app');
    expect(redactText('postgres://app:p?pass=x@db/app')).toBe('postgres://app:***@db/app');
    expect(redactText('https://h:8080?code=a@b')).toBe('https://h:8080?code=[redacted]');
    expect(redactText('http://localhost:3000?code=ab@cd&state=s')).toBe('http://localhost:3000?code=[redacted]&state=[redacted]');
    expect(redactText('https://h:443#code=x@y')).toBe('https://h:443#code=[redacted]');
    expect(redactText('postgres://u:p@h/db?password=x</a>')).toBe('postgres://u:***@h/db?password=[redacted]</a>');
  });

  it('masks an added key in a URL query like a core name, also behind a shape pattern', () => {
    const token = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';

    expect(added.text('<a>http://h/cb?pin=abc</a>')).toBe('<a>http://h/cb?pin=[redacted]</a>');
    expect(added.text('(https://h/?pin=ab)')).toBe('(https://h/?pin=[redacted])');
    expect(added.text(`?pin=${token}.tail2`)).toBe('?pin=[redacted]');
    expect(redactText(`?token=${token}.tail2`)).toBe('?token=[redacted]');
    expect(added.text('?pin=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk')).toBe('?pin=[redacted]');
    expect(added.queryText(`a=1&pin=${token}.tail2`)).toBe('a=1&pin=[redacted]');
    expect(added.queryText(`pin=${token}.t2&x=1`)).toBe('pin=[redacted]&x=1');
    expect(redactText('?token=[redacted]tail')).toBe('?token=[redacted]');
    const once = added.text(`?pin=${token}.tail2&token=x</a>`);

    expect(added.text(once)).toBe(once);
  });

  it('ends a closer only at an opener that opens a URL, and an angle closer only before whitespace, a quote, `<` or the end', () => {
    expect(redactText('(a:x?token=ab) y')).toBe('(a:x?token=[redacted] y');
    expect(redactText('<https://h/?token=ab>cd')).toBe('<https://h/?token=[redacted]');
    expect(redactText('<a:x?token=ab> y')).toBe('<a:x?token=[redacted] y');
  });

  it('takes the first character of a code and a state as value, whatever it is', () => {
    expect(redactText('?code=</a>')).toBe('?code=[redacted]');
    expect(redactText('?state=)x')).toBe('?state=[redacted]');
  });

  it('pins what a query over-redacts: the rest of the run up to the next end', () => {
    // As before this change: a `code` in a URL's password ends it early.
    expect(redactText('postgres://app:pa&code=x@db/app')).toBe('postgres://app:pa&code=[redacted]');
    expect(redactText('?password=ab</cd')).toBe('?password=[redacted]</cd');
    expect(redactText('(https://h/?token=a</b)')).toBe('(https://h/?token=[redacted]</b)');
  });

  it('masks every probe whole: the name and the separator stay, the rest is [redacted]', () => {
    expect(both('password=</x>secret')).toEqual(['password=[redacted]', 'password=[redacted]']);
    expect(both('pin=ab</cd')[1]).toBe('pin=[redacted]');
    expect(both('(iban=DE12)345')[1]).toBe('(iban=[redacted]');
    expect(redactText('retrying (password=hunter)2)')).toBe('retrying (password=[redacted]');
    expect(redactText('Authorization: Bearer abc</x>def')).toBe('Authorization: Bearer [redacted]');
    expect(redactText('Authorization: Bearer (a:b)c')).toBe('Authorization: Bearer [redacted]');
    expect(redactText('secret: <a:b>c')).toBe('secret: [redacted]');
    expect(redactText('{password: (a=b)SECRETTAIL}')).toBe('{password: [redacted]}');
    expect(redactText('Host=h;Password=ab</cd')).toBe('Host=h;Password=[redacted]');
    expect(redactText('?token=</a>')).toBe('?token=[redacted]');
    expect(redactText('x?authorization=Bearer abc</c')).toBe('x?authorization=Bearer [redacted]');
  });

  it('ends the value of a query at a closing tag and keeps a comma in code and state', () => {
    expect(redactText('<a>http://h/cb?code=abc</a>')).toBe('<a>http://h/cb?code=[redacted]</a>');
    expect(redactText('<a>http://h/cb?a=1&amp;token=abc</a>')).toBe('<a>http://h/cb?a=1&amp;token=[redacted]</a>');
    expect(redactText('(http://h/cb?a=1&amp;state=xyz)')).toBe('(http://h/cb?a=1&amp;state=[redacted])');
    expect(redactText('<http://h/cb?code=abc>')).toBe('<http://h/cb?code=[redacted]>');
    expect(redactText('http://h/cb?code=ab,cd)e')).toBe('http://h/cb?code=[redacted]');
    expect(redactText('http://h/cb?state=pa)ss')).toBe('http://h/cb?state=[redacted]');
  });

  it('masks a placeholder followed by more value, and keeps one that is the whole value', () => {
    expect(redactText('password=?)secret')).toBe('password=[redacted]');
    expect(redactText('password=?<secret')).toBe('password=[redacted]');
    expect(redactText('password=$1</td>')).toBe('password=[redacted]');
    expect(redactText('password = ?')).toBe('password = ?');
    expect(redactText('(password = ?)')).toBe('(password = ?)');
    expect(redactText('password=$1, other=2')).toBe('password=$1, other=2');
    expect(redactText('/x?token=?&a=1')).toBe('/x?token=?&a=1');
  });
});

describe('describeError: the code of an error', () => {
  const coded = (code: string | number) => Object.assign(new Error('failed'), { code });
  const redactor = new Redactor({ patterns: [/\bacme_live_\d+\b/] });

  it.each(['23505', 'ECONNREFUSED', 'ER_DUP_ENTRY', 'invalid_grant', 'ERR_HTTP_HEADERS_SENT', 1062])('keeps %s', (code) => {
    expect(describeError(coded(code), redactor)).toContain(`{"code":${JSON.stringify(code)}}`);
  });

  it('masks a secret in it, also in the code of a cause', () => {
    const text = describeError(
      Object.assign(new Error('outer', { cause: coded('postgres://app:hunter2@db/x') }), { code: 'acme_live_0123' }),
      redactor,
    );

    expect(text).toContain('{"code":"[redacted]"}');
    expect(text).toContain('{"code":"postgres://app:***@db/x"}');
  });

  it.each([
    ['user[password]=S3CRET', 'user[password]=[redacted]'],
    ['user%5Bapi%5D_key=S3CRET', 'user%5Bapi%5D_key=[redacted]'],
    ['x[ib]an: S3CRET', 'x[ib]an: [redacted]'],
  ])('masks the value under a name with brackets in it: %s', (code, shown) => {
    expect(describeError(coded(code), new Redactor({ keys: ['iban'] }))).toContain(`{"code":${JSON.stringify(shown)}}`);
  });

  it.each(['user[password]=', 'user[password]: ', 'user[password]="', '/x?user[code]='])(
    'keeps it when the message before it ends with %s',
    (message) => {
      const error = Object.assign(coded('ECONNREFUSED'), { stack: `Error: ${message}` });
      const text = describeError(Object.assign(new Error('outer', { cause: error }), { code: 23505 }), redactor);

      expect(text).toContain('"code":23505}');
      expect(text).toContain('"code":"ECONNREFUSED"}');
      expect(text).not.toContain('@@');
    },
  );

  it('cuts a very long one', () => {
    expect(describeError(coded('x'.repeat(200_000)), redactor).length).toBeLessThan(2 * MAX_ENTRY_BYTES);
  });
});

describe('describeError: an error whose fields cannot be read', () => {
  const boom = (): never => {
    throw new Error('unreadable');
  };
  const withGetter = (key: string, error: Error, enumerable = false) =>
    Object.defineProperty(error, key, { get: boom, enumerable, configurable: true });

  it.each(['stack', 'cause'])('describes it by class and message, masked, when reading %s throws', (key) => {
    const text = describeError(withGetter(key, new RangeError('refused password=hunter2')), new Redactor());

    expect(text).toBe('RangeError: refused password=[redacted]');
  });

  it('describes it by class and message when an enumerable property throws', () => {
    const text = describeError(withGetter('detail', new Error('refused token=abcdef'), true), new Redactor());

    expect(text).toBe('Error: refused token=[redacted]');
  });

  it('describes a value that is no error and has no string form', () => {
    const value = {
      toString: boom,
      get field() {
        return boom();
      },
    };

    expect(describeError(value, new Redactor())).toBe('an error: an error');
  });

  it('writes the constant for a value that is no error and whose toJSON throws', () => {
    expect(describeError({ toString: boom, toJSON: boom }, new Redactor())).toBe('"[unserializable]"');
  });
});

/** As pg-protocol builds it: all 16 fields of a server error are own properties, also the ones the server did not send. */
class DatabaseError extends Error {
  constructor(fields: Record<string, unknown> = {}) {
    super('null value in column "name" of relation "users" violates not-null constraint');
    Object.assign(this, {
      severity: 'ERROR',
      code: '23502',
      detail: 'Failing row contains (1, null, row-of-detail).',
      hint: 'See the table.',
      position: undefined,
      internalPosition: undefined,
      internalQuery: "insert into t(nocolumn, secret) values (1, 'row-of-query')",
      where: 'JSON data, line 1: {"bio":"row-of-where',
      schema: 'public',
      table: 'users',
      column: 'name',
      dataType: undefined,
      constraint: 'users_name_not_null',
      file: 'execMain.c',
      line: '2006',
      routine: 'ExecConstraints',
      ...fields,
    });
  }
}

describe('the row a Postgres error quotes', () => {
  const ROW = /row-of-/;
  const kept = {
    code: '23502',
    severity: 'ERROR',
    schema: 'public',
    table: 'users',
    column: 'name',
    constraint: 'users_name_not_null',
    hint: 'See the table.',
    routine: 'ExecConstraints',
  };
  const masked = { ...kept, detail: REDACTED, where: REDACTED, internalQuery: REDACTED };
  // A copy is a plain object: its `code` is a sensitive key like any other, only an error's own one stays.
  const maskedCopy = { ...masked, code: REDACTED };
  const fieldsOf = (error: Error): Record<string, unknown> => ({ ...(error as unknown as Record<string, unknown>) });

  it('masks detail, where and internalQuery in a log context, and keeps what names the failure', () => {
    const shown = new Redactor().log({ error: new DatabaseError() });

    expect(shown.error).toMatchObject({ type: 'DatabaseError', ...masked });
    expect(JSON.stringify(shown)).not.toMatch(ROW);
  });

  it('masks it in a list, in errors, in an own field and in a copy', () => {
    const redactor = new Redactor();
    const error = new DatabaseError();
    const shown = redactor.log({
      list: [error],
      aggregate: new AggregateError([new DatabaseError()], 'both failed'),
      wrapped: Object.assign(new Error('save failed'), { original: new DatabaseError() }),
      spread: { copy: fieldsOf(error) },
    });

    expect(shown).toMatchObject({
      list: [masked],
      aggregate: { aggregateErrors: [masked] },
      wrapped: { original: masked },
      spread: { copy: maskedCopy },
    });
    expect(JSON.stringify(shown)).not.toMatch(ROW);
    for (const copy of [fieldsOf(error), JSON.parse(JSON.stringify(fieldsOf(error))) as Record<string, unknown>]) {
      const top = redactor.log(copy);

      expect(top).toMatchObject(maskedCopy);
      expect(JSON.stringify(top)).not.toMatch(ROW);
    }
  });

  it('masks it in describeError, also of a cause', () => {
    for (const error of [new DatabaseError(), new Error('save failed', { cause: new DatabaseError() })]) {
      const text = describeError(error, new Redactor());

      expect(text).toContain('"detail":"[redacted]"');
      expect(text).toContain('"where":"[redacted]"');
      expect(text).toContain('"internalQuery":"[redacted]"');
      expect(text).toContain('"code":"23502"');
      expect(text).toContain('"constraint":"users_name_not_null"');
      expect(text).not.toMatch(ROW);
    }
  });

  it('masks it in value() for a copy of the error', () => {
    const shown = new Redactor().value({ copy: fieldsOf(new DatabaseError()) });

    expect(shown).toMatchObject({ copy: maskedCopy });
    expect(JSON.stringify(shown)).not.toMatch(ROW);
  });

  it('masks the error of pg-native', () => {
    // pg-native assigns the fields the server sent to a plain Error.
    const error = Object.assign(new Error('new row violates check constraint'), {
      severity: 'ERROR',
      code: '23514',
      detail: 'Failing row contains (1, row-of-detail).',
      where: 'COPY users, line 1: "row-of-where"',
      routine: 'ExecConstraints',
    });
    const shown = new Redactor().log({ error });

    expect(shown.error).toMatchObject({ type: 'Error', code: '23514', detail: REDACTED, where: REDACTED });
    expect(JSON.stringify(shown)).not.toMatch(ROW);
    expect(describeError(error, new Redactor())).toContain('"detail":"[redacted]"');
    expect(describeError(error, new Redactor())).not.toMatch(ROW);
  });

  it('masks it when the routine key is there without a value', () => {
    const shown = new Redactor().log({ error: new DatabaseError({ routine: undefined }) });

    expect(shown.error).toMatchObject({ code: '23502', detail: REDACTED, where: REDACTED, internalQuery: REDACTED });
    expect(JSON.stringify(shown)).not.toMatch(ROW);
  });

  it.each([
    ['nothing but a detail', {}],
    ['the code of a socket error', { code: 'ECONNREFUSED' }],
    ['a code like a SQLSTATE without a severity', { code: '23505' }],
    ['a severity and a code without a routine', { severity: 'ERROR', code: 'E1234' }],
    ['a SQLSTATE and a routine without a severity', { code: '23505', routine: 'x' }],
    ['a severity and a routine with a code that is no SQLSTATE', { severity: 'ERROR', code: 'ECONNREFUSED', routine: 'x' }],
    ['a severity and a routine with a code that is a number', { severity: 'ERROR', code: 23505, routine: 'x' }],
  ])("keeps a detail of the app's own: %s", (_name, fields) => {
    const redactor = new Redactor();
    const own = { ...fields, detail: 'the plan is full', where: 'billing' };
    const error = Object.assign(new Error('refused'), own);

    expect(redactor.log({ error }).error).toMatchObject(own);
    const readable = { detail: own.detail, where: own.where };

    expect(redactor.log({ copy: { ...own } }).copy).toMatchObject(readable);
    expect(redactor.value({ copy: { ...own } })).toMatchObject({ copy: readable });
    expect(describeError(error, redactor)).toContain('"detail":"the plan is full"');
  });

  it('does not write [redacted] for a detail the server did not send', () => {
    const redactor = new Redactor();

    for (const nothing of [undefined, null]) {
      const error = new DatabaseError({ detail: nothing, where: nothing, internalQuery: nothing });
      const shown = redactor.log({ error }).error as Record<string, unknown>;

      expect(shown).toMatchObject({ code: '23502', detail: nothing, where: nothing });
      expect(redactor.value({ copy: fieldsOf(error) })).toMatchObject({
        copy: { table: 'users', detail: nothing, where: nothing },
      });

      const text = describeError(error, redactor);

      expect(text).toContain('"code":"23502"');
      expect(text).not.toContain(REDACTED);
    }
  });

  it('leaves the error object as it is', () => {
    const redactor = new Redactor();
    const error = new DatabaseError();
    const before = fieldsOf(error);
    const hidden = { detail: REDACTED, where: REDACTED, internalQuery: REDACTED };

    expect(redactor.log({ error }).error).toMatchObject(hidden);
    expect(redactor.value({ copy: fieldsOf(error) })).toMatchObject({ copy: hidden });
    expect(describeError(error, redactor)).toContain('"detail":"[redacted]"');
    expect(describeError(error, redactor)).not.toMatch(ROW);
    expect(error).toMatchObject(before);
  });
});

describe('Redactor.log: a value with toJSON', () => {
  const thrower = (): never => {
    throw new Error('secret=s3cr3t');
  };
  const bad = { toJSON: thrower };
  const UNSERIALIZABLE = '[unserializable]';

  it('replaces only the value whose toJSON throws', () => {
    const shown = new Redactor().log({
      bad,
      object: { bad, kept: 1 },
      list: ['first', bad],
      map: new Map<string, unknown>([
        ['bad', bad],
        ['kept', 2],
      ]),
      kept: 'yes',
    });

    expect(shown).toEqual({
      bad: UNSERIALIZABLE,
      object: { bad: UNSERIALIZABLE, kept: 1 },
      list: ['first', UNSERIALIZABLE],
      map: { bad: UNSERIALIZABLE, kept: 2 },
      kept: 'yes',
    });
  });

  it('keeps type, message, stack and the other fields of an error with such a field', () => {
    const error = Object.assign(new RangeError('refused'), { service: bad, userId: 7 });
    const shown = new Redactor().log({ error, wrapped: new Error('outer', { cause: { service: bad, userId: 8 } }) });

    expect(shown.error).toMatchObject({
      type: 'RangeError',
      message: 'refused',
      stack: expect.stringContaining('RangeError: refused'),
      service: UNSERIALIZABLE,
      userId: 7,
    });
    expect(shown.wrapped).toMatchObject({ message: 'outer', cause: { service: UNSERIALIZABLE, userId: 8 } });
  });

  it('redacts what toJSON returns', () => {
    const redactor = new Redactor().addPatterns(/order-\d+/);
    const shown = redactor.log({
      user: { toJSON: () => ({ password: 'x', code: 'y', target: 'postgres://app:pw@db/shop', note: 'order-42', name: 'Ada' }) },
      row: {
        toJSON: () => ({ severity: 'ERROR', code: '23505', routine: 'x', detail: 'd', where: 'w', internalQuery: 'q' }),
      },
    });

    expect(shown.user).toEqual({
      password: REDACTED,
      code: REDACTED,
      target: 'postgres://app:***@db/shop',
      note: REDACTED,
      name: 'Ada',
    });
    // A copy of a Postgres error that a toJSON returns is judged like any other.
    expect(shown.row).toMatchObject({ detail: REDACTED, where: REDACTED, internalQuery: REDACTED });
  });

  it('runs toJSON once, with the key JSON gives it', () => {
    const calls: unknown[][] = [];
    const counted = {
      toJSON: (...given: unknown[]) => {
        calls.push(given);

        return 'seen';
      },
    };
    const itself = {
      kept: 1,
      toJSON() {
        calls.push(['itself']);

        return this;
      },
    };
    const callable = Object.assign(() => undefined, { toJSON: counted.toJSON });
    const shown = new Redactor().log({ field: counted, list: [0, counted], itself, callable, set: new Set([counted]) });

    expect(shown).toEqual({ field: 'seen', list: [0, 'seen'], itself: { kept: 1 }, callable: 'seen', set: ['seen'] });
    expect(calls).toEqual([['field'], ['1'], ['itself'], ['callable'], ['0']]);
    expect(JSON.stringify(shown)).toBe('{"field":"seen","list":[0,"seen"],"itself":{"kept":1},"callable":"seen","set":["seen"]}');
    expect(calls).toHaveLength(5);
  });

  it('gives the toJSON of a field, a cause and an item of an error the key JSON gives it', () => {
    const keys: unknown[] = [];
    const counted = {
      toJSON: (key: string) => {
        keys.push(key);

        return 'seen';
      },
    };
    const shown = new Redactor().log({
      error: Object.assign(new Error('refused', { cause: counted }), { field: counted }),
      aggregate: new AggregateError([counted], 'both failed'),
    });

    expect(shown).toMatchObject({ error: { cause: 'seen', field: 'seen' }, aggregate: { aggregateErrors: ['seen'] } });
    expect(keys).toEqual(['cause', 'field', '0']);
  });

  it('leaves out a function that toJSON returns, as JSON does', () => {
    const inner = Object.assign(() => undefined, { toJSON: () => ({ password: 'hunter2' }) });
    const outer = { toJSON: () => inner };
    const shown = new Redactor().log({ n: { a: outer }, list: [outer] });

    expect(shown).toEqual({ n: { a: undefined }, list: [undefined] });
    expect(JSON.stringify(shown)).toBe('{"n":{},"list":[null]}');
  });

  it('ends a function with a toJSON below six levels as […]', () => {
    const callable = Object.assign(() => undefined, { toJSON: () => 'seen' });
    const shown = new Redactor().log({ a: { b: { c: { d: { e: { f: { g: callable } } } } } } });

    expect(JSON.stringify(shown)).toBe('{"a":{"b":{"c":{"d":{"e":{"f":{"g":"[…]"}}}}}}}');
  });

  it('redacts what the toJSON of a buffer or a typed array of the app returns', () => {
    const returned = () => ({ password: 'hunter2', size: 2 });
    const shown = new Redactor().log({
      buffer: Object.assign(Buffer.from('ab'), { toJSON: returned }),
      typed: Object.assign(new Uint8Array(2), { toJSON: returned }),
      raw: Object.assign(new ArrayBuffer(2), { toJSON: returned }),
    });
    const masked = { password: REDACTED, size: 2 };

    expect(shown).toEqual({ buffer: masked, typed: masked, raw: masked });
  });

  it('replaces a buffer whose own toJSON throws or cannot be read', () => {
    const unread = Object.defineProperty(new Uint8Array(1), 'toJSON', { get: thrower });
    const shown = new Redactor().log({ buffer: Object.assign(Buffer.from('ab'), { toJSON: thrower }), unread, kept: 1 });

    expect(shown).toEqual({ buffer: UNSERIALIZABLE, unread: UNSERIALIZABLE, kept: 1 });
  });

  it('writes the indices of a buffer whose own toJSON returns itself, as JSON does', () => {
    const buffer = Object.assign(Buffer.from('ab'), {
      toJSON() {
        return this;
      },
    });

    expect(JSON.stringify(new Redactor().log({ buffer }))).toBe('{"buffer":{"0":97,"1":98}}');
  });

  it('masks a string the toJSON of a cause or an aggregated item returns as text', () => {
    const quoting = { toJSON: () => 'connect password=hunter2' };
    const shown = new Redactor().log({
      error: new Error('outer', { cause: quoting }),
      aggregate: new AggregateError([quoting], 'both failed'),
    });

    expect(shown).toMatchObject({
      error: { cause: 'connect password=[redacted]' },
      aggregate: { aggregateErrors: ['connect password=[redacted]'] },
    });
  });

  it('writes the fields of an error with a toJSON of its own, which is neither run nor copied', () => {
    const toJSON = vi.fn(() => ({ password: 'hunter2' }));
    const shown = new Redactor().log({ error: Object.assign(new RangeError('refused'), { toJSON, userId: 7 }) });

    expect(shown.error).toMatchObject({ type: 'RangeError', message: 'refused', userId: 7 });
    expect(shown.error).not.toHaveProperty('toJSON');
    expect(JSON.stringify(shown)).not.toContain('hunter2');
    expect(toJSON).not.toHaveBeenCalled();
  });

  it('does not run the toJSON of the class of an error', () => {
    const toJSON = vi.fn(() => ({ password: 'hunter2' }));

    class Refused extends Error {
      toJSON() {
        return toJSON();
      }
    }
    const shown = new Redactor().log({ error: new Refused('refused') });

    expect(shown.error).toMatchObject({ type: 'Refused', message: 'refused' });
    expect(JSON.stringify(shown)).not.toContain('hunter2');
    expect(toJSON).not.toHaveBeenCalled();
  });

  it('runs no code of a boxed primitive, and replaces only the date whose valueOf throws', () => {
    const boom = () => {
      throw new Error('secret=s3cr3t');
    };
    const shown = new Redactor().log({
      text: Object.assign(Object('abc'), { toString: boom, valueOf: boom }),
      count: Object.assign(Object(5), { toString: boom, valueOf: boom }),
      at: Object.assign(new Date(0), { valueOf: boom }),
      keep: 1,
    });

    expect(JSON.stringify(shown)).toBe('{"text":"abc","count":5,"at":"[unserializable]","keep":1}');
  });

  it('runs the own toISOString of a date once and replaces the date alone when it throws', () => {
    const toISOString = vi.fn(() => 'noon');
    const shown = new Redactor().log({
      at: Object.assign(new Date(0), { toISOString }),
      broken: Object.assign(new Date(0), { toISOString: thrower }),
      kept: 1,
    });

    // By type first: a date in a failed comparison would be formatted through the very method under test.
    expect(typeof shown.at).toBe('string');
    expect(typeof shown.broken).toBe('string');
    expect(shown).toEqual({ at: 'noon', broken: UNSERIALIZABLE, kept: 1 });
    expect(toISOString).toHaveBeenCalledTimes(1);
  });

  it('redacts what a Date subclass or a date with its own toJSON returns', () => {
    class Stamp extends Date {
      override toJSON(): string {
        return { password: 'hunter2' } as unknown as string;
      }
    }
    const own = Object.assign(new Date(0), { toJSON: () => ({ password: 'hunter2' }) });
    const shown = new Redactor().log({ stamp: new Stamp(0), own });

    // The serialized text: comparing the objects would call a date's `toJSON`.
    expect(JSON.stringify(shown)).toBe('{"stamp":{"password":"[redacted]"},"own":{"password":"[redacted]"}}');
  });

  it('survives a toJSON getter that throws, a cycle and a throwing toJSON inside the result', () => {
    const cycle: Record<string, unknown> = {};

    cycle.toJSON = () => ({ again: cycle });
    const shown = new Redactor().log({
      getter: {
        get toJSON(): never {
          return thrower();
        },
      },
      cycle,
      inner: { toJSON: () => ({ bad, kept: 1 }) },
      unread: {
        toJSON: () => ({
          get x(): never {
            return thrower();
          },
        }),
      },
      gone: { toJSON: () => undefined },
    });

    expect(shown).toMatchObject({ getter: UNSERIALIZABLE, inner: { bad: UNSERIALIZABLE, kept: 1 }, unread: UNSERIALIZABLE });
    expect(shown.gone).toBeUndefined();
    expect(JSON.stringify(shown.cycle)).toContain('"[…]"');
    expect(JSON.stringify(shown)).not.toContain('s3cr3t');
  });

  it('leaves a Date and a Buffer as they are', () => {
    const date = new Date(0);
    const buffer = Buffer.from('ab');
    const shown = new Redactor().log({ date, buffer, invalid: new Date(Number.NaN) });

    expect(shown.date).toBe(date);
    expect(shown.buffer).toBe(buffer);
    expect(JSON.stringify(shown)).toBe(
      '{"date":"1970-01-01T00:00:00.000Z","buffer":{"type":"Buffer","data":[97,98]},"invalid":null}',
    );
  });

  it('describeError keeps the other fields of such an error', () => {
    const text = describeError(Object.assign(new Error('refused'), { service: bad, userId: 7 }), new Redactor());

    expect(text).toContain('{"service":"[unserializable]","userId":7}');
    expect(text).not.toContain('s3cr3t');
  });

  it('still throws for a getter that throws on an object without toJSON', () => {
    const unread = {
      get x(): never {
        return thrower();
      },
    };

    expect(() => new Redactor().log({ unread })).toThrow('secret=s3cr3t');
  });
});

describe('Redactor.log: how many values one call writes', () => {
  const CUT = '[…]';
  const LIMIT = 20_000;

  /** The values below `value`, and how many of them are the cut mark. */
  function counted(value: unknown): { values: number; cuts: number } {
    let values = 0;
    let cuts = 0;
    const walk = (item: unknown): void => {
      if (item === null || typeof item !== 'object' || item instanceof Date) return;
      for (const entry of Object.values(item)) {
        if (entry === CUT) cuts++;
        else values++;
        walk(entry);
      }
    };

    walk(value);

    return { values, cuts };
  }

  /** 100 objects that each refer to all of them. */
  function graph(toJSON?: () => void): Record<string, unknown>[] {
    const all: Record<string, unknown>[] = [];

    for (let id = 0; id < 100; id++) {
      const node: Record<string, unknown> = { id };

      if (toJSON)
        node.toJSON = () => {
          toJSON();

          return { id, near: all };
        };
      else node.near = all;
      all.push(node);
    }

    return all;
  }

  /** A `Set` that yields without end (bounded here, so a missing limit fails and does not hang). */
  function endless<T extends object>(collection: T, item: (index: number) => unknown): { collection: T; read: () => number } {
    let read = 0;

    Object.defineProperty(collection, Symbol.iterator, {
      *value() {
        while (read < 100_000) yield item(read++);
      },
    });

    return { collection, read: () => read };
  }

  it('bounds a graph of objects with a toJSON, and how often that runs', () => {
    const toJSON = vi.fn();
    const shown = new Redactor().log({ graph: graph(toJSON) });
    const line = JSON.stringify(shown);

    expect(counted(shown).values).toBeGreaterThan(10_000);
    expect(counted(shown).values).toBeLessThanOrEqual(LIMIT);
    expect(toJSON.mock.calls.length).toBeLessThanOrEqual(LIMIT);
    expect(line.length).toBeLessThan(1024 * 1024);
    expect(line).toContain(CUT);
  });

  it('bounds a graph of plain objects that refer to each other', () => {
    const shown = new Redactor().log({ graph: graph() });
    const line = JSON.stringify(shown);

    expect(counted(shown).values).toBeGreaterThan(10_000);
    expect(counted(shown).values).toBeLessThanOrEqual(LIMIT);
    expect(line.length).toBeLessThan(1024 * 1024);
    expect(line).toContain(CUT);
  });

  it('keeps the siblings of a graph that comes before them, and the error with its own fields', () => {
    const shown = new Redactor().log({
      graph: graph(),
      userId: 7,
      at: new Date(0),
      id: { toJSON: () => 'u-7' },
      error: Object.assign(new RangeError('refused'), { code: '23505' }),
    });

    expect(counted(shown).values).toBeLessThanOrEqual(LIMIT);
    expect(Object.keys(shown)).toEqual(['graph', 'userId', 'at', 'id', 'error']);
    expect(shown).toMatchObject({
      userId: 7,
      at: new Date(0),
      id: 'u-7',
      error: { type: 'RangeError', message: 'refused', stack: expect.stringContaining('RangeError: refused'), code: '23505' },
    });
  });

  it('takes the places of a list and of the fields of an error before it walks into the first of them', () => {
    const redactor = new Redactor();
    const list = redactor.log({ list: [graph(), 'after'] });
    const error = redactor.log({ error: Object.assign(new Error('refused'), { graph: graph(), code: '23505' }) });

    expect(list).toMatchObject({ list: [expect.anything(), 'after'] });
    expect(error).toMatchObject({ error: { code: '23505' } });
  });

  it('keeps the keys beside an error with a large field of its own', () => {
    const shown = new Redactor().log({
      error: Object.assign(new RangeError('refused'), { graph: graph(), code: '23505' }),
      userId: 7,
      order: { id: 3 },
    });

    expect(shown).toMatchObject({
      error: { type: 'RangeError', message: 'refused', stack: expect.stringContaining('refused'), code: '23505' },
      userId: 7,
      order: CUT,
    });
  });

  it('writes an error that is the last of 30,000 keys, and keeps the order of the others', () => {
    const context: Record<string, unknown> = {};

    for (let index = 0; index < 30_000; index++) context[`k${index}`] = index;
    context.error = Object.assign(new RangeError('refused'), { code: '23505' });
    const shown = new Redactor().log(context);
    const keys = Object.keys(shown);

    // The head only: the other keys took every place, so none is left for the error's own fields.
    expect(shown.error).toMatchObject({ type: 'RangeError', message: 'refused', stack: expect.stringContaining('refused') });
    expect(shown[CUT]).toBe(CUT);
    expect(keys.length).toBeLessThanOrEqual(LIMIT + 1);
    expect(keys.slice(0, 3)).toEqual(['k0', 'k1', 'k2']);
    expect(keys.slice(-2)).toEqual(['error', CUT]);
  });

  it('gives a second error its type, message and stack when the first used up everything', () => {
    const shown = new Redactor().log({
      first: Object.assign(new Error('one'), { graph: graph() }),
      second: Object.assign(new TypeError('two'), { detailOfIt: 1 }),
    });

    expect(shown.second).toMatchObject({ type: 'TypeError', message: 'two', stack: expect.stringContaining('TypeError: two') });
  });

  it('writes 1,000 rows of 18 fields and 19,000 ids whole', () => {
    const row = (id: number) => Object.fromEntries(Array.from({ length: 18 }, (_, field) => [`f${field}`, id]));
    const redactor = new Redactor();
    const rows = redactor.log({ rows: Array.from({ length: 1000 }, (_, id) => row(id)) });
    const ids = redactor.log({ ids: Array.from({ length: 19_000 }, (_, id) => id) });

    expect(counted(rows)).toEqual({ values: 1 + 1000 + 18_000, cuts: 0 });
    expect(counted(ids)).toEqual({ values: 1 + 19_000, cuts: 0 });
  });

  it.each([
    ['a list', (ids: number[]) => ids],
    ['a set', (ids: number[]) => new Set(ids)],
  ])('ends %s of 30,000 ids with one mark', (_, make) => {
    const shown = new Redactor().log({ ids: make(Array.from({ length: 30_000 }, (_unused, id) => id)) }) as { ids: unknown[] };

    // One value of the 20,000 is the list itself.
    expect(shown.ids).toHaveLength(LIMIT);
    expect(shown.ids.slice(-2)).toEqual([LIMIT - 2, CUT]);
  });

  it('ends a map of 30,000 entries with one mark', () => {
    const map = new Map(Array.from({ length: 30_000 }, (_, id) => [`k${id}`, id]));
    const shown = new Redactor().log({ map }) as { map: Record<string, unknown> };

    expect(Object.keys(shown.map)).toHaveLength(LIMIT);
    expect(shown.map[CUT]).toBe(CUT);
    expect(shown.map[`k${LIMIT - 2}`]).toBe(LIMIT - 2);
  });

  it('counts the entries of a map whose keys become the same text', () => {
    let read = 0;

    class Counted extends Map<object, number> {
      override *[Symbol.iterator](): MapIterator<[object, number]> {
        for (const entry of super[Symbol.iterator]()) {
          read++;
          yield entry;
        }
      }
    }

    const shared = new Counted(Array.from({ length: 5_000 }, (_, index) => [{}, index]));
    const shown = new Redactor().log({ rows: Array.from({ length: 100 }, () => ({ shared })) });

    // Read four times, then there is no room left.
    expect(read).toBe(20_000);
    expect(shown.rows).toHaveLength(100);
    expect(JSON.stringify(shown)).toContain('{"shared":{"[object Object]":4999}}');
  });

  it('reads an endless set only as far as it writes it', () => {
    const set = endless(new Set<unknown>(), (index) => index);
    const shown = new Redactor().log({ set: set.collection }) as { set: unknown[] };

    expect(set.read()).toBeLessThanOrEqual(LIMIT);
    expect(shown.set.at(-1)).toBe(CUT);
  });

  it('hides the row of a Postgres error copied into a map, wherever the limit cuts the map', () => {
    const redactor = new Redactor();
    const row = new Map([
      ['severity', 'ERROR'],
      ['code', '23505'],
      ['detail', 'S3CRET-MARK'],
      ['routine', '_bt_check_unique'],
    ]);

    // From room for all four fields down to room for none.
    for (let pad = 19_990; pad <= 19_999; pad++) {
      const shown = redactor.log({ pad: Array<number>(pad).fill(0), row });

      expect(JSON.stringify(shown)).not.toContain('S3CRET-MARK');
      if (pad <= 19_994) expect(shown.row).toHaveProperty('detail', REDACTED);
    }
  });

  it('does not look at a value it hides', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});

    revoke();

    expect(new Redactor().log({ password: proxy, a: 1 })).toEqual({ password: REDACTED, a: 1 });
  });

  it('writes no more than ten of 20,000 errors directly in the context once nothing is left', () => {
    const context = Object.fromEntries(
      Array.from({ length: 20_000 }, (_, id) => [`e${id}`, new Error(`row ${id}`, { cause: new Error('refused') })]),
    );
    const shown = new Redactor().log(context);

    expect(Object.values(shown).filter((value) => value !== CUT)).toHaveLength(10);
    expect(JSON.stringify(shown).length).toBeLessThan(4 * 1024 * 1024);
  });

  it('keeps the errors of an aggregate beside a field of its own with their name', () => {
    const error = Object.assign(new AggregateError([new Error('a')], 'm'), { aggregateErrors: 'own' });

    expect(new Redactor().log({ error })).toMatchObject({ error: { aggregateErrors: [{ message: 'a' }] } });
  });

  it('counts an error as many values: an aggregate of 5,000 keeps its head and about 750 of them', () => {
    const errors = Array.from({ length: 5000 }, (_, index) => new Error(`row ${index} refused`));
    const shown = new Redactor().log({ error: Object.assign(new AggregateError(errors, 'all failed'), { code: 'EBULK' }) });
    const error = shown.error as { message: string; code: string; aggregateErrors: unknown[] };
    const written = error.aggregateErrors.filter((item) => item !== CUT);

    expect(error).toMatchObject({ type: 'AggregateError', message: 'all failed', code: 'EBULK' });
    // 19,999 places: 20 for the aggregate, 1 for its code, 5,000 for the list; the other 14,978 are room for 749 errors.
    expect(written).toHaveLength(749);
    expect(error.aggregateErrors.at(-1)).toBe(CUT);
    expect(JSON.stringify(shown).length).toBeLessThan(4 * 1024 * 1024);
  });

  it('counts the causes an error names', () => {
    const chain = (name: number) =>
      new Error(`a${name}`, { cause: new Error('b', { cause: new Error('c', { cause: new Error('d') }) }) });
    const shown = new Redactor().log({ list: Array.from({ length: 1000 }, (_, index) => chain(index)) });

    // 1,000 places are taken by the list; each error then costs 80 of the other 18,999.
    expect((shown.list as unknown[]).filter((item) => item !== CUT)).toHaveLength(238);
  });

  it('never writes a secret, before, at or after the limit', () => {
    const secret = 'S3CRET-MARK';
    const row = () => ({
      password: secret,
      url: `postgres://app:${secret}@db/shop`,
      pg: { severity: 'ERROR', code: '23505', routine: 'x', detail: secret },
    });
    // Every offset of the limit within a row: the rows are walked one after another, so one of them is cut in the middle.
    const rows = Array.from({ length: 6000 }, row);
    const redactor = new Redactor();

    for (let pad = 0; pad < 10; pad++) {
      const error = Object.assign(new Error('refused'), row().pg, { password: secret });
      const shown = redactor.log({
        pad: Array.from({ length: pad }, () => 1),
        rows,
        set: new Set(rows),
        map: new Map([['a', row()]]),
        deep: { list: [row()], again: row() },
        error,
      });
      const line = JSON.stringify(shown);

      expect(line).toContain(CUT);
      expect(line).toContain('app:***@db/shop');
      expect(line).not.toContain(secret);
    }
  });

  it('returns no object, list, map or error as it is once the limit is reached', () => {
    const secret = { password: 'S3CRET-MARK' };
    const late = {
      object: secret,
      list: [secret],
      set: new Set([secret]),
      map: new Map([['a', secret]]),
      error: Object.assign(new Error('late'), secret),
    };
    const shown = new Redactor().log({
      // The places of the list are all taken before the graph is walked: what comes after it is reached with nothing left.
      holder: [graph(), ...Object.values(late)],
      second: Object.assign(new AggregateError([secret], 'two', { cause: secret }), late),
    });

    expect(JSON.stringify(shown)).not.toContain('S3CRET-MARK');
    expect((shown.holder as unknown[]).slice(1)).toEqual([CUT, CUT, CUT, CUT, CUT]);
    expect(shown.second).toMatchObject({ message: 'two' });
  });

  it('writes a second error with its containers as marks once nothing is left', () => {
    const secret = { password: 'S3CRET-MARK' };
    const shown = new Redactor().log({
      first: Object.assign(new Error('one'), { graph: graph() }),
      second: Object.assign(new AggregateError([secret], 'two', { cause: secret }), { object: secret }),
    });

    expect(shown.second).toMatchObject({ message: 'two', aggregateErrors: CUT, cause: CUT, [CUT]: CUT });
    expect(JSON.stringify(shown)).not.toContain('S3CRET-MARK');
  });

  it('gives each call its own limit, also a call made by a toJSON during the walk', () => {
    const redactor = new Redactor();
    const ids = Array.from({ length: 19_000 }, (_, id) => id);
    let inner: Record<string, unknown> = {};
    const shown = redactor.log({
      logs: {
        toJSON: () => {
          inner = redactor.log({ ids });

          return 'done';
        },
      },
      ids,
    });

    expect(counted(shown).cuts).toBe(0);
    expect(counted(inner).cuts).toBe(0);
    expect(counted(redactor.log({ ids })).cuts).toBe(0);
  });

  it('describeError keeps message and stack of an error with a graph as its field', () => {
    const text = describeError(Object.assign(new RangeError('refused'), { graph: graph(), code: '23505' }), new Redactor());

    expect(text).toContain('RangeError: refused\n    at ');
    expect(text.length).toBeLessThan(1024 * 1024);
  });

  it('describeError keeps the code of an error behind a field that reaches the limit', () => {
    // Short enough as text to stay below the 64 KiB a stored error is cut at.
    const many = Array.from({ length: 30_000 }, () => 0);
    const text = describeError(Object.assign(new RangeError('refused'), { many, code: '23505' }), new Redactor());

    expect(text).toContain('RangeError: refused\n    at ');
    expect(text).toContain('"code":"23505"');
    expect(text).toContain(CUT);
  });
});

describe('a name with brackets', () => {
  const NAMES = [
    'user[api]_key',
    'user[session]_id',
    'x[sms]_code',
    'x[p]assword',
    'api[]_key',
    'user[api]]_key',
    'api]_key',
    'x[o]tp',
    'user[code]',
    'user[code]x',
    'user[otp]',
    'user[auth]',
  ];
  const READABLE = [
    'a[api][key]',
    'a[session][id]',
    'user[zip_code]',
    'user[zip]_code',
    'user[status]_code',
    'links[0][url]',
    'items[0][title]',
    'user[footprint]',
    'user[foo]tprint',
    'address[state]',
    'user[author]',
    'tags[]',
    'a[b][]',
  ];
  // The names of the issue, and one well-formed name of each kind.
  const SENT = ['user[api]_key', 'user[session]_id', 'x[sms]_code', 'x[p]assword', 'user[password]', 'user[code]'];
  // `code` counts in text only in a query and before a JSON quote, as it does without brackets.
  const IN_TEXT = SENT.filter((name) => name !== 'user[code]');

  it.each(NAMES)('hides the value under %s, as a key at any depth', (name) => {
    const redactor = new Redactor();
    const secret = { [name]: 'S3CRET' };
    const hidden = { [name]: REDACTED };

    expect(redactor.isSensitive(name)).toBe(true);
    expect(redactor.value({ a: [secret] })).toEqual({ a: [hidden] });
    expect(redactor.log({ list: [secret] })).toEqual({ list: [hidden] });
    expect(redactor.log({ map: new Map([[name, 'S3CRET']]) })).toEqual({ map: hidden });
    expect(redactor.log({ error: Object.assign(new Error('x'), secret) }).error).toMatchObject(hidden);
    expect(describeError(Object.assign(new Error('x'), secret), redactor)).toContain(`{"${name}":"[redacted]"}`);
    expect(redactor.headers(secret)).toEqual(hidden);
  });

  it.each(READABLE)('keeps the value under %s readable', (name) => {
    const redactor = new Redactor();

    expect(redactor.value({ [name]: 'seen' })).toEqual({ [name]: 'seen' });
    expect(redactor.url(`/x?${name}=seen&b=1`)).toBe(`/x?${name}=seen&b=1`);
    expect(redactor.text(`${name}=seen {"${name}":"seen"}`)).toBe(`${name}=seen {"${name}":"seen"}`);
  });

  it.each(SENT)('masks %s in a URL, raw and percent-encoded', (name) => {
    const redactor = new Redactor();
    const encoded = String(new URLSearchParams([[name, '']])).slice(0, -1);

    for (const sent of [name, encoded, encoded.toLowerCase()]) {
      const masked = `${sent}=[redacted]&b=1`;

      expect(redactor.url(`/x?${sent}=S3CRET&b=1`)).toBe(`/x?${masked}`);
      expect(redactor.queryText(`${sent}=S3CRET&b=1`)).toBe(masked);
      expect(redactor.headers({ referer: `https://h/x?${sent}=S3CRET&b=1` })).toEqual({ referer: `https://h/x?${masked}` });
      expect(redactor.text(`GET /x?a=1&amp;${sent}=S3CRET`)).toBe(`GET /x?a=1&amp;${sent}=[redacted]`);
    }

    expect(redactor.value(new URLSearchParams(`${encoded}=S3CRET&b=1`))).toBe(`${encoded}=[redacted]&b=1`);
    expect(redactor.log({ query: new URLSearchParams(`${encoded}=S3CRET&b=1`) })).toEqual({
      query: `${encoded}=[redacted]&b=1`,
    });
    expect(redactor.log({ at: new URL(`https://h/x?${encoded}=S3CRET&b=1`) })).toEqual({
      at: `https://h/x?${encoded}=[redacted]&b=1`,
    });
  });

  it.each(IN_TEXT)('masks %s in text', (name) => {
    const redactor = new Redactor();

    expect(redactor.text(`${name}=S3CRET b`)).toBe(`${name}=[redacted] b`);
    expect(redactor.text(`${name}: S3CRET, b`)).toBe(`${name}: [redacted], b`);
    expect(redactor.text(JSON.stringify({ [name]: 'a b c', d: 1 }))).toBe(`{"${name}":"[redacted]","d":1}`);
    expect(redactor.text(JSON.stringify({ error: JSON.stringify({ [name]: 'x y' }) }))).toBe(
      JSON.stringify({ error: JSON.stringify({ [name]: REDACTED }) }),
    );
    expect(redactor.text(`{ '${name}': 'a b c' }`)).toBe(`{ '${name}': '[redacted]' }`);
    expect(redactor.text(`${name}="a b c" d`)).toBe(`${name}="[redacted]" d`);
    expect(redactor.text(`${name}: Bearer abc.def`)).toBe(`${name}: Bearer [redacted]`);
    for (const placeholder of [`${name} = ?`, `${name} = $1`, `/x?${name}=?`])
      expect(redactor.text(placeholder)).toBe(placeholder);
  });

  it('counts `code` before a JSON quote, as without brackets', () => {
    expect(redactText('{"user[code]":"S3CRET"}')).toBe('{"user[code]":"[redacted]"}');
  });

  it('masks the whole password hash under a name with brackets', () => {
    expect(redactText(`user[password]: ${HASH}`)).toBe('user[password]: [redacted]');
  });

  it('finds a name inside the value of a harmless one', () => {
    expect(redactText('/x?next=/y?user[password]=abc&b=1')).toBe('/x?next=/y?user[password]=[redacted]&b=1');
    expect(redactText('arr[1]="user[password]=abc" x')).toBe('arr[1]="user[password]=[redacted]" x');
  });

  it('keeps the markup after a masked link', () => {
    expect(redactText('https://h/?user[password]=ab</a> z')).toBe('https://h/?user[password]=[redacted]</a> z');
    expect(redactText('(https://h/?user[password]=ab)')).toBe('(https://h/?user[password]=[redacted])');
  });

  it('leaves log text with brackets as it is', () => {
    for (const text of [
      '[auth]: user logged in',
      'Loading [session]: ok',
      '][token]: retrying',
      '[[a]][auth]: user logged in',
      '[expired token]: retrying',
      'exit[code]: 1',
      'sshd[1234]: Failed',
      'error[E0308]: mismatched',
      'http://[::1]:3000/x',
    ])
      expect(redactText(text)).toBe(text);
  });

  it('masks an added name cut by brackets', () => {
    const redactor = new Redactor({ keys: ['iban', 'pin'] });

    for (const name of ['x[ib]an', 'user[iban]', 'iban[]', 'x[p]in']) {
      expect(redactor.isAddedKey(name), name).toBe(true);
      expect(redactor.value({ [name]: 'S3CRET' })).toEqual({ [name]: REDACTED });
      expect(redactor.url(`/x?${name}=S3CRET&b=1`)).toBe(`/x?${name}=[redacted]&b=1`);
      expect(redactor.queryText(`${name}=S3CRET&b=1`)).toBe(`${name}=[redacted]&b=1`);
      expect(redactor.text(`${name}=S3CRET b`)).toBe(`${name}=[redacted] b`);
      expect(redactor.text(`${name}: S3CRET b`)).toBe(`${name}: [redacted] b`);
    }

    expect(new Redactor({ keys: ['x[y]'] }).isAddedKey('x[y]')).toBe(true);
    expect(new Redactor({ keys: ['x[y]'] }).text('x[y]=S3CRET')).toBe('x[y]=[redacted]');
    expect(new Redactor().isSensitive('x[p]in')).toBe(false);
    expect(new Redactor().text('x[p]in=12')).toBe('x[p]in=12');
  });

  it.each([
    ['app[auth]: password: hunter2'],
    ['app[auth]: password="correct horse"'],
    ['app[token]:\npassword: hunter2'],
    ['app[auth]: iban: hunter2'],
  ])('does not swallow the name after a sensitive tag: %j', (text) => {
    expect(new Redactor({ keys: ['iban'] }).text(text)).not.toMatch(/hunter2|correct|horse/);
  });

  it('loses the value of a name whose start `Bearer` took', () => {
    for (const redactor of [new Redactor(), new Redactor({ keys: ['iban'] })])
      expect(redactor.text('Bearer a[token]=S3CRET b')).toBe('Bearer [redacted][token]=[redacted] b');
    expect(redactText('Bearer a[token]=S3CRET b')).toBe('Bearer [redacted][token]=[redacted] b');
  });

  it('takes a `code` in a query as far as without brackets, also after a `;`', () => {
    expect(redactText('/x?user[code]=ab,hunter2&b=1')).toBe('/x?user[code]=[redacted]&b=1');
    expect(redactText('/x?a=1;user[code]=ab;c}d')).toBe('/x?a=1;user[code]=[redacted]');
    expect(new Redactor().queryText('user[code]=ab,hunter2&b=1')).toBe('user[code]=[redacted]&b=1');
    expect(redactText('Host=h;user[zip_code]=12')).toBe('Host=h;user[zip_code]=12');
  });

  it('takes the rest of a value whose start a pattern of the app masked', () => {
    const redactor = new Redactor({ patterns: [/\d{6}/] });

    for (const [text, expected] of [
      ['user[password]=123456hunter2', 'user[password]=[redacted]'],
      ['user[password]: Bearer 123456hunter2', 'user[password]: Bearer [redacted]'],
      ['/x?user[password]=123456hunter2&b=1', '/x?user[password]=[redacted]&b=1'],
    ] as const) {
      expect(redactor.text(text)).toBe(expected);
      expect(redactor.text(expected)).toBe(expected);
    }
  });

  it('takes a `code` behind a `#`', () => {
    expect(redactText('/cb#user[code]=S3CRET')).toBe('/cb#user[code]=[redacted]');
  });

  it('hides an added `code` wherever it stands', () => {
    const redactor = new Redactor({ keys: ['code'] });

    expect(redactor.text('user[code]=S3CRET b')).toBe('user[code]=[redacted] b');
    expect(redactor.text('user[code]: S3CRET')).toBe('user[code]: [redacted]');
  });

  it.each([
    ['Invalid body [user[password]=hunter2, b=1]', 'Invalid body [user[password]=[redacted], b=1]'],
    ['[info]user[password]=hunter2', '[info]user[password]=[redacted]'],
    ['[user[iban]=hunter2]', '[user[iban]=[redacted]'],
    ['[a][b]user[password]: hunter2', '[a][b]user[password]: [redacted]'],
    ['run --user[password]=S3CRET b', 'run --user[password]=[redacted] b'],
    ['-user[password]: S3CRET', '-user[password]: [redacted]'],
    ['/x?[password]=S3CRET&b=1', '/x?[password]=[redacted]&b=1'],
    ['a[token]="x b[token]=y" z', 'a[token]="[redacted]" z'],
  ])('reads the name in %j', (text, expected) => {
    expect(new Redactor({ keys: ['iban'] }).text(text)).toBe(expected);
  });

  it.each([
    ['user[$token]=S3CRET b', 'user[$token]=[redacted] b'],
    ['{"user[schlüssel_token]":"S3CRET"}', '{"user[schlüssel_token]":"[redacted]"}'],
    ['schlüssel[password]=S3CRET', 'schlüssel[password]=[redacted]'],
  ])('reads a name with `$` or a letter beyond ASCII: %j', (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  it('never shows what a plain name hides, whatever a bracket name in front of it takes', () => {
    const redactor = new Redactor({ keys: ['iban'] });
    const tags = ['app[auth]:', 'app[token]:\n', 'x[password]=', '[user[password]]:', 'Bearer a[token]=', 'a[api]_key:'];
    const names = ['password', 'token', 'api_key', 'iban'];
    const values = ['S3CRET', '"S3CRET horse"', "'horse S3CRET'", 'Bearer S3CRET', '"horse \\"S3CRET"'];
    const shown: string[] = [];

    for (const tag of tags) {
      for (const name of names) {
        for (const text of values.flatMap((value) => [
          `${tag} ${name}: ${value}`,
          `${tag} ${name}=${value}`,
          `${tag}${name}:\n${value}`,
          `${tag} {"${name}":${value}}`,
        ])) {
          if (/S3CRET|horse/.test(redactor.text(text))) shown.push(text);
          if (name !== 'iban' && /S3CRET|horse/.test(redactText(text))) shown.push(text);
        }
      }
    }

    expect(shown).toEqual([]);
  });
});

describe('Redactor: the copies of data with numeric keys', () => {
  const rows = (): unknown[] => JSON.parse(`[${Array(2000).fill('{"1000":0}').join(',')}]`) as unknown[];
  const redactor = new Redactor();

  it.each<[string, () => unknown[], (items: unknown[]) => unknown]>([
    ['value()', rows, (items) => redactor.value({ items: [items.slice(0, 1000), items.slice(1000)] })],
    ['value() of maps', () => Array.from({ length: 1000 }, () => new Map([[1000, 0]])), (items) => redactor.value(items)],
    ['log()', rows, (items) => redactor.log({ items })],
    ['log() of maps', () => Array.from({ length: 2000 }, () => new Map([[1000, 0]])), (items) => redactor.log({ items })],
    [
      'fit()',
      rows,
      (items) => {
        const lists = Array.from({ length: 20 }, (_, i) => items.slice(i * 100, (i + 1) * 100));

        return redactor.fit({ lists, long: 'x'.repeat(40_000) }, 40_000);
      },
    ],
  ])('%s reserves no room for the indexes an object does not have', (_name, input, copy) => {
    const items = input();
    const before = usedHeap();
    const copied = copy(items);

    expect(usedHeap() - before).toBeLessThan(4 * 1024 * 1024);
    expect(JSON.stringify(copied)).toContain('{"1000":0}');
  });

  it('reads a map without that room either, although it drops what it read', () => {
    const maps = Array.from({ length: 1000 }, () => new Map([[1000, 0]]));
    const before = getHeapStatistics().total_allocated_bytes;

    redactor.value(maps);

    // About 4 MB; 28 MB with `Object.fromEntries()`.
    expect(getHeapStatistics().total_allocated_bytes - before).toBeLessThan(12 * 1024 * 1024);
  });

  it('copies a map whose keys are no text as Object.fromEntries() names them', () => {
    const map = new Map<unknown, unknown>([
      [1000, 'a'],
      [7, 'b'],
      [{}, 'c'],
      [Symbol('s'), 'd'],
      [null, 'e'],
      ['7', 'f'],
      [4294967294, 'g'],
    ]);
    const expected = { '7': 'f', '1000': 'a', '4294967294': 'g', '[object Object]': 'c', null: 'e' };

    for (const copy of [redactor.value(map), redactor.log({ map }).map]) {
      expect(copy).toStrictEqual(expected);
      expect(Object.keys(copy as object)).toEqual(Object.keys(expected));
    }
  });

  it('copies a map with a key that becomes a symbol, which has no text', () => {
    const map = new Map<unknown, unknown>([
      [Object(Symbol('s')), 1],
      ['1000', 2],
    ]);

    expect(redactor.value(map)).toEqual({ '1000': 2 });
    expect(redactor.log({ map, other: 1 })).toEqual({ map: { '1000': 2 }, other: 1 });
  });

  it('keeps the order of the keys, and a __proto__ as the prototype it became', () => {
    const keys = ['b', '1000', 'password', '7', '01', '-1', '4294967294', '4294967295', '5000'];
    const entries = keys.map((key): [string, unknown] => [key, 0]);
    const expected = Object.keys(Object.fromEntries(entries));
    const data = Object.fromEntries(entries);

    for (const copy of [redactor.value(data), redactor.log(data)]) {
      expect(Object.keys(copy as object)).toEqual(expected);
      expect(copy).toMatchObject({ password: REDACTED, '1000': 0 });
    }

    const sent = JSON.parse('{"__proto__":{"a":1},"3":2}') as Record<string, unknown>;

    for (const copy of [redactor.value(sent), redactor.log(sent)]) {
      expect(Object.keys(copy as object)).toEqual(['3']);
      expect(Object.getPrototypeOf(copy)).toEqual({ a: 1 });
    }
  });
});

describe('maskedFor', () => {
  const PASSWORD = ['hunter2', 'secret'].join('');
  const text = `no connection: postgres://app:${PASSWORD}@db/app`;

  it('masks without an app', () => {
    expect(maskedFor(undefined, text)).toBe('no connection: postgres://app:***@db/app');
  });

  it("masks by the definition's rules where the container never bound a redactor", () => {
    const app = { container: new Container(), definition: { root: '/', redact: { patterns: [/PARTNER-\d{6}/] } } };
    const value = ['PARTNER', '482913'].join('-');

    expect(maskedFor(app, `refused for ${value}`)).toBe(`refused for ${REDACTED}`);
  });

  it.each([
    {
      how: 'throws',
      fail: () => {
        throw new Error('redactor broke');
      },
    },
    { how: 'answers with no string', fail: () => undefined as unknown as string },
  ])('never returns the text unmasked when every redactor $how', ({ fail }) => {
    const spy = vi.spyOn(Redactor.prototype, 'text').mockImplementation(fail);

    try {
      expect(maskedFor(undefined, text)).toBe(REDACTED);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
