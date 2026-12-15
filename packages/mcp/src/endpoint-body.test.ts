import { describe, expect, it, vi } from 'vitest';
import { bootMcpApp, modernRequest } from './test-helpers/app.ts';

const seen: Record<string, unknown>[] = [];

// A probe in place of `server/discover`: it records the `params` the endpoint hands to a method.
vi.mock('./methods/discover.ts', () => ({
  discover: (input: { params: Record<string, unknown> }) => {
    seen.push(input.params);

    return { ok: true, result: {} };
  },
}));

const OFFICE = '/api/office/mcp';

async function started() {
  const booted = await bootMcpApp();

  seen.length = 0;

  return {
    ...booted,
    send: (body: string) =>
      booted.kernel.request(OFFICE, {
        ...modernRequest('server/discover', {}, { token: booted.office.plainText }).init,
        body,
      }),
  };
}

const message = (params: string) =>
  `{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{${params}"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}`;

describe('the JSON body of an MCP endpoint', () => {
  it('answers a message nested deeper than the router allows with 400 and -32600, and runs no method', async () => {
    const { send } = await started();
    const response = await send(message(`"deep":${'['.repeat(400)}${']'.repeat(400)},`));

    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      jsonrpc: '2.0',
      error: { code: -32600, message: 'The message is nested too deeply.' },
    });
    expect(seen).toEqual([]);
  });

  it('takes a message nested within the limit', async () => {
    const { send } = await started();

    expect((await send(message(`"deep":${'['.repeat(100)}${']'.repeat(100)},`))).status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  it('drops a __proto__ key at any depth before a method sees the params, and pollutes nothing', async () => {
    const { send } = await started();
    const response = await send(message('"__proto__":{"polluted":1},"nested":{"list":[{"__proto__":{"deeper":1},"kept":2}]},'));

    expect(response.status).toBe(200);
    const [params] = seen as [{ nested: { list: [Record<string, unknown>] } } & Record<string, unknown>];

    expect(Object.hasOwn(params, '__proto__')).toBe(false);
    expect(Object.hasOwn(params.nested.list[0], '__proto__')).toBe(false);
    expect(params.nested.list[0]).toEqual({ kept: 2 });
    expect(Object.getPrototypeOf(params)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).deeper).toBeUndefined();
  });
});
