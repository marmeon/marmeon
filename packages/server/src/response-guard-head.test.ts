import { createServer, type Server, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { guarded } from './response-guard.ts';

// What the guard judges of a head that names its length in another case, a list, or twice.

const servers: Server[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** One answer to one request, as the guard lets it out; resolves with everything sent until the connection ends. */
async function answered(answer: (out: ServerResponse) => void): Promise<string> {
  const server = createServer(guarded(async (_request, out) => answer(out)));

  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const socket = connect((server.address() as AddressInfo).port, '127.0.0.1');
  let received = '';

  sockets.push(socket);
  socket.on('error', () => {});
  socket.on('data', (data) => (received += data.toString('latin1')));
  const closed = new Promise<void>((resolve) => socket.on('close', () => resolve()));

  socket.write('GET / HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n');
  await closed;

  return received;
}

const bodyOf = (text: string) => text.split('\r\n\r\n').slice(1).join('\r\n\r\n');
const headOf = (text: string) => text.split('\r\n\r\n')[0]!;

describe('a head given as a list', () => {
  it('holds a body to the length of a flat list', async () => {
    const text = await answered((out) => {
      out.writeHead(200, ['content-length', '5']);
      out.end('helloSURPLUS');
    });

    expect(bodyOf(text)).toBe('hello');
  });

  it('holds a body to the length of a list of pairs', async () => {
    const text = await answered((out) => {
      out.writeHead(200, [['content-length', '5']] as never);
      out.end('helloSURPLUS');
    });

    expect(bodyOf(text)).toBe('hello');
  });

  it('holds a body to a length given twice with the same value', async () => {
    const text = await answered((out) => {
      out.writeHead(200, ['content-length', '5', 'Content-Length', '5']);
      out.end('helloSURPLUS');
    });

    expect(headOf(text).match(/content-length/gi)).toHaveLength(1);
    expect(bodyOf(text)).toBe('hello');
  });

  it.each([
    ['a flat list', ['content-length', '5', 'content-length', '6']],
    [
      'a list of pairs',
      [
        ['content-length', '5'],
        ['Content-Length', '6'],
      ],
    ],
  ])('sends no length when %s names two', async (_name, list) => {
    const text = await answered((out) => {
      out.writeHead(200, list as never);
      out.end('helloSURPLUS');
    });

    expect(headOf(text)).not.toMatch(/content-length/i);
    expect(bodyOf(text)).toContain('helloSURPLUS');
  });

  it('answers a list of an odd length with a whole 500, not with a head it did not judge', async () => {
    const text = await answered((out) => {
      out.writeHead(200, ['content-length', '5', 'x-a']);
      out.end('helloSURPLUS');
    });

    expect(text).toMatch(/^HTTP\/1\.1 500 /);
    expect(text).not.toContain('SURPLUS');
  });
});

describe('a length set before the head', () => {
  it('stands for a Content-Length of another case that the head names badly', async () => {
    const text = await answered((out) => {
      out.setHeader('content-length', '5');
      out.writeHead(200, { 'Content-Length': 'abc' });
      out.end('helloSURPLUS');
    });

    expect(headOf(text).match(/content-length: 5/gi)).toHaveLength(1);
    expect(bodyOf(text)).toBe('hello');
  });

  it('is not sent, and no length is held, for a list whose length is two', async () => {
    const text = await answered((out) => {
      out.writeHead(200, ['Content-Length', '5, 6']);
      out.end('helloSURPLUS');
    });

    expect(headOf(text)).not.toMatch(/content-length/i);
    expect(bodyOf(text)).toContain('helloSURPLUS');
  });

  it('is not sent when it names two lengths itself and the head names a bad one', async () => {
    const text = await answered((out) => {
      out.setHeader('content-length', '5, 6');
      out.writeHead(200, { 'content-length': 'abc' });
      out.end('helloSURPLUS');
    });

    expect(headOf(text)).not.toMatch(/content-length/i);
    expect(bodyOf(text)).toContain('helloSURPLUS');
  });
});

describe('a length set before a head Node writes by itself', () => {
  it.each([
    ['end', (out: ServerResponse) => out.end('helloSURPLUS')],
    ['write', (out: ServerResponse) => (out.write('helloSURPLUS'), out.end())],
    [
      'end after a refused head',
      (out: ServerResponse) => {
        try {
          out.writeHead(100);
        } catch {
          // The guard refuses a status below 200; the listener goes on.
        }

        out.end('helloSURPLUS');
      },
    ],
  ])('holds a body of %s to it', async (_name, send) => {
    const text = await answered((out) => {
      out.setHeader('content-length', '5');
      send(out);
    });

    expect(headOf(text).match(/content-length: 5/gi)).toHaveLength(1);
    expect(bodyOf(text)).toBe('hello');
  });

  it('keeps the next pipelined response intact', async () => {
    const server = createServer(
      guarded(async (request, out) => {
        if (request.url === '/first') {
          out.setHeader('content-length', '5');
          out.end('helloSURPLUS');
        } else out.end('SECOND');
      }),
    );

    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const socket = connect((server.address() as AddressInfo).port, '127.0.0.1');
    let received = '';

    sockets.push(socket);
    socket.on('error', () => {});
    socket.on('data', (data) => (received += data.toString('latin1')));
    socket.write('GET /first HTTP/1.1\r\nhost: x\r\n\r\nGET /second HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n');
    await new Promise<void>((resolve) => socket.on('close', () => resolve()));
    expect(received).toContain('\r\n\r\nhelloHTTP/1.1 200');
    expect(received.endsWith('SECOND')).toBe(true);
  });
});

describe('direct writes after a head', () => {
  it('ends the connection for a chunk given to end() once the body has begun, even where it would complete the length', async () => {
    const text = await answered((out) => {
      out.writeHead(200, { 'content-length': '5' });
      out.write('a');
      out.end('TEXT');
    });

    expect(text).not.toContain('TEXT');
    expect(bodyOf(text)).not.toContain('TEXT');
  });

  it('holds a body to the length set before flushHeaders()', async () => {
    const text = await answered((out) => {
      out.setHeader('content-length', '5');
      out.flushHeaders();
      out.write('helloSURPLUS');
      out.end();
    });

    expect(headOf(text).match(/content-length: 5/gi)).toHaveLength(1);
    expect(bodyOf(text)).toBe('hello');
  });
});

describe('another framing header set before a head Node writes by itself', () => {
  /** Two pipelined requests: the first answered by `answer`, the second a whole `SECOND`. */
  async function pipelined(answer: (out: ServerResponse) => void): Promise<string> {
    const server = createServer(
      guarded(async (request, out) => {
        if (request.url === '/first') answer(out);
        else out.end('SECOND');
      }),
    );

    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const socket = connect((server.address() as AddressInfo).port, '127.0.0.1');
    let received = '';

    sockets.push(socket);
    socket.on('error', () => {});
    socket.on('data', (data) => (received += data.toString('latin1')));
    socket.write('GET /first HTTP/1.1\r\nhost: x\r\n\r\nGET /second HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n');
    await new Promise<void>((resolve) => socket.on('close', () => resolve()));

    return received;
  }

  it('drops a Transfer-Encoding a route set: the body ends with the connection, and no later response is read into it', async () => {
    const text = await pipelined((out) => {
      out.setHeader('transfer-encoding', 'identity');
      out.end('WHOLE');
    });

    expect(headOf(text)).not.toMatch(/transfer-encoding: identity/i);
    expect(text.endsWith('WHOLE')).toBe(true);
    expect(text).not.toContain('SECOND');
  });

  it('drops a Trailer a route set, and the next response follows intact', async () => {
    const text = await pipelined((out) => {
      out.setHeader('trailer', 'x-sum');
      out.end('WHOLE');
    });

    expect(headOf(text)).not.toMatch(/trailer: x-sum/i);
    expect(text).toContain('WHOLE');
    expect(text.endsWith('SECOND')).toBe(true);
  });
});
