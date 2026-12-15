import { describe, expect, it } from 'vitest';
import { classify as classifyWith } from './envelope.ts';

const VERSION = '2026-07-28';

/** Without raw headers, as most tests have none to give; legacy support off unless a test turns it on. */
function classify(headers: Headers, body: unknown, options?: { legacy?: boolean }) {
  return classifyWith(headers, body, undefined, { legacy: false, ...options });
}

const meta = () => ({
  'io.modelcontextprotocol/protocolVersion': VERSION,
  'io.modelcontextprotocol/clientCapabilities': {},
});

function headers(entries: Record<string, string> = {}): Headers {
  return new Headers({ 'MCP-Protocol-Version': VERSION, 'Mcp-Method': 'tools/list', ...entries });
}

function call(method = 'tools/list', params: Record<string, unknown> = {}, id: unknown = 7) {
  return { jsonrpc: '2.0', id, method, params: { _meta: meta(), ...params } };
}

const b64 = (bytes: Uint8Array | string) => Buffer.from(bytes).toString('base64');

function rejected(result: ReturnType<typeof classify>) {
  if (result.kind !== 'reject') throw new Error(`expected a rejection, got ${result.kind}`);

  return result;
}

describe('classify: the envelope', () => {
  it.each([
    ['a batch array', [call()]],
    ['a string body', 'x'],
    ['a null body', null],
    ['jsonrpc 1.0', { ...call(), jsonrpc: '1.0' }],
    ['no jsonrpc member', { id: 1, method: 'tools/list' }],
    ['a method that is no string', { ...call(), method: 5 }],
    ['an id of null', call('tools/list', {}, null)],
    ['a float id', call('tools/list', {}, 1.5)],
    ['a boolean id', call('tools/list', {}, true)],
    ['an object id', call('tools/list', {}, {})],
  ])('answers 400 -32600 without an id for %s', (_name, body) => {
    const result = rejected(classify(headers(), body));

    expect(result.status).toBe(400);
    expect(result.body.error.code).toBe(-32600);
    expect('id' in result.body).toBe(false);
  });

  it('answers a request without an id as a notification', () => {
    expect(classify(headers(), { jsonrpc: '2.0', method: 'notifications/initialized' })).toEqual({ kind: 'notification' });
  });

  it('answers a notification before any header check', () => {
    expect(classify(new Headers(), { jsonrpc: '2.0', method: 'notifications/cancelled', params: {} })).toEqual({
      kind: 'notification',
    });
  });

  it('refuses params that are no object, echoing the id', () => {
    const result = rejected(classify(headers(), { jsonrpc: '2.0', id: 3, method: 'tools/list', params: [] }));

    expect([result.status, result.body.error.code, result.body.id]).toEqual([400, -32602, 3]);
  });

  it('refuses an integer id beyond the safe range, as its value is not exact', () => {
    const result = rejected(classify(headers(), call('tools/list', {}, 2 ** 53)));

    expect([result.status, result.body.error.code]).toEqual([400, -32600]);
    expect('id' in result.body).toBe(false);
  });

  it('accepts a string id and an integer id and echoes them', () => {
    expect(classify(headers(), call('tools/list', {}, 'abc'))).toMatchObject({ kind: 'modern', id: 'abc' });
    expect(classify(headers(), call('tools/list', {}, 0))).toMatchObject({ kind: 'modern', id: 0 });
  });
});

