import { spawnSync } from 'node:child_process';
import { Writable } from 'node:stream';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApplication, defineModule, Logger, type Container } from '@marmeon/core';
import { runTransaction } from '@marmeon/core/internal';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider, type PageObject } from '@marmeon/http';
import { PageSession, ServerServing } from '@marmeon/http/internal';
import { createPinoLogger } from '@marmeon/log';
import { ServerServiceProvider, startServer } from '@marmeon/server';
import { SessionEndings, SessionServiceProvider } from '@marmeon/session';
import type { HttpContext, Next } from '@marmeon/router';
import { afterEach, describe, expect, it } from 'vitest';
import { LiveBackend, MemoryLiveBackend } from './backend.ts';
import { LiveHub } from './hub.ts';
import { Broadcaster, LiveServiceProvider } from './index.ts';
import { LiveTokens } from './signer.ts';
import { LiveStreamReader } from './test-stream.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { collectRejections, sinks } from './test-helpers/log-sinks.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import { PAGE_HEADER, PROTOCOL_VERSION } from '@marmeon/http/protocol';

const root = tempDir('marmeon-live-');

writeFileSync(join(root, 'index.html'), '<html><head><!--app-head--></head><body><!--app-html--></body></html>');
writeFileSync(join(root, 'ssr.ts'), 'export const render = async () => ({ html: "" });');
mkdirSync(join(root, 'node_modules'));
symlinkSync(dirname(createRequire(import.meta.url).resolve('vite/package.json')), join(root, 'node_modules/vite'), 'dir');

class ShowBoardController extends Controller {
  handle() {
    return this.view('board/Show', { cards: [] }).live('board.1');
  }
}

describe('a live stream and the server', () => {
  it('startServer().close() ends the open streams — it is not held up by a tab that never goes away', async () => {
    const app = await createApplication(
      {
        root,
        discover: false,
        providers: [
          EncryptionServiceProvider,
          HttpServiceProvider,
          SessionServiceProvider,
          ServerServiceProvider,
          LiveServiceProvider,
        ],
        modules: [defineModule({ name: 'board', routes: openRoutes((Route) => void Route.get('/board', ShowBoardController)) })],
      },
      { env: { APP_KEY: generateKey(), PORT: '1', SESSION_DRIVER: 'memory' } },
    );
    const running = await startServer({ app, ssrEntry: 'ssr.ts', host: '127.0.0.1', port: 0, mode: 'development' });
    const { port } = running.server.address() as AddressInfo;
    const answer = await fetch(`http://127.0.0.1:${port}/board`, { headers: { [PAGE_HEADER]: PROTOCOL_VERSION } });
    const page = (await answer.json()) as PageObject;
    const cookie = answer.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    const { channel, token } = page.live![0]!;
    const stream = new LiveStreamReader(
      await fetch(
        `http://127.0.0.1:${port}/_marmeon/live?v=1&connection=tab-a-0001&c=${encodeURIComponent(`${token}.${channel}`)}`,
        { headers: { accept: 'text/event-stream', cookie } },
      ),
    );

    expect(await stream.hello()).toEqual({ seq: { 'board.1': 0 } });
    // Read-only: the stream sets no cookie.
    expect(stream.response.headers.get('set-cookie')).toBeNull();

    // No stopwatch: a stream or socket left open would keep `close()` waiting past the test's timeout.
    await running.close();
    await stream.closed;
    expect(running.server.listening).toBe(false);
    await app.shutdown();
  }, 20_000);

  it('a stream opened while the server drains (its request on the way when close() begins) does not hold close()', async () => {
    // The backend starts listening only when the test says so: the stream's request is inside the hub when the server closes.
    const memory = new MemoryLiveBackend();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let arrived!: () => void;
    const waiting = new Promise<void>((resolve) => (arrived = resolve));
    let starting = true;
    const slow: LiveBackend = {
      refresh: memory.refresh.bind(memory),
      end: memory.end.bind(memory),
      seqs: memory.seqs.bind(memory),
      close: memory.close.bind(memory),
      listen: async (listener) => {
        // The subscription at start fails (logged, the server starts): the stream's own is the one that waits.
        if (starting) {
          starting = false;
          throw new Error('down at start');
        }

        arrived();
        await gate;

        return memory.listen(listener);
      },
    };
    const app = await createApplication(
      {
        root,
        discover: false,
        providers: [
          EncryptionServiceProvider,
          HttpServiceProvider,
          SessionServiceProvider,
          ServerServiceProvider,
          LiveServiceProvider,
        ],
        modules: [defineModule({ name: 'board', routes: openRoutes((Route) => void Route.get('/board', ShowBoardController)) })],
      },
      {
        env: { APP_KEY: generateKey(), PORT: '1', SESSION_DRIVER: 'memory' },
        override: (container: Container) => container.instance(LiveBackend, slow),
      },
    );
    const running = await startServer({ app, ssrEntry: 'ssr.ts', host: '127.0.0.1', port: 0, mode: 'development' });
    const { port } = running.server.address() as AddressInfo;
    const answer = await fetch(`http://127.0.0.1:${port}/board`, { headers: { [PAGE_HEADER]: PROTOCOL_VERSION } });
    const page = (await answer.json()) as PageObject;
    const cookie = answer.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    const { channel, token } = page.live![0]!;
    const stream = fetch(
      `http://127.0.0.1:${port}/_marmeon/live?v=1&connection=tab-a-0001&c=${encodeURIComponent(`${token}.${channel}`)}`,
      { headers: { accept: 'text/event-stream', cookie } },
    );

    await waiting;
    const closed = running.close();

    release();
    const response = await stream;
    // The server closes by itself — not because the tab let go of a stream it got.
    const outcome = await Promise.race([
      closed.then(() => 'closed'),
      new Promise((resolve) => setTimeout(resolve, 3000, 'held')),
    ]);

    await response.body?.cancel();
    await closed;
    expect(outcome).toBe('closed');
    expect(response.status).toBe(503);
    expect(running.server.listening).toBe(false);
    await app.shutdown();
  }, 20_000);
});

