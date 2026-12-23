import { createApplication, defineModule } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider, view, type HttpContext, type Next, type PageObject } from '@marmeon/http';
import { PAGE_HEADER, PROTOCOL_VERSION } from '@marmeon/http/protocol';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { SessionServiceProvider } from '@marmeon/session';
import { describe, expect, it } from 'vitest';
import { LiveServiceProvider } from './index.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

/** A global middleware that lets the CDN keep every answer of the app, whatever its `Cache-Control` says. */
class KeptAtTheCdn {
  async handle(_ctx: HttpContext, next: Next<{}>) {
    const response = await next();
    const edited = new Response(response.body, response);

    edited.headers.set('CDN-Cache-Control', 'max-age=600');
    edited.headers.set('Surrogate-Control', 'max-age=600');

    return edited;
  }
}

/** A global middleware that answers itself, before any route, or replaces the `Cache-Control` of what the route answered. */
class AnswersOrReplaces {
  async handle(ctx: HttpContext, next: Next<{}>) {
    if (ctx.request.headers.has('x-test-refuse')) return new Response('refused', { status: 403 });
    const response = await next();

    if (!ctx.request.headers.has('x-test-public')) return response;
    const edited = new Response(response.body, response);

    edited.headers.set('cache-control', 'public, max-age=600');

    return edited;
  }
}

/** What a cache reads. */
const caching = (response: Response) => ({
  control: response.headers.get('cache-control'),
  cdn: response.headers.get('cdn-cache-control'),
  surrogate: response.headers.get('surrogate-control'),
});

// The refusal comes from a request without a session, so the kernel's guard over personal answers does not run for it.
describe('the live stream, in an app whose middleware sets CDN-Cache-Control and Surrogate-Control', async () => {
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [
        EncryptionServiceProvider,
        HttpServiceProvider,
        SessionServiceProvider,
        ServerServiceProvider,
        LiveServiceProvider,
      ],
      middleware: { global: [KeptAtTheCdn, AnswersOrReplaces] },
      modules: [
        defineModule({
          name: 'board',
          routes: openRoutes((Route) => Route.get('/board', () => view('board/Show', {}).live('board.1'))),
        }),
      ],
    },
    { env: { APP_KEY: generateKey(), SESSION_DRIVER: 'memory', NODE_ENV: 'test', LOG_LEVEL: 'silent' } },
  );
  const kernel = createHttpKernel(application, { strictReadOnly: true });

  /** The stream of the page `/board`, asked for by the session that loaded it. */
  async function openStream(headers: Record<string, string> = {}) {
    const page = await kernel.request('/board', { headers: { [PAGE_HEADER]: PROTOCOL_VERSION } });
    const cookie = page.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    const { channel, token } = ((await page.json()) as PageObject).live![0]!;
    const query = `v=1&connection=tab-a-0001&c=${encodeURIComponent(`${token}.${channel}`)}`;
    const stream = await kernel.request(`/_marmeon/live?${query}`, { headers: { cookie, ...headers } });

    expect([stream.status, stream.headers.get('content-type')]).toEqual([200, expect.stringContaining('text/event-stream')]);
    await stream.body?.cancel();

    return stream;
  }

  // Control: the stream belongs to a session, so the kernel's guard over personal answers removes the CDN headers by itself.
  it("control: leaves the stream's Cache-Control byte for byte", async () => {
    const stream = await openStream();

    expect(caching(stream)).toEqual({ control: 'no-cache, no-store, no-transform', cdn: null, surrogate: null });
  });

  it('keeps no-store on a stream whose Cache-Control a middleware replaced', async () => {
    const stream = await openStream({ 'x-test-public': '1' });

    expect(caching(stream)).toEqual({ control: 'private, no-store', cdn: null, surrogate: null });
  });

  it("removes them from a global middleware's own answer on the stream's path", async () => {
    const response = await kernel.request('/_marmeon/live?v=1', { headers: { 'x-test-refuse': '1' } });

    expect([response.status, await response.text()]).toEqual([403, 'refused']);
    expect(caching(response)).toEqual({ control: 'no-store', cdn: null, surrogate: null });
  });

  it('removes them from a refused stream', async () => {
    const response = await kernel.request('/_marmeon/live?v=1&connection=tab-a-0001&c=forged.board.1');

    expect([response.status, response.headers.get('content-type')]).toEqual([401, 'text/plain; charset=utf-8']);
    expect(caching(response)).toEqual({ control: 'no-store', cdn: null, surrogate: null });
  });
});
