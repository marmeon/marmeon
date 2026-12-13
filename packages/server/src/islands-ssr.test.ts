import { ConsoleLogger, createApplication, currentRequest, defineModule, Logger, type Container } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import {
  abort,
  defer,
  HttpServiceProvider,
  island,
  view,
  type HttpContext,
  type PageObject,
  type RegionResult,
  type SsrRender,
} from '@marmeon/http';
import { PageSession, ResponseLifecycle } from '@marmeon/http/internal';
import type { Next } from '@marmeon/router';
import { openRoutes } from './test-helpers/open-routes.ts';
import { islandRoute } from './test-helpers/island-route.ts';
import { describe, expect, it } from 'vitest';
import { FALLBACK_TEMPLATE } from './html.ts';
import { createHttpKernel } from './kernel.ts';
import { createDocumentRenderer } from './render.ts';

/**
 * A UI-free SSR entry, as an adapter would be: the shell at once, then each island of the page (`props.islands`) as
 * the server's `resolveIsland` answers it, then each deferred group — all in the same stream. `complete`: all of it first.
 */
const render: SsrRender = async (page, options = {}) => {
  const islands = (page.props as { islands?: string[] }).islands ?? [];
  const groups = Object.keys(page.deferredProps ?? {});
  const parts = [
    ...islands.map(
      async (url) =>
        `<island url="${url}">${JSON.stringify(options.resolveIsland ? await options.resolveIsland(url) : { status: 'browser' })}</island>`,
    ),
    ...(options.complete || !options.resolveDeferred
      ? []
      : groups.map(
          async (group) => `<deferred group="${group}">${JSON.stringify(await options.resolveDeferred!(group))}</deferred>`,
        )),
  ];
  const shell = '<main>shell</main>';

  if (options.complete) return { html: shell + (await Promise.all(parts)).join('') };
  const encoder = new TextEncoder();
  const html = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode(shell));
      await Promise.all(parts.map((part) => part.then((chunk) => controller.enqueue(encoder.encode(chunk)))));
      controller.close();
    },
  });

  return { html, ...(options.resolveDeferred && !options.complete && groups.length > 0 ? { streamedProps: groups } : {}) };
};

/** A promise the test settles — what a slow island waits for. */
function later() {
  let settle!: () => void;
  const promise = new Promise<void>((resolve) => (settle = resolve));

  return { promise, settle };
}

/** The message of the 404 for an href that is a route but no island. */
const noIsland = (path: string) =>
  `GET ${path} is no island: no controller class of it calls this.island(…) — a closure is never an island's route; keep the call in the controller class (docs/deferred-props.md#the-islands-route).`;

const islandsOf = (html: string) =>
  Object.fromEntries(
    [...html.matchAll(/<island url="([^"]+)">(.*?)<\/island>/g)].map(([, url, json]) => [
      url!,
      JSON.parse(json!) as RegionResult,
    ]),
  );

