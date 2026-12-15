import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { startServer } from '@marmeon/server';
import { ok } from '@marmeon/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { everyToken } from './index.ts';
import { bootMcpApp, OfficeServer, type McpApp } from './test-helpers/app.ts';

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

describe('the official client against an MCP endpoint on a real port', () => {
  let booted: McpApp;
  let running: Awaited<ReturnType<typeof startServer>>;
  let url: URL;
  let reader: string;
  let full: string;

  beforeAll(async () => {
    booted = await bootMcpApp({ office: { tools: [about, audit], resources: [open, secret] } });
    reader = (await booted.officeTokens.create(1, 'reader', { abilities: ['notes:read'], expiresIn: null })).plainText;

    full = booted.office.plainText;

    const root = booted.application.root;

    mkdirSync(join(root, 'dist/client'), { recursive: true });
    mkdirSync(join(root, 'dist/server'), { recursive: true });
    writeFileSync(join(root, 'dist/client/index.html'), '<html><head><!--app-head--></head><body><!--app-html--></body></html>');
    writeFileSync(join(root, 'dist/server/ssr.js'), 'export const render = async () => ({ html: "" });');
    running = await startServer({ app: booted.application, port: 0, mode: 'production' });
    url = new URL(`http://127.0.0.1:${running.port}/api/office/mcp`);
  });

  afterAll(async () => {
    await running.close();
  });

  const transport = (token: string | undefined) =>
    new StreamableHTTPClientTransport(url, {
      requestInit: { headers: token === undefined ? {} : { authorization: `Bearer ${token}` } },
    });

  describe.each([
    ['2026-07-28', { versionNegotiation: { mode: { pin: '2026-07-28' } } }, '2026-07-28'],
    ['legacy', { versionNegotiation: { mode: 'legacy' } }, '2025-11-25'],
  ] as const)('in %s mode', (_name, options, negotiated) => {
    const connect = async (token = reader) => {
      const client = new Client({ name: 'interop', version: '1.0.0' }, options as never);

      await client.connect(transport(token));

      return client;
    };

    it('lists the visible tools, calls one and reads a resource', async () => {
      const client = await connect();

      try {
        expect(client.getNegotiatedProtocolVersion()).toBe(negotiated);
        expect(client.getServerVersion()).toMatchObject({ name: 'office', version: '2.0.0' });
        expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['about']);
        expect((await client.callTool({ name: 'about', arguments: {} })).structuredContent).toEqual({ about: 'office' });
        expect((await client.listResources()).resources.map((resource) => resource.uri)).toEqual(['app://about']);

        const read = await client.readResource({ uri: 'app://about' });

        expect(read.contents).toEqual([{ uri: 'app://about', mimeType: 'application/json', text: '{"about":"office"}' }]);
      } finally {
        await client.close();
      }
    });

    it('rejects a hidden tool and a hidden resource, and runs nothing', async () => {
      runs.audit = 0;
      const client = await connect();

      try {
        await expect(client.callTool({ name: 'audit', arguments: {} })).rejects.toThrow(/Unknown tool/);
        await expect(client.readResource({ uri: 'app://audit/log' })).rejects.toThrow(/Resource not found/);
        expect(runs.audit).toBe(0);
      } finally {
        await client.close();
      }
    });

    it('lets a token with the scope see, run and read what a hidden call cannot (the positive control)', async () => {
      runs.audit = 0;
      const client = await connect(full);

      try {
        expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['about', 'audit']);
        expect((await client.callTool({ name: 'audit', arguments: {} })).structuredContent).toEqual({ entries: [] });
        expect(runs.audit).toBe(1);
        expect((await client.readResource({ uri: 'app://audit/log' })).contents).toEqual([
          { uri: 'app://audit/log', mimeType: 'text/plain', text: 'x' },
        ]);
      } finally {
        await client.close();
      }
    });

    it('fails to connect without a token', async () => {
      const client = new Client({ name: 'interop', version: '1.0.0' }, options as never);

      await expect(client.connect(transport(undefined))).rejects.toMatchObject({ data: { status: 401 } });
      await client.close();
    });
  });
});
