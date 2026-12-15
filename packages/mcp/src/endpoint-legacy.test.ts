import { Limit, RateLimiter } from '@marmeon/cache';
import { ok } from '@marmeon/core';
import { describe, expect, it } from 'vitest';
import { everyToken } from './index.ts';
import { bootMcpApp, LISTED_ORIGIN, modernRequest, OfficeServer } from './test-helpers/app.ts';

const OFFICE = '/api/office/mcp';

type Rpc = {
  jsonrpc: string;
  id?: unknown;
  result?: Record<string, any>;
  error?: { code: number; message: string; data?: any };
};

const anyInput = { '~standard': { version: 1, vendor: 'test', validate: (value: unknown) => ({ value }) } } as const;
const emptySchema = { type: 'object' } as const;
const runs = { audit: 0 };

const about = OfficeServer.tool({
  name: 'about',
  description: 'Says what the desk is.',
  scopes: everyToken,
  inputSchema: emptySchema,
  input: anyInput,
  handle: () => ok({ about: 'office' }),
});
const audit = OfficeServer.tool({
  name: 'audit',
  description: 'Reads the audit log.',
  scopes: ['audit:read'],
  inputSchema: emptySchema,
  input: anyInput,
  handle: () => {
    runs.audit++;

    return ok({ entries: [] });
  },
});
const open = OfficeServer.resource({
  uri: 'app://about',
  name: 'About',
  scopes: everyToken,
  read: () => ok({ json: { about: 'office' } }),
});
const secret = OfficeServer.resource({
  uri: 'app://audit/log',
  name: 'Audit',
  scopes: ['audit:read'],
  read: () => ok({ text: 'x' }),
});

async function started(
  office: Parameters<typeof bootMcpApp>[0] = { office: { tools: [about, audit], resources: [open, secret] } },
) {
  runs.audit = 0;
  const booted = await bootMcpApp(office);
  const reader = await booted.officeTokens.create(1, 'reader', { abilities: ['notes:read'], expiresIn: null });
  /** One legacy message: the 2025 headers, no `_meta`; `version` is the `MCP-Protocol-Version` header (none when `null`). */
  const send = (
    method: string,
    params: Record<string, unknown> | undefined,
    options: { version?: string | null; token?: string | null; id?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const version = options.version === undefined ? '2025-11-25' : options.version;
    const token = options.token === undefined ? reader.plainText : options.token;

    return booted.kernel.request(OFFICE, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(version === null ? {} : { 'mcp-protocol-version': version }),
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        ...options.headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: options.id ?? 1, method, ...(params === undefined ? {} : { params }) }),
    });
  };
  const rpc = async (response: Response) => (await response.json()) as Rpc;

  return { ...booted, reader, send, rpc };
}

