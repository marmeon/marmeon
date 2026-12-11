import { createApplication, defineModule, ErrorReports, ErrorSolutions, Logger, Redactor, type Container } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import {
  AfterResponse,
  DefaultExceptionHandler,
  defer,
  ExceptionHandler,
  HttpServiceProvider,
  island,
  SharedData,
  view,
  type HttpContext,
  type RegionResult,
  type SsrRender,
} from '@marmeon/http';
import { PAGE_HEADER, PROTOCOL_VERSION } from '@marmeon/http/protocol';
import type { Next } from '@marmeon/router';
import { describe, expect, it } from 'vitest';
import { FALLBACK_TEMPLATE } from './html.ts';
import { createHttpKernel, type KernelOptions } from './kernel.ts';
import { createDocumentRenderer } from './render.ts';
import {
  collectUnhandledRejections,
  failingLogger,
  settle,
  SINK_FAILURES,
  type SinkFailure,
} from './test-helpers/failing-logger.ts';
import { islandRoute } from './test-helpers/island-route.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

/**
 * A UI-free SSR entry, as an adapter would be: the shell at once, then each island of the page (`props.islands`) as the
 * server's `resolveIsland` answers it, then each deferred group — all in the same stream.
 */
const render: SsrRender = async (page, options = {}) => {
  const islands = (page.props as { islands?: string[] }).islands ?? [];
  const groups = Object.keys(page.deferredProps ?? {});
  const parts = [
    ...islands.map(
      async (url) =>
        `<island url="${url}">${JSON.stringify(options.resolveIsland ? await options.resolveIsland(url) : { status: 'browser' })}</island>`,
    ),
    ...(options.resolveDeferred
      ? groups.map(
          async (group) => `<deferred group="${group}">${JSON.stringify(await options.resolveDeferred!(group))}</deferred>`,
        )
      : []),
  ];
  const encoder = new TextEncoder();
  const html = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode('<main>shell</main>'));
      await Promise.all(parts.map((part) => part.then((chunk) => controller.enqueue(encoder.encode(chunk)))));
      controller.close();
    },
  });

  return { html, ...(options.resolveDeferred && groups.length > 0 ? { streamedProps: groups } : {}) };
};
const islandsOf = (html: string) =>
  Object.fromEntries(
    [...html.matchAll(/<island url="([^"]+)">(.*?)<\/island>/g)].map(([, url, json]) => [
      url!,
      JSON.parse(json!) as RegionResult,
    ]),
  );

const SESSION_MIDDLEWARE = Symbol.for('marmeon.middleware.session');

/** Marks the route as one that starts the session, as `StartSession` marks itself. */
class StartsSession {
  static readonly [SESSION_MIDDLEWARE] = true;
  handle(_ctx: HttpContext, next: Next<{}>) {
    return next();
  }
}
class DefersHostileWork {
  readonly #after: AfterResponse;
  constructor(after: AfterResponse) {
    this.#after = after;
  }

  handle() {
    this.#after.defer(() => {
      throw Object.create(null);
    });

    return 'accepted';
  }
}
class TerminatesHostile {
  handle(_ctx: HttpContext, next: Next<{}>) {
    return next();
  }

  terminate(): void {
    throw Object.create(null);
  }
}
class SetsCookie {
  async handle(ctx: HttpContext, next: Next<{}>) {
    ctx.cookies.set('visit', '1');

    return next();
  }
}
class AsksPublic {
  async handle(_ctx: HttpContext, next: Next<{}>) {
    const response = await next();
    const edited = new Response(response.body, response);

    edited.headers.set('cache-control', 'public, s-maxage=600, max-age=60');

    return edited;
  }
}
/** Throws a value whose `String()` throws: it has no prototype, so no `toString`. */
const hostile = (): never => {
  throw Object.create(null);
};

