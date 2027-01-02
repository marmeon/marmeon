import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { HttpError } from './errors.ts';
import { RequestNonce } from './nonce.ts';
import { addVary, clientIp, createRequestState, EXPECTS_JSON_VARY, expectsJson, requestBytes, type Input } from './request.ts';
import { usedHeap } from './test-helpers/used-heap.ts';

const URL_BASE = 'http://app.test';

function post(path: string, body: NonNullable<RequestInit['body']>, headers: Record<string, string> = {}): Request {
  return new Request(URL_BASE + path, { method: 'POST', body, headers });
}

function form(body: string, path = '/'): Request {
  return post(path, body, { 'content-type': 'application/x-www-form-urlencoded' });
}

async function rejection(promise: Promise<unknown>): Promise<HttpError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpError) return error;
    throw error;
  }

  throw new Error('expected an HttpError');
}

describe('ctx.input()', () => {
  it('parses JSON bodies — never merging the query in', async () => {
    const request = post('/?page=2&name=query', JSON.stringify({ name: 'Ada', tags: ['a'], age: 36 }), {
      'content-type': 'application/json; charset=utf-8',
    });
    const state = createRequestState(request);

    expect(await state.input()).toEqual({ name: 'Ada', tags: ['a'], age: 36 });
    expect(state.query.get('page')).toBe('2');
  });

  it('a field missing from the body cannot come from the URL — JSON, forms and multipart alike', async () => {
    const url = '/register?password=geheim123&role=admin';
    const multipart = new FormData();

    multipart.set('name', 'Ada');
    const requests = [
      post(url, JSON.stringify({ name: 'Ada' }), { 'content-type': 'application/json' }),
      form('name=Ada', url),
      new Request(URL_BASE + url, { method: 'POST', body: multipart }),
    ];

    for (const request of requests) expect(await createRequestState(request).input()).toEqual({ name: 'Ada' });
  });

  it('a form whose fields are named 0, 1, … is an object like any other input', async () => {
    const multipart = new FormData();

    multipart.append('0', 'x');
    multipart.append('1', 'y');
    const cases: [Request, Input][] = [
      [form('0=x&1=y'), { '0': 'x', '1': 'y' }],
      [form('=x'), { '0': 'x' }],
      [post('/', multipart), { '0': 'x', '1': 'y' }],
    ];

    for (const [request, expected] of cases) {
      const input = await createRequestState(request).input();

      expect(input).toEqual(expected);
      expect(Array.isArray(input)).toBe(false);
    }

    // A group below the input still becomes a list.
    expect(await createRequestState(form('a[0]=x&a[1]=y')).input()).toEqual({ a: ['x', 'y'] });
  });

  it('parses forms with bracket notation into objects and arrays', async () => {
    const input = await createRequestState(
      form('user[name]=Ada&user[langs][]=en&user[langs][]=de&tags[0]=x&tags[1]=y&plain=1&plain=2'),
    ).input();

    expect(input).toEqual({ user: { name: 'Ada', langs: ['en', 'de'] }, tags: ['x', 'y'], plain: '2' });
  });

  it('parses multipart bodies with files and skips empty file fields', async () => {
    const body = new FormData();

    body.append('name', 'Ada');
    body.append('avatar', new File(['png-bytes'], 'ada.png', { type: 'image/png' }));
    body.append('docs[]', new File(['a'], 'a.txt'));
    const input = await createRequestState(post('/', body)).input();

    expect(input.name).toBe('Ada');
    expect(input.avatar).toBeInstanceOf(File);
    expect((input.avatar as File).name).toBe('ada.png');
    expect(await (input.avatar as File).text()).toBe('png-bytes');
    expect((input.docs as File[])[0]!.name).toBe('a.txt');
  });

  it('skips file fields without a chosen file (what browsers send: filename="")', async () => {
    // Written by hand: FormData drops the filename attribute for a nameless File, browsers do not.
    const boundary = 'b0undary';
    const body = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="name"',
      '',
      'Ada',
      `--${boundary}`,
      'Content-Disposition: form-data; name="avatar"; filename=""',
      'Content-Type: application/octet-stream',
      '',
      '',
      `--${boundary}--`,
      '',
    ].join('\r\n');
    const request = post('/', body, { 'content-type': `multipart/form-data; boundary=${boundary}` });

    expect(await createRequestState(request).input()).toEqual({ name: 'Ada' });
  });

  it('skips a file without a chosen file whatever its name, also one too deep to accept', async () => {
    const boundary = 'b0undary';
    const body = [
      `--${boundary}`,
      `Content-Disposition: form-data; name="a${'[x]'.repeat(21)}"; filename=""`,
      'Content-Type: application/octet-stream',
      '',
      '',
      `--${boundary}--`,
      '',
    ].join('\r\n');
    const request = post('/', body, { 'content-type': `multipart/form-data; boundary=${boundary}` });

    expect(await createRequestState(request).input()).toEqual({});
  });

  it('parses the body once — later calls get the cached result', async () => {
    const state = createRequestState(form('a=1'));
    const first = state.input();

    expect(state.input()).toBe(first);
    expect(await first).toEqual({ a: '1' });
  });

  it('is empty for GET requests (no body) and for bodies that are no input — the query stays in ctx.query', async () => {
    expect(await createRequestState(new Request(`${URL_BASE}/?q=ada`)).input()).toEqual({});
    expect(await createRequestState(post('/?q=ada', 'raw text', { 'content-type': 'text/plain' })).input()).toEqual({});
  });

  it('rejects bodies over the limit — by header and by actually counting', async () => {
    const big = 'x'.repeat(2048);
    const byHeader = await rejection(createRequestState(form(`a=${big}`), { maxBodyBytes: 1024 }).input());

    expect(byHeader.status).toBe(413);

    // A streamed body without Content-Length is counted while reading.
    const stream = new ReadableStream({
      start(controller) {
        for (let i = 0; i < 4; i++) controller.enqueue(new TextEncoder().encode(`a=${'x'.repeat(500)}&`));
        controller.close();
      },
    });
    const streamed = new Request(URL_BASE, {
      method: 'POST',
      body: stream,
      duplex: 'half',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    } as RequestInit);

    expect(streamed.headers.get('content-length')).toBeNull();
    expect((await rejection(createRequestState(streamed, { maxBodyBytes: 1024 }).input())).status).toBe(413);
  });

  it.each([
    ['input()', (request: Request, state: ReturnType<typeof createRequestState>) => state.input()],
    ['requestBytes()', (request: Request) => requestBytes(request)],
  ])('refuses every body under a limit that is not a number, for %s', async (_reader, read) => {
    const streamed = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('a=1'));
        controller.close();
      },
    });

    for (const request of [
      form('a=1'),
      new Request(URL_BASE, {
        method: 'POST',
        body: streamed,
        duplex: 'half',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      } as RequestInit),
    ]) {
      expect(request.headers.get('content-length')).toBeNull();
      const state = createRequestState(request, { maxBodyBytes: NaN });

      expect((await rejection(read(request, state))).status).toBe(413);
    }
  });

  it('counts the bytes of a body whose Content-Length is no number instead of refusing it', async () => {
    const request = post('/', 'a=1', { 'content-type': 'application/x-www-form-urlencoded', 'content-length': 'abc' });

    expect(request.headers.get('content-length')).toBe('abc');
    expect(await createRequestState(request).input()).toEqual({ a: '1' });
  });

  it('answers malformed or non-object JSON with 400', async () => {
    const json = { 'content-type': 'application/json' };

    expect((await rejection(createRequestState(post('/', '{nope', json)).input())).message).toBe('Malformed JSON body.');
    expect((await rejection(createRequestState(post('/', '[1,2]', json)).input())).message).toBe(
      'The JSON body must be an object.',
    );
    expect(await createRequestState(post('/?a=1', '', json)).input()).toEqual({});
  });

  it('cannot be abused: no prototype pollution, no huge sparse arrays, limited depth', async () => {
    const input: Input = await createRequestState(
      form('__proto__[admin]=1&a[__proto__][admin]=1&ids[99999999]=1&ids[0]=2'),
    ).input();

    expect(({} as Record<string, unknown>).admin).toBeUndefined();
    expect(Object.getPrototypeOf(input)).toBe(Object.prototype);
    expect(input.a).toEqual({});
    expect(input.ids).toEqual({ '0': '2', '99999999': '1' }); // not an array of 100 million slots

    const deep = `a${'[x]'.repeat(21)}=1`;

    expect((await rejection(createRequestState(form(deep)).input())).status).toBe(400);
    const atLimit = await createRequestState(form(`a${'[x]'.repeat(20)}=1`)).input();

    expect(JSON.stringify(atLimit)).toBe(`{"a":${'{"x":'.repeat(20)}"1"${'}'.repeat(21)}`);
    const levels = Math.floor((8 * 1024 * 1024 - 3) / 2); // as many `[]` as the body limit holds
    const absurd = await rejection(createRequestState(form(`a${'[]'.repeat(levels)}=1`)).input());

    expect([absurd.status, absurd.message]).toEqual([400, 'Input "a" is nested too deeply.']);
    // Not well-formed past the limit: the name stays literal, as it does below it.
    const unclosed = `a${'[]'.repeat(levels)}[=1`;

    expect(Object.keys(await createRequestState(form(unclosed)).input())).toEqual([unclosed.slice(0, unclosed.indexOf('='))]);
    const ragged = `a${'[x]'.repeat(25)}[y=1`;

    expect(Object.keys(await createRequestState(form(ragged)).input())).toEqual([ragged.slice(0, ragged.indexOf('='))]);
  });

  it('drops `__proto__` keys from JSON bodies at every depth', async () => {
    const json = { 'content-type': 'application/json' };
    const body =
      '{"__proto__":{"admin":true},"a":{"__proto__":{"x":1},"b":2},"list":[{"__proto__":{"y":1},"c":3}],"constructor":{"k":1}}';
    const input: Input = await createRequestState(post('/', body, json)).input();

    expect(Object.keys(input)).toEqual(['a', 'list', 'constructor']);
    expect(Object.assign({}, input).admin).toBeUndefined();
    expect(Object.getOwnPropertyNames(input.a as object)).toEqual(['b']);
    expect(Object.getOwnPropertyNames((input.list as object[])[0]!)).toEqual(['c']);
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
  });

  it('accepts JSON nested up to the limit and refuses deeper', async () => {
    const json = { 'content-type': 'application/json' };
    const nested = (levels: number) => `${'{"a":'.repeat(levels - 1)}{}${'}'.repeat(levels - 1)}`;

    expect(await createRequestState(post('/', nested(256), json)).input()).toHaveProperty('a');
    expect((await rejection(createRequestState(post('/', nested(257), json)).input())).message).toBe(
      'JSON body nested too deeply.',
    );
    const absurd = '['.repeat(100_000) + ']'.repeat(100_000);

    expect((await rejection(createRequestState(post('/', `{"a":${absurd}}`, json)).input())).status).toBe(400);
  });

  it('numbers `a[]` after the highest index so far, explicit or implicit', async () => {
    expect(await createRequestState(form('a[]=x&a[3]=y&a[]=z')).input()).toEqual({ a: { '0': 'x', '3': 'y', '4': 'z' } });
    expect(await createRequestState(form('a[]=x&a[]=y&a[1]=z&a[]=w')).input()).toEqual({ a: ['x', 'z', 'w'] });
    expect(await createRequestState(form('a[][x]=1&a[][y]=2&a[1][z]=3')).input()).toEqual({
      a: [{ x: '1' }, { y: '2', z: '3' }],
    });
    expect(await createRequestState(form('a[5][x]=1&a[][y]=2')).input()).toEqual({ a: { '5': { x: '1' }, '6': { y: '2' } } });
  });

  it('parses a huge list of `a[]` items — forms and multipart alike', async () => {
    const count = 49_999; // with the group `a` exactly the default limit of fields and groups
    const expected = Array.from({ length: count }, (_, index) => `v${index}`);
    const multipart = new FormData();

    for (const value of expected) multipart.append('a[]', value);

    const urlencoded = await createRequestState(form(expected.map((value) => `a[]=${value}`).join('&'))).input();
    const multiparted = await createRequestState(post('/', multipart)).input();

    expect(urlencoded).toEqual({ a: expected });
    expect(multiparted).toEqual({ a: expected });
  });

  it('lets a later field replace an earlier one, whatever its shape', async () => {
    expect(await createRequestState(form('a=1&a[b]=2')).input()).toEqual({ a: { b: '2' } });
    expect(await createRequestState(form('a[b]=2&a=1')).input()).toEqual({ a: '1' });
  });
});

