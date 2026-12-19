import { Container, createApplication, defineModule } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import {
  ClearClientHistory,
  ClientHistory,
  Controller,
  defineRequest,
  HttpServiceProvider,
  json,
  RedirectResult,
  view,
  type ContextOf,
  type HttpContext,
} from '@marmeon/http';
import { Actions, type ActionHost, type Submissions } from '@marmeon/http/client/adapter';
import {
  ACTION_HEADER,
  ACTION_REDIRECT_HEADER,
  FLASH_BODY_HEADER,
  FLASH_HEADER,
  Flasher,
  LOCATION_HEADER,
  protocolHeaders,
} from '@marmeon/http/internal';
import type { Next } from '@marmeon/router';
import { openRoutes } from './test-helpers/open-routes.ts';
import * as v from 'valibot';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { createHttpKernel } from './kernel.ts';
import { createResponseFactory, toActionResponse } from './render.ts';

const ACTION = { ...protocolHeaders(), [ACTION_HEADER]: 'true', accept: 'application/json', 'content-type': 'application/json' };

describe('createHttpKernel — actions', async () => {
  const StoreRequest = defineRequest({
    schema: v.object({ label: v.pipe(v.string(), v.minLength(1, 'The label is required.')) }),
  });

  class Cached {
    async handle(_ctx: HttpContext, next: Next<{}>) {
      const response = await next();
      const cached = new Response(response.body, response);

      cached.headers.set('cache-control', 'public, max-age=3600');

      return cached;
    }
  }
  class StoreLinkController extends Controller {
    static request = StoreRequest;
    handle(ctx: ContextOf<typeof StoreRequest>) {
      return this.redirect(`/links?added=${ctx.body.label}`);
    }
  }
  const routes = openRoutes((Route) => {
    Route.delete('/links/:link', (ctx: HttpContext<{}, { link: string }>) => json({ deleted: Number(ctx.params.link) })).name(
      'links.destroy',
    );
    Route.post('/links', StoreLinkController).name('links.store');
    Route.middleware(Cached)
      .post('/cached', () => json({ at: 'now' }))
      .name('cached');
    Route.post('/page', () => view('links/Index', {})).name('page');
  });
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider],
      modules: [defineModule({ name: 'actions', routes })],
    },
    { env: { APP_KEY: generateKey() } },
  );
  const app = createHttpKernel(application, { debug: true });

  it('answers with the JSON of `json()` — never cached: no-store, whatever the route set, and Vary on the action header', async () => {
    const response = await app.request('/links/7', { method: 'DELETE', headers: ACTION });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: 7 });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('vary')).toContain(ACTION_HEADER);
    const cached = await app.request('/cached', { method: 'POST', headers: ACTION });

    expect(cached.headers.get('cache-control')).toBe('no-store');
    // The same route without the action header keeps its own Cache-Control.
    expect((await app.request('/cached', { method: 'POST' })).headers.get('cache-control')).toBe('public, max-age=3600');
  });

  it('reports a redirect instead of answering it: 204 with x-marmeon-redirect — nothing for fetch to follow', async () => {
    const response = await app.request('/links', { method: 'POST', headers: ACTION, body: JSON.stringify({ label: 'Blog' }) });

    expect(response.status).toBe(204);
    expect(response.headers.get(ACTION_REDIRECT_HEADER)).toBe('/links?added=Blog');
    expect(response.headers.get('location')).toBeNull();
    // Without the header (a form, no JavaScript): the redirect as it is.
    expect(
      (
        await app.request('/links', {
          method: 'POST',
          body: JSON.stringify({ label: 'Blog' }),
          headers: { 'content-type': 'application/json' },
        })
      ).status,
    ).toBe(303);
  });

  it('answers invalid input with 422 and the field errors — never a redirect back to the form', async () => {
    const response = await app.request('/links', { method: 'POST', headers: ACTION, body: JSON.stringify({ label: '' }) });

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ errors: { label: ['The label is required.'] } });
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('refuses to answer an action with a page: 406, JSON', async () => {
    const response = await app.request('/page', { method: 'POST', headers: ACTION });

    expect(response.status).toBe(406);
    expect(response.headers.get('content-type')).toContain('json');
    expect(((await response.json()) as { message: string }).message).toMatch(/is a page — an action \(useAction\) gets data/);
  });
});