/** Shares a prop whose evaluation fails: the page of the error response then fails too. */
const sharesAFailingProp = (fail: () => never) =>
  class SharesAFailingProp {
    readonly #shared: SharedData;
    constructor(shared: SharedData) {
      this.#shared = shared;
    }

    handle(_ctx: HttpContext, next: Next<{}>) {
      (this.#shared as unknown as { share(key: string, value: unknown): void }).share('broken', fail);

      return next();
    }
  };
const failingSolutions = (fail: () => never) =>
  class FailingSolutions {
    register(container: Container) {
      container.instance(ErrorSolutions, { find: fail } as unknown as ErrorSolutions);
    }
  };
const failingHandler = (fail: () => never) =>
  class FailingHandler {
    register(container: Container) {
      container.instance(ExceptionHandler, { render: fail });
    }
  };

/** An exception handler from before reporters: it has a `report()`, which is not called any more. */
class OldReportHandler {
  register(container: Container) {
    container.singleton(
      ExceptionHandler,
      class extends DefaultExceptionHandler {
        report(): void {}
      },
    );
  }
}
const reportersThrowing = (fail: () => never) =>
  class ReportersThrowing {
    register(container: Container) {
      container.instance(ErrorReports, { report: fail, async flush() {} } as unknown as ErrorReports);
    }
  };
const refuse = (): never => {
  throw new Error('refused');
};

const failingBody = () =>
  new ReadableStream({
    start(controller) {
      controller.error(new Error('the body could not be read'));
    },
  });

/** A body whose stream fails with a value that prints as nothing: `String()` of it throws. */
const hostileBody = () =>
  new ReadableStream({
    start(controller) {
      controller.error(Object.create(null));
    },
  });

const routes = openRoutes((Route) => {
  Route.get('/ok', () => 'ok');
  Route.get('/page', (ctx: HttpContext) =>
    view('pages/Show', { islands: (new URL(ctx.request.url).searchParams.get('islands') ?? '').split(',').filter(Boolean) }),
  );
  Route.get('/page/deferred-writes', (ctx: HttpContext) =>
    view('pages/Show', {
      report: defer(() => {
        ctx.cookies.set('written-late', 'yes');

        return 'written';
      }),
    }),
  );
  Route.get(
    '/islands/never/:token',
    islandRoute(() => new Promise(() => {})),
  );
  Route.get(
    '/islands/garbled/:token',
    islandRoute(
      () => new Response(failingBody(), { headers: { 'x-marmeon-region': 'island', 'content-type': 'application/json' } }),
    ),
  );
  Route.get(
    '/islands/hostile/:token',
    islandRoute(
      () => new Response(hostileBody(), { headers: { 'x-marmeon-region': 'island', 'content-type': 'application/json' } }),
    ),
  );
  Route.get(
    '/islands/writes/:token',
    islandRoute((ctx) => {
      ctx.cookies.set('tracking', 'yes');

      return island('log/Island', {});
    }),
  );
  Route.middleware(StartsSession).get(
    '/session-islands/echo',
    islandRoute(() => island('islands/Echo', {})),
  );
  Route.get(
    '/bases/:token',
    () => new Response(failingBody(), { headers: { [PAGE_HEADER]: PROTOCOL_VERSION, 'content-type': 'application/json' } }),
  ).name('bases.show');
  Route.get(
    '/bases-hostile/:token',
    () => new Response(hostileBody(), { headers: { [PAGE_HEADER]: PROTOCOL_VERSION, 'content-type': 'application/json' } }),
  ).name('bases.hostile');
  Route.get('/bases-hostile/:token/edit', (ctx: HttpContext<{}, { token: string }>) =>
    view('bases/Edit', {}).layer({ base: 'bases.hostile', params: { token: ctx.params.token } }),
  );
  Route.get('/defer-hostile', DefersHostileWork);
  Route.middleware(TerminatesHostile).get('/terminate-hostile', () => 'ok');
  Route.get('/bases/:token/edit', (ctx: HttpContext<{}, { token: string }>) =>
    view('bases/Edit', {}).layer({ base: 'bases.show', params: { token: ctx.params.token } }),
  );
  Route.get('/fails', () => {
    throw new Error('the controller failed');
  });
  Route.middleware(SetsCookie)
    .middleware(AsksPublic)
    .get('/items/:id', () => ({ ok: true }));
});

type Extra = {
  reporterThrows?: () => never;
  oldHandler?: boolean;
  sharing?: boolean;
  solutions?: boolean;
  rendering?: boolean;
  hostile?: boolean;
};

/** An application whose logger fails the way `failure` says on `levels`, and the kernel over it. */
async function boot(
  failure: SinkFailure,
  levels: ('info' | 'warn' | 'error')[],
  extra: Extra = {},
  options: KernelOptions = {},
  sink?: Logger,
) {
  const logger = failingLogger(failure, levels);
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [
        EncryptionServiceProvider,
        HttpServiceProvider,
        ...(extra.solutions ? [failingSolutions(extra.hostile ? hostile : refuse)] : []),
        ...(extra.oldHandler ? [OldReportHandler] : []),
        ...(extra.reporterThrows ? [reportersThrowing(extra.reporterThrows)] : []),
        ...(extra.rendering ? [failingHandler(extra.hostile ? hostile : refuse)] : []),
      ],
      ...(extra.sharing ? { middleware: { web: [sharesAFailingProp(extra.hostile ? hostile : refuse)] } } : {}),
      modules: [defineModule({ name: 'sink', routes })],
    },
    { env: { APP_KEY: generateKey() }, override: (container) => container.instance(Logger, sink ?? logger) },
  );

  application.container.make(Redactor);
  const renderer = createDocumentRenderer({ template: () => FALLBACK_TEMPLATE, ssr: () => render });

  return { application, logger, kernel: createHttpKernel(application, { renderer, islandTimeoutMs: 50, ...options }) };
}

