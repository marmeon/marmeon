import { describe, expect, it } from 'vitest';
import { quoted, rpcError } from './errors.ts';

describe('rpcError', () => {
  it.each([
    [-32700, 400],
    [-32600, 400],
    [-32020, 400],
    [-32022, 400],
    [-32602, 400],
    [-32601, 404],
    [-32603, 400],
    [-12345, 400],
  ])('answers code %i before dispatch with status %i', (code, status) => {
    expect(rpcError(1, code, 'm').status).toBe(status);
  });

  it.each([-32602, -32603, -32601])('answers code %i in band with status 200', (code) => {
    expect(rpcError(1, code, 'm', undefined, { inBand: true }).status).toBe(200);
  });

  it('leaves the id out when there is none and keeps an id of 0', () => {
    expect('id' in rpcError(undefined, -32600, 'm').body).toBe(false);
    expect(rpcError(0, -32600, 'm').body.id).toBe(0);
    expect(rpcError('a', -32600, 'm').body.id).toBe('a');
  });

  it('carries data only when given', () => {
    expect(rpcError(1, -32022, 'm', { supported: [] }).body.error).toEqual({
      code: -32022,
      message: 'm',
      data: { supported: [] },
    });
    expect('data' in rpcError(1, -32022, 'm').body.error).toBe(false);
    expect(rpcError(1, -32022, 'm', 0).body.error.data).toBe(0);
  });

  it('is a JSON-RPC 2.0 body', () => {
    expect(rpcError(1, -32600, 'm').body).toEqual({ jsonrpc: '2.0', id: 1, error: { code: -32600, message: 'm' } });
  });
});

describe('quoted', () => {
  it('escapes a quote and a newline', () => {
    expect(quoted('a"b\nc')).toBe('"a\\"b\\nc"');
  });

  it('cuts a long value to 200 characters', () => {
    const result = quoted('x'.repeat(500));

    expect(result).toHaveLength(200);
    expect(result.endsWith('…')).toBe(true);
  });

  it('keeps a value of exactly 200 characters', () => {
    expect(quoted('x'.repeat(198))).toBe(`"${'x'.repeat(198)}"`);
  });

  it('writes a value that is no string as JSON text', () => {
    expect(quoted(5)).toBe('"5"');
    expect(quoted({ a: 1 })).toBe('"{\\"a\\":1}"');
    expect(quoted(undefined)).toBe('"undefined"');
  });
});
