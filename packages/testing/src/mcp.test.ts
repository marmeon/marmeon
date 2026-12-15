import { AuthServiceProvider, UserProvider, type AuthUser } from '@marmeon/auth';
import { CacheServiceProvider } from '@marmeon/cache';
import { defineModule, ok, type Container, type ServiceProvider, type StandardSchemaV1 } from '@marmeon/core';
import { DatabaseServiceProvider, Migrator } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import { defineMcpServer } from '@marmeon/mcp';
import { defineRoutes } from '@marmeon/router';
import { ServerServiceProvider } from '@marmeon/server';
import { CsrfProtection, SessionServiceProvider } from '@marmeon/session';
import { describe, expect, it } from 'vitest';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';
import { createTestApp, McpTestClient } from './index.ts';
import { MemoryUsers } from './test-helpers/memory-users.ts';

const users = new MemoryUsers<AuthUser & { readonly id: number; readonly email: string }>();

const Desk = defineMcpServer('desk', { guard: 'api', version: '1.0.0' });
const anyInput: StandardSchemaV1<unknown, { readonly id: string }> = {
  '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value: value as { id: string } }) },
};
const readNote = Desk.tool({
  name: 'read_note',
  description: 'Reads a note.',
  scopes: ['notes:read'],
  inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
  input: anyInput,
  handle: (input) => ok({ id: input.id, title: 'First note' }),
});
const writeNote = Desk.tool({
  name: 'write_note',
  description: 'Writes a note.',
  scopes: ['notes:write'],
  inputSchema: { type: 'object' },
  input: anyInput,
  handle: () => ok({ written: true }),
});
const uris = ['app://café/today', 'app://a,b', 'app://plain'].map((uri) =>
  Desk.resource({ uri, name: uri, scopes: ['notes:read'], read: () => ok({ text: `read ${uri}` }) }),
);

class DeskProvider implements ServiceProvider {
  register(container: Container): void {
    Desk.register(container, { tools: [readNote, writeNote], resources: uris });
  }
}

async function boot() {
  users.rows.clear();
  const app = await createTestApp(
    {
      root: workspaceTempDir('marmeon-testing-mcp-'),
      discover: false,
      providers: [
        EncryptionServiceProvider,
        HttpServiceProvider,
        ServerServiceProvider,
        SessionServiceProvider,
        DatabaseServiceProvider,
        CacheServiceProvider,
        AuthServiceProvider,
        DeskProvider,
      ],
      modules: [
        defineModule({ name: 'mcp-test', migrations: new URL('../../mcp/src/__fixtures__/migrations/', import.meta.url) }),
        defineModule({ name: 'mcp-routes', apiRoutes: defineRoutes((Route) => Desk.routes({ path: '/mcp' }).register(Route)) }),
      ],
    },
    {
      env: {
        APP_KEY: generateKey(),
        APP_URL: 'https://app.example.test',
        SESSION_DRIVER: 'memory',
        SESSION_LOTTERY: '0/1',
        CACHE_DRIVER: 'memory',
        LOG_LEVEL: 'silent',
        DB_DRIVER: 'sqlite',
        DB_URL: undefined,
        DB_DATABASE: ':memory:',
        HASH_ARGON_MEMORY_KB: '1024',
        HASH_ARGON_TIME: '1',
      },
      override: (container: Container) => {
        container.make(CsrfProtection).disable();
        container.instance(UserProvider, users as unknown as UserProvider);
      },
    },
  );

  await app.container.make(Migrator).migrate();

  return { app, ada: users.add({ id: 1, name: 'Ada', email: 'ada@example.com' } as never) };
}

const PATH = '/api/mcp';