describe.each(SINK_FAILURES)('a log sink that %s on a line the server writes while it answers a request', (failure) => {
  /** Runs the request in a booted kernel, then lets a rejection nobody handled show; `rejections` is what was left. */
  async function answer<T>(
    levels: ('info' | 'warn' | 'error')[],
    extra: Extra,
    options: KernelOptions,
    act: (kernel: Awaited<ReturnType<typeof boot>>['kernel']) => Promise<T>,
  ) {
    const rejections = collectUnhandledRejections();
    const { application, logger, kernel } = await boot(failure, levels, extra, options);

    try {
      const result = await act(kernel);

      await kernel.settle();
      await settle();

      return { result, logger, rejections };
    } finally {
      await application.shutdown();
    }
  }

  const lineOf = (lines: string[], part: string) => lines.some((line) => line.includes(part));

  it('still answers a request whose own line is the one that fails', async () => {
    const { result, logger, rejections } = await answer(['info'], {}, {}, async (kernel) => {
      const response = await kernel.request('/ok');

      return { status: response.status, body: await response.text() };
    });

    expect(result).toEqual({ status: 200, body: 'ok' });
    expect(lineOf(logger.calls.info, 'GET /ok 200')).toBe(true);
    expect(rejections).toEqual([]);
  });

  it('still answers 409 to a page protocol it does not speak, whose line is the one that fails', async () => {
    const { result, logger, rejections } = await answer(['info'], {}, {}, async (kernel) => {
      const response = await kernel.request('/ok', { headers: { [PAGE_HEADER]: '99' } });

      return { status: response.status, body: await response.text() };
    });

    expect(result.status).toBe(409);
    expect(result.body).toMatch(/^\[marmeon:H1\] /);
    expect(lineOf(logger.calls.info, 'names version')).toBe(true);
    expect(rejections).toEqual([]);
  });

  describe('an island that fails or is refused', () => {
    const cases: {
      name: string;
      island: string;
      options?: KernelOptions;
      line: string;
      level: 'error' | 'warn';
      expected: object;
    }[] = [
      {
        name: 'from another site',
        island: 'https://other.example/x',
        line: 'An island comes from this site',
        level: 'error',
        expected: { status: 'exception', failure: {} },
      },
      {
        name: 'that is no path of this site',
        island: 'http://localhost/islands/echo',
        line: 'An island is the path of a route of this site',
        level: 'error',
        expected: { status: 'exception', failure: {} },
      },
      {
        name: 'that takes too long',
        island: '/islands/never/x',
        line: 'took longer than 50 ms',
        level: 'error',
        expected: { status: 'exception', failure: { status: 504 } },
      },
      {
        name: 'whose answer is broken',
        island: '/islands/garbled/x',
        line: 'Resolving the island',
        level: 'error',
        expected: { status: 'exception', failure: {} },
      },
      {
        name: 'that is no island, in development',
        island: '/page',
        options: { debug: true },
        line: 'is no island',
        level: 'error',
        expected: { status: 'exception', failure: { status: 404, message: expect.stringContaining('is no island') } },
      },
      {
        name: 'whose route starts the session, on a page without one, in development',
        island: '/session-islands/echo',
        options: { debug: true },
        line: 'loads in the browser',
        level: 'warn',
        expected: { status: 'browser' },
      },
    ];

    it.each(cases)('keeps the result of an island $name', async ({ island: url, options, line, level, expected }) => {
      const { result, logger, rejections } = await answer(['warn', 'error'], {}, options ?? {}, async (kernel) => {
        const response = await kernel.request(`/page?islands=${encodeURIComponent(url)}`);

        return { status: response.status, islands: islandsOf(await response.text()) };
      });

      expect(result.status).toBe(200);
      expect(result.islands[url]).toEqual(expected);
      expect(lineOf(logger.calls[level], line)).toBe(true);
      expect(rejections).toEqual([]);
    });
  });

  it('writes the line of an island that failed with an error that cannot be printed', async () => {
    const { result, logger, rejections } = await answer(['warn', 'error'], {}, {}, async (kernel) => {
      const response = await kernel.request(`/page?islands=${encodeURIComponent('/islands/hostile/x')}`);

      return { status: response.status, islands: islandsOf(await response.text()) };
    });

    expect(result.status).toBe(200);
    expect(result.islands['/islands/hostile/x']).toEqual({ status: 'exception', failure: {} });
    expect(lineOf(logger.calls.error, 'Resolving the island')).toBe(true);
    expect(rejections).toEqual([]);
  });

  it('still answers a layer whose base fails to resolve', async () => {
    const { result, logger, rejections } = await answer(['warn', 'error'], {}, {}, async (kernel) => {
      const response = await kernel.request('/bases/x/edit');

      return { status: response.status, body: await response.text() };
    });

    expect(result.status).toBe(200);
    expect(result.body).toContain('bases/Edit');
    expect(lineOf(logger.calls.error, 'Resolving the layer base')).toBe(true);
    expect(lineOf(logger.calls.error, 'failed')).toBe(true);
    expect(rejections).toEqual([]);
  });

  it('answers 500 when the error response fails to render and its line fails too', async () => {
    const { result, logger, rejections } = await answer(['warn', 'error'], { sharing: true }, {}, async (kernel) => {
      const response = await kernel.request('/fails', { headers: { [PAGE_HEADER]: PROTOCOL_VERSION } });

      return { status: response.status, body: await response.text() };
    });

    expect(result.body).toContain('"status":500');
    expect(result.status).toBe(500);
    // Once: a line that threw would run the error path again, which writes it again.
    expect(logger.calls.error.filter((line) => line === 'Rendering the error response failed')).toHaveLength(1);
    expect(rejections).toEqual([]);
  });

  it('answers 500 from the development error page without its fallback when the development page fails', async () => {
    const { result, logger, rejections } = await answer(
      ['warn', 'error'],
      { solutions: true },
      { debug: true },
      async (kernel) => {
        const response = await kernel.request('/fails', { headers: { accept: 'text/html' } });

        return { status: response.status };
      },
    );

    expect(result.status).toBe(500);
    expect(lineOf(logger.calls.error, 'Rendering the development error page failed')).toBe(true);
    expect(lineOf(logger.calls.error, 'Rendering the error response failed')).toBe(false);
    expect(rejections).toEqual([]);
  });

  it('answers the 404 of a region request for a route that is no island with its plain body when rendering the error fails', async () => {
    const { result, logger, rejections } = await answer(['warn', 'error'], { rendering: true }, {}, async (kernel) => {
      const response = await kernel.request('/fails', {
        headers: { [PAGE_HEADER]: PROTOCOL_VERSION, 'x-marmeon-region': 'island' },
      });

      return { status: response.status, body: await response.text() };
    });

    expect(result.status).toBe(404);
    expect(result.body).toBe('{"message":"Server Error"}');
    expect(lineOf(logger.calls.error, 'Rendering the error of an island failed')).toBe(true);
    expect(rejections).toEqual([]);
  });

  it('drops the cookie an island writes and answers the island as without a sink when the read-only report fails', async () => {
    const { result, logger, rejections } = await answer(['warn', 'error'], {}, { strictReadOnly: false }, async (kernel) => {
      const response = await kernel.request('/islands/writes/x', {
        headers: { [PAGE_HEADER]: PROTOCOL_VERSION, 'x-marmeon-region': 'island' },
      });

      return { status: response.status, body: await response.text(), cookies: response.headers.getSetCookie().join() };
    });

    expect(result.status).toBe(200);
    expect(result.body).toContain('log/Island');
    expect(result.cookies).not.toContain('tracking');
    expect(lineOf(logger.calls.error, "cookies.set('tracking')")).toBe(true);
    expect(lineOf(logger.calls.error, '(dropped)')).toBe(true);
    expect(rejections).toEqual([]);
  });

  it('streams a deferred group and drops its late cookie when the read-only report fails', async () => {
    const { result, logger, rejections } = await answer(['warn', 'error'], {}, { strictReadOnly: false }, async (kernel) => {
      const response = await kernel.request('/page/deferred-writes');

      return { status: response.status, body: await response.text(), cookies: response.headers.getSetCookie().join() };
    });

    expect(result.status).toBe(200);
    expect(result.body).toContain('<deferred group="default">{"props":{"report":"written"}}</deferred>');
    expect(result.cookies).not.toContain('written-late');
    expect(lineOf(logger.calls.error, 'after its response headers were sent')).toBe(true);
    expect(rejections).toEqual([]);
  });

  it('sends a public answer that sets a cookie as private when the warning about it fails', async () => {
    const { result, logger, rejections } = await answer(['warn', 'error'], {}, {}, async (kernel) => {
      const response = await kernel.request('/items/1');

      return {
        status: response.status,
        cache: response.headers.get('cache-control'),
        cookies: response.headers.getSetCookie().length,
      };
    });

    expect(result).toEqual({ status: 200, cache: 'private, max-age=60', cookies: 1 });
    expect(lineOf(logger.calls.warn, 'so it is sent as private')).toBe(true);
    expect(rejections).toEqual([]);
  });
});

