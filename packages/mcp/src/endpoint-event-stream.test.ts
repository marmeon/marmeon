import { ok } from '@marmeon/core';
import { AfterResponse, type HttpContext, type Next } from '@marmeon/http';
import { createHttpKernel } from '@marmeon/server';
import { describe, expect, it, vi } from 'vitest';
import { bootMcpApp, modernRequest, OfficeServer } from './test-helpers/app.ts';
import { everyToken } from './index.ts';

const ran: string[] = [];
const defers = OfficeServer.tool({
  name: 'defers',
  description: 'Defers work to after the response.',
  scopes: everyToken,
  inputSchema: { type: 'object' },
  input: { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } },
  handle: (_input, call) => {
    call.make<AfterResponse>(AfterResponse).defer(() => void ran.push('deferred'));

    return ok({ queued: true });
  },
});

class SetsCookie {
  handle(ctx: HttpContext, next: Next<{}>) {
    ctx.cookies.set('tracked', 'yes');

    return next();
  }
}

describe('a client that asks for text/event-stream with a GET', () => {
  it('gets the 405 of an ordinary request, not of a read-only one: a middleware may set a cookie', async () => {
    const booted = await bootMcpApp({ officeRoutes: { path: '/office/mcp', middleware: [SetsCookie] } });
    const kernel = createHttpKernel(booted.application, { strictReadOnly: true });
    const response = await kernel.request('/api/office/mcp', { headers: { accept: 'text/event-stream' } });

    expect(response.status).toBe(405);
    expect(response.headers.getSetCookie()).toEqual([expect.stringMatching(/^tracked=/)]);
  });
});

describe('a client that lists text/event-stream in Accept on every POST', () => {
  for (const strictReadOnly of [true, false]) {
    it(`runs the work a tool defers after the response (strictReadOnly: ${strictReadOnly})`, async () => {
      ran.length = 0;
      const booted = await bootMcpApp({ office: { tools: [defers] } });
      const kernel = createHttpKernel(booted.application, { strictReadOnly });
      const { init } = modernRequest('tools/call', { name: 'defers', arguments: {} }, { token: booted.office.plainText });
      const headers = new Headers(init.headers);

      headers.set('mcp-name', 'defers');
      expect(headers.get('accept')).toBe('application/json, text/event-stream');

      const response = await kernel.request('/api/office/mcp', { ...init, headers });
      const rpc = (await response.json()) as { result?: { isError?: boolean }; error?: unknown };

      expect(rpc.error).toBeUndefined();
      expect(rpc.result).toMatchObject({ structuredContent: { queued: true } });
      await vi.waitFor(() => expect(ran).toEqual(['deferred']));
      expect(booted.errors).toEqual([]);
    });
  }
});