describe('islands resolved in-process while the page streams', async () => {
  const logged: string[] = [];
  const warned: string[] = [];

  class CollectingLogger extends ConsoleLogger {
    override error(message: string): void {
      logged.push(message);
    }

    override warn(message: string): void {
      warned.push(message);
    }

    override child(): Logger {
      return this;
    }
  }
  class LoggingProvider {
    register(container: Container) {
      container.singleton(Logger, () => new CollectingLogger());
    }
  }
  const passed: string[] = [];

  /** The island route's own middleware — it runs for the island, not for the page. */
  class Counts {
    async handle(ctx: HttpContext, next: Next<{}>) {
      passed.push(new URL(ctx.request.url).pathname);

      return next();
    }
  }
  const slow = { gate: later() };
  const computed: { headersSent: boolean }[] = [];
  const routes = openRoutes((Route) => {
    Route.get('/page', (ctx: HttpContext) =>
      view('pages/Show', { islands: (new URL(ctx.request.url).searchParams.get('islands') ?? '').split(',').filter(Boolean) }),
    );
    Route.get('/page/deferred', (ctx: HttpContext) => {
      const lifecycle = (ctx as unknown as { lifecycle?: ResponseLifecycle }).lifecycle;

      return view('pages/Show', {
        report: defer(() => {
          computed.push({ headersSent: lifecycle?.headersSent ?? false });

          return { at: new Date('2026-10-02T12:00:00.000Z') };
        }),
        late: defer(() => 'other group', 'later'),
      });
    });
    Route.get('/page/deferred-writes', (ctx: HttpContext) =>
      view('pages/Show', {
        report: defer(() => {
          ctx.cookies.set('written-late', 'yes');

          return 'written';
        }),
      }),
    );
    const islands = Route.middleware(Counts);

    islands.get(
      '/islands/echo',
      islandRoute((ctx) =>
        island('islands/Echo', {
          cookie: ctx.request.headers.get('cookie'),
          language: ctx.request.headers.get('accept-language'),
          purpose: ctx.request.headers.get('purpose'),
          requestId: currentRequest()?.requestId ?? null,
          ip: ctx.ip ?? null,
          at: new Date('2026-10-02T12:00:00.000Z'),
        }),
      ),
    );
    islands.get(
      '/islands/slow',
      islandRoute(async () => {
        await slow.gate.promise;

        return island('islands/Slow', { done: true });
      }),
    );
    islands.get(
      '/islands/never',
      islandRoute(() => new Promise(() => {})),
    );
    islands.get(
      '/islands/guarded',
      islandRoute(() => new Response(null, { status: 302, headers: { location: '/login' } })),
    );
    islands.get(
      '/islands/forbidden',
      islandRoute(() => abort(403, 'Admins only.')),
    );
    islands.get(
      '/islands/boom',
      islandRoute(() => {
        throw new Error('database password is hunter2');
      }),
    );
    islands.get(
      '/islands/stale',
      islandRoute(() => new Response(null, { status: 409, headers: { 'x-marmeon-location': '/page' } })),
    );
    islands.get(
      '/islands/cookie',
      islandRoute((ctx) => {
        ctx.cookies.set('tracking', 'yes');

        return island('islands/Echo', {});
      }),
    );
    Route.get('/not-an-island', () => view('pages/Show', {}));
    Route.get('/api/status', () => Response.json({ message: 'internal status text', users: 12 }));
    // Marked controllers that answer something that is no island, past the gate.
    Route.get(
      '/marked/status',
      islandRoute(() => Response.json({ message: 'internal status text', users: 12 })),
    );
    Route.get(
      '/marked/page',
      islandRoute(() => view('pages/Show', {})),
    );
  });

  /** Gives the deferred thunk of `/page/deferred` the request's lifecycle (to see when it runs). */
  class ExposesLifecycle {
    readonly #lifecycle: ResponseLifecycle;
    constructor(lifecycle: ResponseLifecycle) {
      this.#lifecycle = lifecycle;
    }

    handle(_ctx: HttpContext, next: Next<{ lifecycle: ResponseLifecycle }>) {
      return next({ lifecycle: this.#lifecycle });
    }
  }
  /** Whether the page's request started a session — what the session package's `PageSession` tells the kernel. */
  const pageSession = { started: false, kept: true };
  /** A middleware class that starts the session, as `StartSession` marks itself. */
  const SESSION_MIDDLEWARE = Symbol.for('marmeon.middleware.session');

  /** A page with a kept session is private before its route runs, as `StartSession` marks it. */
  class MarksPrivate {
    handle(ctx: HttpContext, next: Next<{}>) {
      if (pageSession.started && pageSession.kept) ctx.cookies.markPrivate();

      return next();
    }
  }
  class StartsSession {
    static readonly [SESSION_MIDDLEWARE] = true;
    handle(ctx: HttpContext, next: Next<{}>) {
      passed.push(`session ${new URL(ctx.request.url).pathname}`);

      return next();
    }
  }
  const sessionRoutes = openRoutes((Route) => {
    Route.middleware(StartsSession).get(
      '/session-islands/echo',
      islandRoute((ctx) => {
        passed.push(`route ${new URL(ctx.request.url).pathname}`);

        return island('islands/Echo', { cookie: ctx.request.headers.get('cookie') });
      }),
    );
  });
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, LoggingProvider],
      modules: [defineModule({ name: 'islands', routes }), defineModule({ name: 'sessions', routes: sessionRoutes })],
      middleware: { web: [ExposesLifecycle, MarksPrivate] },
    },
    { env: { APP_KEY: generateKey() } },
  );

  application.container.scoped(PageSession, () => ({
    started: () => pageSession.started,
    csrfToken: () => undefined,
    scope: () => undefined,
    generation: () => undefined,
    readAt: () => undefined,
  }));
  const renderer = createDocumentRenderer({ template: () => FALLBACK_TEMPLATE, ssr: () => render });
  const app = createHttpKernel(application, { renderer, debug: true, islandTimeoutMs: 100 });
  const production = createHttpKernel(application, { renderer, strictReadOnly: false, islandTimeoutMs: 100 });
  const page = (islands: string[], init: RequestInit = {}) => app.request(`/page?islands=${islands.join(',')}`, init);

  it('runs each island through its own route’s middleware, in-process — with the page request’s languages and request id, and without its cookies (the page has no session)', async () => {
    passed.length = 0;
    const response = await page(['/islands/echo'], {
      headers: {
        cookie: 'theme=dark',
        'accept-language': 'de',
        purpose: 'prefetch-not',
        'x-request-id': 'page-1',
        'x-forwarded-for': '203.0.113.9',
      },
    });

    expect(response.status).toBe(200);
    const result = islandsOf(await response.text())['/islands/echo']!;

    expect(result).toEqual({
      status: 'ready',
      region: {
        component: 'islands/Echo',
        // Serialized as for the browser (a Date is its string); nothing of the page's own request (`Purpose`).
        props: { cookie: null, language: 'de', purpose: null, requestId: 'page-1', ip: null, at: '2026-10-02T12:00:00.000Z' },
        url: '/islands/echo',
        version: null,
      },
    });
    // Its middleware ran for the island — the page's route has none.
    expect(passed).toEqual(['/islands/echo']);
  });

  it('turns what an island route answers into its outcome — as for the browser’s request, without data for a refused one', async () => {
    const response = await page([
      '/islands/guarded',
      '/islands/forbidden',
      '/islands/boom',
      '/not-an-island',
      '/islands/missing',
    ]);

    // The page answers as always — a redirect of an island never becomes the page's.
    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBeNull();
    const html = await response.text();

    // Exactly these five, each as its outcome: an answer carrying the redirect's address would not equal them.
    expect(islandsOf(html)).toEqual({
      '/islands/guarded': { status: 'unauthorized' },
      '/islands/forbidden': { status: 'forbidden' },
      '/islands/boom': { status: 'exception', failure: { status: 500, message: 'database password is hunter2' } },
      '/not-an-island': { status: 'exception', failure: { status: 404, message: noIsland('/not-an-island') } },
      '/islands/missing': {
        status: 'exception',
        failure: {
          status: 404,
          message:
            "GET /islands/missing is no route: an island's request is refused before any middleware runs (docs/deferred-props.md#the-islands-route).",
        },
      },
    });
  });

  it.each([
    'https://evil.example/islands/echo',
    '//evil.example/islands/echo',
    '/\\evil.example/islands/echo',
    '/\t/evil.example',
    '/a/..//evil.example/islands/echo',
    'javascript:alert(1)',
    'islands/echo',
    // Of this very site, but not a path: an island is named by its path.
    'http://localhost/islands/echo',
  ])('never runs a route for the island URL %j — its error, and no middleware', async (url) => {
    passed.length = 0;
    logged.length = 0;
    const response = await app.request(`/page?islands=${encodeURIComponent(url)}`);

    expect(response.status).toBe(200);
    expect(islandsOf(await response.text())[url]).toEqual({ status: 'exception', failure: {} });
    expect(passed).toEqual([]);
    expect(logged.some((message) => /^An island (comes from this site|is the path of a route of this site)/.test(message))).toBe(
      true,
    );
  });

  it('an href naming a page or a JSON endpoint is no island: its error, with nothing of what the route answered', async () => {
    const html = await (await page(['/not-an-island', '/api/status'])).text();

    expect(islandsOf(html)).toEqual({
      '/not-an-island': { status: 'exception', failure: { status: 404, message: noIsland('/not-an-island') } },
      '/api/status': { status: 'exception', failure: { status: 404, message: noIsland('/api/status') } },
    });
  });

  it('a marked controller that answers JSON or a page is no island: a 404, with nothing of its body relayed', async () => {
    const html = await (await page(['/marked/status', '/marked/page'])).text();

    expect(islandsOf(html)).toEqual({
      '/marked/status': { status: 'exception', failure: { status: 404 } },
      '/marked/page': {
        status: 'exception',
        failure: {
          status: 404,
          message:
            "[pages/Show] is a page, not an island — its controller returns this.view(…); an island's returns this.island(…).",
        },
      },
    });
  });

  it('leaves an island that answers 409 (the document is out of date) to the browser — its request reloads the page', async () => {
    const html = await (await page(['/islands/stale'])).text();

    expect(islandsOf(html)['/islands/stale']).toEqual({ status: 'browser' });
  });

  it('gives an island that takes too long its error — the page’s stream ends', async () => {
    logged.length = 0;
    const html = await (await page(['/islands/never'])).text();

    expect(islandsOf(html)['/islands/never']).toMatchObject({ status: 'exception', failure: { status: 504 } });
    expect(logged.some((message) => message.includes('took longer than 100 ms'))).toBe(true);
  });

  it('a slow island never holds the headers back — the shell is out, the island follows in the same response', async () => {
    slow.gate = later();
    // The gate is still shut: a server that held the headers for the island would send it timed out (504, islandTimeoutMs), not ready.
    const response = await page(['/islands/slow', '/islands/echo']);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let html = '';

    while (!html.includes('<main>shell</main>')) html += decoder.decode((await reader.read()).value);
    expect(html).not.toContain('islands/Slow');
    slow.gate.settle();
    for (;;) {
      const { done, value } = await reader.read();

      if (done) break;
      html += decoder.decode(value);
    }

    expect(islandsOf(html)['/islands/slow'], 'the island is ready only if the headers did not wait for it').toMatchObject({
      status: 'ready',
      region: { props: { done: true } },
    });
  });

  it('leaves the islands of a prefetched document to the browser — islands never load ahead', async () => {
    passed.length = 0;
    const html = await (await page(['/islands/echo'], { headers: { 'sec-purpose': 'prefetch' } })).text();

    expect(islandsOf(html)['/islands/echo']).toEqual({ status: 'browser' });
    expect(passed).toEqual([]);
  });

  it('waits for every island for a bot (complete)', async () => {
    slow.gate = later();
    setTimeout(() => slow.gate.settle(), 30);
    const response = await page(['/islands/slow'], { headers: { 'user-agent': 'Googlebot/2.1' } });

    expect(islandsOf(await response.text())['/islands/slow']).toMatchObject({ status: 'ready' });
  });

  it('an island stays read-only in-process — a cookie throws in development, and is dropped and logged in production', async () => {
    const strict = islandsOf(await (await page(['/islands/cookie'])).text())['/islands/cookie'];

    expect(strict).toMatchObject({ status: 'exception', failure: { status: 500 } });
    logged.length = 0;
    const lenient = await production.request('/page?islands=/islands/cookie');

    expect(islandsOf(await lenient.text())['/islands/cookie']).toMatchObject({ status: 'ready' });
    expect(lenient.headers.getSetCookie().join()).not.toContain('tracking');
    expect(logged.filter((message) => message.includes("cookies.set('tracking')"))).toHaveLength(1);
  });

  it('keeps the cookies from the islands of a page whose session is not kept — a guest’s page is not private', async () => {
    pageSession.started = true;
    pageSession.kept = false;
    try {
      const html = await (await page(['/islands/echo', '/session-islands/echo'], { headers: { cookie: 'theme=dark' } })).text();

      expect(islandsOf(html)['/islands/echo']).toMatchObject({ status: 'ready', region: { props: { cookie: null } } });
      // The session island runs in-process (the page has a session to adopt) — without the cookie.
      expect(islandsOf(html)['/session-islands/echo']).toMatchObject({ status: 'ready', region: { props: { cookie: null } } });
    } finally {
      pageSession.started = false;
      pageSession.kept = true;
    }
  });

  it('hands the page request’s cookies to its islands once the page has a session', async () => {
    pageSession.started = true;
    try {
      const response = await page(['/islands/echo'], { headers: { cookie: 'theme=dark' } });

      expect(islandsOf(await response.text())['/islands/echo']).toMatchObject({
        status: 'ready',
        region: { props: { cookie: 'theme=dark' } },
      });
      passed.length = 0;
      const withSession = await page(['/session-islands/echo'], { headers: { cookie: 'theme=dark' } });

      expect(islandsOf(await withSession.text())['/session-islands/echo']).toMatchObject({
        status: 'ready',
        region: { props: { cookie: 'theme=dark' } },
      });
    } finally {
      pageSession.started = false;
    }
  });

  it('leaves an island whose route starts the session to the browser when the page has none — before its middleware or route run', async () => {
    passed.length = 0;
    const html = await (await page(['/session-islands/echo'], { headers: { cookie: 'session=alice' } })).text();

    expect(islandsOf(html)).toEqual({ '/session-islands/echo': { status: 'browser' } });
    // Outside the island elements, the page names nothing of the island's view either.
    const outside = html.replace(/<island url="[^"]+">.*?<\/island>/g, '');

    expect(outside).toContain('<main>shell</main>');
    expect(outside).not.toContain('islands/Echo');
    // Neither the route nor any middleware of its chain ran: the decision comes before the in-process request.
    expect(passed).toEqual([]);
  });

  it('warns once per page route and island route in development — the line says why and where to read on', async () => {
    const fresh = createHttpKernel(application, { renderer, debug: true, islandTimeoutMs: 100 });

    warned.length = 0;
    await fresh.request('/page?islands=/session-islands/echo');
    await fresh.request('/page?islands=/session-islands/echo');
    expect(warned.filter((line) => line.includes('/session-islands/echo'))).toEqual([
      expect.stringContaining('docs/deferred-props.md#how-islands-load'),
    ]);
  });

  it('does not warn without debug', async () => {
    const quiet = createHttpKernel(application, { renderer, debug: false, islandTimeoutMs: 100 });

    warned.length = 0;
    const html = await (await quiet.request('/page?islands=/session-islands/echo')).text();

    expect(islandsOf(html)['/session-islands/echo']).toEqual({ status: 'browser' });
    expect(warned).toEqual([]);
  });

  it('concurrent pages never share an island’s request — each sees its own page’s request id', async () => {
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        page(['/islands/echo'], { headers: { cookie: `user=${index}`, 'x-request-id': `page-${index}` } }),
      ),
    );
    const results = await Promise.all(responses.map(async (response) => islandsOf(await response.text())['/islands/echo']));

    results.forEach((result, index) => {
      expect(result).toMatchObject({ status: 'ready', region: { props: { cookie: null, requestId: `page-${index}` } } });
    });
  });

  it('streams deferred groups with the page — computed once the headers are out, serialized as for the browser', async () => {
    computed.length = 0;
    const response = await app.request('/page/deferred');
    const html = await response.text();
    const page = JSON.parse(/<script type="application\/json" id="marmeon-page">(.*?)<\/script>/.exec(html)![1]!) as PageObject;

    expect(page.streamedProps).toEqual(['default', 'later']);
    expect(html).toContain('<deferred group="default">{"props":{"report":{"at":"2026-10-02T12:00:00.000Z"}}}</deferred>');
    expect(html).toContain('<deferred group="later">{"props":{"late":"other group"}}</deferred>');
    expect(computed).toEqual([{ headersSent: true }]);
  });

  it('a deferred prop that writes after the headers throws in development — the group is not streamed, the browser loads it', async () => {
    logged.length = 0;
    const response = await app.request('/page/deferred-writes');
    const html = await response.text();

    expect(html).toContain('<deferred group="default">null</deferred>');
    expect(response.headers.getSetCookie().join()).not.toContain('written-late');
    expect(logged.some((message) => message.includes('failed while streaming'))).toBe(true);
    // Production: dropped and logged — the group streams.
    logged.length = 0;
    const lenient = await (await production.request('/page/deferred-writes')).text();

    expect(lenient).toContain('<deferred group="default">{"props":{"report":"written"}}</deferred>');
    const message =
      logged.find((line) =>
        line.includes("cookies.set('written-late') in the route GET /page/deferred-writes after its response headers were sent"),
      ) ?? JSON.stringify(logged);

    // Its own rule, not an island's: the deferred prop wrote after the headers.
    expect(message, message).toMatch(
      /: the response headers are out — .* Do that in the controller before it returns the page, or in an action\./,
    );
    expect(message).not.toContain('island');
  });
});
