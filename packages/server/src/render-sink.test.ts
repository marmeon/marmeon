import { createApplication, defineModule, Logger } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { defer, HttpServiceProvider, view, type HttpContext, type SsrRender } from '@marmeon/http';
import { PAGE_HEADER, PROTOCOL_VERSION } from '@marmeon/http/protocol';
import { describe, expect, it, vi } from 'vitest';
import { FALLBACK_TEMPLATE } from './html.ts';
import { createHttpKernel, type KernelOptions } from './kernel.ts';
import { createDocumentRenderer, type DocumentRendererOptions } from './render.ts';
import { islandRoute } from './test-helpers/island-route.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import {
  collectUnhandledRejections,
  failingLogger,
  type FailingLogger,
  settle,
  SINK_FAILURES,
} from './test-helpers/failing-logger.ts';

/** A UI-free SSR entry whose `props.mode` picks what the renderer does: report, throw, or ask for islands and deferred groups. */
const render: SsrRender = async (page, options = {}) => {
  const props = page.props as { mode?: string; islands?: string[] };

  if (props.mode === 'reports') {
    options.onWarning?.('a warning of the renderer');
    options.onError?.(new Error('a boundary failed'));

    return { html: '<main>rendered</main>' };
  }

  if (props.mode === 'throws') throw new Error('the renderer failed');
  // A thrown value that no `String()` prints: the line must still be written.
  if (props.mode === 'bare') throw Object.create(null);

  const parts = [
    ...(props.islands ?? []).map(async (url) => JSON.stringify(options.resolveIsland ? await options.resolveIsland(url) : null)),
    ...Object.keys(page.deferredProps ?? {}).map(
      async (group) => `<deferred group="${group}">${JSON.stringify(await options.resolveDeferred!(group))}</deferred>`,
    ),
  ];
  const encoder = new TextEncoder();
  // Streamed, so that the headers are out before a deferred group is computed.
  const html = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode('<main>shell</main>'));
      await Promise.all(parts.map((part) => part.then((chunk) => controller.enqueue(encoder.encode(chunk)))));
      controller.close();
    },
  });

  return { html, streamedProps: Object.keys(page.deferredProps ?? {}) };
};

const routes = openRoutes((Route) => {
  Route.get('/reports', () => view('pages/Show', { mode: 'reports' }));
  Route.get('/throws', () => view('pages/Show', { mode: 'throws' }));
  Route.get('/page', (ctx: HttpContext) =>
    view('pages/Show', { islands: (new URL(ctx.request.url).searchParams.get('islands') ?? '').split(',').filter(Boolean) }),
  );
  Route.get(
    '/islands/broken',
    islandRoute(() => {
      throw new Error('the island failed');
    }),
  );
  Route.get('/bare', () => view('pages/Show', { mode: 'bare' }));
  Route.get('/deferred-revoked', () =>
    view('pages/Show', {
      report: defer(() => {
        throw revokedProxy();
      }),
    }),
  );
  Route.get('/deferred-getter', () =>
    view('pages/Show', {
      report: defer(() => {
        const error = new Error('x');

        Object.defineProperty(error, 'message', {
          get() {
            throw new Error('getter');
          },
        });
        throw error;
      }),
    }),
  );
  Route.get('/deferred-bare', () =>
    view('pages/Show', {
      report: defer(() => {
        throw Object.create(null);
      }),
    }),
  );
  Route.get('/slow', () => view('pages/Show', { slow: defer(() => new Promise(() => {})) }));
  Route.post('/write', () => view('status::Index', {}));
  Route.get('/deferred', () =>
    view('pages/Show', {
      report: defer(() => {
        throw new Error('the group failed');
      }),
    }),
  );
  Route.get('/bases/:token', () => {
    throw new Error('the base failed');
  }).name('bases.show');
  Route.get('/bases/:token/edit', (ctx: HttpContext<{}, { token: string }>) =>
    view('bases/Edit', {}).layer({ base: 'bases.show', params: { token: ctx.params.token } }),
  );
  Route.get('/loop/a', () => view('loop/A', {}).layer({ base: 'loop.b' })).name('loop.a');
  Route.get('/loop/b', () => view('loop/B', {}).layer({ base: 'loop.a' })).name('loop.b');
});
/** The app, its kernel and `logger` as its sink; `renderer` and `kernel` add to the defaults. */
const build = async (
  logger: FailingLogger,
  options: { renderer?: Partial<DocumentRendererOptions>; kernel?: KernelOptions } = {},
) => {
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider],
      modules: [defineModule({ name: 'sink', routes })],
    },
    { env: { APP_KEY: generateKey() }, override: (container) => container.instance(Logger, logger) },
  );
  const renderer = createDocumentRenderer({ template: () => FALLBACK_TEMPLATE, ssr: () => render, ...options.renderer });

  return { logger, kernel: createHttpKernel(application, { renderer, ...options.kernel }) };
};

