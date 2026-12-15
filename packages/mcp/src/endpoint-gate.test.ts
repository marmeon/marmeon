import { describe, expect, it } from 'vitest';
import { APP_URL, bootMcpApp, LISTED_ORIGIN, modernRequest } from './test-helpers/app.ts';

const OFFICE = '/api/office/mcp';
const APP = '/api/app/mcp';

async function started() {
  const booted = await bootMcpApp();
  const send = (path: string, request: ReturnType<typeof modernRequest>) => booted.kernel.request(path, request.init);

  return { ...booted, send };
}

const discover = (token?: string, headers: Record<string, string> = {}) =>
  modernRequest('server/discover', {}, { ...(token === undefined ? {} : { token }), headers });

describe('the token gate of an MCP endpoint', () => {
  it('answers a request without a token with 401, WWW-Authenticate, no-store and no result', async () => {
    const { send } = await started();
    const response = await send(OFFICE, discover());

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(await response.json()).toEqual({ message: 'Unauthenticated.' });
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('answers a token of another guard with 401 and no-store, as it answers no token', async () => {
    const { send, app, desk } = await started();

    for (const token of [app.plainText, desk.plainText]) {
      const response = await send(OFFICE, discover(token));

      expect(response.status).toBe(401);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('set-cookie')).toBeNull();
    }
  });

  it.each([
    ['a Basic header', { authorization: `Basic ${btoa('ada@example.com:secret')}` }],
    ['a malformed token', { authorization: 'Bearer not-a-token' }],
    ['an empty bearer', { authorization: 'Bearer ' }],
  ])('answers %s with 401', async (_what, headers) => {
    const { send } = await started();
    const response = await send(OFFICE, discover(undefined, headers));

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
  });

  it('answers an expired and a revoked token with 401', async () => {
    const { send, officeTokens, clock } = await started();
    const expiring = await officeTokens.create(1, 'short', { abilities: ['*'], expiresIn: { minutes: 1 } });
    const revoked = await officeTokens.create(1, 'revoked', { abilities: ['*'], expiresIn: null });

    expect((await send(OFFICE, discover(expiring.plainText))).status, 'works before it expires').toBe(200);
    expect(await officeTokens.revoke(1, revoked.token.id)).toBe(true);
    clock.travel({ minutes: 2 });
    expect((await send(OFFICE, discover(expiring.plainText))).status).toBe(401);
    expect((await send(OFFICE, discover(revoked.plainText))).status).toBe(401);
  });

  it("refuses another guard's token and the app's token on a server, though user id 1 exists in every table", async () => {
    const { send, app, desk, office } = await started();

    expect((await send(OFFICE, discover(app.plainText))).status, "the app's token on the office server").toBe(401);
    expect((await send(OFFICE, discover(desk.plainText))).status, "the desk's token on the office server").toBe(401);
    expect((await send(APP, discover(office.plainText))).status, "the office's token on the app server").toBe(401);
    expect((await send(APP, discover(desk.plainText))).status, "the desk's token on the app server").toBe(401);
    expect((await send(OFFICE, discover(office.plainText))).status, "the office's token opens it").toBe(200);
    expect((await send(APP, discover(app.plainText))).status, "the app's token opens its own").toBe(200);
  });

  it('answers server/discover to the right token with the result of the server', async () => {
    const { send, office } = await started();
    const response = await send(OFFICE, discover(office.plainText));
    const body = (await response.json()) as { result: { _meta: Record<string, unknown> } };

    expect(response.status).toBe(200);
    expect(body.result._meta['io.modelcontextprotocol/serverInfo']).toEqual({
      name: 'office',
      title: 'Office desk',
      version: '2.0.0',
    });
  });
});

describe('the Origin check of an MCP endpoint', () => {
  it('answers a foreign Origin with 403 before the token is looked at, even for no token or a bad one', async () => {
    const { send } = await started();

    for (const token of [undefined, 'not-a-token']) {
      const response = await send(OFFICE, discover(token, { origin: 'https://evil.example' }));

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ jsonrpc: '2.0', error: { code: -32600, message: 'Origin not allowed.' } });
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('answers a foreign Origin with a valid token with 403 and does not note a use of the token', async () => {
    const { send, office, lastUsed } = await started();

    expect((await send(OFFICE, discover(office.plainText, { origin: 'https://evil.example' }))).status).toBe(403);
    expect(await lastUsed(), 'the token is untouched').toEqual([null]);
    expect((await send(OFFICE, discover(office.plainText))).status).toBe(200);
    const [used] = await lastUsed();

    expect(used, 'a request that passed notes the use').not.toBeNull();
    expect(Number.isNaN(Date.parse(String(used))), 'as a date').toBe(false);
  });

  it.each([
    'null',
    '',
    'not a url',
    'https://evil.example',
    `${APP_URL}/`,
    `${APP_URL}:8443`,
    'http://app.example.test',
    `${APP_URL}, ${APP_URL}`,
  ])('refuses the Origin %j', async (origin) => {
    const { send, office } = await started();

    expect((await send(OFFICE, discover(office.plainText, { origin }))).status).toBe(403);
  });

  it('lets the origin of APP_URL, a listed origin and no Origin through', async () => {
    const { send, office } = await started();

    expect((await send(OFFICE, discover(office.plainText, { origin: APP_URL }))).status).toBe(200);
    expect((await send(OFFICE, discover(office.plainText, { origin: LISTED_ORIGIN }))).status).toBe(200);
    expect((await send(OFFICE, discover(office.plainText))).status).toBe(200);
  });
});

describe('the routes of an MCP server', () => {
  it('answers GET and HEAD with 405 and Allow: POST, with or without a token', async () => {
    const { kernel, office } = await started();

    for (const method of ['GET', 'HEAD']) {
      for (const authorization of [undefined, `Bearer ${office.plainText}`]) {
        const response = await kernel.request(OFFICE, { method, headers: authorization ? { authorization } : {} });

        expect(response.status, method).toBe(405);
        expect(response.headers.get('allow'), method).toBe('POST');
        expect(response.headers.get('cache-control'), method).toBe('no-store');
        expect(await response.text(), method).toBe('');
      }
    }
  });

  it.each(['GET', 'HEAD'])('checks the Origin of a %s too', async (method) => {
    const { kernel } = await started();

    expect((await kernel.request(OFFICE, { method, headers: { origin: 'https://evil.example' } })).status).toBe(403);
  });

  it('answers DELETE with the router’s 404, with or without a token', async () => {
    const { kernel, office } = await started();

    for (const authorization of [undefined, `Bearer ${office.plainText}`]) {
      const response = await kernel.request(OFFICE, { method: 'DELETE', headers: authorization ? { authorization } : {} });

      expect(response.status).toBe(404);
      expect(response.headers.get('allow')).toBeNull();
    }
  });

  it('stops the start when the routes are loaded and nothing registered the server, and names the server', async () => {
    await expect(bootMcpApp({ registered: [] })).rejects.toThrow(/H17.*The MCP server "(app|office)".*register/s);
    await expect(bootMcpApp({ registered: ['office'] })).rejects.toThrow(/H17.*The MCP server "app".*register/s);
    await expect(bootMcpApp({ registered: ['app'] })).rejects.toThrow(/H17.*The MCP server "office".*register/s);
  });

  it("answers 500 and logs H17 when the endpoint is reached by another guard's token, with no result", async () => {
    const { kernel, desk, errors } = await started();
    const request = discover(desk.plainText);
    const response = await kernel.request('/api/crossed/mcp', request.init);

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ message: 'Server Error' });
    expect(errors.join('\n')).toContain('H17');
  });

  it('puts no-store on every answer, sets no cookie and never echoes a session id', async () => {
    const { send, kernel, office } = await started();
    const notification = {
      init: {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${office.plainText}` },
      },
    };
    const malformed = { init: { ...discover(office.plainText).init, body: '{' } };
    const answers: [number, Response][] = [
      [200, await send(OFFICE, discover(office.plainText, { 'mcp-session-id': 'abc', 'last-event-id': '1' }))],
      [202, await send(OFFICE, notification)],
      [400, await send(OFFICE, malformed)],
      [403, await send(OFFICE, discover(office.plainText, { origin: 'https://evil.example' }))],
      [404, await send(OFFICE, modernRequest('nothing/here', {}, { token: office.plainText }))],
      [405, await kernel.request(OFFICE, { method: 'GET' })],
    ];

    for (const [status, response] of answers) {
      expect(response.status).toBe(status);
      expect(response.headers.get('cache-control'), String(status)).toBe('no-store');
      expect(response.headers.get('set-cookie'), String(status)).toBeNull();
      expect(response.headers.get('mcp-session-id'), String(status)).toBeNull();
    }
  });
});
