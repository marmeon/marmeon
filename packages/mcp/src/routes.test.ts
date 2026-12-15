import type { HttpContext, Next } from '@marmeon/http';
import { defineMiddleware, HttpError, Router, ValidationError } from '@marmeon/http';
import { describe, expect, it } from 'vitest';
import { bootMcpApp, modernRequest, OfficeServer } from './test-helpers/app.ts';

const events: string[] = [];

/** Runs before the `Origin` check and the token: it sees no token, and notes what it saw. */
class Recorder {
  async handle(ctx: HttpContext, next: Next<{}>) {
    events.push(`recorder token=${(ctx as { token?: unknown }).token === undefined ? 'none' : 'set'}`);

    return next();
  }
}

describe('the routes() options of a server', () => {
  it('serves /mcp and names the route <name>.mcp by default', async () => {
    const { kernel, office, application } = await bootMcpApp({ officeRoutes: {} });
    const response = await kernel.request('/api/mcp', modernRequest('server/discover', {}, { token: office.plainText }).init);
    const names = application.container.make(Router).routes.map((route) => route.routeName);

    expect(response.status).toBe(200);
    expect(names).toContain('office.mcp');
    expect(names).toContain('app.mcp');
  });

  it('runs the middleware of the app first, before the Origin check and the token', async () => {
    const { kernel, office } = await bootMcpApp({ officeRoutes: { path: '/office/mcp', middleware: [Recorder] } });
    const path = '/api/office/mcp';

    events.length = 0;
    expect(
      (await kernel.request(path, modernRequest('server/discover', {}, { headers: { origin: 'https://evil.example' } }).init))
        .status,
    ).toBe(403);
    expect(events, 'before the Origin check').toEqual(['recorder token=none']);
    expect((await kernel.request(path, modernRequest('server/discover').init)).status).toBe(401);
    expect(events, 'before the token').toEqual(['recorder token=none', 'recorder token=none']);
    expect((await kernel.request(path, modernRequest('server/discover', {}, { token: office.plainText }).init)).status).toBe(200);
    expect(events).toHaveLength(3);
    expect((await kernel.request(path, { method: 'GET' })).status, 'the 405 routes too').toBe(405);
    expect(events).toHaveLength(4);
  });

  it.each([
    ['a path without a slash', { path: 'mcp' }, /"path" must start with a single "\/"/],
    ['a path of two slashes', { path: '//x' }, /"path" must start with a single "\/"/],
    ['a path that is no string', { path: 5 }, /"path" must start with a single "\/"/],
    ['middleware that is no list', { middleware: Recorder }, /"middleware" must be a list of middleware classes/],
    ['a middleware that is no class', { middleware: ['x'] }, /"middleware" must be a list of middleware classes/],
    [
      'a defineMiddleware() object',
      { middleware: [defineMiddleware('plain', (_ctx, next) => next())] },
      /"middleware" must be a list of middleware classes/,
    ],
    ['an unknown option', { path: '/mcp', middlewares: [Recorder] }, /unknown option "middlewares"/],
    ['options that are no object', 'x', /takes an options object/],
    ['options that are null', null, /takes an options object/],
  ])('refuses %s with H17 naming the server', (_what, options, message) => {
    expect(() => OfficeServer.routes(options as never)).toThrow(/H17/);
    expect(() => OfficeServer.routes(options as never)).toThrow(/The MCP server "office": routes\(\)/);
    expect(() => OfficeServer.routes(options as never)).toThrow(message);
  });
});

class ThrowsValidation {
  handle(): Response {
    throw new ValidationError({ field: ['is wrong'] });
  }
}

class ThrowsTeapot {
  handle(): Response {
    throw new HttpError(418, 'I am a teapot', { 'x-kept': 'yes' });
  }
}

class ThrowsFrozen {
  handle(): Response {
    throw Object.freeze(new HttpError(409, 'Frozen', Object.freeze({ 'x-kept': 'yes' })));
  }
}

class Redirects {
  handle(): Response {
    return Response.redirect('https://app.example.test/elsewhere', 302);
  }
}

describe('what the stack in front of the endpoint answers', () => {
  const asked = async (Middleware: new () => unknown) => {
    const { kernel } = await bootMcpApp({ officeRoutes: { path: '/office/mcp', middleware: [Middleware as never] } });

    return kernel.request('/api/office/mcp', {
      ...modernRequest('server/discover').init,
      headers: { accept: 'application/json' },
    });
  };

  it('keeps the class of a thrown error and adds no-store: a ValidationError still answers 422 with its errors', async () => {
    const response = await asked(ThrowsValidation);

    expect(response.status).toBe(422);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ message: 'is wrong', errors: { field: ['is wrong'] } });
  });

  it('adds no-store to a plain HttpError and keeps its other headers', async () => {
    const response = await asked(ThrowsTeapot);

    expect(response.status).toBe(418);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-kept')).toBe('yes');
  });

  it('adds no-store to a frozen error too', async () => {
    const response = await asked(ThrowsFrozen);

    expect(response.status).toBe(409);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-kept')).toBe('yes');
  });

  it('adds no-store to a response whose headers are immutable', async () => {
    const response = await asked(Redirects);

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://app.example.test/elsewhere');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
});