describe('classify: the protocol version', () => {
  it('dispatches a well-formed modern call', () => {
    const result = classify(headers(), call());

    expect(result).toMatchObject({ kind: 'modern', id: 7, method: 'tools/list' });
  });

  it('answers 400 -32020 when the header is missing', () => {
    const h = headers();

    h.delete('MCP-Protocol-Version');

    const result = rejected(classify(h, call()));

    expect([result.status, result.body.error.code, result.body.id]).toEqual([400, -32020, 7]);
  });

  it('answers 400 -32020 when the header differs from _meta', () => {
    const result = rejected(classify(headers({ 'MCP-Protocol-Version': '2025-11-25' }), call()));

    expect([result.status, result.body.error.code, result.body.id]).toEqual([400, -32020, 7]);
  });

  it('answers 400 -32022 with the supported versions for an unknown version', () => {
    const body = call();

    (body.params._meta as Record<string, unknown>)['io.modelcontextprotocol/protocolVersion'] = '1900-01-01';

    const result = rejected(classify(headers({ 'MCP-Protocol-Version': '1900-01-01' }), body));

    expect([result.status, result.body.error.code, result.body.id]).toEqual([400, -32022, 7]);
    expect(result.body.error.data).toEqual({ supported: ['2026-07-28'], requested: '1900-01-01' });
  });

  it('answers 400 -32602 when the client capabilities are missing', () => {
    const body = call();

    delete (body.params._meta as Record<string, unknown>)['io.modelcontextprotocol/clientCapabilities'];

    const result = rejected(classify(headers(), body));

    expect([result.status, result.body.error.code, result.body.id]).toEqual([400, -32602, 7]);
  });

  it('answers 400 -32602 when the _meta version is no string', () => {
    const body = call();

    (body.params._meta as Record<string, unknown>)['io.modelcontextprotocol/protocolVersion'] = 20260728;

    expect(rejected(classify(headers(), body)).body.error.code).toBe(-32602);
  });

  it('answers 400 -32022 naming the modern versions for a call without _meta', () => {
    const result = rejected(
      classify(new Headers({ 'Mcp-Method': 'tools/list' }), { jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    );

    expect([result.status, result.body.error.code, result.body.id]).toEqual([400, -32022, 1]);
    expect(result.body.error.data).toEqual({ supported: ['2026-07-28'] });
  });

  it('refuses initialize naming the modern versions only, and the version it asked for', () => {
    const body = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } };
    const result = rejected(classify(new Headers(), body));

    expect([result.status, result.body.error.code]).toEqual([400, -32022]);
    expect(result.body.error.data).toEqual({ supported: ['2026-07-28'], requested: '2025-11-25' });
    expect(result.body.error.message).toContain('2026-07-28');
  });

  it('refuses a call with a legacy header while legacy support is off', () => {
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    const result = rejected(classify(new Headers({ 'MCP-Protocol-Version': '2025-06-18' }), body));

    expect([result.status, result.body.error.code]).toEqual([400, -32022]);
  });

  it('classifies initialize and a legacy header as legacy when the flag is on', () => {
    const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } };

    expect(classify(new Headers(), init, { legacy: true })).toMatchObject({ kind: 'legacy', id: 1, version: '2025-11-25' });
    expect(
      classify(
        new Headers({ 'MCP-Protocol-Version': '2025-06-18' }),
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        { legacy: true },
      ),
    ).toMatchObject({ kind: 'legacy', id: 2, version: '2025-06-18' });
  });

  it('still refuses an unknown era with the flag on, naming the versions of both eras', () => {
    const result = rejected(classify(new Headers(), { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { legacy: true }));

    expect(result.body.error.code).toBe(-32022);
    expect(result.body.error.data).toEqual({ supported: ['2026-07-28', '2025-11-25', '2025-06-18'] });
    expect(result.body.error.message).toContain('2025-06-18');
  });

  it('names the versions of both eras for a header-only call with the default flag', () => {
    const result = rejected(
      classifyWith(
        new Headers({ 'MCP-Protocol-Version': '2024-11-05' }),
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        undefined,
      ),
    );

    expect(result.body.error.data).toEqual({ supported: ['2026-07-28', '2025-11-25', '2025-06-18'], requested: '2024-11-05' });
  });

  it('serves a header-only 2025 call by default', () => {
    expect(
      classifyWith(
        new Headers({ 'MCP-Protocol-Version': '2025-11-25' }),
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        undefined,
      ),
    ).toMatchObject({ kind: 'legacy', version: '2025-11-25' });
  });

  it('says a 2025 version in _meta is not how those revisions are sent, and lists the modern versions', () => {
    const body = call();

    (body.params._meta as Record<string, unknown>)['io.modelcontextprotocol/protocolVersion'] = '2025-11-25';
    const result = rejected(classify(headers({ 'MCP-Protocol-Version': '2025-11-25' }), body, { legacy: true }));

    expect(result.body.error.code).toBe(-32022);
    expect(result.body.error.data).toEqual({ supported: ['2026-07-28'], requested: '2025-11-25' });
    expect(result.body.error.message).toContain('2025 revisions are sent without');
  });

  describe('in the legacy era', () => {
    const legacyCall = (method: string, params: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id: 3, method, params });
    const withRaw = (hs: Headers, body: unknown, raw: string[]) => classifyWith(hs, body, raw, { legacy: true });
    const legacyHeaders = (entries: Record<string, string> = {}) =>
      new Headers({ 'MCP-Protocol-Version': '2025-11-25', ...entries });

    it('refuses an Mcp-Method that is not the method of the body', () => {
      const result = rejected(
        classify(legacyHeaders({ 'Mcp-Method': 'tools/list' }), legacyCall('tools/call', { name: 'a' }), { legacy: true }),
      );

      expect([result.status, result.body.error.code]).toEqual([400, -32020]);
    });

    it('refuses an Mcp-Name that is not the name or URI in the body, and one that is repeated', () => {
      const named = legacyCall('tools/call', { name: 'danger' });

      expect(rejected(classify(legacyHeaders({ 'Mcp-Name': 'about' }), named, { legacy: true })).body.error.code).toBe(-32020);
      expect(
        rejected(withRaw(legacyHeaders({ 'Mcp-Name': 'danger, danger' }), named, ['Mcp-Name', 'danger', 'mcp-name', 'danger']))
          .body.error.code,
      ).toBe(-32020);
      expect(
        rejected(
          classify(legacyHeaders({ 'Mcp-Name': 'app://a' }), legacyCall('resources/read', { uri: 'app://b' }), { legacy: true }),
        ).body.error.code,
      ).toBe(-32020);
    });

    it('serves a call whose headers agree, or that sends none of them', () => {
      const named = legacyCall('tools/call', { name: 'danger' });

      expect(classify(legacyHeaders({ 'Mcp-Method': 'tools/call', 'Mcp-Name': 'danger' }), named, { legacy: true }).kind).toBe(
        'legacy',
      );
      expect(classify(legacyHeaders(), named, { legacy: true }).kind).toBe('legacy');
    });
  });

  it('serves legacy calls by default', () => {
    const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } };

    expect(classifyWith(new Headers(), init, undefined)).toMatchObject({ kind: 'legacy', version: '2025-06-18' });
  });

  it('cuts a requested header version to 200 characters in the data', () => {
    const long = 'x'.repeat(500);
    const result = rejected(
      classify(new Headers({ 'MCP-Protocol-Version': long }), { jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    );

    expect((result.body.error.data as { requested: string }).requested).toHaveLength(200);
  });

  it('cuts a requested _meta version to 200 characters in the data', () => {
    const body = call();
    const long = 'y'.repeat(500);

    (body.params._meta as Record<string, unknown>)['io.modelcontextprotocol/protocolVersion'] = long;

    const result = rejected(classify(headers({ 'MCP-Protocol-Version': long }), body));

    expect((result.body.error.data as { requested: string }).requested).toHaveLength(200);
  });

  it('puts a differing _meta version into the mismatch message JSON-escaped', () => {
    const body = call();

    (body.params._meta as Record<string, unknown>)['io.modelcontextprotocol/protocolVersion'] = 'a"b\nc';

    const result = rejected(classify(headers(), body));

    expect(result.body.error.code).toBe(-32020);
    expect(result.body.error.message).toContain('"a\\"b\\nc"');
  });

  it('puts the protocolVersion of initialize into the message JSON-escaped', () => {
    const body = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 'a"b\nc' } };
    const result = rejected(classify(new Headers(), body));

    expect(result.body.error.message).toContain('"a\\"b\\nc"');
  });

  it('does not copy an unchecked version into a legacy call', () => {
    const init = (params: unknown) => ({ jsonrpc: '2.0', id: 1, method: 'initialize', params });
    const version = (h: Headers, body: unknown) => (classify(h, body, { legacy: true }) as { version: string }).version;

    expect(version(new Headers({ 'MCP-Protocol-Version': '1900-01-01' }), init({}))).toBe('2025-11-25');
    expect(version(new Headers(), init({ protocolVersion: 'z'.repeat(30) }))).toBe('2025-11-25');
    expect(version(new Headers(), init(undefined))).toBe('2025-11-25');
    expect(version(new Headers({ 'MCP-Protocol-Version': '2026-07-28' }), init({ protocolVersion: '2025-06-18' }))).toBe(
      '2025-06-18',
    );
    expect(version(new Headers({ 'MCP-Protocol-Version': '2026-07-28' }), init({}))).toBe('2025-11-25');
  });

  it('keeps the supported list of an error apart from the constant', () => {
    const first = rejected(classify(new Headers(), { jsonrpc: '2.0', id: 1, method: 'tools/list' }));

    (first.body.error.data as { supported: string[] }).supported.push('1900-01-01');

    const second = rejected(classify(new Headers(), { jsonrpc: '2.0', id: 1, method: 'tools/list' }));

    expect(second.body.error.data).toEqual({ supported: ['2026-07-28'] });
    expect(classify(headers(), call()).kind).toBe('modern');
  });

  it('keeps the supported list of an error that names a version apart from the constant', () => {
    const body = call();

    (body.params._meta as Record<string, unknown>)['io.modelcontextprotocol/protocolVersion'] = '1900-01-01';

    const ask = () => rejected(classify(headers({ 'MCP-Protocol-Version': '1900-01-01' }), body));

    (ask().body.error.data as { supported: string[] }).supported.push('1900-01-01');

    expect(ask().body.error.data).toEqual({ supported: ['2026-07-28'], requested: '1900-01-01' });
    expect(classify(headers(), call()).kind).toBe('modern');
  });

  it.each([
    ['a _meta that is a string', 'x'],
    ['a _meta that is an array', []],
    ['a _meta without the version key', { other: 1 }],
  ])('answers -32022 with the header version for %s', (_name, meta) => {
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: meta } };
    const result = rejected(classify(headers(), body));

    expect([result.status, result.body.error.code]).toEqual([400, -32022]);
    expect(result.body.error.data).toEqual({ supported: ['2026-07-28'], requested: '2026-07-28' });
  });
});