describe('ctx.input(): the limit on fields and groups', () => {
  const limit = { maxFormFields: 5 };
  const message = (count: number) => `The form body has more than ${count} fields and groups.`;
  /** A multipart body written by hand: one part per name, each with an empty value. */
  const parts = (boundary: string, count: number) =>
    `${`--${boundary}\r\nContent-Disposition: form-data; name="f"\r\n\r\n\r\n`.repeat(count)}--${boundary}--\r\n`;
  const typed = (type: string, body: string) => post('/', body, { 'content-type': type });
  /** `count` file fields with no file chosen, as a browser sends them, then the field `a[b]`. */
  const withFiles = (count: number) =>
    typed(
      'multipart/form-data; boundary=x',
      `${'--x\r\nContent-Disposition: form-data; name="f"; filename=""\r\nContent-Type: application/octet-stream\r\n\r\n\r\n'.repeat(count)}--x\r\nContent-Disposition: form-data; name="a[b]"\r\n\r\n1\r\n--x--\r\n`,
    );
  const repeated = (field: string, count: number) => Array.from({ length: count }, () => field).join('&');

  it.each([
    ['plain fields', 'a=1&b=2&c=3&d=4&e=5', 'a=1&b=2&c=3&d=4&e=5&f=6'],
    ['a repeated field', repeated('a=1', 5), repeated('a=1', 6)],
    ['a field named `__proto__`', repeated('__proto__=1', 5), repeated('__proto__=1', 6)],
    ['`a[__proto__]`, which still makes the group `a`', repeated('a[__proto__]=1', 4), repeated('a[__proto__]=1', 5)],
    ['nested groups', 'rows[0][a]=1&rows[0][b]=2&c=3', 'rows[0][a]=1&rows[0][b]=2&c=3&d=4'],
    ['a group that replaces a value', 'a[b]=1&a=2&a[b]=3', 'a[b]=1&a=2&a[b]=3&d=4'],
  ])('takes a form at the limit and refuses one over it with 413: %s', async (_name, at, over) => {
    await expect(createRequestState(form(at), limit).input()).resolves.toBeDefined();
    const refused = await rejection(createRequestState(form(over), limit).input());

    expect([refused.status, refused.message]).toEqual([413, message(5)]);
  });

  it('takes 50,000 fields and groups when no limit is given', async () => {
    const refused = await rejection(createRequestState(form(repeated('a=1', 50_001))).input());

    expect([refused.status, refused.message]).toEqual([413, message(50_000)]);
  });

  it('counts the parts with an empty file, though the input has no field for them', async () => {
    expect(await createRequestState(withFiles(3), limit).input()).toEqual({ a: { b: '1' } });
    const refused = await rejection(createRequestState(withFiles(4), limit).input());

    expect([refused.status, refused.message]).toEqual([413, message(5)]);
  });

  it('parses no urlencoded field after the one over the limit', async () => {
    const state = createRequestState(form(repeated('a=1', 1000)), { maxFormFields: 10 });
    let calls = 0;

    vi.stubGlobal(
      'URLSearchParams',
      class extends URLSearchParams {
        constructor(text: string) {
          calls++;
          super(text);
        }
      },
    );

    try {
      expect((await rejection(state.input())).status).toBe(413);
    } finally {
      vi.unstubAllGlobals();
    }

    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThanOrEqual(11);
  });

  it('refuses too many multipart parts before `formData()` builds any', async () => {
    const formData = vi.spyOn(Response.prototype, 'formData');
    const type = 'multipart/form-data; boundary=x';

    try {
      expect((await rejection(createRequestState(typed(type, parts('x', 6)), limit).input())).status).toBe(413);
      expect(formData).not.toHaveBeenCalled();
      await createRequestState(typed(type, parts('x', 5)), limit).input();
      expect(formData).toHaveBeenCalledTimes(1);
    } finally {
      formData.mockRestore();
    }
  });

  it.each([
    ['quoted', 'boundary="q q"', 'q q'],
    ['escaped', 'boundary="a\\"b"', 'a"b'],
    ['latin1', 'boundary="\u00e9t\u00e9"', '\u00e9t\u00e9'],
    ['named in upper case', 'BOUNDARY=up', 'up'],
    ['behind a parameter whose name ends the same', 'xboundary=a; boundary=up', 'up'],
  ])('counts the parts of the boundary the parser reads: %s', async (_name, parameter, boundary) => {
    const type = `multipart/form-data; ${parameter}`;

    await expect(createRequestState(typed(type, parts(boundary, 5)), limit).input()).resolves.toHaveProperty('f');
    const formData = vi.spyOn(Response.prototype, 'formData');

    try {
      const refused = await rejection(createRequestState(typed(type, parts(boundary, 6)), limit).input());

      expect([refused.status, refused.message]).toEqual([413, message(5)]);
      expect(formData).not.toHaveBeenCalled();
    } finally {
      formData.mockRestore();
    }
  });

  it('refuses two content types in one header rather than count one boundary and parse another', async () => {
    const type = 'multipart/form-data; boundary=a, multipart/form-data; boundary=b';
    const refused = await rejection(createRequestState(typed(type, parts('b', 6)), limit).input());

    expect([refused.status, refused.message]).toEqual([400, 'Malformed multipart body.']);
  });

  it('takes a boundary of 70 characters', async () => {
    const boundary = 'b'.repeat(70);
    const request = typed(`multipart/form-data; boundary=${boundary}`, parts(boundary, 1));

    expect(await createRequestState(request).input()).toEqual({ f: '' });
  });

  it.each([
    ['of 71 characters', `; boundary=${'b'.repeat(71)}`, 'b'.repeat(71)],
    ['that is empty', '; boundary=""', ''],
    ['that is missing', '', 'b'],
  ])('refuses a boundary %s with 400, before the body is parsed', async (_name, parameter, boundary) => {
    const formData = vi.spyOn(Response.prototype, 'formData');

    try {
      const request = typed(`multipart/form-data${parameter}`, parts(boundary, 1));
      const refused = await rejection(createRequestState(request).input());

      expect([refused.status, refused.message]).toEqual([400, 'Malformed multipart body.']);
      expect(formData).not.toHaveBeenCalled();
    } finally {
      formData.mockRestore();
    }
  });

  it('refuses every field under a limit that is not a number, as a JavaScript caller can pass', async () => {
    const formData = vi.spyOn(Response.prototype, 'formData');

    try {
      for (const request of [form('a=1'), typed('multipart/form-data; boundary=x', parts('x', 1))]) {
        expect((await rejection(createRequestState(request, { maxFormFields: NaN }).input())).status).toBe(413);
      }

      expect(formData).not.toHaveBeenCalled();
    } finally {
      formData.mockRestore();
    }
  });

  it('gives a second `input()` the same 413', async () => {
    const state = createRequestState(form(repeated('a=1', 6)), limit);
    const first = await rejection(state.input());

    expect(first.status).toBe(413);
    expect(await rejection(state.input())).toBe(first);
  });

  it('still answers a field nested too deeply with 400', async () => {
    expect((await rejection(createRequestState(form(`a${'[x]'.repeat(21)}=1`), limit).input())).status).toBe(400);
  });
});

