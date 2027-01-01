import { err, ok } from '@marmeon/core';
import { showInstead } from '@marmeon/core/internal';
import { describe, expect, it } from 'vitest';
import { bootMcpApp, modernRequest, OfficeServer, type BootOptions } from './test-helpers/app.ts';
import { everyToken } from './index.ts';

const OFFICE = '/api/office/mcp';

type Rpc = {
  jsonrpc: string;
  id?: unknown;
  result?: Record<string, any>;
  error?: { code: number; message: string; data?: any };
};

const reads = { notes: 0, secret: 0, open: 0 };

const notes = OfficeServer.resource({
  uri: 'app://notes/today',
  name: 'Notes',
  title: 'Today',
  description: 'Today notes.',
  mimeType: 'text/markdown',
  scopes: ['notes:read'],
  read: () => {
    reads.notes++;

    return ok({ text: '# Today' });
  },
});
const secret = OfficeServer.resource({
  uri: 'app://audit/log',
  name: 'Audit',
  scopes: ['audit:read'],
  read: () => {
    reads.secret++;

    return ok({ json: { entries: [1, 2], note: undefined } as { entries: number[]; note?: string } });
  },
});
const open = OfficeServer.resource({
  uri: 'app://about',
  name: 'About',
  scopes: everyToken,
  read: () => {
    reads.open++;

    return ok({ json: { about: 'office' } });
  },
});

async function started(resources: BootOptions['office'] = { tools: [], resources: [notes, secret, open] }) {
  reads.notes = reads.secret = reads.open = 0;
  const booted = await bootMcpApp({ office: resources });
  const empty = await booted.officeTokens.create(1, 'empty', { abilities: [], expiresIn: null });
  const reader = await booted.officeTokens.create(1, 'reader', { abilities: ['notes:read'], expiresIn: null });
  const send = (method: string, params: Record<string, unknown>, tokenText: string, headers?: Record<string, string>) =>
    booted.kernel.request(
      OFFICE,
      modernRequest(method, params, {
        token: tokenText,
        headers: headers ?? (method === 'resources/read' && typeof params.uri === 'string' ? { 'mcp-name': params.uri } : {}),
      }).init,
    );
  const read = async (uri: string, tokenText = reader.plainText) => (await send('resources/read', { uri }, tokenText)).text();

  return { ...booted, empty, reader, send, read, json: async (text: Promise<string>) => JSON.parse(await text) as Rpc };
}

const uris = (rpc: Rpc) => (rpc.result!.resources as { uri: string }[]).map((resource) => resource.uri);

describe('resources/list of an MCP endpoint', () => {
  it("lists the resources the token's scopes open, in registration order, privately and uncached", async () => {
    const { send, reader, office, empty } = await started();
    const asReader = (await (await send('resources/list', {}, reader.plainText)).json()) as Rpc;

    expect(uris(asReader)).toEqual(['app://notes/today', 'app://about']);
    expect(asReader.result).toMatchObject({ ttlMs: 0, cacheScope: 'private', resultType: 'complete' });
    expect(asReader.result!.resources[0]).toEqual({
      uri: 'app://notes/today',
      name: 'Notes',
      title: 'Today',
      description: 'Today notes.',
      mimeType: 'text/markdown',
    });
    expect(uris((await (await send('resources/list', {}, office.plainText)).json()) as Rpc)).toEqual([
      'app://notes/today',
      'app://audit/log',
      'app://about',
    ]);
    expect(uris((await (await send('resources/list', {}, empty.plainText)).json()) as Rpc)).toEqual(['app://about']);
  });

  it('refuses a cursor, and lists no templates', async () => {
    const { send, reader } = await started();
    const cursor = (await (await send('resources/list', { cursor: 'x' }, reader.plainText)).json()) as Rpc;
    const templates = (await (await send('resources/templates/list', {}, reader.plainText)).json()) as Rpc;

    const templatesCursor = (await (await send('resources/templates/list', { cursor: 'x' }, reader.plainText)).json()) as Rpc;
    const status = (await send('resources/list', { cursor: 'x' }, reader.plainText)).status;

    expect([status, cursor.error?.code, cursor.error?.message]).toEqual([200, -32602, 'Invalid cursor.']);
    expect([templatesCursor.error?.code, templatesCursor.error?.message]).toEqual([-32602, 'Invalid cursor.']);
    expect(templates.result).toMatchObject({ resourceTemplates: [], ttlMs: 0, cacheScope: 'private' });
  });

  it('answers 404 -32601 on every resources method of a server registered without resources', async () => {
    const { send, reader } = await started({ tools: [] });

    for (const [method, params] of [
      ['resources/list', {}],
      ['resources/templates/list', {}],
      ['resources/read', { uri: 'app://about' }],
    ] as const) {
      const response = await send(method, params, reader.plainText);

      expect([response.status, ((await response.json()) as Rpc).error?.code], method).toEqual([404, -32601]);
    }
  });
});