describe.each(SINK_FAILURES)('a log sink that %s while a page renders', (failure) => {
  const setup = () => build(failingLogger(failure));

  it('renders the document although the renderer’s warning and a boundary’s error cannot be logged', async () => {
    const { logger, kernel } = await setup();
    const rejections = collectUnhandledRejections();
    const response = await kernel.request('/reports');
    const body = await response.text();

    await settle();
    expect(response.status).toBe(200);
    expect(body).toContain('<main>rendered</main>');
    expect(logger.calls.warn).toContain('a warning of the renderer');
    expect(logger.calls.error).toContain(
      'Server rendering of [pages/Show] failed in a Suspense boundary — the browser renders that part',
    );
    expect(rejections).toEqual([]);
  });

  it('shows the shell although the failure of the renderer cannot be logged', async () => {
    const { logger, kernel } = await setup();
    const rejections = collectUnhandledRejections();
    const response = await kernel.request('/throws');
    const body = await response.text();

    await settle();
    expect(response.status).toBe(200);
    expect(body).toContain('id="marmeon-page"');
    expect(logger.calls.error).toContain('Server rendering of [pages/Show] failed — the browser renders the page');
    expect(rejections).toEqual([]);
  });

  it('hands the page the result of a failed island although the failure cannot be logged', async () => {
    const { logger, kernel } = await setup();
    const rejections = collectUnhandledRejections();
    const response = await kernel.request('/page?islands=/islands/broken');
    const body = await response.text();

    await settle();
    expect(response.status).toBe(200);
    expect(body).toContain('"status":"exception"');
    expect(logger.calls.error.some((line) => line.includes('failed — it shows its error'))).toBe(true);
    expect(rejections).toEqual([]);
  });

  it('streams a failed deferred group as null although the failure cannot be logged', async () => {
    const { logger, kernel } = await setup();
    const rejections = collectUnhandledRejections();
    const response = await kernel.request('/deferred');
    const body = await response.text();

    await settle();
    expect(response.status).toBe(200);
    expect(body).toContain('<deferred group="default">null</deferred>');
    expect(logger.calls.error.some((line) => line.includes('failed while streaming'))).toBe(true);
    expect(rejections).toEqual([]);
  });

  it('shows a layer alone when its failing base cannot be logged', async () => {
    const { logger, kernel } = await setup();
    const rejections = collectUnhandledRejections();
    const response = await kernel.request('/bases/1/edit');
    const body = await response.text();

    await settle();
    expect(response.status).toBe(200);
    expect(body).toContain('"layers":[');
    expect(body).toContain('bases/Edit');
    expect(
      logger.calls.error.some((line) => line.includes('of the layer [bases/Edit] failed (500) — the layer shows alone')),
    ).toBe(true);
    expect(rejections).toEqual([]);
  });

  it('stops bases in a circle although the depth limit cannot be logged', async () => {
    const { logger, kernel } = await setup();
    const rejections = collectUnhandledRejections();
    const response = await kernel.request('/loop/a');
    const body = await response.text();

    await settle();
    expect(response.status).toBe(200);
    expect(body).toContain('loop/A');
    expect(logger.calls.error.some((line) => line.includes('bases stacked (a cycle?) — it shows alone'))).toBe(true);
    expect(rejections).toEqual([]);
  });
});