describe('ClearClientHistory and actions', () => {
  it('signing out through an action is a 409 to the page it was sent from — the client leaves its memory behind', async () => {
    const history = new ClientHistory();

    history.clear();
    const middleware = new ClearClientHistory(history);
    const request = new Request('https://app.test/logout', {
      method: 'POST',
      headers: { ...protocolHeaders(), [ACTION_HEADER]: 'true', referer: 'https://app.test/settings/tokens' },
    });
    const response = await middleware.handle({ request } as HttpContext, async () => Response.json({ ok: true }));

    expect(response.status).toBe(409);
    expect(response.headers.get(LOCATION_HEADER)).toBe('/settings/tokens');
    const redirected = await middleware.handle(
      { request } as HttpContext,
      async () => new Response(null, { status: 303, headers: { location: '/login' } }),
    );

    expect(redirected.headers.get(LOCATION_HEADER)).toBe('/login');
    // Another site's Referer is not followed.
    const foreign = new Request('https://app.test/logout', {
      method: 'POST',
      headers: { ...protocolHeaders(), [ACTION_HEADER]: 'true', referer: 'https://evil.test/' },
    });

    expect(
      (await middleware.handle({ request: foreign } as HttpContext, async () => Response.json({}))).headers.get(LOCATION_HEADER),
    ).toBe('/');
  });
});