describe('resources/read of an MCP endpoint', () => {
  it('reads a text resource as contents with its mime type, and a JSON resource as application/json text', async () => {
    const { read, json, office } = await started();
    const text = await json(read('app://notes/today'));
    const data = await json(read('app://audit/log', office.plainText));

    expect(text.result).toMatchObject({
      resultType: 'complete',
      contents: [{ uri: 'app://notes/today', mimeType: 'text/markdown', text: '# Today' }],
      ttlMs: 0,
      cacheScope: 'private',
    });
    expect(data.result).toMatchObject({ ttlMs: 0, cacheScope: 'private' });
    expect(data.result!.contents).toEqual([{ uri: 'app://audit/log', mimeType: 'application/json', text: '{"entries":[1,2]}' }]);
    expect(reads).toMatchObject({ notes: 1, secret: 1 });
  });

  it('reads a rules-first resource with a token that holds no ability', async () => {
    const { read, json, empty } = await started();
    const body = await json(read('app://about', empty.plainText));

    expect(body.result!.contents).toEqual([{ uri: 'app://about', mimeType: 'application/json', text: '{"about":"office"}' }]);
  });

  it('answers a hidden resource byte for byte as an unknown URI, and never runs its read()', async () => {
    const { read } = await started();
    const hidden = await read('app://audit/log');

    expect(reads.secret).toBe(0);

    const absent = await started({ tools: [], resources: [notes, open] });
    const missing = await absent.read('app://audit/log', absent.reader.plainText);

    expect(hidden).toBe(missing);
    expect(JSON.parse(hidden).error).toEqual({ code: -32602, message: 'Resource not found', data: { uri: 'app://audit/log' } });
  });

  it('answers the hidden and the unknown URI with 200 and -32602', async () => {
    const { send, reader } = await started();

    for (const uri of ['app://audit/log', 'app://nothing']) {
      const response = await send('resources/read', { uri }, reader.plainText);
      const body = (await response.json()) as Rpc;

      expect([response.status, body.error?.code, body.error?.message], uri).toEqual([200, -32602, 'Resource not found']);
    }
  });

  it('refuses a uri that is missing or not a string at the header check, before any resource is looked up', async () => {
    const { send, reader } = await started();
    const outcomes: unknown[] = [];

    // `Mcp-Name` must equal a string "uri", so the check before the dispatch answers first; the -32602 of the method is the second line.
    for (const [params, headers] of [
      [{}, {}],
      [{ uri: 7 }, { 'mcp-name': '7' }],
    ] as const) {
      const response = await send('resources/read', params, reader.plainText, headers);
      const body = (await response.json()) as Rpc;

      outcomes.push([response.status, body.error?.code]);
    }

    expect(outcomes).toEqual([
      [400, -32020],
      [400, -32020],
    ]);
    expect(reads).toEqual({ notes: 0, secret: 0, open: 0 });
  });

  it('logs what stands for an error of read(), not the error itself', async () => {
    const error = new Error('got payload-secret-77');

    showInstead(error, new Error('left out'));

    const failing = OfficeServer.resource({
      uri: 'app://c/shown',
      name: 'Shown',
      scopes: everyToken,
      read: () => Promise.reject(error),
    });
    const { read, json, errors } = await started({ tools: [], resources: [failing] });

    await json(read('app://c/shown'));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('"error":"left out"');
    expect(errors[0]).not.toContain('payload-secret-77');
  });

  it('answers err() with its kind, and every malformed or throwing read() as failed without its message, each for its own reason', async () => {
    const withMimeType = OfficeServer.resource({
      uri: 'app://c/mime-own',
      name: 'Own',
      mimeType: 'text/csv',
      scopes: everyToken,
      read: () => ok({ text: 'a,b', mimeType: 'text/tab-separated-values' }),
    });
    const plain = OfficeServer.resource({
      uri: 'app://c/plain',
      name: 'Plain',
      scopes: everyToken,
      read: () => ok({ text: 'hi' }),
    });
    const edge = OfficeServer.resource({
      uri: 'app://c/edge',
      name: 'Edge',
      scopes: everyToken,
      read: () => ok({ text: 'x'.repeat(200_000) }),
    });
    const cases: [string, () => unknown, string | undefined][] = [
      ['app://c/fail', () => err({ kind: 'not-ready', message: 'Try later.' }), undefined],
      [
        'app://c/throw',
        () => {
          throw new Error('password=hunter2');
        },
        'read() threw',
      ],
      ['app://c/reject', () => Promise.reject(new Error('password=hunter2')), 'read() threw'],
      ['app://c/nothing', () => undefined, 'not an ok() or err() result'],
      ['app://c/badkind', () => err({ kind: 'Bad Kind' }), 'kind does not match'],
      ['app://c/both', () => ok({ text: 'a', json: 1 }), 'exactly one of'],
      ['app://c/neither', () => ok({}), 'exactly one of'],
      ['app://c/date', () => ok({ json: new Date() }), 'not plain JSON'],
      ['app://c/array', () => ok([1]), 'holds no { text } or { json } object'],
      [
        'app://c/class',
        () =>
          ok(
            new (class {
              text = 'x';
            })(),
          ),
        'holds no { text } or { json } object',
      ],
      ['app://c/mime', () => ok({ text: 'x', mimeType: 'nonsense' }), 'that is not a type/subtype'],
      ['app://c/mime-long', () => ok({ text: 'x', mimeType: `text/${'a'.repeat(251)}` }), 'that is not a type/subtype'],
      ['app://c/json-mime', () => ok({ json: {}, mimeType: 'text/plain' }), 'next to \\"json\\"'],
      ['app://c/text-number', () => ok({ text: 1 }), 'that is not a string'],
      ['app://c/big', () => ok({ text: 'x'.repeat(200_001) }), 'over the limit'],
      ['app://c/big-message', () => err({ kind: 'oops', message: 'm'.repeat(200_001) }), undefined],
    ];
    const resources = [
      ...cases.map(([uri, run]) =>
        OfficeServer.resource({ uri, name: `name of ${uri}`, scopes: everyToken, read: run as never }),
      ),
      withMimeType,
      plain,
      edge,
      OfficeServer.resource({
        uri: 'app://c/mime-255',
        name: 'Longest',
        mimeType: `text/${'b'.repeat(250)}`,
        scopes: everyToken,
        read: () => ok({ text: 'x', mimeType: `text/${'a'.repeat(250)}` }),
      }),
    ];
    const { read, json, errors } = await started({ tools: [], resources });
    const answers: Rpc[] = [];
    const logged: string[][] = [];

    for (const [uri] of cases) {
      const before = errors.length;

      answers.push(await json(read(uri)));
      logged.push(errors.slice(before));
    }

    expect(answers[0]!.error).toEqual({
      code: -32603,
      message: 'Reading the resource failed.',
      data: { error: 'not-ready', message: 'Try later.' },
    });

    for (const [index, answer] of answers.entries()) {
      const [uri, , reason] = cases[index]!;

      expect(answer.error?.code, uri).toBe(-32603);
      expect(answer.result).toBeUndefined();
      expect(JSON.stringify(answer)).not.toContain('hunter2');

      if (reason === undefined) {
        expect(logged[index], uri).toEqual([]);
      } else {
        expect(logged[index], uri).toHaveLength(1);
        expect(logged[index]![0], uri).toContain(reason);
        expect(logged[index]![0], uri).toContain('"server":"office"');
        expect(logged[index]![0], uri).toContain(`"resource":"name of ${uri}"`);
      }
    }

    const dataOf = (uri: string) => answers[cases.findIndex(([candidate]) => candidate === uri)]!.error!.data;

    for (const [uri, , reason] of cases) {
      if (reason !== undefined && uri !== 'app://c/big') expect(dataOf(uri), uri).toEqual({ error: 'failed' });
    }

    expect(dataOf('app://c/big')).toEqual({ error: 'result-too-large', message: 'The result is longer than 200000 characters.' });
    expect(dataOf('app://c/big-message')).toEqual({
      error: 'result-too-large',
      message: 'The result is longer than 200000 characters.',
    });
    expect(errors).toHaveLength(cases.filter(([, , reason]) => reason !== undefined).length);

    const own = (await json(read('app://c/mime-own'))).result!.contents;
    const fallback = (await json(read('app://c/plain'))).result!.contents;
    const exact = (await json(read('app://c/edge'))).result!.contents;

    const longest = (await json(read('app://c/mime-255'))).result!.contents;

    expect(longest[0].mimeType).toBe(`text/${'a'.repeat(250)}`);
    expect(own).toEqual([{ uri: 'app://c/mime-own', mimeType: 'text/tab-separated-values', text: 'a,b' }]);
    expect(fallback).toEqual([{ uri: 'app://c/plain', mimeType: 'text/plain', text: 'hi' }]);
    expect(exact[0].text).toHaveLength(200_000);
    expect(errors).toHaveLength(cases.filter(([, , reason]) => reason !== undefined).length);
  });

  describe('with a function that lists the resources', () => {
    it('serves list, templates and read from it, and calls it once per request', async () => {
      let called = 0;
      const { send, reader } = await started({
        tools: [],
        resources: () => {
          called++;

          return [notes, open];
        },
      });

      expect(uris((await (await send('resources/list', {}, reader.plainText)).json()) as Rpc)).toEqual([
        'app://notes/today',
        'app://about',
      ]);
      expect(
        (((await (await send('resources/templates/list', {}, reader.plainText)).json()) as Rpc).result as any).resourceTemplates,
      ).toEqual([]);
      expect(
        ((await (await send('resources/read', { uri: 'app://about' }, reader.plainText)).json()) as Rpc).result!.contents,
      ).toHaveLength(1);
      expect(called).toBe(3);
    });

    it('answers 500 and logs H17 on list, templates and read when the function returns a resource of no server', async () => {
      const foreign = { uri: 'app://x' };
      const { send, reader, errors } = await started({ tools: [], resources: () => [notes, foreign as never] });

      for (const [method, params] of [
        ['resources/list', {}],
        ['resources/templates/list', {}],
        ['resources/read', { uri: 'app://notes/today' }],
      ] as const) {
        const response = await send(method, params, reader.plainText);

        expect(response.status, method).toBe(500);
        expect(await response.json(), method).toEqual({ message: 'Server Error' });
      }

      expect(errors.join('\n')).toContain('H17');
      expect(reads.notes).toBe(0);
    });
  });
});