describe('a log line the renderer writes', () => {
  it('names a renderer failure that no String() prints', async () => {
    const { logger, kernel } = await build(failingLogger('throws', []));
    const shell = await kernel.request('/bare');

    expect(shell.status).toBe(200);
    expect(await shell.text()).toContain('id="marmeon-page"');
    expect(logger.calls.error).toContain('Server rendering of [pages/Show] failed — the browser renders the page');
  });

  it('names a deferred failure that no String() prints', async () => {
    const { logger, kernel } = await build(failingLogger('throws', []));
    const deferred = await kernel.request('/deferred-bare');
    const body = await deferred.text();

    expect(deferred.status).toBe(200);
    expect(body).toContain('<deferred group="default">null</deferred>');
    expect(logger.calls.error.some((line) => line.includes('failed while streaming'))).toBe(true);
  });
});

/** A logger that records each error line with its context; plain functions, so no spy swallows a rejection. */
function recordingLogger() {
  const lines: [string, Record<string, unknown>][] = [];
  const logger = {
    debug() {},
    info() {},
    warn() {},
    error: (message: string, context: Record<string, unknown> = {}) => void lines.push([message, context]),
    child: () => logger,
  };

  return { logger: logger as unknown as FailingLogger, lines };
}

describe('the context of a deferred failure that cannot be read', () => {
  const contextOf = async (path: string) => {
    const { logger, lines } = recordingLogger();
    const { kernel } = await build(logger);
    const response = await kernel.request(path);
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain('<deferred group="default">null</deferred>');

    return lines.find(([message]) => message.includes('failed while streaming'))?.[1];
  };

  it('writes the fixed text for a thrown value without a prototype', async () => {
    expect(await contextOf('/deferred-bare')).toMatchObject({ exception: 'Error', message: 'Unprintable error' });
  });

  it('writes the fixed text for a thrown value whose prototype cannot be read', async () => {
    expect(await contextOf('/deferred-revoked')).toMatchObject({ exception: 'Error', message: 'Unprintable error' });
  });

  it('writes the fixed text for an Error whose message getter throws', async () => {
    expect(await contextOf('/deferred-getter')).toMatchObject({ exception: 'Error', message: 'Unprintable error' });
  });
});

describe.each(SINK_FAILURES)('a log sink that %s on a line only the renderer writes', (failure) => {
  it('keeps the deferred group null and writes one line when the group takes too long', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const { logger, kernel } = await build(failingLogger(failure));
      const rejections = collectUnhandledRejections();
      const response = await kernel.request('/slow');
      const text = response.text();

      await vi.advanceTimersByTimeAsync(10_000);
      const body = await text;

      await settle();
      expect(response.status).toBe(200);
      expect(body).toContain('<deferred group="default">null</deferred>');
      expect(logger.calls.error.some((line) => line.includes('took longer than'))).toBe(true);
      // The timeout line only: a throw out of the guard would land in the catch and write 'failed while streaming' too.
      expect(logger.calls.error).toHaveLength(1);
      expect(rejections).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the shell when the overlay of a failed rendering fails and cannot be logged', async () => {
    const { logger, kernel } = await build(failingLogger(failure), {
      renderer: {
        failed: async () => {
          throw new Error('overlay failed');
        },
      },
      kernel: { debug: true },
    });
    const rejections = collectUnhandledRejections();
    const response = await kernel.request('http://localhost/throws');
    const body = await response.text();

    await settle();
    expect(response.status).toBe(200);
    expect(body).toContain('id="marmeon-page"');
    expect(logger.calls.error).toContain('Reporting the server-rendering error to the overlay failed');
    expect(rejections).toEqual([]);
  });

  it('answers a write that crossed entries with 409 when the warning cannot be logged', async () => {
    const { logger, kernel } = await build(failingLogger(failure), {
      renderer: { packages: new Map([['status', { template: () => FALLBACK_TEMPLATE, ssr: () => render }]]) },
      kernel: { debug: true },
    });
    const rejections = collectUnhandledRejections();
    const response = await kernel.request('http://localhost/write', {
      method: 'POST',
      headers: { [PAGE_HEADER]: PROTOCOL_VERSION, 'x-marmeon-entry': 'app' },
    });

    await settle();
    expect(response.status).toBe(409);
    expect(response.headers.get('x-marmeon-reload')).toBe('entry');
    expect(logger.calls.warn.some((line) => line.includes("another package entry's document"))).toBe(true);
    expect(rejections).toEqual([]);
  });
});

function revokedProxy(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});

  revoke();

  return proxy;
}