describe('the legacy era of an MCP endpoint', () => {
  it.each([
    ['2025-11-25', '2025-11-25'],
    ['2025-06-18', '2025-06-18'],
    ['2024-11-05', '2025-11-25'],
    ['2099-01-01', '2025-11-25'],
  ])('answers initialize for a client asking %s with %s, the server info and no session', async (asked, answered) => {
    const { send, rpc } = await started();
    const response = await send(
      'initialize',
      { protocolVersion: asked, capabilities: {}, clientInfo: { name: 'c', version: '1' } },
      { version: null },
    );
    const body = await rpc(response);

    expect(response.status).toBe(200);
    expect(response.headers.get('mcp-session-id')).toBeNull();
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(body.result).toMatchObject({
      protocolVersion: answered,
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'office', title: 'Office desk', version: '2.0.0' },
    });
    expect(body.result!.instructions).toContain('Use it for office work.');
    expect(body.result).not.toHaveProperty('resultType');
  });

  it('answers initialize without a protocol version with the newest legacy revision', async () => {
    const { send, rpc } = await started();

    expect((await rpc(await send('initialize', {}, { version: null }))).result?.protocolVersion).toBe('2025-11-25');
  });

  it('answers ping with an empty result and a notification with 202 and no body', async () => {
    const { send, rpc, kernel, reader } = await started();
    const ping = await send('ping', undefined);

    expect(await rpc(ping)).toEqual({ jsonrpc: '2.0', id: 1, result: {} });

    const accepted = await kernel.request(OFFICE, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'mcp-protocol-version': '2025-11-25',
        authorization: `Bearer ${reader.plainText}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });

    expect(accepted.status).toBe(202);
    expect(await accepted.text()).toBe('');
  });

  it('lists only the tools the token sees, with no result type and no cache hints', async () => {
    const { send, rpc } = await started();
    const body = await rpc(await send('tools/list', {}));

    expect((body.result!.tools as { name: string }[]).map((tool) => tool.name)).toEqual(['about']);
    expect(Object.keys(body.result!)).toEqual(['tools']);
  });

  it('calls a visible tool and answers its result as data, without a result type', async () => {
    const { send, rpc } = await started();
    const body = await rpc(await send('tools/call', { name: 'about', arguments: {} }));

    expect(body.result).toMatchObject({ structuredContent: { about: 'office' } });
    expect(body.result).not.toHaveProperty('resultType');
    expect(body.result).not.toHaveProperty('ttlMs');
  });

  it('answers a hidden tool as one that does not exist, byte for byte, and does not run it', async () => {
    const { send } = await started();
    const hidden = await send('tools/call', { name: 'audit', arguments: {} });
    const unknown = await send('tools/call', { name: 'nothing', arguments: {} });
    const hiddenText = await hidden.text();

    expect(hidden.status).toBe(200);
    expect(JSON.parse(hiddenText).error.code).toBe(-32602);
    expect(hiddenText.replaceAll('audit', 'nothing')).toBe(await unknown.text());
    expect(runs.audit).toBe(0);
  });

  it('lists and reads resources the token sees, in the legacy shape', async () => {
    const { send, rpc } = await started();
    const list = await rpc(await send('resources/list', {}));
    const read = await rpc(await send('resources/read', { uri: 'app://about' }));
    const templates = await rpc(await send('resources/templates/list', {}));

    expect((list.result!.resources as { uri: string }[]).map((resource) => resource.uri)).toEqual(['app://about']);
    expect(Object.keys(list.result!)).toEqual(['resources']);
    expect(read.result).toEqual({
      contents: [{ uri: 'app://about', mimeType: 'application/json', text: '{"about":"office"}' }],
    });
    expect(templates.result).toEqual({ resourceTemplates: [] });
  });

  it('answers a resource that is not found, or hidden, with -32002 and the same bytes', async () => {
    const { send } = await started();
    const hidden = await send('resources/read', { uri: 'app://audit/log' });
    const unknown = await send('resources/read', { uri: 'app://none' });
    const hiddenText = await hidden.text();

    expect(hidden.status).toBe(200);
    expect(JSON.parse(hiddenText).error).toEqual({
      code: -32002,
      message: 'Resource not found',
      data: { uri: 'app://audit/log' },
    });
    expect(hiddenText.replaceAll('app://audit/log', 'app://none')).toBe(await unknown.text());
  });

  it('refuses a request without the version header, or with an unknown one, with -32022 naming every version', async () => {
    const { send, rpc } = await started();

    for (const version of [null, '2024-11-05']) {
      const response = await send('tools/list', {}, { version });
      const body = await rpc(response);

      expect([response.status, body.error?.code]).toEqual([400, -32022]);
      expect(body.error?.data.supported).toEqual(['2026-07-28', '2025-11-25', '2025-06-18']);
      expect(body.error?.message).toContain('2025-06-18');
    }
  });

  it('answers an unknown legacy method in band', async () => {
    const { send, rpc } = await started();
    const response = await send('nothing/here', {});

    expect([response.status, (await rpc(response)).error?.code]).toEqual([200, -32601]);
  });

  it('keeps the gate of the modern era: no token, a wrong Origin and a GET are refused for initialize too', async () => {
    const { send, kernel } = await started();
    const noToken = await send('initialize', { protocolVersion: '2025-11-25' }, { version: null, token: null });
    const badOrigin = await send(
      'initialize',
      { protocolVersion: '2025-11-25' },
      { version: null, headers: { origin: 'https://evil.example' } },
    );
    const goodOrigin = await send(
      'initialize',
      { protocolVersion: '2025-11-25' },
      { version: null, headers: { origin: LISTED_ORIGIN } },
    );
    const get = await kernel.request(OFFICE, { method: 'GET', headers: { accept: 'text/event-stream' } });

    expect(noToken.status).toBe(401);
    expect(noToken.headers.get('www-authenticate')).toMatch(/^Bearer/);
    expect(badOrigin.status).toBe(403);
    expect(goodOrigin.status).toBe(200);
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST');
  });

  it('refuses a legacy Mcp-Method that is not the method of the body, and does not run the handler', async () => {
    const { send, rpc, office } = await started();
    const response = await send(
      'tools/call',
      { name: 'audit', arguments: {} },
      { token: office.plainText, headers: { 'mcp-method': 'tools/list' } },
    );

    expect([response.status, (await rpc(response)).error?.code]).toEqual([400, -32020]);
    expect(runs.audit).toBe(0);
  });

  it.each([
    ['a name that is another tool', 'about'],
    ['a name that is repeated', 'audit, audit'],
    ['a name that is not the sentinel form of the tool', '=?base64?YXVkaXR?='],
  ])('refuses a legacy Mcp-Name with %s, and does not run the handler', async (_what, name) => {
    const { send, rpc, office } = await started();
    const response = await send(
      'tools/call',
      { name: 'audit', arguments: {} },
      { token: office.plainText, headers: { 'mcp-name': name } },
    );

    expect([response.status, (await rpc(response)).error?.code]).toEqual([400, -32020]);
    expect(runs.audit).toBe(0);
  });

  it('serves a legacy call whose Mcp-Method and Mcp-Name agree, and one that sends neither', async () => {
    const { send, rpc, office } = await started();
    const agreeing = await send(
      'tools/call',
      { name: 'audit', arguments: {} },
      { token: office.plainText, headers: { 'mcp-method': 'tools/call', 'mcp-name': 'audit' } },
    );
    const bare = await send('tools/call', { name: 'audit', arguments: {} }, { token: office.plainText });

    expect((await rpc(agreeing)).result).toMatchObject({ structuredContent: { entries: [] } });
    expect((await rpc(bare)).result).toMatchObject({ structuredContent: { entries: [] } });
    expect(runs.audit).toBe(2);
  });

  it('lets a token with the scope see, run and read what a hidden call cannot (the positive control)', async () => {
    const { send, rpc, office } = await started();
    const list = await rpc(await send('tools/list', {}, { token: office.plainText }));
    const read = await rpc(await send('resources/read', { uri: 'app://audit/log' }, { token: office.plainText }));

    expect((list.result!.tools as { name: string }[]).map((tool) => tool.name)).toEqual(['about', 'audit']);
    expect((await rpc(await send('tools/call', { name: 'audit' }, { token: office.plainText }))).result).toMatchObject({
      structuredContent: { entries: [] },
    });
    expect(runs.audit).toBe(1);
    expect(read.result).toEqual({ contents: [{ uri: 'app://audit/log', mimeType: 'text/plain', text: 'x' }] });
  });

  it('answers the resources methods of a server without resources as unknown in band, and the modern call with 404', async () => {
    const { send, rpc, kernel, office } = await started({ office: { tools: [about] } });

    for (const [method, params] of [
      ['resources/list', {}],
      ['resources/read', { uri: 'app://about' }],
      ['resources/templates/list', {}],
    ] as const) {
      const response = await send(method, params);

      expect([method, response.status, (await rpc(response)).error?.code]).toEqual([method, 200, -32601]);
    }

    const modern = await kernel.request(OFFICE, modernRequest('resources/list', {}, { token: office.plainText }).init);

    expect(modern.status).toBe(404);
  });

  it('keeps the eras apart: server/discover with a legacy header, initialize and ping of the modern era', async () => {
    const { send, rpc, kernel, reader } = await started();
    const discover = await send('server/discover', {});

    expect([discover.status, (await rpc(discover)).error?.code]).toEqual([200, -32601]);

    for (const method of ['initialize', 'ping']) {
      const modern = await kernel.request(OFFICE, modernRequest(method, {}, { token: reader.plainText }).init);

      expect([method, modern.status, (await rpc(modern)).error?.code]).toEqual([method, 404, -32601]);
    }
  });

  it('answers DELETE with the router’s 404, as there is no session to end', async () => {
    const { kernel, reader } = await started();
    const response = await kernel.request(OFFICE, { method: 'DELETE', headers: { authorization: `Bearer ${reader.plainText}` } });

    expect(response.status).toBe(404);
    expect(response.headers.get('allow')).toBeNull();
  });

  it('answers invalid arguments of tools/call in the body of a 200', async () => {
    const { send, rpc } = await started();
    const response = await send('tools/call', { name: 'about', arguments: [] });

    expect([response.status, (await rpc(response)).error?.code]).toEqual([200, -32602]);
  });

  it('limits legacy requests of a token as it limits modern ones', async () => {
    const { send, application } = await started();

    application.container.make(RateLimiter).for(OfficeServer.limiter, (ctx) => Limit.perMinute(2).by(OfficeServer.tokenKey(ctx)));
    const statuses = [];

    for (let i = 0; i < 3; i++) statuses.push((await send('ping', undefined)).status);

    expect(statuses).toEqual([200, 200, 429]);
  });
});
