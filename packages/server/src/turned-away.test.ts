import { createApplication, defineModule } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider, type HttpContext, type Next } from '@marmeon/http';
import {
  ACTION_HEADER,
  ACTION_REDIRECT_HEADER,
  LOCATION_HEADER,
  PAGE_HEADER,
  PROTOCOL_VERSION,
  RELOAD_HEADER,
  TURNED_AWAY_HEADER,
} from '@marmeon/http/protocol';
import { editableResponse } from '@marmeon/router';
import { describe, expect, it } from 'vitest';
import { createHttpKernel } from './kernel.ts';
import { reportTurnedAway } from './render.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

/** The status the global middleware saw on the way out. */
let seen: number | undefined;

/** A global middleware that writes a header into the answer and notes what it saw. */
class Outer {
  async handle(_ctx: HttpContext, next: Next<{}>) {
    const response = editableResponse(await next());

    seen = response.status;
    response.headers.set('x-outer', 'yes');

    return response;
  }
}

/** A route middleware that turns every request away, as its query says, and queues a cookie. */
class TurnsAway {
  async handle(ctx: HttpContext, _next: Next<{}>) {
    const query = new URL(ctx.request.url).searchParams;

    ctx.cookies.set('turned', 'yes');

    return new Response('gone', {
      status: Number(query.get('status') ?? 303),
      headers: { location: query.get('to') ?? '/login', [TURNED_AWAY_HEADER]: '1' },
    });
  }
}

/** A save: its redirect is a success. */
class Saves extends Controller {
  handle() {
    return new Response(null, { status: 303, headers: { location: '/notes' } });
  }
}

const METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;
const VISIT = { [PAGE_HEADER]: PROTOCOL_VERSION };
const ASKS = { ...VISIT, [TURNED_AWAY_HEADER]: '1' };

async function app() {
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider],
      middleware: { global: [Outer] },
      modules: [
        defineModule({
          name: 'turned-away',
          routes: openRoutes((Route) => {
            const guarded = Route.middleware(TurnsAway);

            guarded.get('/guarded', () => ({}));
            for (const method of ['post', 'put', 'patch', 'delete'] as const) guarded[method]('/guarded', () => ({}));
            Route.post('/save', Saves);
          }),
        }),
      ],
    },
    { env: { APP_KEY: generateKey(), LOG_LEVEL: 'silent' } },
  );

  return createHttpKernel(application);
}

const send = async (path: string, method = 'POST', headers: Record<string, string> = ASKS) =>
  (await app()).request(path, { method, headers });
const to = (location: string) => `/guarded?to=${encodeURIComponent(location)}`;
const listed = (response: Response) => (response.headers.get('vary') ?? '').toLowerCase().split(/\s*,\s*/);

describe('a write a middleware turned away, from a client that asks', () => {
  const expectTurnedAway = (response: Response) => {
    expect([
      response.status,
      response.headers.get(TURNED_AWAY_HEADER),
      response.headers.get(ACTION_REDIRECT_HEADER),
      response.headers.get('location'),
    ]).toEqual([204, '1', '/login', null]);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(listed(response)).toEqual(expect.arrayContaining([PAGE_HEADER, TURNED_AWAY_HEADER]));
    expect([response.headers.get('x-outer'), seen]).toEqual(['yes', 303]);
  };

  it.each(METHODS)('answers a %s with 204, the mark and the address', async (method) => {
    expectTurnedAway(await send('/guarded', method));
  });

  it('answers a form with _method with 204, the mark and the address', async () => {
    const response = await (
      await app()
    ).request('/guarded', {
      method: 'POST',
      headers: { ...ASKS, 'content-type': 'application/x-www-form-urlencoded' },
      body: '_method=PUT',
    });

    expectTurnedAway(response);
  });

  it.each([301, 302])('converts a %i too', async (status) => {
    const response = await send(`/guarded?status=${status}`);

    expect([response.status, response.headers.get(ACTION_REDIRECT_HEADER)]).toEqual([204, '/login']);
  });

  it('keeps cookies queued by a middleware on the 204', async () => {
    const response = await send('/guarded');

    expect(response.status).toBe(204);
    expect(response.headers.get('set-cookie')).toContain('turned=');
  });

  it.each([
    ['http://localhost/login?next=1', '/login?next=1'],
    ['/login?next=1#part', '/login?next=1'],
    ['http://localhost//evil.example/x', '/evil.example/x'],
    ['/.//evil.example/x', '/evil.example/x'],
  ])('sends path and query only: %s', async (location, sent) => {
    const response = await send(to(location));

    expect([response.status, response.headers.get(ACTION_REDIRECT_HEADER)]).toEqual([204, sent]);
  });
});

describe('a redirect that stays a redirect', () => {
  const untouched = (response: Response, status = 303, location = '/login') => {
    expect([response.status, response.headers.get('location')]).toEqual([status, location]);
    expect(response.headers.has(ACTION_REDIRECT_HEADER)).toBe(false);
  };

  it('is left alone without the request header', async () => {
    untouched(await send('/guarded', 'POST', VISIT));
  });

  it('is left alone for a request without x-marmeon', async () => {
    untouched(await send('/guarded', 'POST', { [TURNED_AWAY_HEADER]: '1' }));
  });

  it('is left alone for a GET', async () => {
    untouched(await send('/guarded', 'GET'));
  });

  it.each([307, 308])('is left alone with a %i, which repeats the method', async (status) => {
    untouched(await send(`/guarded?status=${status}`), status);
  });

  it("is not converted when it is a controller's after a save", async () => {
    const response = await send('/save');

    untouched(response, 303, '/notes');
    expect(response.headers.has(TURNED_AWAY_HEADER)).toBe(false);
  });

  it('is the 409 of a foreign redirect and carries no mark when it leads to another origin', async () => {
    const response = await send(to('https://elsewhere.example/login'));

    expect([response.status, response.headers.get(LOCATION_HEADER), response.headers.get(RELOAD_HEADER)]).toEqual([
      409,
      'https://elsewhere.example/login',
      'foreign',
    ]);
    expect(response.headers.has(TURNED_AWAY_HEADER)).toBe(false);
    expect(response.headers.has(ACTION_REDIRECT_HEADER)).toBe(false);
  });

  // The kernel turns a foreign redirect into a 409 first: `reportTurnedAway` refuses another origin on its own too.
  it('is not converted to another origin by itself', async () => {
    const request = new Request('http://localhost/guarded', { method: 'POST', headers: ASKS });
    const response = new Response(null, {
      status: 303,
      headers: { location: 'https://elsewhere.example/x', [TURNED_AWAY_HEADER]: '1' },
    });

    const answer = await reportTurnedAway(response, request);

    expect(answer).toBe(response);
    untouched(answer, 303, 'https://elsewhere.example/x');
  });

  it('is not converted with a `javascript:` location', async () => {
    untouched(await send(to('javascript:alert(1)')), 303, 'javascript:alert(1)');
  });

  it('is answered to an action with its usual 204 and x-marmeon-redirect', async () => {
    const response = await send('/guarded', 'POST', { ...ASKS, [ACTION_HEADER]: 'true' });

    expect([response.status, response.headers.get(ACTION_REDIRECT_HEADER)]).toEqual([204, '/login']);
    expect(listed(response)).toContain(ACTION_HEADER);
    expect(listed(response)).not.toContain(TURNED_AWAY_HEADER);
  });
});
