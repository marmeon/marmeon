import { ConsoleLogger, Redactor, type Logger } from '@marmeon/core';
import { RequestNonce, type HttpContext } from '@marmeon/router';
import type { LabeledRoute } from '@marmeon/router/internal';
import { describe, expect, it, onTestFinished } from 'vitest';
import { compilePolicy, contentSecurityPolicy, DEFAULT_CSP, NONCE, warnIfSharedNonce, withDefaultPolicy } from './csp.ts';

const html = () => new Response('<p>page</p>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
const ctx = {
  request: new Request('http://app.test/page'),
  route: { methods: ['GET', 'HEAD'], path: '/page', routeName: undefined },
} as unknown as HttpContext;
const publicRoute = { methods: ['GET', 'HEAD'], path: '/public', routeName: undefined };

describe('contentSecurityPolicy()', () => {
  it("compiles the strict default — the nonce's place kept for each response", () => {
    const { pieces, usesNonce } = compilePolicy(DEFAULT_CSP);

    expect(usesNonce).toBe(true);
    expect(pieces.join('N0NCE')).toBe("script-src 'nonce-N0NCE' 'strict-dynamic'; object-src 'none'; base-uri 'self'");
  });

  it('adds directives, leaves defaults out with false, writes flags without sources; refuses what would break the header', () => {
    const { pieces, usesNonce } = compilePolicy({
      ...DEFAULT_CSP,
      scriptSrc: ["'self'"],
      baseUri: false,
      imgSrc: ["'self'", 'data:'],
      upgradeInsecureRequests: true,
    });

    expect(usesNonce).toBe(false);
    expect(pieces).toEqual(["script-src 'self'; object-src 'none'; img-src 'self' data:; upgrade-insecure-requests"]);
    expect(() => compilePolicy({ scriptSrc: ["'self'; script-src *"] })).toThrow('is not a source');
    expect(() => compilePolicy({ imgSrc: ['a,b'] })).toThrow('is not a source');
    expect(() => compilePolicy({ ['script-src' as 'scriptSrc']: ["'self'"] })).toThrow(
      '"script-src" is not a directive (camel-cased, like scriptSrc)',
    );
  });

  it("sets the header on HTML only, with the response's nonce; Report-Only on request; a policy without NONCE wants none", async () => {
    const Policy = contentSecurityPolicy({ styleSrc: ["'self'", NONCE] });
    const nonce = new RequestNonce();
    const response = await new Policy(nonce, new ConsoleLogger(), new Redactor()).handle(ctx, async () => html());

    expect(response.headers.get('content-security-policy')).toBe(
      `script-src 'nonce-${nonce.value}' 'strict-dynamic'; object-src 'none'; base-uri 'self'; style-src 'self' 'nonce-${nonce.value}'`,
    );
    const json = await new Policy(new RequestNonce(), new ConsoleLogger(), new Redactor()).handle(ctx, async () =>
      Response.json({}),
    );

    expect(json.headers.get('content-security-policy')).toBeNull();
    // A media type is case-insensitive, and XHTML is a document too.
    for (const type of ['Text/HTML; charset=utf-8', 'application/xhtml+xml']) {
      const document = await new Policy(new RequestNonce(), new ConsoleLogger(), new Redactor()).handle(
        ctx,
        async () => new Response('<p>page</p>', { headers: { 'content-type': type } }),
      );

      expect(document.headers.get('content-security-policy') ?? 'no policy', type).toMatch(/^script-src 'nonce-/);
    }

    const ReportOnly = contentSecurityPolicy({ reportOnly: true, reportUri: ['/csp'] });
    const reported = await new ReportOnly(new RequestNonce(), new ConsoleLogger()).handle(ctx, async () => html());

    expect(reported.headers.get('content-security-policy')).toBeNull();
    expect(reported.headers.get('content-security-policy-report-only')).toMatch(
      /^script-src 'nonce-[^']+' 'strict-dynamic'; .*; report-uri \/csp$/,
    );

    const Static = contentSecurityPolicy({ scriptSrc: ["'self'"] });
    const untouched = new RequestNonce();
    const fixed = await new Static(untouched, new ConsoleLogger()).handle(ctx, async () => html());

    expect(fixed.headers.get('content-security-policy')).toBe("script-src 'self'; object-src 'none'; base-uri 'self'");
    expect(untouched.forDocument()).toBeUndefined(); // never wanted, never made
  });

  it("keeps the policy a response brings itself (a sandboxed file, the devtools' pages)", async () => {
    const Policy = contentSecurityPolicy();
    const own = await new Policy(new RequestNonce(), new ConsoleLogger(), new Redactor()).handle(
      ctx,
      async () => new Response('', { headers: { 'content-type': 'text/html', 'content-security-policy': 'sandbox' } }),
    );

    expect(own.headers.get('content-security-policy')).toBe('sandbox');
  });
});

describe('withDefaultPolicy()', () => {
  const page = (headers: Record<string, string> = {}) =>
    new Response('<p>', { headers: { 'content-type': 'text/html', ...headers } });

  it('gives a document without a policy the default, with the nonce', () => {
    expect(withDefaultPolicy(page(), 'abc=').headers.get('content-security-policy')).toBe(
      "script-src 'nonce-abc=' 'strict-dynamic'; object-src 'none'; base-uri 'self'",
    );
  });

  it('leaves a document with an enforced policy, and anything that is no document', () => {
    const own = page({ 'content-security-policy': "default-src 'self'" });

    expect(withDefaultPolicy(own, 'abc=')).toBe(own);
    const json = Response.json({});

    expect(withDefaultPolicy(json, 'abc=')).toBe(json);
  });

  it('adds the default beside a report-only policy, which stays', () => {
    const secured = withDefaultPolicy(page({ 'content-security-policy-report-only': "default-src 'self'" }), 'abc=');

    expect(secured.headers.get('content-security-policy')).toContain("'nonce-abc='");
    expect(secured.headers.get('content-security-policy-report-only')).toBe("default-src 'self'");
  });
});

describe.each(['throws', 'rejects'] as const)('warnIfSharedNonce() with a log sink that %s', (failure) => {
  it('marks the path, asks the sink once and leaves no unhandled rejection', async () => {
    const seen: unknown[] = [];
    const collect = (reason: unknown) => void seen.push(reason);

    process.on('unhandledRejection', collect);
    onTestFinished(() => void process.off('unhandledRejection', collect));
    let asked = 0;
    const warn = (): never | Promise<never> => {
      asked++;
      if (failure === 'throws') throw new Error('log sink down');

      return Promise.reject(new Error('log sink down'));
    };
    const logger = { debug() {}, info() {}, warn, error() {}, child: () => logger } as unknown as Logger;
    const warned = new Set<LabeledRoute | undefined>();
    const response = new Response('x', { headers: { 'cache-control': 'public, max-age=60' } });

    expect(() => warnIfSharedNonce(logger, warned, publicRoute, (text) => text, response, 'Drop public.')).not.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
    expect(asked).toBe(1);
    // A sink that threw did not take the line: the path stays open for the next response. A rejection after the call is accepted.
    expect([...warned]).toEqual(failure === 'throws' ? [] : [publicRoute]);
    expect(seen).toEqual([]);
  });
});

describe.each(['throws', 'rejects'] as const)(
  'contentSecurityPolicy() with a log sink that %s on the warning about a public page',
  (failure) => {
    it('still sets the policy with its nonce and leaves no unhandled rejection', async () => {
      const seen: unknown[] = [];
      const collect = (reason: unknown) => void seen.push(reason);

      process.on('unhandledRejection', collect);
      onTestFinished(() => void process.off('unhandledRejection', collect));
      let asked = 0;
      const warn = (): never | Promise<never> => {
        asked++;
        if (failure === 'throws') throw new Error('log sink down');

        return Promise.reject(new Error('log sink down'));
      };
      const logger = { debug() {}, info() {}, warn, error() {}, child: () => logger } as unknown as Logger;
      const Policy = contentSecurityPolicy();
      const response = await new Policy(new RequestNonce(), logger, new Redactor()).handle(
        ctx,
        async () =>
          new Response('<p>page</p>', { headers: { 'content-type': 'text/html', 'cache-control': 'public, max-age=60' } }),
      );

      await new Promise((resolve) => setImmediate(resolve));
      expect(response.headers.get('content-security-policy')).toMatch(/^script-src 'nonce-/);
      expect(asked).toBe(1);
      expect(seen).toEqual([]);
    });
  },
);

describe('warnIfSharedNonce() with a log sink that throws only the first time', () => {
  it('writes the warning on the next response, then once only', () => {
    const written: string[] = [];
    let asked = 0;
    const warn = (message: string): void => {
      asked++;
      if (asked === 1) throw new Error('log sink down');
      written.push(message);
    };
    const logger = { debug() {}, info() {}, warn, error() {}, child: () => logger } as unknown as Logger;
    const warned = new Set<LabeledRoute | undefined>();

    for (let index = 0; index < 3; index++) {
      warnIfSharedNonce(
        logger,
        warned,
        publicRoute,
        (text) => text,
        new Response('x', { headers: { 'cache-control': 'public, max-age=60' } }),
        'Drop public.',
      );
    }

    expect(asked).toBe(2);
    expect(written).toHaveLength(1);
    expect([...warned]).toEqual([publicRoute]);
  });
});

describe('contentSecurityPolicy() warning about a page in a shared cache', () => {
  // A value no mask knows: only leaving the request's path out keeps it from the log.
  const SECRET = 'ada-invite-q8z3k1';
  const shared = async () =>
    new Response('<p>page</p>', { headers: { 'content-type': 'text/html', 'cache-control': 'public, max-age=60' } });
  const collecting = () => {
    const lines: { message: string; context: unknown }[] = [];
    const logger = {
      debug() {},
      info() {},
      warn: (message: string, context: unknown) => void lines.push({ message, context }),
      error() {},
      child: () => logger,
    } as unknown as Logger;

    return { lines, logger };
  };
  const requestTo = (path: string, route?: object) =>
    ({ request: new Request(`http://app.test${path}`), ...(route ? { route } : {}) }) as unknown as HttpContext;

  it('names the route as declared, never the path the request came on', async () => {
    const { lines, logger } = collecting();
    const Policy = contentSecurityPolicy();
    const route = { methods: ['GET', 'HEAD'], path: '/reset/:token', routeName: 'password.reset' };

    await new Policy(new RequestNonce(), logger, new Redactor()).handle(
      requestTo(`/reset/${SECRET}?invite=${SECRET}`, route),
      shared,
    );
    // Another request on the same route: one line per route, not per path.
    await new Policy(new RequestNonce(), logger, new Redactor()).handle(requestTo('/reset/other', route), shared);

    expect(lines).toEqual([
      {
        message:
          'The route GET|HEAD /reset/:token (password.reset) is cached publicly (Cache-Control: public, max-age=60) and carries a CSP nonce: ' +
          'a shared cache hands the same nonce to everybody, and a script injected into the page could reuse it. ' +
          "Keep the page private (no cacheControl('public …')) or leave it out of contentSecurityPolicy().",
        context: { route: 'GET|HEAD /reset/:token (password.reset)' },
      },
    ]);
  });

  it("masks a secret written into the route's pattern with the app's redaction, in the message and its context", async () => {
    const { lines, logger } = collecting();
    const Policy = contentSecurityPolicy();
    const redactor = new Redactor().addPatterns(/\bhk_[a-z0-9]{12}\b/);
    const route = { methods: ['GET'], path: '/hooks/hk_abc123def456/status', routeName: undefined };

    await new Policy(new RequestNonce(), logger, redactor).handle(requestTo('/hooks/hk_abc123def456/status', route), shared);

    expect(lines.map(({ message }) => message.split(' is cached')[0])).toEqual(['The route GET /hooks/[redacted]/status']);
    expect(lines.map(({ context }) => context)).toEqual([{ route: 'GET /hooks/[redacted]/status' }]);
  });

  it('warns once for each route, also for two routes whose patterns read alike once masked', async () => {
    const { lines, logger } = collecting();
    const Policy = contentSecurityPolicy();
    const redactor = new Redactor().addPatterns(/\bhk_[a-z0-9]{12}\b/);
    const first = { methods: ['GET'], path: '/hooks/hk_abc123def456/status', routeName: undefined };
    const second = { methods: ['GET'], path: '/hooks/hk_zzz999yyy888/status', routeName: undefined };

    for (const route of [first, second, first])
      await new Policy(new RequestNonce(), logger, redactor).handle(requestTo(route.path, route), shared);

    expect(lines.map(({ message }) => message.split(' is cached')[0])).toEqual([
      'The route GET /hooks/[redacted]/status',
      'The route GET /hooks/[redacted]/status',
    ]);
  });

  it('names no path for a page outside any route, and writes that line once for every such page', async () => {
    const { lines, logger } = collecting();
    const Policy = contentSecurityPolicy();

    await new Policy(new RequestNonce(), logger, new Redactor()).handle(requestTo(`/reset/${SECRET}`), shared);
    await new Policy(new RequestNonce(), logger, new Redactor()).handle(requestTo('/missing'), shared);

    expect(lines).toEqual([
      {
        message:
          'A page outside any route is cached publicly (Cache-Control: public, max-age=60) and carries a CSP nonce: ' +
          'a shared cache hands the same nonce to everybody, and a script injected into the page could reuse it. ' +
          "Keep the page private (no cacheControl('public …')) or leave it out of contentSecurityPolicy().",
        context: {},
      },
    ]);
  });
});