describe('classify: repeated headers and commas', () => {
  const nameHeaders = headers({ 'Mcp-Method': 'tools/call', 'Mcp-Name': 'echo' });
  const nameBody = call('tools/call', { name: 'echo' });
  const raw = (...names: string[]) => names.flatMap((name) => [name, 'v']);
  const refusal = (result: ReturnType<typeof classifyWith>) => {
    const failure = rejected(result);

    return [failure.status, failure.body.error.code, failure.body.id];
  };

  it.each([
    ['MCP-Protocol-Version', headers(), call()],
    ['mcp-method', headers(), call()],
    ['Mcp-Name', nameHeaders, nameBody],
  ])('answers 400 -32020 when %s arrived twice', (name, h, body) => {
    expect(classifyWith(h, body, raw('host', name)).kind).toBe('modern');
    expect(refusal(classifyWith(h, body, raw(name, name)))).toEqual([400, -32020, 7]);
  });

  it('counts the names case-insensitively', () => {
    expect(refusal(classifyWith(nameHeaders, nameBody, raw('MCP-NAME', 'mcp-name')))).toEqual([400, -32020, 7]);
    expect(refusal(classifyWith(headers(), call(), raw('Mcp-Method', 'MCP-METHOD')))).toEqual([400, -32020, 7]);
  });

  it('refuses a repeated Mcp-Name on resources/read', () => {
    const h = headers({ 'Mcp-Method': 'resources/read', 'Mcp-Name': 'app://orders' });
    const body = call('resources/read', { uri: 'app://orders' });

    expect(classifyWith(h, body, raw('mcp-name')).kind).toBe('modern');
    expect(refusal(classifyWith(h, body, raw('mcp-name', 'Mcp-Name')))).toEqual([400, -32020, 7]);
  });

  it('ignores a repeated Mcp-Name on a method that does not use it', () => {
    expect(classifyWith(headers(), call(), raw('mcp-name', 'mcp-name')).kind).toBe('modern');
  });

  it('treats a comma in Mcp-Name as a repetition when there are no raw headers', () => {
    const h = headers({ 'Mcp-Method': 'tools/call', 'Mcp-Name': 'echo, echo' });

    expect(refusal(classifyWith(h, call('tools/call', { name: 'echo, echo' }), undefined))).toEqual([400, -32020, 7]);
    expect(classifyWith(nameHeaders, nameBody, undefined).kind).toBe('modern');
  });

  it('accepts a comma in Mcp-Name when the raw headers show it was sent once', () => {
    const h = headers({ 'Mcp-Method': 'resources/read', 'Mcp-Name': 'app://a,b' });

    expect(classifyWith(h, call('resources/read', { uri: 'app://a,b' }), raw('mcp-name')).kind).toBe('modern');
  });

  it.each([
    ['Mcp-Method', headers({ 'Mcp-Method': 'tools/list, tools/list' }), call()],
    ['MCP-Protocol-Version', headers({ 'MCP-Protocol-Version': `${VERSION}, ${VERSION}` }), call()],
  ])('refuses a comma in %s with and without raw headers', (name, h, body) => {
    expect(refusal(classifyWith(h, body, raw(name)))).toEqual([400, -32020, 7]);
    expect(refusal(classifyWith(h, body, undefined))).toEqual([400, -32020, 7]);
  });
});

