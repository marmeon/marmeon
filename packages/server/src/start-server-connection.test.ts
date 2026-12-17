import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { gzipSync } from 'node:zlib';
import { createApplication, Logger, type Container, type LogContext } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider, json, Router, view } from '@marmeon/http';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { startServer } from './kernel.ts';
import { ServerServiceProvider } from './provider.ts';
import { collectUnhandledRejections, settle, type SinkFailure } from './test-helpers/failing-logger.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

const logged: { message: string; context: LogContext }[] = [];
// How `error` of the logger fails after it wrote its line; `undefined`: it does not.
let errorFailure: SinkFailure | undefined;

class MemoryLogger implements Logger {
  debug(): void {}
  info(): void {}
  warn(): void {}
  error(message: string, context: LogContext = {}): void {
    logged.push({ message, context });
    if (errorFailure === 'throws') throw new Error('log sink down');
    if (errorFailure === 'rejects') return Promise.reject(new Error('log sink down')) as unknown as void;
  }

  child(): Logger {
    return this;
  }
}
class LoggingProvider {
  register(container: Container) {
    container.singleton(Logger, () => new MemoryLogger());
  }
}

let root: string;

beforeAll(() => {
  root = tempDir('marmeon-serve-connection-');
  for (const dir of ['dist/client', 'dist/server', 'node_modules']) mkdirSync(join(root, dir), { recursive: true });
  const template = '<html><head><!--app-head--></head><body><!--app-html--></body></html>';

  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(join(root, 'index.html'), template);
  writeFileSync(join(root, 'dist/client/index.html'), template);
  writeFileSync(join(root, 'ssr.ts'), 'export const render = async () => ({ html: "" });');
  writeFileSync(join(root, 'dist/server/ssr.js'), 'export const render = async () => ({ html: "" });');
  symlinkSync(dirname(createRequire(import.meta.url).resolve('vite/package.json')), join(root, 'node_modules/vite'), 'dir');
});

const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  errorFailure = undefined;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Mode = 'development' | 'production';

