import { Container, redactText, createApplication, defineModule, Logger, type LogContext } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, defer, HttpServiceProvider, view, type HttpContext, type SsrRender } from '@marmeon/http';
import { protocolHeaders, VALIDATE_HEADER } from '@marmeon/http/internal';
import type { Next } from '@marmeon/router';
import { describe, expect, it } from 'vitest';
import { FALLBACK_TEMPLATE } from './html.ts';
import { createHttpKernel } from './kernel.ts';
import { createDocumentRenderer } from './render.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

const lines: string[] = [];

class MemoryLogger implements Logger {
  debug(): void {}
  info(): void {}
  warn(): void {}
  error(message: string, _context: LogContext = {}): void {
    lines.push(message);
  }

  child(): Logger {
    return this;
  }
}
class LoggingProvider {
  register(container: Container) {
    container.singleton(Logger, () => new MemoryLogger());
  }
}

class Tracks {
  handle(ctx: HttpContext, next: Next<{}>) {
    ctx.cookies.set('tracked', 'yes');

    return next();
  }
}
class Plain extends Controller {
  handle() {
    return this.json({});
  }
}

// Values a mask knows no pattern of, under parameter names it does not treat as sensitive: only naming the declared route keeps them out.
const invitation = ['ada', 'invite', 'q8z3k1'].join('-');
const share = ['grace', 'share', 'm4x7p2'].join('-');
const outside = ['hopper', 'gone', 'w5n8r6'].join('-');
const live = { accept: 'application/json', 'content-type': 'application/json', ...protocolHeaders(), [VALIDATE_HEADER]: 'name' };

/** A UI-free SSR entry: the shell, then each deferred group as the server resolves it. */
const render: SsrRender = async (page, options = {}) => {
  const groups = Object.keys(page.deferredProps ?? {});
  const encoder = new TextEncoder();
  const html = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode('<main>shell</main>'));
      await Promise.all(
        groups.map(async (group) => controller.enqueue(encoder.encode(JSON.stringify(await options.resolveDeferred?.(group))))),
      );
      controller.close();
    },
  });

  return { html, streamedProps: groups };
};

async function boot(strictReadOnly: boolean, debug: boolean) {
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, LoggingProvider],
      middleware: { global: [Tracks] },
      redact: { patterns: [/acme_[a-z0-9]{6,}/] },
      modules: [
        defineModule({
          name: 'readonly',
          routes: openRoutes((Route) => {
            Route.post('/invitations/:invitation', Plain);
            Route.post('/hooks/acme_9f2k4x7q', Plain);
            Route.post('/answers', Plain);
            Route.get('/answers', Plain);
            Route.get('/shares/:share', (ctx: HttpContext) =>
              view('pages/Show', {
                report: defer(() => {
                  ctx.cookies.set('written-late', 'yes');

                  return 'written';
                }),
              }),
            ).name('shares.show');
          }),
        }),
      ],
    },
    { env: { APP_KEY: generateKey() } },
  );
  const renderer = createDocumentRenderer({ template: () => FALLBACK_TEMPLATE, ssr: () => render });

  return createHttpKernel(application, { debug, strictReadOnly, renderer });
}

const post = (kernel: Awaited<ReturnType<typeof boot>>, path: string) =>
  kernel.request(path, { method: 'POST', headers: live, body: '{}' });

describe('a request whose Accept lists text/event-stream', () => {
  const accept = 'application/json, text/event-stream';

  it('is read-only as a GET of an ordinary route, even when it lists application/json too', async () => {
    const kernel = await boot(true, true);
    const response = await kernel.request('/answers', { headers: { accept } });
    const { message } = (await response.json()) as { message: string };

    expect(response.status).toBe(500);
    expect(message).toContain(
      "cookies.set('tracked') in an event stream on the route GET /answers: an event stream is read-only",
    );
  });

  it('is an ordinary request as a POST: it may set a cookie', async () => {
    const kernel = await boot(true, true);
    const response = await kernel.request('/answers', {
      method: 'POST',
      headers: { accept, 'content-type': 'application/json' },
      body: '{}',
    });

    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([expect.stringMatching(/^tracked=/)]);
  });
});

describe('the reason a read-only request names', () => {
  it('is the declared route in development, never the path with its value', async () => {
    const kernel = await boot(true, true);
    const response = await post(kernel, `/invitations/${invitation}`);
    const { message } = (await response.json()) as { message: string };

    expect(response.status).toBe(500);
    expect(message).toContain(
      "cookies.set('tracked') in a live validation on the route POST /invitations/:invitation: a live validation is read-only",
    );
    expect(message).not.toContain(invitation);
  });

  it('is the declared route in the log line when the app runs without debug', async () => {
    lines.length = 0;
    const kernel = await boot(false, false);

    await post(kernel, `/invitations/${invitation}`);
    expect(
      lines.some((line) =>
        line.includes(
          "cookies.set('tracked') in a live validation on the route POST /invitations/:invitation: a live validation",
        ),
      ),
    ).toBe(true);
    expect(lines.join('\n')).not.toContain(invitation);
  });

  it('is the declared route for a deferred prop that writes after the headers', async () => {
    lines.length = 0;
    const kernel = await boot(false, false);
    const response = await kernel.request(`/shares/${share}`);

    await response.text();
    await kernel.settle();
    expect(
      lines.some((line) =>
        line.includes(
          "cookies.set('written-late') in the route GET /shares/:share (shares.show) after its response headers were sent",
        ),
      ),
    ).toBe(true);
    expect(lines.join('\n')).not.toContain(share);
  });

  it('names no path outside any route — a request that matched none', async () => {
    lines.length = 0;
    const kernel = await boot(false, false);

    await post(kernel, `/gone/${outside}`);
    expect(
      lines.some((line) =>
        line.includes("cookies.set('tracked') in a live validation on a POST request outside any route: a live validation"),
      ),
    ).toBe(true);
    expect(lines.join('\n')).not.toContain(outside);
  });

  it("masks a declared pattern with the app's own redact patterns — the log does not mask the message", async () => {
    lines.length = 0;
    // The core's masks know nothing of this segment: only the app's pattern, applied by the kernel, hides it.
    expect(redactText('/hooks/acme_9f2k4x7q')).toContain('acme_9f2k4x7q');
    const kernel = await boot(false, false);

    await post(kernel, '/hooks/acme_9f2k4x7q');
    expect(
      lines.some((line) =>
        line.includes("cookies.set('tracked') in a live validation on the route POST /hooks/[redacted]: a live validation"),
      ),
    ).toBe(true);
    expect(lines.join('\n')).not.toContain('acme_9f2k4x7q');
  });
});
