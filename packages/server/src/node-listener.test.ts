import { EventEmitter } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { sizedResponse } from '@marmeon/router/internal';
import { afterEach, describe, expect, it } from 'vitest';
import type { KernelConnection } from './kernel.ts';
import { DRAIN_BYTES, drain, markDroppedBody, nodeListener } from './node-listener.ts';
import { guarded } from './response-guard.ts';

type Answer = (request: Request, connection: KernelConnection) => Promise<Response> | Response;

const servers: Server[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function listen(answer: Answer, report?: (error: unknown) => void) {
  const server = createServer(guarded(nodeListener(answer), report));

  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return (server.address() as AddressInfo).port;
}

/** A raw connection: what is written goes out as typed, what comes back is kept. */
function open(port: number) {
  const socket = connect(port, '127.0.0.1');
  let received = '';

  sockets.push(socket);
  socket.on('error', () => {});
  socket.on('data', (data) => (received += data.toString('latin1')));
  const closed = new Promise<void>((resolve) => socket.on('close', () => resolve()));
  /** Resolves when what was received holds `text`: by the data, not by a time. */
  const reaches = (text: string) =>
    new Promise<void>((resolve) => {
      const check = () => received.includes(text) && (socket.off('data', check), resolve(), true);

      if (!check()) socket.on('data', check);
    });

  return { socket, closed, reaches, received: () => received };
}

/** One request as typed, with `connection: close`; resolves with everything the server sent. */
async function raw(port: number, request: string): Promise<string> {
  const client = open(port);

  client.socket.write(request);
  await client.closed;

  return client.received();
}

const get = (target: string, host = 'localhost', extra = '') =>
  `GET ${target} HTTP/1.1\r\nhost: ${host}\r\nconnection: close\r\n${extra}\r\n`;
const statusOf = (text: string) => Number(text.slice(9, 12));

describe('the target of a request, over a socket', () => {
  const seen: string[] = [];
  const answer: Answer = (request) => {
    seen.push(request.url);

    return new Response('ok');
  };

  it.each([
    ['/users/7', 'http://localhost/users/7'],
    ['/users/7?x=1', 'http://localhost/users/7?x=1'],
    ['/a/.../b', 'http://localhost/a/.../b'],
    ['/a/..x/b', 'http://localhost/a/..x/b'],
    ['/a/..;x/b', 'http://localhost/a/..;x/b'],
    ['/a/%2e%2e%2e/b', 'http://localhost/a/%2e%2e%2e/b'],
    ['/a/%252e%252e/b', 'http://localhost/a/%252e%252e/b'],
    ['/a/b?next=/../c', 'http://localhost/a/b?next=/../c'],
    ['//users/7', new Request('http://localhost//users/7').url],
    ['//evil.test/x', new Request('http://localhost//evil.test/x').url],
    ['/users//7', new Request('http://localhost/users//7').url],
    ['/users/a%2Fb', new Request('http://localhost/users/a%2Fb').url],
    ['/users/%zz', new Request('http://localhost/users/%zz').url],
    ['/caf%C3%A9', new Request('http://localhost/caf%C3%A9').url],
    ['/USERS/7?x=1&y=%2F', new Request('http://localhost/USERS/7?x=1&y=%2F').url],
    ['/users/7#frag', new Request('http://localhost/users/7#frag').url],
  ])('reads %s as %s', async (target, url) => {
    seen.length = 0;
    expect(statusOf(await raw(await listen(answer), get(target)))).toBe(200);
    expect(seen).toEqual([url]);
  });

  it('answers 400, without the kernel, to a dot segment in the path, in every form new URL resolves', async () => {
    seen.length = 0;
    const port = await listen(answer);

    for (const target of [
      '/users/../_marmeon/session',
      '/public/%2e%2e/admin',
      '/users/%2E%2e/_marmeon/session',
      '/users/.%2E/_marmeon/session',
      '/users/%2e./_marmeon/session',
      '/users/./../_marmeon/session',
      '/a/./b',
      '/a/%2E/b',
      '/a/..',
      '/a/.',
      '/a/..?x=1',
      '/a/..#x',
      '/..',
      '/public/.\t./admin',
      '/public/%2\te%2e/admin',
      '/public/..\f',
    ]) {
      expect(new URL(`http://localhost${target}`).pathname, target).not.toBe(target.split(/[?#]/)[0]);
      expect(statusOf(await raw(port, get(target))), target).toBe(400);
    }

    expect(seen).toEqual([]);
  });

  it('answers 400, without the kernel, to a backslash in the path', async () => {
    seen.length = 0;
    const port = await listen(answer);

    for (const target of ['/a\\b', '/\\evil.test', '/users/..\\_marmeon/session'])
      expect(statusOf(await raw(port, get(target))), target).toBe(400);
    expect(seen).toEqual([]);
  });

  it('keeps a backslash in the query', async () => {
    seen.length = 0;
    expect(statusOf(await raw(await listen(answer), get('/a?x=\\y')))).toBe(200);
    expect(seen).toHaveLength(1);
  });

  it('answers 400 to a missing host', async () => {
    seen.length = 0;
    expect(statusOf(await raw(await listen(answer), 'GET /a HTTP/1.0\r\nconnection: close\r\n\r\n'))).toBe(400);
    expect(seen).toEqual([]);
  });

  it.each(['evil.test/x', 'a b', 'user@evil.test', 'evil.test\\x', 'x:99999', '/', '\\', '/////', '\\\\\\', 'a@b', 'a?b', 'a#b'])(
    'answers 400 to the host %j',
    async (host) => {
      seen.length = 0;
      const status = statusOf(await raw(await listen(answer), get('/a', host)));

      expect(status).toBe(400);
      expect(seen).toEqual([]);
    },
  );

  it.each([
    ['an address as one number', '2130706433'],
    ['an address with a missing part', '127.1'],
    ['an address in hex', '0x7f.1'],
    ['a latin1 letter that folds to another', '\xAAdmin.example.com'],
    ['a latin1 character that folds to a digit', 'a\xB9.test'],
  ])('answers 400 to a host that new URL reads as another: %s', async (_name, host) => {
    seen.length = 0;

    const client = open(await listen(answer));

    client.socket.write(Buffer.from(get('/a', host), 'latin1'));
    await client.closed;
    expect(statusOf(client.received())).toBe(400);
    expect(seen).toEqual([]);
  });

  it('accepts the hosts a browser sends', async () => {
    const port = await listen(answer);

    for (const [host, url] of [
      ['Example.COM', 'http://example.com/a'],
      ['[::1]:' + port, `http://[::1]:${port}/a`],
      ['localhost:' + port, `http://localhost:${port}/a`],
      ['127.0.0.1:' + port, `http://127.0.0.1:${port}/a`],
      ['example.com.', 'http://example.com./a'],
    ] as const) {
      seen.length = 0;
      expect(statusOf(await raw(port, get('/a', host))), host).toBe(200);
      expect(seen, host).toEqual([url]);
    }
  });

  it('answers 400 to a request that names its host twice', async () => {
    seen.length = 0;
    const text = await raw(
      await listen(answer),
      'GET /a HTTP/1.1\r\nhost: localhost\r\nhost: other.test\r\nconnection: close\r\n\r\n',
    );

    expect(statusOf(text)).toBe(400);
    expect(seen).toEqual([]);
  });

  it('writes the host in lower case', async () => {
    seen.length = 0;
    await raw(await listen(answer), get('/a', 'Example.COM:8080'));
    expect(seen).toEqual(['http://example.com:8080/a']);
  });

  it('reads an absolute-form target by its own URL', async () => {
    seen.length = 0;
    const port = await listen(answer);

    for (const target of [
      'http://other.test/p/q?r=/../s',
      'http://other.test?r=/../s',
      'http://other.test/#/../',
      'http://other.test',
    ])
      expect(statusOf(await raw(port, get(target, 'localhost'))), target).toBe(200);
    expect(seen).toEqual([
      'http://other.test/p/q?r=/../s',
      'http://other.test/?r=/../s',
      'http://other.test/#/../',
      'http://other.test/',
    ]);
  });

  it('answers 400, without the kernel, to a space or control character in the path that the parser of Node let through', async () => {
    seen.length = 0;

    for (const target of ['/public/.\t./admin', '/public/..\f', '/public/.\n./admin', '/a b', 'http://other.test/p/.\t./q']) {
      expect(new URL(target, 'http://localhost').pathname, target).not.toContain('..');
      const outgoing = Object.assign(new EventEmitter(), {
        status: 0,
        destroyed: false,
        writableEnded: false,
        getHeaderNames: () => [],
        writeHead: (status: number) => ((outgoing.status = status), outgoing),
        write: () => true,
        flushHeaders: () => {},
        end: () => ((outgoing.writableEnded = true), outgoing),
      });
      const incoming = {
        method: 'GET',
        url: target,
        rawHeaders: ['host', 'localhost'],
        headers: { host: 'localhost' },
        socket: {},
      };

      await nodeListener(answer)(incoming as never, outgoing as never);
      expect(outgoing.status, target).toBe(400);
    }

    expect(seen).toEqual([]);
  });

  it('answers 400, without the kernel, to a dot segment in the path of an absolute-form target', async () => {
    seen.length = 0;
    const port = await listen(answer);

    for (const target of ['http://other.test/p/../q', 'http://other.test/p/%2e%2e/q', 'https://other.test/.'])
      expect(statusOf(await raw(port, get(target, 'localhost'))), target).toBe(400);
    expect(seen).toEqual([]);
  });

  it('answers 400 to an asterisk target and to a target that is no path', async () => {
    seen.length = 0;
    const port = await listen(answer);

    expect(statusOf(await raw(port, 'OPTIONS * HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n'))).toBe(400);
    expect(statusOf(await raw(port, 'GET ftp://other.test/a HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n'))).toBe(
      400,
    );
    expect(seen).toEqual([]);
  });

  it('reads the scheme https from an encrypted socket', async () => {
    seen.length = 0;
    const listener = nodeListener(answer);
    const server = createServer((incoming, outgoing) => {
      Object.defineProperty(incoming.socket, 'encrypted', { value: true });

      return listener(incoming, outgoing);
    });

    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    await raw((server.address() as AddressInfo).port, get('/a'));
    expect(seen).toEqual(['https://localhost/a']);
  });

  it('never takes the scheme from a header', async () => {
    seen.length = 0;
    await raw(await listen(answer), get('/a', 'localhost', 'x-forwarded-proto: https\r\n'));
    expect(seen).toEqual(['http://localhost/a']);
  });
});

describe('the method and the host of a request, over a socket', () => {
  const seen: [string, string, string][] = [];
  const answer: Answer = async (request) => {
    seen.push([request.method, request.url, request.body === null ? '' : await request.text()]);

    return new Response('ok');
  };
  const withBody = (method: string, body: string) =>
    `${method} /a HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\ncontent-length: ${body.length}\r\n\r\n${body}`;

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('hands the kernel the method %s with its body', async (method) => {
    seen.length = 0;
    expect(statusOf(await raw(await listen(answer), withBody(method, 'hello=world')))).toBe(200);
    expect(seen).toEqual([[method, 'http://localhost/a', 'hello=world']]);
  });

  it.each(['HEAD', 'OPTIONS'])('hands the kernel the method %s without a body', async (method) => {
    seen.length = 0;
    await raw(await listen(answer), `${method} /a HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n`);
    expect(seen).toEqual([[method, 'http://localhost/a', '']]);
  });

  it('answers TRACE with 501 and never hands it to the kernel, on a connection that stays open', async () => {
    seen.length = 0;
    const reported: unknown[] = [];
    const port = await listen(answer, (error) => reported.push(error));
    const client = open(port);

    client.socket.write(
      'TRACE /a HTTP/1.1\r\nhost: localhost\r\nx-forwarded-proto: https\r\ncontent-length: 5\r\n\r\nhello' + get('/b'),
    );
    await client.closed;
    const text = client.received();

    expect(text).toMatch(/^HTTP\/1\.1 501 [^]*content-length: 0\r\n[^]*HTTP\/1\.1 200 /);
    expect(seen).toEqual([['GET', 'http://localhost/b', '']]);
    expect(reported).toEqual([]);
  });

  it('drops the rest of a TRACE body within the drain limit, and closes the connection when it never comes', async () => {
    const port = await listen(answer);
    const client = open(port);

    // Announces 1,000,000 bytes, sends ten, and waits: only the drain's bound ends the connection.
    client.socket.write('TRACE /a HTTP/1.1\r\nhost: localhost\r\ncontent-length: 1000000\r\n\r\n0123456789');
    await client.closed;
    expect(client.received()).toMatch(/^HTTP\/1\.1 501 /);
  });

  it.each(['CONNECT', 'TRACK'])('answers %s with 501 without reaching the kernel, when Node passes it on', async (method) => {
    let reached = 0;
    const listener = nodeListener(() => (reached++, new Response('ok')));
    const written: unknown[][] = [];
    const incoming = Object.assign(new EventEmitter(), {
      method,
      url: '/a',
      headers: { host: 'localhost' },
      rawHeaders: ['host', 'localhost'],
      destroyed: false,
      readableEnded: true,
      resume() {},
    });
    const outgoing = Object.assign(new EventEmitter(), {
      destroyed: false,
      getHeaderNames: () => [],
      writeHead: (...args: unknown[]) => written.push(args),
      end: () => outgoing.emit('finish'),
    });

    await listener(incoming as never, outgoing as never);
    expect(written.map((args) => args[0])).toEqual([501]);
    expect(reached).toBe(0);
  });

  it.each([
    ['CONNECT', 'CONNECT localhost:443 HTTP/1.1\r\nhost: localhost:443\r\n\r\n', ''],
    ['TRACK', 'TRACK /a HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n', '400'],
  ])('never hands the kernel %s', async (_method, request, status) => {
    seen.length = 0;
    const text = await raw(await listen(answer), request);

    expect(status === '' ? text : String(statusOf(text))).toBe(status);
    expect(seen).toEqual([]);
  });

  it('answers 400 to a method in lower case: the 400 is the one of Node, which the listener never sees', async () => {
    seen.length = 0;
    expect(statusOf(await raw(await listen(answer), 'get /a HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n'))).toBe(
      400,
    );
    expect(seen).toEqual([]);
  });

  it.each([
    ['[::1]:3000', 'http://[::1]:3000/a'],
    ['x:80', 'http://x/a'],
    ['Example.COM:8080', 'http://example.com:8080/a'],
  ])('writes the host %s as %s', async (host, url) => {
    seen.length = 0;
    await raw(await listen(answer), get('/a', host));
    expect(seen).toEqual([['GET', url, '']]);
  });

  it('keeps an https absolute-form target and its query', async () => {
    seen.length = 0;
    await raw(await listen(answer), get('https://other.test/q?a=1'));
    expect(seen).toEqual([['GET', 'https://other.test/q?a=1', '']]);
  });

  it('answers 400 to a backslash in the path of an absolute-form target', async () => {
    seen.length = 0;
    expect(statusOf(await raw(await listen(answer), get('http://other.test/a\\b')))).toBe(400);
    expect(seen).toEqual([]);
  });
});

describe('the request the kernel gets', () => {
  it('has the headers as sent, a repeated one in order', async () => {
    let headers: Headers | undefined;
    const port = await listen((request) => {
      headers = request.headers;

      return new Response('ok');
    });

    await raw(
      port,
      get('/', 'localhost', 'cookie: a=1\r\ncookie: b=2\r\nx-forwarded-for: 1.1.1.1\r\nx-forwarded-for: 2.2.2.2\r\n'),
    );
    expect(headers?.get('x-forwarded-for')).toBe('1.1.1.1, 2.2.2.2');
    expect(headers?.get('cookie')).toBe('a=1; b=2');
    expect(headers?.get('host')).toBe('localhost');
  });

  it('can be copied with new Request(request, init)', async () => {
    const copies: [string, string][] = [];
    const port = await listen(async (request) => {
      const copy = new Request(request, { headers: { 'x-copy': 'yes' } });

      copies.push([copy.url, await copy.text()]);

      return new Response('ok');
    });

    await raw(port, `POST /p HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\ncontent-length: 5\r\n\r\nhello`);
    expect(copies).toEqual([['http://localhost/p', 'hello']]);
  });

  it('leaves the global Request and Response as they are', async () => {
    const [request, response] = [globalThis.Request, globalThis.Response];
    const port = await listen(() => new Response('ok'));

    await raw(port, get('/'));
    expect(globalThis.Request).toBe(request);
    expect(globalThis.Response).toBe(response);
    expect(Object.getPrototypeOf(Response)).toBe(Function.prototype);
  });

  it('gets the peer of the socket as remoteAddress, whatever a header says', async () => {
    const connections: KernelConnection[] = [];
    const port = await listen((_request, connection) => {
      connections.push(connection);

      return new Response('ok');
    });

    await raw(port, get('/', 'localhost', 'x-forwarded-for: 9.9.9.9\r\nforwarded: for=8.8.8.8\r\n'));
    expect(connections).toEqual([{ remoteAddress: '127.0.0.1' }]);
  });

  it('streams a large body to the kernel', async () => {
    const size = 8 * 1024 * 1024;
    let length = 0;
    const port = await listen(async (request) => {
      for await (const chunk of request.body!) length += (chunk as Uint8Array).byteLength;

      return new Response(String(length));
    });
    const response = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: new Uint8Array(size) });

    expect(await response.text()).toBe(String(size));
  });

  it('aborts the signal when the client leaves before the answer', async () => {
    let aborted!: () => void;
    let arrived!: () => void;
    const done = new Promise<boolean>((resolve) => (aborted = () => resolve(true)));
    const answering = new Promise<void>((resolve) => (arrived = resolve));
    const port = await listen((request) => {
      request.signal.addEventListener('abort', aborted);
      arrived();

      return new Promise<Response>(() => {});
    });
    const client = open(port);

    client.socket.write(get('/').replace('connection: close\r\n', ''));
    await answering;
    client.socket.destroy();
    expect(await done).toBe(true);
  });

  it('does not abort the signal of a request that was answered', async () => {
    let signal: AbortSignal | undefined;
    const port = await listen((request) => {
      signal = request.signal;

      return new Response('ok');
    });

    await raw(port, get('/'));
    expect(signal?.aborted).toBe(false);
  });
});

describe('the response', () => {
  it('sends each Set-Cookie on a line of its own', async () => {
    const port = await listen(() => {
      const headers = new Headers();

      headers.append('set-cookie', 'a=1; Path=/');
      headers.append('set-cookie', 'b=2; Path=/; HttpOnly');

      return new Response('ok', { headers });
    });
    const text = await raw(port, get('/'));

    expect(text.match(/^set-cookie: .*$/gim)).toEqual(['set-cookie: a=1; Path=/', 'set-cookie: b=2; Path=/; HttpOnly']);
  });

  it('sends the status text without control characters', async () => {
    const port = await listen(() => new Response(null, { status: 200, statusText: 'Fine' }));

    expect(await raw(port, get('/'))).toMatch(/^HTTP\/1\.1 200 Fine\r\n/);
    // A control character cannot be put in a status text of a Response, so the text is made one the way a head would get it.
    const listener = guarded(
      nodeListener(() => ({ status: 200, statusText: 'A\tB', headers: new Headers(), body: null }) as unknown as Response),
    );
    const server = createServer(listener);

    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    expect(await raw((server.address() as AddressInfo).port, get('/'))).toMatch(/^HTTP\/1\.1 200 AB\r\n/);
  });

  it('sends a whole body with its length', async () => {
    const port = await listen(() => new Response('hello', { headers: { 'content-type': 'text/plain' } }));
    const text = await raw(port, get('/'));

    expect(text).toMatch(/content-length: 5\r\n/i);
    expect(text.endsWith('\r\n\r\nhello')).toBe(true);
  });

  describe('a body the framework sized from a string', () => {
    const headOf = (text: string) => text.slice(0, text.indexOf('\r\n\r\n'));

    it('is written without reading its stream', async () => {
      let reads = 0;
      let sent: Response | undefined;
      const port = await listen(() => {
        const response = sizedResponse('h\u00e9\ud800', { headers: { 'content-type': 'text/plain' } });
        const getReader = response.body!.getReader.bind(response.body) as () => ReadableStreamDefaultReader<Uint8Array>;

        (response.body as { getReader: unknown }).getReader = () => {
          const reader = getReader();
          const read = reader.read.bind(reader);

          reader.read = () => (reads++, read());

          return reader;
        };

        sent = response;

        return response;
      });
      const text = await raw(port, get('/'));

      expect(text).toMatch(/content-length: 6\r\n/i);
      expect(Buffer.from(text.slice(text.indexOf('\r\n\r\n') + 4), 'latin1').equals(Buffer.from('h\u00e9\ud800'))).toBe(true);
      expect(reads).toBe(0);
      expect(sent!.bodyUsed).toBe(true);
    });

    it('answers a whole 500, without the headers of the first answer, when the same response is sent twice', async () => {
      const reported: unknown[] = [];
      let cached: Response | undefined;
      let calls = 0;
      const port = await listen(
        () => {
          cached ??= sizedResponse('hello');
          cached.headers.append('set-cookie', `visitor=${++calls}`);

          return cached;
        },
        (error) => reported.push(error),
      );
      const first = await raw(port, get('/'));
      const second = await raw(port, get('/'));

      expect(statusOf(first)).toBe(200);
      expect(first).toContain('visitor=1');
      expect(statusOf(second)).toBe(500);
      expect(second).not.toMatch(/set-cookie|visitor/i);
      expect(second.endsWith('\r\n\r\n')).toBe(true);
      expect(reported).toHaveLength(1);
      expect(reported[0]).toBeInstanceOf(TypeError);
    });

    it('answers a whole 500 when a response is sent that was dropped for a client that had left', async () => {
      const reported: unknown[] = [];
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const inHandler = new Promise<void>((resolve) => (entered = resolve));
      const cached = sizedResponse('hello');
      let calls = 0;
      const server = createServer(
        guarded(
          nodeListener(async () => {
            if (calls++ === 0) {
              entered();
              await gate;
            }

            return cached;
          }),
          (error) => reported.push(error),
        ),
      );
      const gone = new Promise<void>((resolve) => server.on('connection', (socket) => socket.once('close', () => resolve())));

      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      const leaving = open(port);

      leaving.socket.write(get('/'));
      await inHandler;
      leaving.socket.destroy();
      await gone;
      release();
      await new Promise((resolve) => setImmediate(resolve));
      const text = await raw(port, get('/'));

      expect(statusOf(text)).toBe(500);
      expect(text.endsWith('\r\n\r\n')).toBe(true);
      expect(reported).toHaveLength(1);
      expect(reported[0]).toBeInstanceOf(TypeError);
    });

    it('is read when a middleware replaced it', async () => {
      const port = await listen(() => new Response('other', sizedResponse('x')));
      const text = await raw(port, get('/'));

      expect(text).toMatch(/content-length: 5\r\n/i);
      expect(text.endsWith('\r\n\r\nother')).toBe(true);
    });

    it('never sends its text once the body was locked: a whole 500', async () => {
      const reported: unknown[] = [];
      const port = await listen(
        () => {
          const response = sizedResponse('hello');

          response.body!.getReader();

          return response;
        },
        (error) => reported.push(error),
      );
      const text = await raw(port, get('/'));

      expect(statusOf(text)).toBe(500);
      expect(text.endsWith('\r\n\r\n')).toBe(true);
      expect(reported).toHaveLength(1);
      expect(reported[0]).toBeInstanceOf(TypeError);
    });

    it('sends nothing of its text once the body was cancelled', async () => {
      const port = await listen(() => {
        const response = sizedResponse('hello');

        void response.body!.cancel();

        return response;
      });
      const text = await raw(port, get('/'));

      expect(statusOf(text)).toBe(200);
      expect(text).toMatch(/content-length: 0\r\n/i);
      expect(text.endsWith('\r\n\r\n')).toBe(true);
    });

    it('sends the bytes of a header value and a status text as the reader path and a HEAD do', async () => {
      const value = `M${String.fromCharCode(0xfc)}ller`;
      const reason = `caf${String.fromCharCode(0xe9)}`;
      const port = await listen(() => sizedResponse('hello', { statusText: reason, headers: { 'x-name': value } }));
      // The head without the lines that differ by method: the date, and the length a HEAD gets from the kernel.
      const head = (text: string) =>
        text
          .slice(0, text.indexOf('\r\n\r\n'))
          .split('\r\n')
          .filter((line) => !/^(date|content-length):/i.test(line))
          .join('\r\n');
      const got = await raw(port, get('/'));
      const headed = await raw(port, 'HEAD / HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n');

      expect(head(got)).toContain(`x-name: ${value}`);
      expect(head(got)).toContain(`200 ${reason}`);
      expect(Buffer.from(head(got), 'latin1').equals(Buffer.from(head(headed), 'latin1'))).toBe(true);
    });

    it('is cut at a route Content-Length shorter than the text, and keeps the connection', async () => {
      const port = await listen((request) =>
        new URL(request.url).pathname === '/second'
          ? new Response('SECOND')
          : sizedResponse('helloSURPLUS', { headers: { 'content-length': '5' } }),
      );
      const client = open(port);

      client.socket.write(get('/first').replace('connection: close', 'connection: keep-alive') + get('/second'));
      await client.closed;
      expect(client.received()).not.toContain('SURPLUS');
      expect(client.received()).toContain('\r\n\r\nhelloHTTP/1.1 200');
      expect(client.received()).toContain('SECOND');
    });

    it('closes the connection at a route Content-Length longer than the text', async () => {
      const port = await listen((request) =>
        new URL(request.url).pathname === '/second'
          ? new Response('SECOND')
          : sizedResponse('hi', { headers: { 'content-length': '5' } }),
      );
      const client = open(port);

      client.socket.write(get('/first').replace('connection: close', 'connection: keep-alive') + get('/second'));
      await client.closed;
      expect(client.received()).not.toContain('SECOND');
    });

    it('sends no length with a transfer encoding of its own, and chunks the body', async () => {
      const port = await listen(() => sizedResponse('whole', { headers: { 'transfer-encoding': 'chunked' } }));
      const text = await raw(port, get('/'));

      expect(headOf(text).toLowerCase()).toContain('transfer-encoding: chunked');
      expect(headOf(text).toLowerCase()).not.toContain('content-length');
      expect(text.endsWith('5\r\nwhole\r\n0\r\n\r\n')).toBe(true);
    });
  });

  it('answers a whole 500 to a GET of a response that was sent to a HEAD before, without the headers of the HEAD', async () => {
    const reported: unknown[] = [];
    let cached: Response | undefined;
    let calls = 0;
    const port = await listen(
      () => {
        cached ??= new Response('hello');
        cached.headers.append('set-cookie', `visitor=${++calls}`);

        return cached;
      },
      (error) => reported.push(error),
    );
    const head = await raw(port, 'HEAD / HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n');
    const text = await raw(port, get('/'));

    expect(statusOf(head)).toBe(200);
    expect(head).toContain('visitor=1');
    expect(statusOf(text)).toBe(500);
    expect(text).not.toMatch(/set-cookie|visitor/i);
    expect(text.endsWith('\r\n\r\n')).toBe(true);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toBeInstanceOf(TypeError);
  });

  it('sends a HEAD with its Content-Length and no body', async () => {
    const port = await listen(() => new Response(null, { headers: { 'content-length': '5', 'content-type': 'text/plain' } }));
    const text = await raw(port, 'HEAD / HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n');

    expect(text).toMatch(/content-length: 5\r\n/i);
    expect(text.endsWith('\r\n\r\n')).toBe(true);
  });

  describe('the Content-Type of a HEAD', () => {
    const head = (target = '/') => `HEAD ${target} HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n`;
    const typeOf = (text: string) => text.match(/^content-type: (.*)\r$/im)?.[1];
    const marked = (init?: ResponseInit) => {
      const response = new Response(null, init);

      markDroppedBody(response);

      return response;
    };

    it('is the default of its GET when the GET has a body without a type', async () => {
      const port = await listen(() => marked());

      expect(typeOf(await raw(port, head()))).toBe('text/plain; charset=UTF-8');
    });

    it('is the one the answer names', async () => {
      const port = await listen(() => marked({ headers: { 'content-type': 'image/png' } }));

      expect(typeOf(await raw(port, head()))).toBe('image/png');
    });

    it('is none when the GET has no body either', async () => {
      const port = await listen(() => new Response(null));

      expect(typeOf(await raw(port, head()))).toBeUndefined();
    });

    it.each([204, 304])('is none for a %i, as its GET', async (status) => {
      const port = await listen(() => marked({ status }));

      expect(typeOf(await raw(port, head()))).toBeUndefined();
    });

    it('is the default for an answer that still has a body, and the body is not sent', async () => {
      const port = await listen(() => new Response(new TextEncoder().encode('BODY')));
      const text = await raw(port, head());

      expect(typeOf(text)).toBe('text/plain; charset=UTF-8');
      expect(text).not.toContain('BODY');
    });
  });

  it('answers a whole 500 when the body fails on its first read, without its text', async () => {
    const reported: unknown[] = [];
    const port = await listen(
      () => new Response(new ReadableStream({ pull: (controller) => controller.error(new Error('SECRET-TEXT')) })),
      (error) => reported.push(error),
    );
    const text = await raw(port, get('/'));

    expect(statusOf(text)).toBe(500);
    expect(text).not.toContain('SECRET-TEXT');
    expect(reported).toHaveLength(1);
  });

  it('reports a body that closed early before its head and answers a whole 500 on an open connection', async () => {
    const reported: unknown[] = [];
    const failure = Object.assign(new Error('CLOSED-EARLY'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
    const port = await listen(
      (request) =>
        new URL(request.url).pathname === '/second'
          ? new Response('SECOND')
          : new Response(new ReadableStream({ pull: (controller) => controller.error(failure) }, { highWaterMark: 0 })),
      (error) => reported.push(error),
    );
    const client = open(port);

    client.socket.write(get('/first').replace('connection: close\r\n', '') + get('/second'));
    await client.closed;
    const text = client.received();

    expect(text).toMatch(/^HTTP\/1\.1 500 [^]*content-length: 0\r\n[^]*SECOND/);
    expect(text).not.toContain('CLOSED-EARLY');
    expect(reported).toHaveLength(1);
    expect(reported[0]).toBe(failure);
  });

  it('ends the connection when a body closes early after its head', async () => {
    const reported: unknown[] = [];
    let step = 0;
    let headOut!: () => void;
    const headSeen = new Promise<void>((resolve) => (headOut = resolve));
    const port = await listen(
      () =>
        new Response(
          new ReadableStream(
            {
              async pull(controller) {
                if (step++ === 0) controller.enqueue(new TextEncoder().encode('first'));
                else {
                  await headSeen;
                  controller.error(Object.assign(new Error('CLOSED-EARLY'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }));
                }
              },
            },
            { highWaterMark: 0 },
          ),
        ),
      (error) => reported.push(error),
    );
    const client = open(port);

    void client.reaches('\r\n\r\n').then(headOut);
    client.socket.write(get('/').replace('connection: close\r\n', ''));
    await client.closed;
    const text = client.received();

    expect(statusOf(text)).toBe(200);
    expect(text).not.toContain('CLOSED-EARLY');
    expect(text.endsWith('0\r\n\r\n')).toBe(false);
    expect(reported).toHaveLength(1);
  });

  it('ends the connection when the body fails after the head, without its text', async () => {
    const reported: unknown[] = [];
    let step = 0;
    let headOut!: () => void;
    const headSeen = new Promise<void>((resolve) => (headOut = resolve));
    const port = await listen(
      () =>
        new Response(
          new ReadableStream(
            {
              async pull(controller) {
                if (step++ === 0) controller.enqueue(new TextEncoder().encode('first'));
                else {
                  // Only once the client has the head, so the failure is one after it.
                  await headSeen;
                  controller.error(new Error('SECRET-TEXT'));
                }
              },
            },
            { highWaterMark: 0 },
          ),
        ),
      (error) => reported.push(error),
    );
    const client = open(port);

    void client.reaches('\r\n\r\n').then(headOut);
    client.socket.write(get('/'));
    await client.closed;
    const text = client.received();

    expect(statusOf(text)).toBe(200);
    expect(text).toContain('first');
    expect(text).not.toContain('SECRET-TEXT');
    expect(text.endsWith('0\r\n\r\n')).toBe(false);
    expect(reported).toHaveLength(1);
  });

  it('sends no length with a transfer encoding of its own', async () => {
    const server = createServer(nodeListener(() => new Response('whole', { headers: { 'transfer-encoding': 'chunked' } })));

    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const text = (await raw((server.address() as AddressInfo).port, get('/'))).toLowerCase();

    expect(text).toContain('transfer-encoding: chunked');
    expect(text).not.toContain('content-length');
  });

  it('waits for the first read of a releasable body, so a failing disk is a whole 500', async () => {
    const port = await listen(
      () =>
        new Response(
          Object.assign(
            new ReadableStream(
              {
                async pull(controller) {
                  // Later than the look-ahead of the listener.
                  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setTimeout(resolve));
                  controller.error(new Error('DISK'));
                },
              },
              { highWaterMark: 0 },
            ),
            { [Symbol.for('marmeon.body.release')]: true },
          ),
        ),
      () => {},
    );
    const text = await raw(port, get('/'));

    expect(statusOf(text)).toBe(500);
    expect(text).not.toContain('DISK');
  });

  it('sends the head of a stream whose first chunk is late before that chunk', async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const port = await listen(
      () =>
        new Response(
          new ReadableStream(
            {
              async pull(controller) {
                await released;
                controller.enqueue(new TextEncoder().encode('late'));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    const client = open(port);

    client.socket.write(get('/'));
    // The head is here while the first chunk still waits on `released`.
    await client.reaches('\r\n\r\n');
    expect(client.received()).not.toContain('late');
    release();
    await client.closed;
    expect(client.received()).toContain('late');
  });

  it('reads on only as fast as the client takes the bytes', async () => {
    const chunks = 400;
    const size = 256 * 1024;
    let pulled = 0;
    let full!: () => void;
    const socketFull = new Promise<void>((resolve) => (full = resolve));
    const listener = guarded(
      nodeListener(
        () =>
          new Response(
            new ReadableStream(
              {
                pull(controller) {
                  if (pulled++ < chunks) controller.enqueue(new Uint8Array(size));
                  else controller.close();
                },
              },
              { highWaterMark: 0 },
            ),
          ),
      ),
    );
    const server = createServer((incoming, outgoing) => {
      const { write } = outgoing;

      // The first write that Node does not take at once is the socket being full.
      outgoing.write = ((...args: Parameters<typeof write>) => {
        const taken = Reflect.apply(write, outgoing, args);

        if (!taken) full();

        return taken;
      }) as typeof write;

      return listener(incoming, outgoing);
    });

    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const client = open((server.address() as AddressInfo).port);

    client.socket.pause();
    client.socket.write(get('/'));
    await socketFull;
    // The count stops when the socket and its buffers are full: waited out by the count staying the same over many turns of the
    // loop, and bounded, so a stream that never stops fails here with its message.
    let steady = 0;
    let last = -1;
    let turns = 0;

    while (steady < 300) {
      if (++turns > 200_000) throw new Error(`The stream was still being read after ${turns} turns (${pulled} of ${chunks}).`);
      await new Promise((resolve) => setImmediate(resolve));
      steady = pulled === last ? steady + 1 : 0;
      last = pulled;
    }

    expect(pulled).toBeGreaterThan(0);
    expect(pulled).toBeLessThan(chunks);
    let bytes = 0;

    client.socket.removeAllListeners('data');
    client.socket.on('data', (data) => (bytes += data.length));
    client.socket.resume();
    await client.closed;
    expect(pulled).toBe(chunks + 1);
    expect(bytes).toBeGreaterThan(chunks * size);
  });

  it('cancels the body when the client leaves in the middle of it', async () => {
    let cancelled = 0;
    let pulledAfterCancel = 0;
    let cancelledOut!: () => void;
    const cancelledSeen = new Promise<void>((resolve) => (cancelledOut = resolve));
    const port = await listen(
      () =>
        new Response(
          new ReadableStream(
            {
              pull(controller) {
                if (cancelled > 0) pulledAfterCancel++;
                controller.enqueue(new Uint8Array(64 * 1024));
              },
              cancel: () => (cancelled++, cancelledOut()),
            },
            { highWaterMark: 0 },
          ),
        ),
    );
    const client = open(port);

    client.socket.write(get('/'));
    await client.reaches('\r\n\r\n');
    client.socket.destroy();
    await cancelledSeen;
    expect(cancelled).toBe(1);
    expect(pulledAfterCancel).toBe(0);
  });
});

describe('a request body nobody read', () => {
  it('lets the connection go when the client does not send the rest', async () => {
    const port = await listen(() => new Response('early'));
    const client = open(port);

    // Announces 1,000,000 bytes, sends ten, and waits.
    client.socket.write(`POST / HTTP/1.1\r\nhost: localhost\r\ncontent-length: 1000000\r\n\r\n0123456789`);
    await client.closed;
    expect(client.received()).toMatch(/^HTTP\/1\.1 200/);
  });

  it('closes the connection of a body the kernel cancelled, without waiting for the rest', async () => {
    const seen: string[] = [];
    const port = await listen(async (request) => {
      seen.push(request.url);
      const reader = request.body!.getReader();

      await reader.read();
      await reader.cancel();

      return new Response('too large', { status: 413 });
    });
    const client = open(port);

    // A chunked body that never ends, and a request behind it that must not be dispatched.
    client.socket.write(`POST / HTTP/1.1\r\nhost: localhost\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\n`);
    await client.reaches('413');
    client.socket.write(get('/smuggled', 'localhost', ''));
    await client.closed;
    expect(client.received()).toMatch(/^HTTP\/1\.1 413/);
    expect(client.received().toLowerCase()).toContain('connection: close');
    expect(seen).toEqual(['http://localhost/']);
  });

  it('closes the connection of a body the app cancels after it answered', async () => {
    let cancelLater!: () => void;
    const answered = new Promise<void>((resolve) => (cancelLater = resolve));
    const port = await listen(async (request) => {
      const reader = request.body!.getReader();

      await reader.read();
      void answered.then(() => reader.cancel());

      return new Response('accepted', { status: 202 });
    });
    const client = open(port);

    client.socket.write(`POST / HTTP/1.1\r\nhost: localhost\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\n`);
    await client.reaches('202');
    cancelLater();
    client.socket.write('5\r\nworld\r\n');
    await client.closed;
  });

  it('keeps the connection of a body above the stream buffers that nobody read', async () => {
    let calls = 0;
    const port = await listen(() => new Response(`call ${++calls}`));
    const client = open(port);
    const body = Buffer.alloc(4 * 1024 * 1024, 'a');

    client.socket.write(`POST / HTTP/1.1\r\nhost: localhost\r\ncontent-length: ${body.length}\r\n\r\n`);
    client.socket.write(body);
    client.socket.write(get('/second').replace('connection: close\r\n', ''));
    await client.reaches('call 2');
    expect(client.received().match(/HTTP\/1\.1 200/g)).toHaveLength(2);
  });

  it('keeps the connection of a body that arrived whole', async () => {
    const port = await listen(() => new Response('early'));
    const client = open(port);

    client.socket.write(`POST / HTTP/1.1\r\nhost: localhost\r\ncontent-length: 4\r\n\r\nabcd` + get('/second'));
    await client.closed;
    expect(client.received().match(/HTTP\/1\.1 200/g)).toHaveLength(2);
  });
});

describe('a response with no body to send', () => {
  const head = (target = '/') => `HEAD ${target} HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n`;

  it.each([
    ['a HEAD', 'HEAD', 200],
    ['a 204', 'GET', 204],
    ['a 304', 'GET', 304],
  ])('lets go of a live stream it is given for %s, and sends no body byte', async (_name, method, status) => {
    let cancelled = 0;
    // A Response of a 204 or 304 cannot hold a body: the listener is handed what a layer above could still make.
    const live = {
      status,
      statusText: '',
      headers: new Headers(),
      body: new ReadableStream({ pull: () => new Promise(() => {}), cancel: () => void cancelled++ }, { highWaterMark: 0 }),
    } as unknown as Response;
    const port = await listen(() => live);
    const text = await raw(port, `${method} / HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n`);

    expect(statusOf(text)).toBe(status);
    expect(text.endsWith('\r\n\r\n')).toBe(true);
    expect(cancelled).toBe(1);
  });

  it('gets no length of its own for a 204 or a 304', async () => {
    for (const status of [204, 304]) {
      const port = await listen(() => new Response(null, { status }));

      expect(await raw(port, head())).not.toMatch(/content-length/i);
    }
  });
});

describe('the body of a response', () => {
  it('gets a default type when it is a stream with none', async () => {
    let step = 0;
    const port = await listen(
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              if (step++ < 2) controller.enqueue(new TextEncoder().encode('x'));
              else controller.close();
            },
          }),
        ),
    );

    expect(await raw(port, get('/'))).toMatch(/content-type: text\/plain; charset=UTF-8\r\n/i);
  });

  it('is cancelled when the response reports an error, and the error does not end the process', async () => {
    let cancelled = 0;
    let pulls = 0;
    let cancelledOut!: () => void;
    const cancelledSeen = new Promise<void>((resolve) => (cancelledOut = resolve));
    const listener = nodeListener(
      () =>
        new Response(
          new ReadableStream(
            {
              pull(controller) {
                if (pulls++ === 0) controller.enqueue(new Uint8Array(1));
                else return new Promise(() => {});
              },
              cancel: () => (cancelled++, cancelledOut()),
            },
            { highWaterMark: 0 },
          ),
        ),
    );
    const server = createServer((incoming, outgoing) => {
      void listener(incoming, outgoing);
      outgoing.on('pipe', () => {});
      const poll = () => (pulls >= 2 ? outgoing.emit('error', new Error('socket trouble')) : setImmediate(poll));

      setImmediate(poll);
    });

    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const client = open((server.address() as AddressInfo).port);

    client.socket.write(get('/'));
    await cancelledSeen;
    expect(cancelled).toBe(1);
  });

  it('ends the connection after a 500 for a body that fails before its head, with no guard around the listener', async () => {
    const listener = nodeListener(
      () => new Response(new ReadableStream({ pull: (controller) => controller.error(new Error('x')) })),
    );
    const server = createServer((incoming, outgoing) => void Promise.resolve(listener(incoming, outgoing)).catch(() => {}));

    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const client = open((server.address() as AddressInfo).port);

    client.socket.write(get('/').replace('connection: close\r\n', ''));
    await client.closed;
    expect(statusOf(client.received())).toBe(500);
    expect(client.received()).toMatch(/connection: close/i);
  });
});

describe('a header value Node refuses', () => {
  /**
   * Headers a route may give: Fetch takes the control character, Node refuses it, and it comes after the others. Two of them
   * replace a header set before the head, so Node has overwritten those when it throws. A cookie is left out: `send` passes
   * cookies last, after the refused value.
   */
  const routeHeaders = () =>
    new Headers([
      ['a-first', 'ROUTE-ONLY'],
      ['cache-control', 'public, max-age=600'],
      ['connection', 'keep-alive'],
      ['x-preset', 'ROUTE-OVERWRITE'],
      ['z-bad', 'x\u0001y'],
    ]);
  const bodies: readonly (readonly [string, () => ConstructorParameters<typeof Response>[0]])[] = [
    ['no body', () => null],
    ['a body', () => 'ROUTE-BODY'],
    ['a streamed body', () => new Blob(['ROUTE-BODY']).stream()],
  ];

  /**
   * A server whose responses carry `connection: close` before the listener runs, as the kernel's do while it drains, and one
   * header more. `failed` is given a response the listener left unanswered with a rejection, and answers it.
   */
  async function presetServer(
    listener: ReturnType<typeof nodeListener>,
    failed = (_outgoing: ServerResponse) => {},
    preset: Record<string, string> = { connection: 'close', 'x-preset': 'KEPT' },
  ) {
    const server = createServer(
      (incoming, outgoing) => void Promise.resolve(listener(incoming, outgoing)).catch(() => failed(outgoing)),
    );

    server.prependListener('request', (_incoming, outgoing) => {
      for (const [name, value] of Object.entries(preset)) outgoing.setHeader(name, value);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    return (server.address() as AddressInfo).port;
  }

  const expectBare500 = (text: string) => {
    const head = text.slice(0, text.indexOf('\r\n\r\n')).toLowerCase();

    expect(head).not.toContain('route-only');
    expect(head).not.toContain('cache-control');
    expect(head).not.toContain('route-overwrite');
    expect(head).not.toContain('keep-alive');
    expect(head).toContain('connection: close');
    expect(head).toContain('x-preset: kept');
    expect(text).not.toContain('ROUTE-BODY');
    expect(head.startsWith('http/1.1 500 internal server error\r\n')).toBe(true);
  };

  it.each(bodies)('answers a 500 with no header of the route, for %s, behind the guard', async (_name, body) => {
    const reported: unknown[] = [];
    const listener = guarded(
      nodeListener(() => new Response(body(), { status: 200, statusText: 'Route Reason', headers: routeHeaders() })),
      (error) => reported.push(error),
    );
    const port = await presetServer(listener);

    expectBare500(await raw(port, get('/')));
    expect(reported).toHaveLength(1);
  });

  // Without the guard only a route with a body is answered by the listener itself; one with no body is left to its caller.
  it.each(bodies.slice(1))(
    'answers a 500 with no header of the route, for %s, with no guard around the listener',
    async (_name, body) => {
      const port = await presetServer(
        nodeListener(() => new Response(body(), { status: 200, statusText: 'Route Reason', headers: routeHeaders() })),
      );

      expectBare500(await raw(port, get('/')));
    },
  );

  it('leaves the response as it was before the head, for no body, with no guard around the listener', async () => {
    const left: unknown[] = [];
    const port = await presetServer(
      nodeListener(() => new Response(null, { status: 201, statusText: 'Route Reason', headers: routeHeaders() })),
      (outgoing) => {
        left.push(outgoing.statusCode, outgoing.statusMessage, outgoing.getHeaders());
        outgoing.end();
      },
    );

    await raw(port, get('/'));
    expect(left).toEqual([200, undefined, { connection: 'close', 'x-preset': 'KEPT' }]);
  });

  it.each(bodies)('names its length, not one set before the head, for %s, behind the guard', async (_name, body) => {
    const port = await presetServer(guarded(nodeListener(() => new Response(body(), { headers: routeHeaders() }))), undefined, {
      'content-length': '5',
    });
    const text = await raw(port, get('/'));

    expect(text.toLowerCase()).toMatch(/^http\/1\.1 500 [^]*content-length: 0\r\n/);
    expect(text.toLowerCase()).not.toContain('content-length: 5');
  });

  it('names its length, not the one of the route, with nothing set before the head and no guard around the listener', async () => {
    const port = await presetServer(
      nodeListener(() => new Response('ROUTE-BODY', { headers: [['content-length', '10'], ...routeHeaders()] })),
      undefined,
      {},
    );
    const text = await raw(port, get('/'));

    expect(text.toLowerCase()).toMatch(/^http\/1\.1 500 [^]*content-length: 0\r\n/);
    expect(text.toLowerCase()).not.toContain('content-length: 10');
  });

  // Removing `connection` or `date` turns off what Node writes of them; a route that named them must not leave the 500 without.
  it.each(bodies)(
    'says it closes and keeps its date when the route named both, for %s, behind the guard',
    async (_name, body) => {
      const port = await presetServer(
        guarded(
          nodeListener(
            () =>
              new Response(body(), {
                headers: [['connection', 'keep-alive'], ['date', 'ROUTE-DATE'], ...routeHeaders()],
              }),
          ),
        ),
        undefined,
        { vary: 'accept' },
      );
      const text = await raw(port, get('/').replace('connection: close\r\n', ''));
      const head = text.slice(0, text.indexOf('\r\n\r\n')).toLowerCase();

      expect(head).toMatch(/^http\/1\.1 500 /);
      expect(head).toContain('\r\nconnection: close');
      expect(head).toMatch(/\r\ndate: \w{3}, /);
      expect(head).not.toContain('route-date');
    },
  );

  it('keeps no reason of the route on a 500 when nothing was set before the head', async () => {
    const port = await listen(() => new Response(null, { status: 200, statusText: 'Route Reason', headers: routeHeaders() }));

    expect((await raw(port, get('/'))).startsWith('HTTP/1.1 500 Internal Server Error\r\n')).toBe(true);
  });
});

describe('draining a request body nobody read', () => {
  /** What `drain` uses of a request: its events, `resume` and the socket it closes. */
  const fake = () => {
    const incoming = Object.assign(new EventEmitter(), {
      destroyed: false,
      resumed: 0,
      closed: 0,
      resume() {
        this.resumed++;
      },
      socket: {
        destroySoon() {
          incoming.closed++;
        },
      },
    });

    return incoming;
  };

  it('closes the connection once more than the limit was dropped', () => {
    const incoming = fake();

    drain(incoming as never);
    expect(incoming.resumed).toBe(1);
    incoming.emit('data', { length: DRAIN_BYTES });
    expect(incoming.closed).toBe(0);
    incoming.emit('data', { length: 1 });
    expect(incoming.closed).toBe(1);
    expect(incoming.listenerCount('data')).toBe(0);
  });

  it.each(['close', 'error'])('closes the connection when the body is cut off by %s before its end', (event) => {
    const incoming = fake();

    drain(incoming as never);
    incoming.emit(event);
    expect(incoming.closed).toBe(1);
    expect(incoming.listenerCount('data')).toBe(0);
  });

  it('lets the connection be when the body ends within the limit', () => {
    const incoming = fake();

    drain(incoming as never);
    incoming.emit('data', { length: 1024 });
    incoming.emit('end');
    expect(incoming.closed).toBe(0);
    expect(incoming.listenerCount('data')).toBe(0);
  });
});