describe('createHttpKernel — flash messages too big for the header', async () => {
  const BODY = { ...ACTION, [FLASH_BODY_HEADER]: 'true' };
  const lines = 'x'.repeat(16 * 1024);
  /** The encoded length of one message of `key` with `size` characters of data (an id is a UUID: 36 characters). */
  const encodedLength = (size: number) =>
    encodeURIComponent(JSON.stringify([{ id: '0'.repeat(36), key: 'edge', data: 'x'.repeat(size) }])).length;
  const edge = 1024 - encodedLength(0);
  const BIG = encodeURIComponent(JSON.stringify([{ id: 'a', key: 'bulk', data: lines }]));
  const GZIPPED = gzipSync(JSON.stringify({ ok: 1 }));
  const routes = openRoutes((Route) => {
    Route.post('/bulk', () => json({ done: 50 }, { headers: { 'x-own': '1' } }).flash('bulk', { lines }));
    Route.post('/edge', () => json({ done: 1 }).flash('edge', 'x'.repeat(edge)));
    Route.post('/over', () => json({ done: 1 }).flash('edge', 'x'.repeat(edge + 1)));
    Route.post('/empty', () => json(undefined).flash('bulk', { lines }));
    Route.post('/moved', () => json({ a: 1 }, { status: 302, headers: { location: '/x' } }).flash('bulk', { lines }));
    Route.post(
      '/gzip',
      () =>
        new Response(GZIPPED, {
          headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'x-marmeon-flash': BIG },
        }),
    );
    Route.post(
      '/gzipped-redirect',
      () =>
        new Response(GZIPPED, {
          status: 303,
          headers: { location: '/done', 'content-encoding': 'gzip', 'x-marmeon-flash': BIG },
        }),
    );
    Route.post('/multiple', () => Response.json({ a: 1 }, { status: 300, headers: { 'x-marmeon-flash': BIG } }));
    Route.post('/unchanged', () => new Response(null, { status: 304, headers: { 'x-marmeon-flash': BIG } }));
    Route.post('/malformed', () => Response.json({ ok: 1 }, { headers: { 'x-marmeon-flash': '%'.repeat(2000) } }));
    Route.post('/notarray', () =>
      Response.json({ ok: 1 }, { headers: { 'x-marmeon-flash': encodeURIComponent(JSON.stringify({ a: lines })) } }),
    );
    Route.post('/invalid', () => json({ errors: { a: ['Bad.'] } }, { status: 422 }).flash('bulk', { lines }));
    Route.post('/tagged', () => json({ a: 1 }, { headers: { etag: '"abc"' } }).flash('bulk', { lines }));
    Route.post(
      '/text',
      () =>
        new Response('plain', {
          headers: { 'x-marmeon-flash': encodeURIComponent(JSON.stringify([{ id: 'a', key: 'bulk', data: lines }])) },
        }),
    );
  });
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider],
      modules: [defineModule({ name: 'flash-body', routes })],
    },
    { env: { APP_KEY: generateKey() } },
  );
  const app = createHttpKernel(application, { debug: true });
  const send = (path: string, headers: Record<string, string>) => app.request(path, { method: 'POST', headers });

  /** The client core on top of `answer`: what `useAction` reads of the response. */
  function client(answer: (url: string, init: RequestInit) => Promise<Response> | Response) {
    const host: ActionHost = {
      left: false,
      href: 'https://app.test/',
      fetch: async (url, init) => answer(url, init),
      leaveFor: () => {},
      changed: () => {},
      visit: async () => {},
      request: (target, _method, _data) => ({ url: target.pathname, headers: {} }),
      confirm: async () => true,
      flash: () => {},
    };

    return new Actions(host, { add: () => () => {} } as unknown as Submissions);
  }

  const throughApp = (path: string) => client((url, init) => app.request(url, init)).run(path, { method: 'post' });

  it('a 16 KB flash message arrives whole in the body; the header never carries it', async () => {
    const response = await send('/bulk', BODY);

    expect(response.headers.get(FLASH_HEADER)).toBeNull();
    expect(response.headers.get(FLASH_BODY_HEADER)).toBe('true');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-own')).toBe('1');
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({
      status: 200,
      data: { done: 50 },
      flash: [{ id: expect.any(String), key: 'bulk', data: { lines } }],
    });
  });

  it('reaches `result.flash` whole through the client core', async () => {
    expect(await throughApp('/bulk')).toEqual({
      ok: true,
      kind: 'data',
      status: 200,
      data: { done: 50 },
      flash: [{ id: expect.any(String), key: 'bulk', data: { lines } }],
    });
  });

  it('keeps a message of exactly 1024 encoded characters in the header, and sends one character more in the body', async () => {
    const atLimit = await send('/edge', BODY);

    expect(atLimit.headers.get(FLASH_HEADER)).toHaveLength(1024);
    expect(atLimit.headers.get(FLASH_BODY_HEADER)).toBeNull();
    expect(await atLimit.json()).toEqual({ done: 1 });
    const over = await send('/over', BODY);

    expect(over.headers.get(FLASH_HEADER)).toBeNull();
    expect(over.headers.get(FLASH_BODY_HEADER)).toBe('true');
    expect(await over.json()).toMatchObject({ status: 200, data: { done: 1 }, flash: [{ key: 'edge' }] });
  });

  it('answers a null-body status with 200 and the original status in the envelope', async () => {
    const response = await send('/empty', BODY);

    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;

    expect(body).toEqual({ status: 204, flash: [expect.objectContaining({ key: 'bulk' })] });
    expect('data' in body).toBe(false);
    expect(await throughApp('/empty')).toMatchObject({ ok: true, kind: 'data', status: 204, flash: [{ key: 'bulk' }] });
  });

  it('wraps the flash of a redirect: 200, x-marmeon-redirect kept, no location — the client reports a redirect with it', async () => {
    const big = { id: 'f1', key: 'bulk', data: { lines } };
    const flasher: Flasher = {
      flashData: () => {},
      pull: () => undefined,
      queueFlash: () => {},
      queueSentBack: () => {},
      takeFlash: () => [big],
      hasFlash: () => false,
      flashed: () => undefined,
    };
    const scope = new Container();

    scope.instance(Flasher, flasher);
    // As the kernel answers it: the renderer first, then what an action's response becomes on its way out.
    const answer = async (init: RequestInit) => {
      const request = new Request('https://app.test/go', { method: 'POST', headers: init.headers as Record<string, string> });
      const rendered = await createResponseFactory()(new RedirectResult('/done'), { request }, scope);

      // The renderer leaves the redirect as it is: a real 303 with its location, the messages in the header.
      expect(rendered.status).toBe(303);
      expect(rendered.headers.get(FLASH_HEADER)).not.toBeNull();

      return toActionResponse(rendered, request);
    };
    const response = await answer({ headers: BODY });

    expect(response.status).toBe(200);
    expect(response.headers.get(ACTION_REDIRECT_HEADER)).toBe('/done');
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get(FLASH_HEADER)).toBeNull();
    expect(await response.json()).toEqual({ status: 204, flash: [big] });
    expect(await client((_url, init) => answer(init)).run('/go', { method: 'post' })).toEqual({
      ok: true,
      kind: 'redirect',
      redirect: '/done',
      flash: [big],
    });
  });

  it('keeps the redirect a redirect for the middleware: a sign-out with big messages ends in a 409 to /login, without the messages', async () => {
    const history = new ClientHistory();
    const flasher: Flasher = {
      flashData: () => {},
      pull: () => undefined,
      queueFlash: () => {},
      queueSentBack: () => {},
      takeFlash: () => [{ id: 'f1', key: 'bulk', data: { lines } }],
      hasFlash: () => false,
      flashed: () => undefined,
    };
    const scope = new Container();

    scope.instance(Flasher, flasher);
    history.clear();
    const request = new Request('https://app.test/logout', {
      method: 'POST',
      headers: { ...BODY, referer: 'https://app.test/settings' },
    });
    // The order of the kernel: the renderer inside the middleware, `toActionResponse` after it.
    const answered = await new ClearClientHistory(history).handle({ request } as HttpContext, () =>
      Promise.resolve(createResponseFactory()(new RedirectResult('/login'), { request }, scope)),
    );
    const response = await toActionResponse(answered, request);

    expect(response.status).toBe(409);
    expect(response.headers.get(LOCATION_HEADER)).toBe('/login');
    // The client leaves before it reads flash messages: a header of that size would only stop a proxy from passing the cookies.
    expect(response.headers.get(FLASH_HEADER)).toBeNull();
    expect(response.headers.get(FLASH_BODY_HEADER)).toBeNull();
    expect(response.headers.get(ACTION_REDIRECT_HEADER)).toBeNull();
  });

  it('wraps a 422 too: the wire status stays 422, the envelope holds the errors and the messages', async () => {
    const response = await send('/invalid', BODY);

    expect(response.status).toBe(422);
    expect(response.headers.get(FLASH_BODY_HEADER)).toBe('true');
    expect(await response.json()).toMatchObject({ status: 422, data: { errors: { a: ['Bad.'] } }, flash: [{ key: 'bulk' }] });
    expect(await throughApp('/invalid')).toEqual({
      ok: false,
      kind: 'invalid',
      errors: { a: ['Bad.'] },
      message: undefined,
    });
  });

  it('drops the body of a redirect from the envelope, as the redirect drops it without messages', async () => {
    const response = await send('/moved', BODY);

    expect(response.status).toBe(200);
    expect(response.headers.get(ACTION_REDIRECT_HEADER)).toBe('/x');
    expect(await response.json()).toEqual({ status: 204, flash: [expect.objectContaining({ key: 'bulk' })] });
  });

  it('drops the etag of a body it replaced', async () => {
    const response = await send('/tagged', BODY);

    expect(response.headers.get(FLASH_BODY_HEADER)).toBe('true');
    expect(response.headers.get('etag')).toBeNull();
    const bytes = (await response.arrayBuffer()).byteLength;

    expect(response.headers.get('content-length') ?? String(bytes)).toBe(String(bytes));
  });

  it('passes an encoded body through byte for byte, its flash header and encoding untouched', async () => {
    const response = await send('/gzip', BODY);

    expect(response.headers.get(FLASH_BODY_HEADER)).toBeNull();
    expect(response.headers.get(FLASH_HEADER)).toBe(BIG);
    expect(response.headers.get('content-encoding')).toBe('gzip');
    expect(Buffer.from(await response.arrayBuffer()).equals(GZIPPED)).toBe(true);
  });

  it('drops the encoding of the body of a redirect it turns into an envelope', async () => {
    const response = await send('/gzipped-redirect', BODY);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-encoding')).toBeNull();
    expect(response.headers.get(FLASH_HEADER)).toBeNull();
    expect(await response.json()).toEqual({ status: 204, flash: [expect.objectContaining({ key: 'bulk' })] });
    expect(await throughApp('/gzipped-redirect')).toMatchObject({ ok: true, kind: 'redirect', redirect: '/done' });
  });

  it('wraps a 3xx without a location like any other status: 300 with its data, 304 answered with 200 and no data', async () => {
    const multiple = await send('/multiple', BODY);

    expect(multiple.status).toBe(300);
    expect(await multiple.json()).toEqual({ status: 300, data: { a: 1 }, flash: [expect.objectContaining({ key: 'bulk' })] });
    const unchanged = await send('/unchanged', BODY);

    expect(unchanged.status).toBe(200);
    expect(unchanged.headers.get(FLASH_HEADER)).toBeNull();
    expect(await unchanged.json()).toEqual({ status: 304, flash: [expect.objectContaining({ key: 'bulk' })] });
    // The client reads a 3xx it was not told to follow as an exception with that status, as without the envelope.
    expect(await throughApp('/multiple')).toEqual({
      ok: false,
      kind: 'exception',
      exception: { type: 'server', status: 300, message: undefined },
    });
    expect(await throughApp('/unchanged')).toEqual({
      ok: false,
      kind: 'exception',
      exception: { type: 'server', status: 304, message: undefined },
    });
  });

  it.each([
    ['malformed', '/malformed'],
    ['no array', '/notarray'],
  ])('keeps a flash header an app wrote that is %s: no envelope, no error', async (_name, path) => {
    const response = await send(path, BODY);

    expect(response.status).toBe(200);
    expect(response.headers.get(FLASH_BODY_HEADER)).toBeNull();
    expect(response.headers.get(FLASH_HEADER)).not.toBeNull();
    expect(await response.json()).toEqual({ ok: 1 });
  });

  it('leaves a body that is no JSON in the header: nothing can carry it in an envelope', async () => {
    const response = await send('/text', BODY);

    expect(response.headers.get(FLASH_BODY_HEADER)).toBeNull();
    expect(response.headers.get(FLASH_HEADER)).not.toBeNull();
    expect(await response.text()).toBe('plain');
  });

  it.each([
    ['without the marker', ACTION],
    ['with a marker that is not true', { ...ACTION, [FLASH_BODY_HEADER]: '1' }],
  ])('answers as before %s: the header carries the messages, the body is the plain data', async (_name, headers) => {
    const response = await send('/bulk', headers);

    expect(response.headers.get(FLASH_BODY_HEADER)).toBeNull();
    const header = response.headers.get(FLASH_HEADER);

    expect(header).not.toBeNull();
    expect(JSON.parse(decodeURIComponent(header!))).toEqual([{ id: expect.any(String), key: 'bulk', data: { lines } }]);
    expect(await response.json()).toEqual({ done: 50 });
  });
});
