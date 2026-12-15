import { mkdirSync, writeFileSync } from 'node:fs';
import { request as nodeRequest } from 'node:http';
import { join } from 'node:path';
import { startServer } from '@marmeon/server';
import type { HttpContext } from '@marmeon/http';
import { describe, expect, it } from 'vitest';
import { MCP_DATA_NOTICE } from './tools.ts';
import { AppServer, bootMcpApp, modernRequest, OfficeServer, type BootOptions, type McpApp } from './test-helpers/app.ts';

const OFFICE = '/api/office/mcp';

async function started(options?: BootOptions) {
  const booted = await bootMcpApp(options);
  const send = (init: RequestInit, path = OFFICE) => booted.kernel.request(path, init);
  const withToken = (init: RequestInit): RequestInit => ({
    ...init,
    headers: { authorization: `Bearer ${booted.office.plainText}`, ...(init.headers as Record<string, string>) },
  });

  return { ...booted, send, withToken };
}

type Rpc = {
  jsonrpc: string;
  id?: unknown;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: any };
};

const rpc = async (response: Response) => (await response.json()) as Rpc;

describe('the request ladder of an MCP endpoint', () => {
  it('answers a notification with 202 and an empty body, and runs no method', async () => {
    const { send, withToken } = await started();
    const response = await send(
      withToken({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      }),
    );

    expect(response.status).toBe(202);
    expect(await response.text()).toBe('');
  });

  it.each([
    ['text/plain', 'text/plain', '{"jsonrpc":"2.0","id":1,"method":"server/discover"}'],
    ['a form body', 'application/x-www-form-urlencoded', 'jsonrpc=2.0&id=1&method=server%2Fdiscover'],
    ['a missing Content-Type', undefined, '{"jsonrpc":"2.0","id":1,"method":"server/discover"}'],
  ])('answers %s with 415 and -32600', async (_what, type, body) => {
    const { send, withToken } = await started();
    const response = await send(withToken({ method: 'POST', headers: type === undefined ? {} : { 'content-type': type }, body }));

    expect(response.status).toBe(415);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect((await rpc(response)).error?.code).toBe(-32600);
  });

  it('answers a body over maxBodyBytes with 413', async () => {
    const { send, withToken } = await started();
    const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { padding: 'x'.repeat(4096) } });
    const response = await send(withToken({ method: 'POST', headers: { 'content-type': 'application/json' }, body: big }));

    expect(response.status).toBe(413);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      jsonrpc: '2.0',
      error: { code: -32600, message: 'The request body is too large.' },
    });
  });

  it.each([
    ['malformed JSON', '{"jsonrpc":', -32700],
    ['an empty body', '', -32700],
    ['a body with a byte order mark', '﻿{"jsonrpc":"2.0","id":1,"method":"server/discover"}', -32700],
    ['a batch', '[{"jsonrpc":"2.0","id":1,"method":"server/discover"}]', -32600],
    ['a message that is not JSON-RPC 2.0', '{"id":1,"method":"server/discover"}', -32600],
    ['an id that is null', '{"jsonrpc":"2.0","id":null,"method":"server/discover"}', -32600],
    ['a fractional id', '{"jsonrpc":"2.0","id":1.5,"method":"server/discover"}', -32600],
  ])('answers %s with 400 and %i', async (_what, body, code) => {
    const { send, withToken } = await started();
    const response = await send(withToken({ method: 'POST', headers: { 'content-type': 'application/json' }, body }));

    expect(response.status).toBe(400);
    expect((await rpc(response)).error?.code).toBe(code);
  });

  it('answers a body that is not UTF-8 with 400 and -32700', async () => {
    const { send, withToken } = await started();
    const response = await send(
      withToken({ method: 'POST', headers: { 'content-type': 'application/json' }, body: new Uint8Array([0x7b, 0xff, 0x7d]) }),
    );

    expect(response.status).toBe(400);
    expect((await rpc(response)).error?.code).toBe(-32700);
  });

  it('reaches the code of each row of the ladder end to end', async () => {
    const { send, office } = await started();
    const ask = (
      method: string,
      params: Record<string, unknown>,
      headers: Record<string, string> = {},
      meta?: Record<string, unknown>,
    ) => {
      const sent = modernRequest(method, params, { token: office.plainText, headers });

      if (meta === undefined) return send(sent.init);
      const body = JSON.parse(sent.init.body as string) as { params: Record<string, unknown> };

      body.params._meta = meta;

      return send({ ...sent.init, body: JSON.stringify(body) });
    };
    const version = '2026-07-28';
    const full = { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} };

    const missingHeader = await ask('server/discover', {}, { 'mcp-protocol-version': '' });
    const mismatched = await ask('server/discover', {}, { 'mcp-protocol-version': '2025-11-25' });
    const unsupported = await ask(
      'server/discover',
      {},
      { 'mcp-protocol-version': '2030-01-01' },
      { ...full, 'io.modelcontextprotocol/protocolVersion': '2030-01-01' },
    );
    const noCapabilities = await ask('server/discover', {}, {}, { 'io.modelcontextprotocol/protocolVersion': version });
    const wrongMethod = await ask('server/discover', {}, { 'mcp-method': 'tools/list' });
    const unknown = await ask('nothing/here', {});
    const legacy = await ask('initialize', { protocolVersion: '2025-11-25' }, { 'mcp-protocol-version': '2025-11-25' }, {});
    const eraless = await ask('tools/list', {}, { 'mcp-protocol-version': '' }, {});
    const nameless = await ask('tools/call', { name: 'a' });
    const named = await ask('tools/call', { name: 'a' }, { 'mcp-name': 'b' });

    expect([missingHeader.status, (await rpc(missingHeader)).error?.code]).toEqual([400, -32020]);
    expect([mismatched.status, (await rpc(mismatched)).error?.code]).toEqual([400, -32020]);
    const unsupportedBody = await rpc(unsupported);

    expect([unsupported.status, unsupportedBody.error?.code]).toEqual([400, -32022]);
    expect(unsupportedBody.error?.data).toEqual({ supported: ['2026-07-28'], requested: '2030-01-01' });
    expect([noCapabilities.status, (await rpc(noCapabilities)).error?.code]).toEqual([400, -32602]);
    expect([wrongMethod.status, (await rpc(wrongMethod)).error?.code]).toEqual([400, -32020]);
    expect([unknown.status, (await rpc(unknown)).error?.code]).toEqual([404, -32601]);
    expect([legacy.status, (await rpc(legacy)).error], 'a legacy initialize is served').toEqual([200, undefined]);
    const erelessBody = await rpc(eraless);

    expect([eraless.status, erelessBody.error?.code]).toEqual([400, -32022]);
    expect(erelessBody.error?.data.supported).toEqual(['2026-07-28', '2025-11-25', '2025-06-18']);
    expect([nameless.status, (await rpc(nameless)).error?.code]).toEqual([400, -32020]);
    expect([named.status, (await rpc(named)).error?.code]).toEqual([400, -32020]);
  });

  it('answers the resources methods of a server that registered no resources as unknown, after the checks of the ladder', async () => {
    const { send, office } = await started({ office: { tools: [] } });
    const list = await send(modernRequest('resources/list', {}, { token: office.plainText }).init);
    const read = await send(
      modernRequest('resources/read', { uri: 'app://a' }, { token: office.plainText, headers: { 'mcp-name': 'app://a' } }).init,
    );

    expect([list.status, (await rpc(list)).error?.code]).toEqual([404, -32601]);
    expect([read.status, (await rpc(read)).error?.code]).toEqual([404, -32601]);
  });

  it('answers server/discover with the shape of the protocol: the id, the version, capabilities, the notice and a private, uncached scope', async () => {
    const { send, office } = await started();
    const response = await send(modernRequest('server/discover', {}, { token: office.plainText, id: 'abc' }).init);
    const body = await rpc(response);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(body).toEqual({
      jsonrpc: '2.0',
      id: 'abc',
      result: {
        resultType: 'complete',
        supportedVersions: ['2026-07-28', '2025-11-25', '2025-06-18'],
        capabilities: { tools: {}, resources: {} },
        instructions: `Use it for office work.\n\n${MCP_DATA_NOTICE}`,
        ttlMs: 0,
        cacheScope: 'private',
        _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'office', title: 'Office desk', version: '2.0.0' } },
      },
    });
    expect((body.result!.instructions as string).endsWith(MCP_DATA_NOTICE)).toBe(true);
  });

  it('announces no resources capability and only the notice for a server that gives neither', async () => {
    const { send, app } = await started();
    const body = await rpc(await send(modernRequest('server/discover', {}, { token: app.plainText }).init, '/api/app/mcp'));

    expect(body.result).toMatchObject({ capabilities: { tools: {} }, instructions: MCP_DATA_NOTICE });
    expect(body.result!.capabilities).not.toHaveProperty('resources');
  });
});