describe('app.mcp()', () => {
  it("lists the tools the token's abilities show", async () => {
    const { app, ada } = await boot();
    const response = await app
      .actingAs(ada, { guard: 'api', abilities: ['notes:read'] })
      .mcp(PATH)
      .listTools();

    response.assertOk();
    const tools = response.rpc.result?.tools as { name: string }[];

    expect(tools.map((tool) => tool.name)).toEqual(['read_note']);
  });

  it('calls a tool and returns its structured content', async () => {
    const { app, ada } = await boot();
    const response = await app
      .actingAs(ada, { guard: 'api', abilities: ['notes:read'] })
      .mcp(PATH)
      .callTool('read_note', { id: '7' });

    response.assertOk();
    expect(response.rpc.result?.structuredContent).toEqual({ id: '7', title: 'First note' });
    expect(response.rpc.id).toBe(1);
  });

  it('numbers the requests of one client', async () => {
    const { app, ada } = await boot();
    const client = app.actingAs(ada, { guard: 'api' }).mcp(PATH);

    expect((await client.discover()).rpc.id).toBe(1);
    expect((await client.listResources()).rpc.id).toBe(2);
    expect((await app.actingAs(ada, { guard: 'api' }).mcp(PATH).listTools()).rpc.id).toBe(1);
  });

  it('discovers the server', async () => {
    const { app, ada } = await boot();
    const response = await app.actingAs(ada, { guard: 'api' }).mcp(PATH).discover();

    response.assertOk();
    expect(response.rpc.result?.supportedVersions).toContain('2026-07-28');
  });

  it('reads a resource whose URI is not printable ASCII or has a comma, sent in the base64 form', async () => {
    const { app, ada } = await boot();
    const client = app.actingAs(ada, { guard: 'api', abilities: ['notes:read'] }).mcp(PATH);

    for (const uri of ['app://café/today', 'app://a,b', 'app://plain']) {
      const response = await client.readResource(uri);

      response.assertOk();
      const contents = response.rpc.result?.contents as { text: string }[];

      expect(contents[0]?.text).toBe(`read ${uri}`);
    }

    expect((await client.listResources()).rpc.result?.resources).toHaveLength(3);
  });

  it('refuses a request without a token with 401 and a challenge', async () => {
    const { app } = await boot();
    const response = await app.mcp(PATH).listTools().assertUnauthorized();

    expect(response.headers.get('www-authenticate')).toMatch(/^Bearer/);
    expect(response.rpc).toBeDefined();
  });

  it('chains assertions before the await', async () => {
    const { app, ada } = await boot();
    const response = await app.actingAs(ada, { guard: 'api' }).mcp(PATH).listTools().assertOk().assertStatus(200);

    expect(response.rpc.result?.tools).toBeDefined();
  });

  it('answers a tool the token does not see exactly as an unknown tool', async () => {
    const { app, ada } = await boot();
    const client = app.actingAs(ada, { guard: 'api', abilities: ['notes:read'] }).mcp(PATH);
    const hidden = await client.callTool('write_note');
    const unknown = await client.callTool('nothing_here');

    expect(hidden.rpc.error).toEqual({ code: -32602, message: 'Unknown tool: "write_note".' });
    expect(unknown.rpc.error).toEqual({ code: -32602, message: 'Unknown tool: "nothing_here".' });
  });

  it('answers a resource the token does not see as one that does not exist', async () => {
    const { app, ada } = await boot();
    const response = await app.actingAs(ada, { guard: 'api', abilities: [] }).mcp(PATH).readResource('app://plain');

    expect(response.rpc.error).toEqual({ code: -32602, message: 'Resource not found', data: { uri: 'app://plain' } });
  });

  it('sends one header where send() replaces a default by name, whatever the case', async () => {
    const { app, ada } = await boot();
    const client = app.actingAs(ada, { guard: 'api' }).mcp(PATH);
    const body = { jsonrpc: '2.0', id: 1, method: 'server/discover' };
    const plain = await client.send(body, { 'Content-Type': 'text/plain' });

    plain.assertStatus(415);
    expect(plain.rpc.error?.code).toBe(-32600);
    (await client.send(body, { Accept: 'application/json', 'MCP-Protocol-Version': '1999-01-01' })).assertStatus(400);
  });

  it('hands the transport one header per name when send() replaces a default', () => {
    const seen: Record<string, string>[] = [];
    const client = new McpTestClient((_body, headers) => {
      seen.push(headers);

      return new Promise<never>(() => {});
    });

    void client.send({}, { 'Content-Type': 'text/plain', ACCEPT: 'text/plain' }).then(undefined, undefined);

    return Promise.resolve().then(() => {
      expect(
        Object.keys(seen[0]!)
          .map((name) => name.toLowerCase())
          .toSorted(),
      ).toEqual(['accept', 'content-type']);
      expect(seen[0]).toEqual({ 'Content-Type': 'text/plain', ACCEPT: 'text/plain' });
    });
  });

  it('reads the message of an answer without a body as an empty object', async () => {
    const { app, ada } = await boot();
    const response = await app
      .actingAs(ada, { guard: 'api' })
      .mcp(PATH)
      .send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, { 'mcp-method': 'notifications/initialized' });

    response.assertStatus(202);
    expect(response.body).toBe('');
    expect(response.rpc).toEqual({});
  });

  it('refuses a comma in a plain Mcp-Name where the server sees no raw headers', async () => {
    const { app, ada } = await boot();
    const client = app.actingAs(ada, { guard: 'api', abilities: ['notes:read'] }).mcp(PATH);
    const body = {
      jsonrpc: '2.0',
      id: 1,
      method: 'resources/read',
      params: {
        uri: 'app://a,b',
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} },
      },
    };
    const headers = { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'resources/read' };
    const plain = await client.send(body, { ...headers, 'mcp-name': 'app://a,b' });

    plain.assertStatus(400);
    expect(plain.rpc.error?.code).toBe(-32020);
    (await client.send(body, { ...headers, 'mcp-name': '=?base64?YXBwOi8vYSxi?=' })).assertOk();
  });

  it('keeps raw requests possible through send()', async () => {
    const { app, ada } = await boot();
    const client = app.actingAs(ada, { guard: 'api', abilities: ['notes:read'] }).mcp(PATH);
    const mismatch = await client.send(
      {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/list',
        params: {
          _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} },
        },
      },
      { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call' },
    );

    mismatch.assertStatus(400);
    expect(mismatch.rpc.error?.code).toBe(-32020);
  });
});