describe('a line whose error cannot be printed', () => {
  /** A logger that writes everything: the lines at `error`, with the `exception` field they carry. */
  function recording() {
    const lines: { message: string; exception: unknown }[] = [];
    const logger = {
      debug() {},
      info() {},
      warn() {},
      error: (message: string, context: { exception?: unknown } = {}) =>
        void lines.push({ message, exception: context.exception }),
      child: () => logger,
    } as unknown as Logger;

    return { lines, logger };
  }

  const cases: {
    name: string;
    extra?: Extra;
    options?: KernelOptions;
    path: string;
    headers?: Record<string, string>;
    line: string;
  }[] = [
    { name: 'a layer base that fails to resolve', path: '/bases-hostile/x/edit', line: 'Resolving the layer base' },
    {
      name: 'an error response that fails to render',
      extra: { sharing: true, hostile: true },
      path: '/fails',
      headers: { [PAGE_HEADER]: PROTOCOL_VERSION },
      line: 'Rendering the error response failed',
    },
    {
      name: 'the error of an island that fails to render',
      extra: { rendering: true, hostile: true },
      path: '/fails',
      headers: { [PAGE_HEADER]: PROTOCOL_VERSION, 'x-marmeon-region': 'island' },
      line: 'Rendering the error of an island failed',
    },
    {
      name: 'a development error page that fails to render',
      extra: { solutions: true, hostile: true },
      options: { debug: true },
      path: '/fails',
      headers: { accept: 'text/html' },
      line: 'Rendering the development error page failed',
    },
    { name: 'work after the response that fails', path: '/defer-hostile', line: 'Deferred work failed' },
    { name: 'a terminate hook that fails', path: '/terminate-hostile', line: 'A terminate hook failed' },
  ];

  it.each(cases)('writes the line of $name', async ({ extra, options, path, headers, line }) => {
    const { lines, logger } = recording();
    const { application, kernel } = await boot('throws', [], extra, options, logger);

    try {
      await kernel.request(path, { headers });
      await kernel.settle();
      await settle();
      expect(lines.filter((entry) => entry.message === line || entry.message.startsWith(line))).toEqual([
        { message: expect.stringContaining(line), exception: 'Unprintable error' },
      ]);
    } finally {
      await application.shutdown();
    }
  });
});