describe('ctx.query and ctx.expectsJson()', () => {
  it('exposes the query string', () => {
    expect(createRequestState(new Request(`${URL_BASE}/users?page=2&q=a+b`)).query.get('q')).toBe('a b');
  });

  it('recognises API clients', () => {
    const accept = (value: string, headers: Record<string, string> = {}) =>
      expectsJson(new Request(URL_BASE, { headers: { accept: value, ...headers } }));

    expect(accept('application/json')).toBe(true);
    expect(accept('application/vnd.api+json')).toBe(true);
    expect(accept('text/html,application/xhtml+xml')).toBe(false);
    expect(accept('*/*')).toBe(false);
    expect(accept('*/*', { 'x-requested-with': 'XMLHttpRequest' })).toBe(true);
  });
});

describe('addVary', () => {
  it('sets Vary when there is none, and leaves other headers alone', () => {
    expect(addVary(undefined, ['Accept'])).toEqual({ vary: 'Accept' });
    expect(addVary({ 'x-a': '1' }, EXPECTS_JSON_VARY)).toEqual({ 'x-a': '1', vary: 'Accept, X-Requested-With' });
  });

  it('appends to an existing Vary under any spelling of the key, without duplicates', () => {
    expect(addVary({ Vary: 'Origin' }, ['Accept'])).toEqual({ vary: 'Origin, Accept' });
    expect(addVary({ vary: 'origin, ACCEPT' }, ['Accept', 'X-Requested-With'])).toEqual({
      vary: 'origin, ACCEPT, X-Requested-With',
    });
  });

  it('reads a list with blanks around the commas and empty entries', () => {
    expect(addVary({ vary: 'a , b,,c ,' }, ['Accept'])).toEqual({ vary: 'a, b, c, Accept' });
    expect(addVary({ vary: ' accept ' }, ['Accept'])).toEqual({ vary: 'accept' });
  });

  it('leaves * untouched', () => {
    expect(addVary({ vary: '*' }, ['Accept'])).toEqual({ vary: '*' });
  });

  it('always returns a vary, so it can go straight into Headers.set', () => {
    expectTypeOf(addVary(undefined, ['Accept']).vary).toEqualTypeOf<string>();
  });
});

