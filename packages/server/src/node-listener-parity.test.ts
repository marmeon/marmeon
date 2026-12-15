import { getRequestListener } from '@hono/node-server';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { nodeListener } from './node-listener.ts';

type Seen = { url: string; method: string; headers: [string, string][]; body: string } | undefined;

const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function start(make: (answer: (request: Request) => Promise<Response>) => (...args: never[]) => unknown) {
  const state: { seen: Seen } = { seen: undefined };
  const listener = make(async (request) => {
    state.seen = {
      url: request.url,
      method: request.method,
      headers: [...request.headers],
      body: request.body === null ? '' : await request.text(),
    };

    return new Response('ok', { status: 201, headers: { 'x-a': '1' } });
  });
  const server = createServer(listener as never);

  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return { port: (server.address() as AddressInfo).port, state };
}

async function ask(port: number, text: string): Promise<{ status: number; headers: string[] }> {
  const socket = connect(port, '127.0.0.1');
  let received = '';

  socket.on('error', () => {});
  socket.on('data', (data) => (received += data.toString('latin1')));
  const closed = new Promise<void>((resolve) => socket.on('close', () => resolve()));

  socket.write(text);
  await closed;
  const [head = ''] = received.split('\r\n\r\n');
  const [line = '', ...rest] = head.split('\r\n');

  return {
    status: Number(line.slice(9, 12)),
    headers: rest
      .map((header) => header.toLowerCase())
      .filter((header) => header.startsWith('x-') || header.startsWith('content-'))
      .sort(),
  };
}

const request = (line: string, headers = 'host: localhost', body = '') =>
  `${line}\r\n${headers}\r\nconnection: close\r\n${body === '' ? '' : `content-length: ${body.length}\r\n`}\r\n${body}`;

const corpus: string[] = [
  request('GET / HTTP/1.1'),
  request('GET /users/7 HTTP/1.1'),
  request('GET /users/7/ HTTP/1.1'),
  request('GET //users/7 HTTP/1.1'),
  request('GET /users//7 HTTP/1.1'),
  request('GET /USERS/7?x=1&y=%2F HTTP/1.1'),
  request('GET /users/7#frag HTTP/1.1'),
  request('GET /users/a%2Fb HTTP/1.1'),
  request('GET /users/%zz HTTP/1.1'),
  request('GET /caf%C3%A9 HTTP/1.1'),
  request('GET /a/./b HTTP/1.1'),
  request('GET /a/../b HTTP/1.1'),
  request('GET /a/%2E%2E/b HTTP/1.1'),
  request('GET /a/%2e/b HTTP/1.1'),
  request('GET /users/../_marmeon/session HTTP/1.1'),
  request('GET /a\\b HTTP/1.1'),
  request('GET /a?x=\\y HTTP/1.1'),
  request('GET /\\evil.test HTTP/1.1'),
  request('GET /a HTTP/1.1', 'host: Example.COM:8080'),
  request('GET /a HTTP/1.1', 'host: evil.test/x'),
  request('GET /a HTTP/1.1', 'host: user@evil.test'),
  request('GET /a HTTP/1.1', 'host: a b'),
  request('GET /a HTTP/1.1', 'host: x:99999'),
  request('GET /a HTTP/1.1', 'host: [::1]:3000'),
  request('GET /a HTTP/1.0', ''),
  request('GET http://other.test/p/../q HTTP/1.1'),
  request('GET http://other.test\\x/q HTTP/1.1'),
  request('GET https://other.test/q?a=1 HTTP/1.1'),
  request('OPTIONS * HTTP/1.1'),
  request(
    'GET /a HTTP/1.1',
    'host: localhost\r\ncookie: a=1\r\ncookie: b=2\r\nx-forwarded-for: 1.1.1.1\r\nx-forwarded-for: 2.2.2.2',
  ),
  request('GET /a HTTP/1.1', 'host: localhost\r\nx-forwarded-proto: https'),
  request('HEAD /a HTTP/1.1'),
  request('POST /a HTTP/1.1', 'host: localhost', 'hello=world'),
  request('PUT /a HTTP/1.1', 'host: localhost', 'x'),
  request('PATCH /a HTTP/1.1', 'host: localhost', 'x'),
  request('DELETE /a HTTP/1.1', 'host: localhost', 'x'),
  request('OPTIONS /a HTTP/1.1'),
  request('get /a HTTP/1.1'),
  request('TRACE /a HTTP/1.1'),
];

// The one named difference: the adapter's global Request and Response are not installed by this listener (`overrideGlobalObjects: false`
// keeps it from replacing them here too, so the two listeners see the same platform).
it.each(corpus.map((text) => [JSON.stringify(text).slice(0, 80), text] as const))(
  'answers %s like the adapter in use',
  async (_name, text) => {
    const old = await start((answer) => getRequestListener(answer, { overrideGlobalObjects: false }));
    const own = await start((answer) => nodeListener(answer) as never);
    const [before, after] = [await ask(old.port, text), await ask(own.port, text)];

    expect(after.status).toBe(before.status);
    expect(own.state.seen).toEqual(old.state.seen);
    if (before.status === 201)
      expect(after.headers.filter((h) => h.startsWith('x-'))).toEqual(before.headers.filter((h) => h.startsWith('x-')));
  },
);