describe('a backend that never answers the subscription', () => {
  it('does not keep the port closed: the server starts within the deadline, logs it, and the streams of the start connect again', async () => {
    const memory = new MemoryLiveBackend();
    let answer!: () => void;
    const gate = new Promise<void>((resolve) => (answer = resolve));
    const silent: LiveBackend = {
      refresh: memory.refresh.bind(memory),
      end: memory.end.bind(memory),
      seqs: memory.seqs.bind(memory),
      close: memory.close.bind(memory),
      listen: async (listener) => {
        await gate;

        return memory.listen(listener);
      },
    };
    const logged: string[] = [];
    const capture: Logger = {
      debug() {},
      info() {},
      warn: (message) => void logged.push(message),
      error: (message) => void logged.push(message),
      child: () => capture,
    };
    const app = await createApplication(
      {
        root,
        discover: false,
        providers: [
          EncryptionServiceProvider,
          HttpServiceProvider,
          SessionServiceProvider,
          ServerServiceProvider,
          LiveServiceProvider,
        ],
        modules: [defineModule({ name: 'board', routes: openRoutes((Route) => void Route.get('/board', ShowBoardController)) })],
      },
      {
        env: { APP_KEY: generateKey(), PORT: '1', SESSION_DRIVER: 'memory' },
        override: (container: Container) => {
          container.instance(LiveBackend, silent);
          container.instance(Logger, capture);
        },
      },
    );

    app.container.make(ServerServing).deadlineMs = 150;
    const running = await Promise.race([
      startServer({ app, ssrEntry: 'ssr.ts', host: '127.0.0.1', port: 0, mode: 'development' }),
      new Promise<never>((_, reject) => setTimeout(reject, 3000, new Error('the start waited for the backend'))),
    ]);

    expect(logged.some((line) => line.includes('did not answer the subscription'))).toBe(true);
    const { port } = running.server.address() as AddressInfo;
    const answered = await fetch(`http://127.0.0.1:${port}/board`, { headers: { [PAGE_HEADER]: PROTOCOL_VERSION } });
    const page = (await answered.json()) as PageObject;
    const cookie = answered.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    const { channel, token } = page.live![0]!;
    const opening = fetch(
      `http://127.0.0.1:${port}/_marmeon/live?v=1&connection=tab-a-0001&c=${encodeURIComponent(`${token}.${channel}`)}`,
      { headers: { accept: 'text/event-stream', cookie } },
    );

    // The request has read its session and sits in the hub, waiting for the subscription.
    while (app.container.make(LiveHub).size === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    answer();
    const stream = new LiveStreamReader(await opening);
    const outcome = await Promise.race([
      stream.closed.then(() => 'asked to connect again'),
      new Promise((resolve) => setTimeout(resolve, 3000, 'streaming blind')),
    ]);

    expect(outcome).toBe('asked to connect again');
    expect(stream.events.map((each) => each.event)).toEqual(['hello']);
    await running.close();
    await app.shutdown();
  }, 20_000);
});

describe('a session that ends after it was read', () => {
  it('while a middleware behind the session middleware waits: the stream ends once it opens', async () => {
    let arrived!: () => void;
    const waiting = new Promise<void>((resolve) => (arrived = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let scope: string | undefined;

    // After StartSession (web group, later): the session is read already, the stream's request has not reached the endpoint.
    class Waits {
      readonly #page: PageSession;
      constructor(page: PageSession) {
        this.#page = page;
      }

      async handle(ctx: HttpContext, next: Next<{}>) {
        if (new URL(ctx.request.url).pathname === '/_marmeon/live') {
          scope = this.#page.scope();
          arrived();
          await gate;
        }

        return next();
      }
    }
    const app = await createApplication(
      {
        root,
        discover: false,
        providers: [
          EncryptionServiceProvider,
          HttpServiceProvider,
          SessionServiceProvider,
          ServerServiceProvider,
          LiveServiceProvider,
        ],
        middleware: { web: [Waits] },
        modules: [defineModule({ name: 'board', routes: openRoutes((Route) => void Route.get('/board', ShowBoardController)) })],
      },
      { env: { APP_KEY: generateKey(), PORT: '1', SESSION_DRIVER: 'memory' } },
    );
    const running = await startServer({ app, ssrEntry: 'ssr.ts', host: '127.0.0.1', port: 0, mode: 'development' });
    const { port } = running.server.address() as AddressInfo;
    const answer = await fetch(`http://127.0.0.1:${port}/board`, { headers: { [PAGE_HEADER]: PROTOCOL_VERSION } });
    const page = (await answer.json()) as PageObject;
    const cookie = answer.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    const { channel, token } = page.live![0]!;
    const opening = fetch(
      `http://127.0.0.1:${port}/_marmeon/live?v=1&connection=tab-a-0001&c=${encodeURIComponent(`${token}.${channel}`)}`,
      { headers: { accept: 'text/event-stream', cookie } },
    );

    await waiting;
    await app.container.make(SessionEndings).ended(scope!);
    release();
    const stream = new LiveStreamReader(await opening);
    const outcome = await Promise.race([
      stream.closed.then(() => 'ended'),
      new Promise((resolve) => setTimeout(resolve, 3000, 'still open')),
    ]);

    expect(outcome).toBe('ended');
    expect(stream.events.map((each) => each.event)).toEqual(['hello', 'end']);
    await running.close();
    await app.shutdown();
  }, 20_000);
});

describe('the memory backend and marmeon start --workers', () => {
  const fixture = fileURLToPath(new URL('./__fixtures__/cluster-boot.ts', import.meta.url));
  const run = (mode: string, driver = 'memory') => {
    const { NODE_OPTIONS: _options, MARMEON_CLUSTER_WORKER: _mark, ...env } = process.env;
    const mark = mode === 'single' ? { MARMEON_CLUSTER_WORKER: '1' } : {};
    const result = spawnSync(process.execPath, ['--conditions=@marmeon/source', fixture, root, mode, driver], {
      cwd: dirname(fixture),
      encoding: 'utf8',
      env: { ...env, ...mark },
      timeout: 20_000,
    });

    return { code: result.status, output: `${result.stdout}${result.stderr}`.trim() };
  };

  it('a worker of a cluster does not start with LIVE_DRIVER=memory — hints would never reach the other workers', () => {
    expect(run('worker')).toEqual({
      code: 70,
      output:
        'failed: [marmeon:H7] LIVE_DRIVER=memory cannot serve marmeon start --workers: memory pub/sub never reaches the other workers — use LIVE_DRIVER=database (one machine, or a shared Postgres) or LIVE_DRIVER=redis (with @marmeon/redis), or start one process without --workers.',
    });
  }, 30_000);

  it('a worker of a cluster starts with LIVE_DRIVER=database — every worker polls the same table', () => {
    expect(run('worker', 'database')).toEqual({ code: 0, output: 'booted' });
  }, 30_000);

  it("one process starts with it — also with the workers' mark left in its environment", () => {
    expect(run('single')).toEqual({ code: 0, output: 'booted' });
  }, 30_000);
});

describe("the live package's error lines", () => {
  it("mask a failing backend's error with the app's Redactor — the session cookie it quotes stays out of the log", async () => {
    const logged: unknown[] = [];
    const capture: Logger = {
      debug() {},
      info() {},
      warn() {},
      error: (message, context) => void logged.push({ message, context }),
      child: () => capture,
    };
    const leaky = new Error('the backend refused Cookie: a=1; marmeon_session=s3ss10nvalue');
    const memory = new MemoryLiveBackend();
    const failing: LiveBackend = {
      refresh: () => Promise.reject(leaky),
      end: () => Promise.reject(leaky),
      seqs: memory.seqs.bind(memory),
      listen: () => Promise.reject(leaky),
      close: memory.close.bind(memory),
    };
    const app = await createApplication(
      {
        root,
        discover: false,
        // The session package adds its cookie's name to the app's Redactor at boot.
        providers: [EncryptionServiceProvider, HttpServiceProvider, SessionServiceProvider, LiveServiceProvider],
      },
      {
        env: { APP_KEY: generateKey(), SESSION_DRIVER: 'memory' },
        override: (container) => {
          container.instance(LiveBackend, failing);
          container.instance(Logger, capture);
        },
      },
    );

    await app.container.make(Broadcaster).refresh('users.1');
    expect(
      (
        await app.container
          .make(LiveHub)
          .open({ channels: ['users.1'], scope: 'scope-of-adas-session', connection: 'tab-a-0001' })
      ).status,
    ).toBe(503);
    await app.container.make(SessionEndings).ended('scope-of-adas-session');
    expect(JSON.stringify(logged), JSON.stringify(logged)).not.toContain('s3ss10nvalue');
    const exception = 'Error: the backend refused Cookie: [redacted]; marmeon_session=[redacted]';

    expect(logged).toEqual([
      { message: 'A live hint on "users.1" could not be sent', context: { liveChannel: 'users.1', exception } },
      { message: 'A live stream could not start (the live backend failed)', context: { exception } },
      { message: 'The streams of a session that ended could not be closed (the live backend failed)', context: { exception } },
    ]);
    await app.shutdown();
  });

  it.each([
    { root: 'no channel', bindings: {} },
    { root: 'a channel of the app', bindings: { channel: 'app' } },
  ])(
    'name the live channel of a lost hint liveChannel, beside channel live, when the root is bound with $root',
    async (given) => {
      const lines: Record<string, unknown>[] = [];
      const destination = new Writable({
        write(chunk, _encoding, done) {
          lines.push(JSON.parse(String(chunk)));
          done();
        },
      });
      const memory = new MemoryLiveBackend();
      const failing: LiveBackend = {
        refresh: () => Promise.reject(new Error('down')),
        end: memory.end.bind(memory),
        seqs: memory.seqs.bind(memory),
        listen: memory.listen.bind(memory),
        close: memory.close.bind(memory),
      };
      const app = await createApplication(
        {
          root,
          discover: false,
          providers: [EncryptionServiceProvider, HttpServiceProvider, SessionServiceProvider, LiveServiceProvider],
        },
        {
          env: { APP_KEY: generateKey(), SESSION_DRIVER: 'memory' },
          override: (container) => {
            container.instance(LiveBackend, failing);
            container.instance(
              Logger,
              createPinoLogger({ level: 'error', format: 'json' }, { destination }).child(given.bindings),
            );
          },
        },
      );

      await app.container.make(Broadcaster).refresh('users.1');
      await app.shutdown();
      expect(lines).toEqual([
        {
          level: 50,
          time: expect.any(Number),
          channel: 'live',
          liveChannel: 'users.1',
          exception: 'Error: down',
          msg: 'A live hint on "users.1" could not be sent',
        },
      ]);
    },
  );
});

describe("a logger that fails does not stop the start or fail a session's end", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  /** An app with the live provider and the session endings, whose backend and logger the test supplies. */
  async function appWith(backend: Partial<LiveBackend>, logger: Logger) {
    const memory = new MemoryLiveBackend();
    const app = await createApplication(
      {
        root,
        discover: false,
        providers: [EncryptionServiceProvider, HttpServiceProvider, SessionServiceProvider, LiveServiceProvider],
      },
      {
        env: { APP_KEY: generateKey(), NODE_ENV: 'test', SESSION_DRIVER: 'memory' },
        override: (container: Container) => {
          container.instance(LiveBackend, {
            refresh: memory.refresh.bind(memory),
            end: memory.end.bind(memory),
            seqs: memory.seqs.bind(memory),
            listen: memory.listen.bind(memory),
            close: memory.close.bind(memory),
            ...backend,
          });
          container.instance(Logger, logger);
        },
      },
    );

    cleanups.push(() => app.shutdown());

    return app;
  }

  const endings = {
    ended: (scope: SessionEndings) => scope.ended('scope-of-a-session'),
    endAccount: (scope: SessionEndings) => scope.endAccount('account-1'),
    endEverySession: (scope: SessionEndings) => scope.endEverySession(),
  };
  const matrix = sinks.flatMap((sink) => (Object.keys(endings) as (keyof typeof endings)[]).map((method) => ({ sink, method })));

  it.each(sinks)('$name: a backend that refuses the subscription does not fail the start', async (sink) => {
    let calls = 0;
    const logger: Logger = {
      debug() {},
      info() {},
      warn() {},
      error: () => {
        calls++;

        return sink.error();
      },
      child: () => logger,
    };
    const app = await appWith({ listen: () => Promise.reject(new Error('refused')) }, logger);
    const rejected = await collectRejections(async () => void (await app.container.make(ServerServing).begin()));

    expect(rejected).toEqual([]);
    expect(calls).toBe(1);
  });

  it.each(sinks)('$name: a backend that does not answer the subscription in time does not fail the start', async (sink) => {
    let calls = 0;
    const lines: string[] = [];
    let answer!: () => void;
    const gate = new Promise<void>((resolve) => (answer = resolve));
    const logger: Logger = {
      debug() {},
      info() {},
      warn() {},
      error: (message) => {
        calls++;
        lines.push(message);

        return sink.error();
      },
      child: () => logger,
    };
    const memory = new MemoryLiveBackend();
    const app = await appWith(
      {
        listen: async (listener) => {
          await gate;

          return memory.listen(listener);
        },
      },
      logger,
    );

    cleanups.push(() => answer());
    app.container.make(ServerServing).deadlineMs = 50;
    const rejected = await collectRejections(async () => void (await app.container.make(ServerServing).begin()));

    expect(rejected).toEqual([]);
    expect(calls).toBe(1);
    expect(lines).toEqual([
      'The live backend did not answer the subscription within 50 ms; the server starts, streams connect again until it does',
    ]);
  });

  it('a backend that refuses with a value without a text is logged as [object Object]', async () => {
    const logged: unknown[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn() {},
      error: (message, context) => void logged.push({ message, context }),
      child: () => logger,
    };
    const app = await appWith({ listen: () => Promise.reject(Object.create(null)) }, logger);

    await app.container.make(ServerServing).begin();
    expect(logged).toEqual([
      {
        message: 'The live backend could not be subscribed to at start; streams retry it as they open',
        context: { exception: '[object Object]' },
      },
    ]);
  });

  it.each(matrix)('$sink.name: $method in a transaction that commits does not fail it', async ({ sink, method }) => {
    let calls = 0;
    const logger: Logger = {
      debug() {},
      info() {},
      warn() {},
      error: () => {
        calls++;

        return sink.error();
      },
      child: () => logger,
    };
    const app = await appWith({ end: () => Promise.reject(new Error('refused')) }, logger);
    const session = app.container.make(SessionEndings);
    const rejected = await collectRejections(async () => {
      await runTransaction({}, 'test', async () => endings[method](session));
    });

    expect(rejected).toEqual([]);
    expect(calls).toBe(1);
  });

  it.each(matrix)(
    '$sink.name: $method in a transaction that rolls back still fails with the error of the app',
    async ({ sink, method }) => {
      let calls = 0;
      const logger: Logger = {
        debug() {},
        info() {},
        warn() {},
        error: () => {
          calls++;

          return sink.error();
        },
        child: () => logger,
      };
      const app = await appWith({ end: () => Promise.reject(new Error('refused')) }, logger);
      const session = app.container.make(SessionEndings);
      const appError = new Error('the app failed');
      const rejected = await collectRejections(async () => {
        await expect(
          runTransaction({}, 'test', async () => {
            await endings[method](session);
            throw appError;
          }),
        ).rejects.toBe(appError);
      });

      expect(rejected).toEqual([]);
      expect(calls).toBe(1);
    },
  );

  it.each(sinks)('$name: endAccount ends the streams of every key, whichever of them fails to log', async (sink) => {
    let calls = 0;
    const ended: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn() {},
      error: () => {
        calls++;

        return sink.error();
      },
      child: () => logger,
    };
    const memory = new MemoryLiveBackend();
    const app = await createApplication(
      {
        root,
        discover: false,
        providers: [EncryptionServiceProvider, HttpServiceProvider, SessionServiceProvider, LiveServiceProvider],
      },
      {
        env: { APP_KEY: generateKey(), APP_PREVIOUS_KEYS: generateKey(), NODE_ENV: 'test', SESSION_DRIVER: 'memory' },
        override: (container: Container) => {
          container.instance(LiveBackend, {
            refresh: memory.refresh.bind(memory),
            seqs: memory.seqs.bind(memory),
            listen: memory.listen.bind(memory),
            close: memory.close.bind(memory),
            end: (scope: string) => {
              ended.push(scope);

              return Promise.reject(new Error('refused'));
            },
          });
          container.instance(Logger, logger);
        },
      },
    );

    cleanups.push(() => app.shutdown());
    const rejected = await collectRejections(async () => void (await app.container.make(SessionEndings).endAccount('account-1')));

    expect(rejected).toEqual([]);
    expect(ended).toHaveLength(2);
    expect(new Set(ended)).toEqual(new Set(app.container.make(LiveTokens).accountScopes('account-1')));
    expect(calls).toBe(2);
  });

  it.each(['ended', 'endAccount'] as const)(
    '%s: a backend that refuses with a value without a text is logged as [object Object]',
    async (method) => {
      const logged: unknown[] = [];
      const logger: Logger = {
        debug() {},
        info() {},
        warn() {},
        error: (message, context) => void logged.push({ message, context }),
        child: () => logger,
      };
      const app = await appWith({ end: () => Promise.reject(Object.create(null)) }, logger);

      await endings[method](app.container.make(SessionEndings));
      expect(logged).toEqual([
        {
          message:
            method === 'ended'
              ? 'The streams of a session that ended could not be closed (the live backend failed)'
              : 'The streams of an account could not be closed (the live backend failed)',
          context: { exception: '[object Object]' },
        },
      ]);
    },
  );

  it('a rejecting logger outside a transaction leaves no unhandled rejection', async () => {
    let calls = 0;
    const logger: Logger = {
      debug() {},
      info() {},
      warn() {},
      error: () => {
        calls++;

        return sinks.find((sink) => sink.name === 'rejects')!.error();
      },
      child: () => logger,
    };
    const app = await appWith({ end: () => Promise.reject(new Error('refused')) }, logger);
    const rejected = await collectRejections(
      async () => void (await app.container.make(SessionEndings).ended('scope-of-a-session')),
    );

    expect(rejected).toEqual([]);
    expect(calls).toBe(1);
  });
});