describe('clientIp', () => {
  it('is the peer address unless the peer is a trusted proxy', () => {
    expect(clientIp('203.0.113.9', '1.2.3.4', [])).toBe('203.0.113.9'); // forged header ignored
    expect(clientIp('::ffff:10.0.0.1', null, [])).toBe('10.0.0.1');
    expect(clientIp(undefined, '1.2.3.4', ['*'])).toBeUndefined();
  });

  it('behind trusted proxies: the right-most untrusted address — what the client wrote on the left does not count', () => {
    expect(clientIp('10.0.0.1', '198.51.100.7', ['10.0.0.1'])).toBe('198.51.100.7');
    expect(clientIp('10.0.0.1', '6.6.6.6, 198.51.100.7', ['10.0.0.1'])).toBe('198.51.100.7');
    expect(clientIp('10.0.0.2', '198.51.100.7, 10.0.0.1', ['10.0.0.1', '10.0.0.2'])).toBe('198.51.100.7');
  });

  it("'*' trusts the direct peer only: the entry it added — what anybody wrote before it never counts", () => {
    expect(clientIp('10.0.0.1', '6.6.6.6, 198.51.100.7', ['*'])).toBe('198.51.100.7'); // a client's own entry, then the proxy's
    expect(clientIp('10.0.0.1', '198.51.100.7, 10.0.0.5', ['*'])).toBe('10.0.0.5'); // two proxies: name the ranges instead
    expect(clientIp('10.0.0.1', null, ['*'])).toBe('10.0.0.1');
    expect(clientIp('::ffff:10.0.0.1', ' ::ffff:198.51.100.7 ', ['*'])).toBe('198.51.100.7');
  });

  it("takes a check instead of a list (the server's, with CIDR ranges) — addresses reach it without ::ffff:", () => {
    const seen: string[] = [];
    const inTen = (address: string) => (seen.push(address), address.startsWith('10.'));

    expect(clientIp('::ffff:10.1.2.3', '6.6.6.6, 198.51.100.7, 10.9.9.9', inTen)).toBe('198.51.100.7');
    expect(seen).toEqual(['10.1.2.3', '10.9.9.9', '198.51.100.7']);
    expect(clientIp('203.0.113.9', '1.2.3.4', inTen)).toBe('203.0.113.9');
  });
});