async function serve(mode: Mode, before?: (response: ServerResponse) => void, extraEnv: Record<string, string> = {}) {
  let cancel!: () => void;
  const cancelled = new Promise<void>((resolve) => (cancel = resolve));
  let release!: () => void;
  const fileClosed = new Promise<void>((resolve) => (release = resolve));
  let gone!: () => void;
  const clientGone = new Promise<void>((resolve) => (gone = resolve));
  let socket: Socket;
  let produce!: (controller: ReadableStreamDefaultController<Uint8Array>) => void;
  const produced = new Promise<ReadableStreamDefaultController<Uint8Array>>((resolve) => (produce = resolve));
  let pulls = 0;
  // The signal of the last request to `/watched`, and the controller of its stream.
  let watched: { signal: AbortSignal; controller: ReadableStreamDefaultController<Uint8Array> } | undefined;
  // Requests that reached `/counted` and `/overridden`, and aborts delivered to them: only counters, so nothing holds a signal.
  const counted = { reached: 0, aborts: 0 };
  let aborted!: () => void;
  const abortSeen = new Promise<void>((resolve) => (aborted = resolve));
  let release_slow!: () => void;
  const slowGate = new Promise<void>((resolve) => (release_slow = resolve));
  let slow: AbortSignal | undefined;
  let slowStarted!: () => void;
  const slowStart = new Promise<void>((resolve) => (slowStarted = resolve));
  let watch!: () => void;
  const watching = new Promise<void>((resolve) => (watch = resolve));
  const decoded = Buffer.from('DECODED '.repeat(100));
  const encoded = gzipSync(decoded);
  const upstream = createServer((_request, response) => {
    response.writeHead(200, { 'content-encoding': 'gzip', 'content-length': encoded.byteLength, 'content-type': 'text/plain' });
    response.end(encoded);
  });

  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => {
    upstream.closeAllConnections();

    return new Promise((resolve) => upstream.close(resolve));
  });
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/`;
  // Made before startServer, so before anything could replace the global one.
  const early = new Response('EARLY', { status: 403 });

  class Mine extends Response {}
  // What a module's middleware returns for every request.
  let Platform: typeof Response = Response;

  while (Object.getPrototypeOf(Platform) !== Function.prototype) Platform = Object.getPrototypeOf(Platform);
  const gate = new Platform('no', { status: 403 });

  class Gate {
    async handle(_ctx: unknown, next: () => Promise<Response>) {
      await next();

      return gate;
    }
  }
  const app = await createApplication(
    {
      root,
      discover: false,
      providers: [LoggingProvider, EncryptionServiceProvider, HttpServiceProvider, ServerServiceProvider],
    },
    {
      env: { APP_KEY: generateKey(), APP_URL: 'http://app.example', LOG_LEVEL: 'silent', ...extraEnv },
      override: (container) =>
        container.make(Router).load(
          openRoutes((Route) => {
            Route.get('/first', () => fileClosed.then(() => 'FIRST'));
            Route.get('/second', () => 'SECOND');
            Route.get('/untyped', () => new Response(new TextEncoder().encode('UNTYPED')));
            Route.get('/wide', () => 'W\u00e9\u20ac\u{1F600}');
            Route.get('/fetched', async () => {
              const fetched = await fetch(upstreamUrl);

              return new Response(fetched.body, fetched);
            });
            Route.get('/drains', () => {
              let chunks = 0;

              return new Response(
                new ReadableStream<Uint8Array>(
                  {
                    pull(controller) {
                      if (chunks++ < 4) controller.enqueue(new Uint8Array(128 * 1024).fill(97));
                      else controller.error(new Error('FAILURE-TEXT'));
                    },
                  },
                  { highWaterMark: 1 },
                ),
              );
            });
            Route.get('/closed-early', () => {
              const body = new ReadableStream(
                {
                  pull: (controller) =>
                    controller.error(Object.assign(new Error('closed early'), { code: 'ERR_STREAM_PREMATURE_CLOSE' })),
                },
                { highWaterMark: 0 },
              );

              return new Response(body);
            });
            // highWaterMark 0: the stream asks its source for nothing until something reads it.
            Route.get(
              '/lazy',
              () =>
                new Response(
                  new ReadableStream(
                    {
                      pull(controller) {
                        pulls++;
                        controller.close();
                      },
                    },
                    { highWaterMark: 0 },
                  ),
                ),
            );
            Route.get('/early', () => early);
            Route.middleware(Gate as never).get('/gate', () => 'x');
            Route.get('/subclass', () => new Mine('SUBCLASS', { status: 401 }));
            Route.get('/clone', () => new Response('CLONE', { status: 503 }).clone());
            Route.get('/json', () => Response.json({ own: true }, { status: 202 }));
            Route.get('/redirect', () => Response.redirect('http://localhost/second', 302));
            Route.get('/manual', () => new Response(null, { status: 302, headers: { location: '/second' } }));
            Route.get('/no-content', () => new Response(null, { status: 204 }));
            Route.get('/not-modified', () => new Response(null, { status: 304 }));
            Route.get('/upstream', () => fetch(upstreamUrl));
            Route.get('/upstream-clone', async () => (await fetch(upstreamUrl)).clone());
            Route.get('/error', () => Response.error());
            Route.get('/used', async () => {
              const used = new Response('USED');

              await used.text();

              return used;
            });
            // A length that is not the body's, from the helpers an app uses.
            Route.get('/json-long', () => json({ a: 'SURPLUS-SURPLUS' }, { headers: { 'content-length': '5' } }));
            Route.get('/json-short', () => json({ a: 1 }, { headers: { 'content-length': '500' } }));
            Route.get('/view-long', () => view('Home' as never, {}, { headers: { 'content-length': '5' } }));
            Route.get('/view-short', () => view('Home' as never, {}, { headers: { 'content-length': '50000' } }));
            Route.get('/gated', () => slowGate.then(() => 'GATED'));
            Route.match(['GET', 'PUT'], '/counted', ({ request }) => {
              counted.reached++;
              request.signal.addEventListener('abort', () => {
                counted.aborts++;
                aborted();
              });

              return new Response(new ReadableStream());
            });
            Route.get('/slow', ({ request }) => {
              slow = request.signal;
              slowStarted();

              return new Promise<Response>(() => {});
            });
            Route.get('/watched', ({ request }) => {
              return new Response(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    watched = { signal: request.signal, controller };
                    watch();
                  },
                }),
              );
            });
            // An app's producer: it has no cancel() of its own, so its controller must stay open.
            Route.get('/produced', () => new Response(new ReadableStream({ start: produce })));
            Route.get('/file', () => {
              let next = 0;
              const body = new ReadableStream<Uint8Array>(
                {
                  pull(controller) {
                    if (next++ < 4) controller.enqueue(new TextEncoder().encode('a'));
                    else controller.error(new Error('early end'));
                  },
                },
                { highWaterMark: 0 },
              );

              return new Response(body, { headers: { 'content-length': '10' } });
            });
            Route.get(
              '/released',
              () =>
                new Response(
                  Object.assign(new ReadableStream({ cancel: () => cancel() }), { [Symbol.for('marmeon.body.release')]: true }),
                ),
            );
            Route.get('/left', async () => {
              socket.destroy();
              await clientGone;

              return new Response(new ReadableStream({ cancel: () => cancel() }));
            });
          }),
        ),
    },
  );
  const running = await startServer({ app, ssrEntry: 'ssr.ts', host: '127.0.0.1', port: 0, mode });

  cleanups.push(
    () => app.shutdown(),
    () => running.close({ immediately: true }),
  );
  running.server.on('connection', (connection) => connection.once('close', gone));
  running.server.prependListener('request', (request, response) => {
    if (request.url === '/file') response.once('close', release);
    if (request.url === '/second') before?.(response);
  });
  socket = connect((running.server.address() as AddressInfo).port, '127.0.0.1');
  socket.on('error', () => {});
  cleanups.push(() => socket.destroy());
  let received = '';

  socket.on('data', (data) => (received += data.toString('latin1')));

  return {
    socket,
    cancelled,
    produced,
    watching,
    watched: () => watched!,
    counted,
    abortSeen,
    serverClosed: clientGone,
    openGate: release_slow,
    slowStart,
    slow: () => slow!,
    pulls: () => pulls,
    closed: new Promise<void>((resolve) => socket.on('close', () => resolve())),
    received: () => received,
  };
}

// localhost: Vite's development server refuses a host it does not know.
const get = (path: string, method = 'GET') => `${method} ${path} HTTP/1.1\r\nhost: localhost\r\n\r\n`;

// Forces a garbage collection; the flag that exposes `gc` is set only for as long as it takes to get it.
async function collect() {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;

  setFlagsFromString('--no-expose-gc');
  for (let round = 0; round < 3; round++) {
    gc();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe.each(['production', 'development'] as const)('startServer in %s', (mode) => {
  it('a failed body behind another response takes the connection along', async () => {
    const client = await serve(mode);

    client.socket.write(get('/first') + get('/file') + get('/second'));
    await client.closed;
    expect(client.received().endsWith('FIRST')).toBe(true);
  });

  it('a gzip answer of fetch() is cut at the length it announces, and the following request is answered intact', async () => {
    const client = await serve(mode);

    client.socket.write(get('/fetched') + get('/second'));
    // Whichever comes first decides, so it is no wait for a time.
    const answered = new Promise<void>((resolve) =>
      client.socket.on('data', () => client.received().includes('SECOND') && resolve()),
    );

    await Promise.race([client.closed, answered]);
    const response = client.received();
    const body = response.slice(response.indexOf('\r\n\r\n') + 4);
    const length = Number(/content-length: (\d+)/i.exec(response)![1]);

    expect(body.slice(length)).toMatch(/^HTTP\/1\.1 200 [^]*SECOND$/);
  });

  it('a body that fails while the socket drains sends no text of the error', async () => {
    const client = await serve(mode);

    client.socket.write(get('/drains'));
    await client.closed;
    expect(client.received()).toContain('HTTP/1.1 200');
    expect(client.received()).not.toContain('FAILURE-TEXT');
  });

  it('a body that failed as closed early before the headers is answered', async () => {
    const client = await serve(mode);

    logged.length = 0;
    client.socket.write(get('/closed-early') + get('/second'));
    while (!client.received().includes('SECOND')) await new Promise((resolve) => client.socket.once('data', resolve));
    expect(client.received()).toMatch(/^HTTP\/1\.1 500 /);
    expect(client.received()).not.toContain('Error:');
    expect(logged.map((entry) => entry.message)).toContain('The server could not answer a request');
    expect(JSON.stringify(logged)).toContain('closed early');
  });

  it('TRACE behind a trusted proxy is a 501, not logged, and the connection stays', async () => {
    const client = await serve(mode, undefined, { SERVER_TRUSTED_PROXIES: '127.0.0.1' });

    logged.length = 0;
    client.socket.write(`TRACE /second HTTP/1.1\r\nhost: localhost\r\nx-forwarded-proto: https\r\n\r\n` + get('/second'));
    while (!client.received().includes('SECOND')) await new Promise((resolve) => client.socket.once('data', resolve));
    expect(client.received()).toMatch(/^HTTP\/1\.1 501 [^]*SECOND/);
    expect(client.socket.destroyed).toBe(false);
    expect(logged.map((entry) => entry.message)).not.toContain('The server could not answer a request');
  });

  it('HEAD of that answer keeps the connection', async () => {
    const client = await serve(mode);

    client.socket.write(get('/fetched', 'HEAD') + get('/second'));
    while (!client.received().includes('SECOND')) await new Promise((resolve) => client.socket.once('data', resolve));
    expect(client.socket.destroyed).toBe(false);
  });

  it('HEAD cancels a body that says it can be released', async () => {
    const client = await serve(mode);

    client.socket.write(get('/released', 'HEAD'));
    await client.cancelled;
  });

  it('a HEAD after a GET that read the whole body of a Response a module made once answers 500', async () => {
    const client = await serve(mode);

    client.socket.write(get('/gate'));
    while (!client.received().includes('\r\n\r\nno')) await new Promise((resolve) => client.socket.once('data', resolve));
    client.socket.write(get('/gate', 'HEAD') + get('/second'));
    while (!client.received().includes('SECOND')) await new Promise((resolve) => client.socket.once('data', resolve));
    expect(client.received().match(/HTTP\/1\.1 403 /g)).toHaveLength(1);
    expect(client.received().match(/HTTP\/1\.1 500 /g)).toHaveLength(1);
  });

  it('a listener that rejects ends the connection, and startServer logs it', async () => {
    logged.length = 0;
    // Its own answer fails too, so the listener rejects.
    const client = await serve(mode, (response) => {
      response.writeHead = () => {
        throw new Error('WRITE-HEAD-FAILED');
      };
    });

    client.socket.write(get('/second'));
    await client.closed;
    expect(client.received()).toBe('');
    expect(logged.map((entry) => entry.message)).toContain('The server could not answer a request');
    expect(JSON.stringify(logged)).toContain('WRITE-HEAD-FAILED');
  });

  it('a listener that rejects with an error that cannot be printed is still logged, as such', async () => {
    logged.length = 0;
    const client = await serve(mode, (response) => {
      response.writeHead = () => {
        throw Object.create(null);
      };
    });

    client.socket.write(get('/second'));
    await client.closed;
    expect(logged.map((entry) => entry.message)).toContain('The server could not answer a request');
    expect(JSON.stringify(logged)).toContain('Unprintable error');
  });

  it('a log sink that rejects on the report of a listener that rejects does not change the end of the connection', async () => {
    logged.length = 0;
    errorFailure = 'rejects';
    const rejections = collectUnhandledRejections();
    const client = await serve(mode, (response) => {
      response.writeHead = () => {
        throw new Error('WRITE-HEAD-FAILED');
      };
    });

    client.socket.write(get('/second'));
    await client.closed;
    await settle();
    expect(client.received()).toBe('');
    expect(logged.map((entry) => entry.message)).toContain('The server could not answer a request');
    expect(rejections).toEqual([]);
  });

  it('HEAD leaves a stream of the app alone', async () => {
    const client = await serve(mode);

    client.socket.write(get('/produced', 'HEAD') + get('/second'));
    const producer = await client.produced;

    while (!client.received().includes('SECOND')) await new Promise((resolve) => client.socket.once('data', resolve));
    expect(() => producer.enqueue(new Uint8Array(1))).not.toThrow();
    producer.close();
  });

  it('HEAD aborts the signal of the request once its answer is sent, and the stream of the app is left alone', async () => {
    const client = await serve(mode);

    client.socket.write(get('/watched', 'HEAD') + get('/second'));
    await client.watching;
    const { signal, controller } = client.watched();

    while (!client.received().includes('SECOND')) await new Promise((resolve) => client.socket.once('data', resolve));
    expect(signal.aborted).toBe(true);
    expect(() => controller.enqueue(new Uint8Array(1))).not.toThrow();
    expect(client.socket.destroyed).toBe(false);
    controller.close();
  });

  it('a client that leaves before the answer to its HEAD aborts the signal with the reason of a client that left', async () => {
    const client = await serve(mode);

    client.socket.write(get('/slow', 'HEAD'));
    await client.slowStart;
    const signal = client.slow();

    client.socket.destroy();
    if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    expect(signal.reason).toBeInstanceOf(Error);
    expect((signal.reason as Error).message).toMatch(/^(The client closed the connection before the answer\.|aborted)$/);
    expect(signal.aborted).toBe(true);
  });

  describe('behind a trusted proxy, whose request is rebuilt', () => {
    const proxied = { SERVER_TRUSTED_PROXIES: '*' };

    it('a HEAD whose request was rebuilt still aborts the listener of the app after a garbage collection', async () => {
      const client = await serve(mode, undefined, proxied);
      const heads = Array.from({ length: 20 }, () =>
        get('/counted', 'HEAD').replace('\r\n\r\n', '\r\nx-forwarded-proto: https\r\n\r\n'),
      ).join('');

      client.socket.write(get('/gated') + heads + get('/second'));
      while (client.counted.reached < 20) await new Promise((resolve) => setImmediate(resolve));
      await collect();
      client.openGate();
      while (!client.received().includes('SECOND')) await new Promise((resolve) => client.socket.once('data', resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(client.counted.aborts).toBe(20);
    });
  });

  it('a request whose method a form field overrode still aborts the listener of the app when the client leaves, without a proxy', async () => {
    const client = await serve(mode);
    const body = '_method=PUT&a=1';

    client.socket.write(
      get('/gated') +
        `POST /counted HTTP/1.1\r\nhost: localhost\r\ncontent-type: application/x-www-form-urlencoded\r\ncontent-length: ${body.length}\r\n\r\n${body}`,
    );
    while (client.counted.reached < 1) await new Promise((resolve) => setImmediate(resolve));
    await collect();
    client.socket.destroy();
    await Promise.race([
      client.abortSeen,
      client.serverClosed.then(async () => {
        for (let round = 0; round < 3; round++) await new Promise((resolve) => setImmediate(resolve));
      }),
    ]);
    expect(client.counted.aborts).toBe(1);
  });

  it('GET does not abort the signal while the client reads, and aborts it when the client closes', async () => {
    const client = await serve(mode);

    client.socket.write(get('/watched'));
    await client.watching;
    const { signal, controller } = client.watched();

    controller.enqueue(new TextEncoder().encode('TICK'));
    while (!client.received().includes('TICK')) await new Promise((resolve) => client.socket.once('data', resolve));
    expect(signal.aborted).toBe(false);
    client.socket.destroy();
    if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    expect(signal.aborted).toBe(true);
  });

  it('HEAD of a stream of the app never pulls it and sends no length', async () => {
    const client = await serve(mode);

    client.socket.write(get('/lazy', 'HEAD') + get('/second'));
    while (!client.received().includes('SECOND')) await new Promise((resolve) => client.socket.once('data', resolve));
    const head = client.received().split('\r\n\r\n')[0]!;

    expect(client.pulls()).toBe(0);
    expect(head).toMatch(/^http\/1\.1 200 /i);
    expect(head.toLowerCase()).not.toContain('content-length');
  });

  it('HEAD of a body the framework sized sends the length of its GET and keeps the connection', async () => {
    const client = await serve(mode);

    client.socket.write(get('/second') + get('/second', 'HEAD') + get('/second'));
    while (client.received().split('SECOND').length < 3) await new Promise((resolve) => client.socket.once('data', resolve));
    const heads = client.received().match(/content-length: (\d+)/gi) ?? [];

    expect(heads).toEqual(['content-length: 6', 'content-length: 6', 'content-length: 6']);
    expect(client.received().match(/SECOND/g)).toHaveLength(2);
    expect(client.socket.destroyed).toBe(false);
  });

  it('HEAD of a body without a type sends the Content-Type its GET sends', async () => {
    const client = await serve(mode);

    client.socket.write(get('/untyped') + get('/untyped', 'HEAD') + get('/second'));
    while (!client.received().includes('SECOND')) await new Promise((resolve) => client.socket.once('data', resolve));
    const [getHead, headHead] = client.received().split('HTTP/1.1 ').slice(1, 3);
    const types = [getHead, headHead].map((head) => head!.match(/^content-type: (.*)\r$/im)?.[1]);

    expect(getHead).toContain('UNTYPED');
    expect(headHead).not.toContain('UNTYPED');
    expect(types).toEqual(['text/plain; charset=UTF-8', 'text/plain; charset=UTF-8']);
  });

  it('HEAD of an answer without a body sends no Content-Type, as its GET', async () => {
    const client = await serve(mode);

    client.socket.write(get('/manual') + get('/manual', 'HEAD') + get('/second'));
    while (!client.received().includes('SECOND')) await new Promise((resolve) => client.socket.once('data', resolve));
    const heads = client.received().split('HTTP/1.1 ').slice(1, 3);

    expect(heads.map((head) => head.slice(0, 3))).toEqual(['302', '302']);
    for (const head of heads) expect(head.toLowerCase()).not.toContain('content-type');
  });

  it('HEAD of a body with multi-byte characters sends the length its GET sends', async () => {
    const client = await serve(mode);

    client.socket.write(get('/wide') + get('/wide', 'HEAD') + get('/second'));
    while (!client.received().includes('SECOND')) await new Promise((resolve) => client.socket.once('data', resolve));
    const lengths = [...client.received().matchAll(/content-length: (\d+)/gi)].map((match) => match[1]);

    expect(lengths.slice(0, 2)).toEqual([
      String(Buffer.byteLength('W\u00e9\u20ac\u{1F600}')),
      String(Buffer.byteLength('W\u00e9\u20ac\u{1F600}')),
    ]);
  });

  async function answer(path: string, extra = '') {
    const client = await serve(mode);

    client.socket.write(get(path).replace('\r\n\r\n', `\r\nconnection: close\r\n${extra}\r\n`));
    await client.closed;

    return client.received();
  }

  it.each([
    ['one made before startServer', '/early', 403, 'EARLY'],
    ['a subclass', '/subclass', 401, 'SUBCLASS'],
    ['a clone of an own one', '/clone', 503, 'CLONE'],
    ['Response.json()', '/json', 202, '{"own":true}'],
    ['Response.redirect()', '/redirect', 302, ''],
    ['a manual redirect', '/manual', 302, ''],
    ['a 204', '/no-content', 204, ''],
    ['a 304', '/not-modified', 304, ''],
  ] as const)('a route that returns %s: it goes out as it is', async (_name, path, status, body) => {
    const received = await answer(path);

    expect(received).toContain(`HTTP/1.1 ${status} `);
    if (body !== '') expect(received).toContain(body);
  });

  it.each([
    ['a Response of fetch()', '/upstream'],
    ['a clone of one', '/upstream-clone'],
    ['Response.error()', '/error'],
    ['a Response whose body is used', '/used'],
  ] as const)('a route that returns %s: it is refused with a 500 before any header', async (_name, path) => {
    const received = await answer(path);

    expect(received).toContain('HTTP/1.1 500 ');
    expect(received).not.toContain('DECODED');
    expect(received).not.toContain('USED');
    expect(received).not.toMatch(/content-encoding/i);
  });

  it.each([
    ['json() longer than its length', '/json-long', 'cut'],
    ['json() shorter than its length', '/json-short', 'closed'],
    ['view() longer than its length', '/view-long', 'cut'],
    ['view() shorter than its length', '/view-short', 'closed'],
  ] as const)('%s: a pipelined next request is not read as its body', async (_name, path, outcome) => {
    const client = await serve(mode);

    client.socket.write(get(path) + get('/second'));
    const answered = new Promise<void>((resolve) =>
      client.socket.on('data', () => client.received().includes('SECOND') && resolve()),
    );

    await Promise.race([client.closed, answered]);
    const received = client.received();

    if (outcome === 'closed') {
      expect(received).not.toContain('SECOND');

      return;
    }

    const length = Number(/content-length: (\d+)/i.exec(received)![1]);
    const body = received.slice(received.indexOf('\r\n\r\n') + 4);

    expect(length).toBe(5);
    expect(body.slice(5)).toMatch(/^HTTP\/1\.1 200 [^]*SECOND$/);
  });

  it('cancels the body when the client went before the response', async () => {
    const client = await serve(mode);

    client.socket.write(get('/left'));
    await client.cancelled;
  });
});