describe('classify: Mcp-Method and Mcp-Name', () => {
  it('answers 400 -32020 when Mcp-Method is missing', () => {
    const h = headers();

    h.delete('Mcp-Method');

    const result = rejected(classify(h, call()));

    expect([result.status, result.body.error.code, result.body.id]).toEqual([400, -32020, 7]);
  });

  it('answers 400 -32020 when Mcp-Method differs from the method', () => {
    const result = rejected(classify(headers({ 'Mcp-Method': 'tools/call' }), call()));

    expect([result.status, result.body.error.code, result.body.id]).toEqual([400, -32020, 7]);
  });

  it('answers 400 -32020 when Mcp-Method is invalid', () => {
    const result = rejected(classify(headers({ 'Mcp-Method': `=?base64?!!!!?=` }), call()));

    expect(result.body.error.code).toBe(-32020);
  });

  it('compares Mcp-Method as sent, so a sentinel-encoded method is a mismatch', () => {
    const result = rejected(classify(headers({ 'Mcp-Method': `=?base64?${b64('tools/list')}?=` }), call()));

    expect([result.status, result.body.error.code, result.body.id]).toEqual([400, -32020, 7]);
  });

  it('puts the method into the Mcp-Method mismatch message JSON-escaped', () => {
    const result = rejected(classify(headers(), call('a"b\nc')));

    expect(result.body.error.message).toContain('"a\\"b\\nc"');
  });

  const toolCall = (name: unknown) => call('tools/call', { name, arguments: {} });
  const named = (value: string | undefined) => {
    const h = headers({ 'Mcp-Method': 'tools/call' });

    if (value !== undefined) h.set('Mcp-Name', value);

    return h;
  };

  it('accepts a matching Mcp-Name', () => {
    expect(classify(named('echo'), toolCall('echo')).kind).toBe('modern');
  });

  it('accepts a sentinel-encoded match', () => {
    expect(classify(named(`=?base64?${b64('naïve')}?=`), toolCall('naïve')).kind).toBe('modern');
  });

  it('checks Mcp-Name for resources/read against the uri', () => {
    const h = headers({ 'Mcp-Method': 'resources/read', 'Mcp-Name': 'app://orders' });

    expect(classify(h, call('resources/read', { uri: 'app://orders' })).kind).toBe('modern');
    expect(rejected(classify(h, call('resources/read', { uri: 'app://other' }))).body.error.code).toBe(-32020);
  });

  it.each([
    ['missing', undefined, 'echo'],
    ['different', 'other', 'echo'],
    ['sentinel with bad base64', '=?base64?a$b=?=', 'echo'],
    ['sentinel with invalid UTF-8', `=?base64?${b64(new Uint8Array([0xff, 0xfe]))}?=`, 'echo'],
    ['sentinel decoding to a CR', `=?base64?${b64('echo\r')}?=`, 'echo\r'],
    ['non-ASCII without the sentinel', 'naïve', 'naïve'],
    ['a name in params that is no string', 'echo', 5],
  ])('answers 400 -32020 when Mcp-Name is %s', (_label, header, name) => {
    const result = rejected(classify(named(header), toolCall(name)));

    expect([result.status, result.body.error.code, result.body.id]).toEqual([400, -32020, 7]);
  });

  it('keeps a leading byte order mark, so it does not match the bare name', () => {
    const result = rejected(classify(named('=?base64?77u/ZGVsZXRlX2FsbA==?='), toolCall('delete_all')));

    expect([result.status, result.body.error.code]).toEqual([400, -32020]);
  });

  it('puts the name into the Mcp-Name mismatch message JSON-escaped', () => {
    const result = rejected(classify(named('other'), toolCall('a"b\nc')));

    expect(result.body.error.message).toContain('"a\\"b\\nc"');
  });

  it('matches an empty Mcp-Name with an empty name', () => {
    expect(classify(named(''), toolCall('')).kind).toBe('modern');
    expect(rejected(classify(named(undefined), toolCall(''))).body.error.code).toBe(-32020);
  });

  it('does not require Mcp-Name for other methods', () => {
    expect(classify(headers(), call()).kind).toBe('modern');
  });
});

describe('classify: unknown methods', () => {
  it('answers 404 -32601 with the id', () => {
    const result = rejected(classify(headers({ 'Mcp-Method': 'ping' }), call('ping')));

    expect([result.status, result.body.error.code, result.body.id]).toEqual([404, -32601, 7]);
  });

  it('puts the method into the message JSON-escaped', () => {
    const result = rejected(classify(headers({ 'Mcp-Method': 'a"b' }), call('a"b')));

    expect(result.body.error.message).toContain('"a\\"b"');
  });

  it('checks the headers before the method is known', () => {
    expect(rejected(classify(headers({ 'Mcp-Method': 'tools/list' }), call('ping'))).body.error.code).toBe(-32020);
  });
});