describe("ctx.nonce() — the response's CSP nonce", () => {
  it('is made on first use and stays the same for the response; another response gets another', () => {
    const holder = new RequestNonce();
    const state = createRequestState(new Request(URL_BASE), { nonce: holder });

    expect(holder.forDocument()).toBeUndefined(); // nobody asked: no nonce at all (a JSON visit never makes one)
    const nonce = state.nonce();

    expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/); // 16 bytes, base64
    expect(state.nonce()).toBe(nonce);
    expect(holder.value).toBe(nonce);
    expect(holder.forDocument()).toBe(nonce);
    expect(createRequestState(new Request(URL_BASE)).nonce()).not.toBe(nonce);
  });

  it('every nonce is new — also across the refills of the random pool (256 nonces per refill)', () => {
    const nonces = Array.from({ length: 600 }, () => new RequestNonce().value);

    expect(new Set(nonces).size).toBe(600);
  });

  it('wanted (the CSP middleware, before the route) — made only when a document asks for it', () => {
    const holder = new RequestNonce();

    holder.want();
    const made = holder.forDocument();

    expect(made).toBeDefined();
    expect(holder.value).toBe(made);
  });
});

describe('requestBytes()', () => {
  const json = (body: string) => post('/', body, { 'content-type': 'application/json' });

  it("gives the body's bytes — and input() parses those same bytes, the body being read once", async () => {
    const request = json('{"name":"Ada"}');
    const state = createRequestState(request);

    expect(new TextDecoder().decode(await requestBytes(request))).toBe('{"name":"Ada"}');
    expect(await state.input()).toEqual({ name: 'Ada' });
    expect(await requestBytes(request)).toBe(await requestBytes(request));
  });

  it('serves input() from the cache when the bytes were read first, and the bytes when input() came first', async () => {
    const first = json('{"a":1}');
    const state = createRequestState(first);

    await state.input();
    expect(new TextDecoder().decode(await requestBytes(first))).toBe('{"a":1}');
  });

  it('keeps the `+` of a form body as it came, whether the bytes were read before input() or after it', async () => {
    const request = form('a=1+2');
    const state = createRequestState(request);
    const before = await requestBytes(request);

    expect(await state.input()).toEqual({ a: '1 2' });
    expect(new TextDecoder().decode(before)).toBe('a=1+2');
    expect(new TextDecoder().decode(await requestBytes(request))).toBe('a=1+2');
  });

  it('a form value of many `+` takes input() about the room of its text', async () => {
    const request = form(`a=${'+'.repeat(1024 ** 2)}`);
    const state = createRequestState(request);

    await requestBytes(request);
    const before = usedHeap();
    const input = await state.input();
    const kept = usedHeap() - before;

    expect(input.a).toHaveLength(1024 ** 2);
    expect(kept).toBeLessThan(8 * 1024 * 1024);
  });

  it('a file name of many `%22` takes input() about the room of its text', async () => {
    const part = `Content-Disposition: form-data; name="f"; filename="${'%22a'.repeat(2 ** 18)}"\r\n\r\n1`;
    const request = post('/', `--x\r\n${part}\r\n--x--\r\n`, { 'content-type': 'multipart/form-data; boundary=x' });
    const state = createRequestState(request);

    await requestBytes(request);
    const before = usedHeap();
    const input = await state.input();
    const kept = usedHeap() - before;

    expect((input.f as File).name).toBe('"a'.repeat(2 ** 18));
    expect(kept).toBeLessThan(4 * 1024 * 1024);
  });

  it("is held to the state's maxBodyBytes: a body over it is a 413, however it is read", async () => {
    const request = json(JSON.stringify({ filler: 'x'.repeat(100) }));
    const state = createRequestState(request, { maxBodyBytes: 50 });

    expect((await rejection(requestBytes(request))).status).toBe(413);
    expect((await rejection(state.input())).status).toBe(413);
  });

  it("does not keep a multipart body's bytes: an upload is held in memory once", async () => {
    const data = new FormData();

    data.set('file', new File(['x'.repeat(100)], 'a.txt'));
    const request = new Request(`${URL_BASE}/`, { method: 'POST', body: data });

    await createRequestState(request).input();
    await expect(requestBytes(request)).rejects.toThrow();
  });

  it('gives no bytes for a request without a body', async () => {
    expect((await requestBytes(new Request(`${URL_BASE}/`))).byteLength).toBe(0);
  });
});