describe('a log sink that throws only on its first warning', () => {
  /** Its first `warn` throws; what the later ones were given is kept. */
  function failsOnce() {
    const written: string[] = [];
    let asked = 0;
    const logger = {
      debug() {},
      info() {},
      warn: (message: string) => {
        if (++asked === 1) throw new Error('log sink down');
        written.push(message);
      },
      error() {},
      child: () => logger,
    } as unknown as Logger;

    return { logger, written };
  }

  const cases: { name: string; extra?: Extra; options?: KernelOptions; path: string; line: string }[] = [
    { name: 'the warning about a public answer that sets a cookie', path: '/items/1', line: 'so it is sent as private' },
    {
      name: 'the warning about an island whose route starts the session',
      options: { debug: true },
      path: `/page?islands=${encodeURIComponent('/session-islands/echo')}`,
      line: 'loads in the browser',
    },
    {
      name: 'the warning about an exception handler with report()',
      extra: { oldHandler: true },
      path: '/fails',
      line: 'has a report() method',
    },
  ];

  it.each(cases)('is not lost for good: $name is written the next time it is due', async ({ extra, options, path, line }) => {
    const { logger, written } = failsOnce();
    const { application, kernel } = await boot('throws', [], extra, options, logger);

    try {
      for (let index = 0; index < 3; index++) await (await kernel.request(path)).text();
      await kernel.settle();
      expect(written.filter((message) => message.includes(line))).toHaveLength(1);
    } finally {
      await application.shutdown();
    }
  });
});