describe('the header lines of the connection', () => {
  const uri = 'app://reports/a,b';
  const read = (extra: Record<string, string> = {}) =>
    modernRequest('resources/read', { uri }, { headers: { 'mcp-name': uri, ...extra } });

  it('refuses a comma in Mcp-Name when the request has no raw header lines, and takes the base64 form of the same URI', async () => {
    const { send, withToken } = await started();
    const plain = await send(withToken(read().init));
    const encoded = await send(withToken(read({ 'mcp-name': `=?base64?${Buffer.from(uri).toString('base64')}?=` }).init));

    expect([plain.status, (await rpc(plain)).error?.code], 'an in-process request: the comma counts as a repetition').toEqual([
      400, -32020,
    ]);
    expect([encoded.status, (await rpc(encoded)).error?.code], 'past the ladder: the URI is looked up').toEqual([200, -32602]);
  });

  it('refuses a comma in the protocol version and in Mcp-Method when the request has no raw header lines', async () => {
    const { send, withToken } = await started();
    const version = await send(
      withToken(modernRequest('server/discover', {}, { headers: { 'mcp-protocol-version': '2026-07-28, 2026-07-28' } }).init),
    );
    const method = await send(
      withToken(modernRequest('server/discover', {}, { headers: { 'mcp-method': 'server/discover, server/discover' } }).init),
    );

    expect((await rpc(version)).error?.code).toBe(-32020);
    expect((await rpc(method)).error?.code).toBe(-32020);
  });

  describe('on a real Node server', () => {
    async function serving(booted: McpApp) {
      const root = booted.application.root;

      mkdirSync(join(root, 'dist/client'), { recursive: true });
      mkdirSync(join(root, 'dist/server'), { recursive: true });
      writeFileSync(
        join(root, 'dist/client/index.html'),
        '<html><head><!--app-head--></head><body><!--app-html--></body></html>',
      );
      writeFileSync(join(root, 'dist/server/ssr.js'), 'export const render = async () => ({ html: "" });');

      return startServer({ app: booted.application, port: 0, mode: 'production' });
    }

    /** One POST to the running server with the header lines exactly as given (a name may repeat). */
    function post(port: number, lines: readonly string[], body: string): Promise<{ status: number; body: Rpc }> {
      return new Promise((resolve, reject) => {
        const req = nodeRequest(
          {
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: OFFICE,
            headers: ['Host', `127.0.0.1:${port}`, ...lines, 'Content-Length', String(Buffer.byteLength(body))],
          },
          (res) => {
            const chunks: Buffer[] = [];

            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () =>
              resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Rpc }),
            );
          },
        );

        req.on('error', reject);
        req.end(body);
      });
    }

    const lines = (token: string, extra: readonly string[]) => [
      'Content-Type',
      'application/json',
      'Authorization',
      `Bearer ${token}`,
      'MCP-Protocol-Version',
      '2026-07-28',
      ...extra,
    ];

    it('refuses a header sent twice, and takes a single Mcp-Name that holds a comma', async () => {
      const booted = await bootMcpApp();
      const running = await serving(booted);

      try {
        const resource = modernRequest('resources/read', { uri });
        const resourceBody = resource.init.body as string;
        const discoverBody = modernRequest('server/discover').init.body as string;
        const single = await post(
          running.port,
          lines(booted.office.plainText, ['Mcp-Method', 'resources/read', 'Mcp-Name', uri]),
          resourceBody,
        );
        const twice = await post(
          running.port,
          lines(booted.office.plainText, ['Mcp-Method', 'resources/read', 'Mcp-Name', 'app://a', 'Mcp-Name', 'app://a']),
          JSON.stringify({ ...JSON.parse(resourceBody), params: { ...JSON.parse(resourceBody).params, uri: 'app://a' } }),
        );
        const twiceMethod = await post(
          running.port,
          lines(booted.office.plainText, ['Mcp-Method', 'server/discover', 'Mcp-Method', 'server/discover']),
          discoverBody,
        );
        const commaMethod = await post(
          running.port,
          lines(booted.office.plainText, ['Mcp-Method', 'server/discover, server/discover']),
          discoverBody,
        );
        const once = await post(running.port, lines(booted.office.plainText, ['Mcp-Method', 'server/discover']), discoverBody);

        expect([single.status, single.body.error?.code], 'one line with a comma is a URI: past the ladder').toEqual([
          200, -32602,
        ]);
        expect([twice.status, twice.body.error?.code], 'the same name twice').toEqual([400, -32020]);
        expect([twiceMethod.status, twiceMethod.body.error?.code], 'the same method twice').toEqual([400, -32020]);
        expect([commaMethod.status, commaMethod.body.error?.code], 'a comma in one line, with raw header lines too').toEqual([
          400, -32020,
        ]);
        expect(once.status).toBe(200);
      } finally {
        await running.close();
        await booted.application.shutdown();
      }
    });
  });
});

describe('tokenKey()', () => {
  it("is the guard and the token's id, and refuses a request that has none of this server's token", async () => {
    const { officeTokens, appTokens, office, app, desk, deskTokens } = await started();
    const officeToken = await officeTokens.find(office.plainText);
    const appToken = await appTokens.find(app.plainText);
    const deskToken = await deskTokens.find(desk.plainText);
    const ctx = (token: unknown) => ({ token }) as unknown as HttpContext;

    expect(OfficeServer.tokenKey(ctx(officeToken))).toBe(`office:${office.token.id}`);
    expect(AppServer.tokenKey(ctx(appToken))).toBe(`api:${app.token.id}`);
    expect(() => OfficeServer.tokenKey(ctx(appToken))).toThrow(/H17/);
    expect(() => OfficeServer.tokenKey(ctx(deskToken))).toThrow(/H17/);
    expect(() => AppServer.tokenKey(ctx(officeToken))).toThrow(/H17/);
    expect(() => OfficeServer.tokenKey(ctx(undefined))).toThrow(/H17/);
    expect(() => OfficeServer.tokenKey(ctx({ id: 1, guard: 'office' }))).toThrow(/H17/);
  });
});