describe('the line "Reporting an error failed"', () => {
  const unreadable = () => {
    const failure = new Error('x');

    Object.defineProperty(failure, 'message', {
      get() {
        throw new Error('getter');
      },
    });

    return failure;
  };
  const cases: { name: string; thrown: () => unknown; exception: string }[] = [
    { name: 'names a thrown string', thrown: () => 'the reporters said no', exception: 'the reporters said no' },
    {
      name: 'names the message of an error',
      thrown: () => new Error('the reporters refused'),
      exception: 'the reporters refused',
    },
    { name: 'is written for an error whose message cannot be read', thrown: unreadable, exception: 'Unprintable error' },
  ];

  // The error of a request (`reportError`) and the error of work after the response (`reportLate`) write the same line.
  const paths = [
    { way: 'an error of the request', path: '/fails', status: 500 },
    { way: 'an error of work after the response', path: '/defer-hostile', status: 200 },
  ];
  const combos = paths.flatMap((way) => cases.map((one) => ({ ...way, ...one })));

  it.each(combos)('$name, for $way', async ({ thrown, exception, path, status }) => {
    const lines: { message: string; exception: unknown }[] = [];
    const logger = {
      debug() {},
      info() {},
      warn: (message: string, context: { exception?: unknown } = {}) =>
        void lines.push({ message, exception: context.exception }),
      error() {},
      child: () => logger,
    } as unknown as Logger;
    const { application, kernel } = await boot(
      'throws',
      [],
      {
        reporterThrows: () => {
          throw thrown();
        },
      },
      {},
      logger,
    );

    try {
      expect((await kernel.request(path)).status).toBe(status);
      await kernel.settle();
      expect(lines).toEqual([{ message: 'Reporting an error failed', exception }]);
    } finally {
      await application.shutdown();
    }
  });
});
