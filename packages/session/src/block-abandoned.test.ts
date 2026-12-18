import { CacheServiceProvider } from '@marmeon/cache';
import { createApplication, defineModule, Logger, type Container } from '@marmeon/core';
import { Encrypter, EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider } from '@marmeon/http';
import { CookieJar, type HttpContext } from '@marmeon/router';
import { createHttpKernel } from '@marmeon/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { storeKinds, storeUnderTest, type StoreUnderTest } from './__fixtures__/stores.ts';
import { CsrfProtection } from './csrf.ts';
import { SessionServiceProvider } from './provider.ts';
import { Session } from './session.ts';
import { StartSession } from './start-session.ts';
import { sessionKey, SessionStore } from './store.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import { wrapped } from './test-helpers/wrapped-store.ts';

const MARK = 'written-by-the-route';
/** A session of a format newer than this version reads. */
const FOREIGN = JSON.stringify({ _v: 99 });

/** Puts a value into the session and binds a cookie to it. */
class MarkController extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  handle(ctx: HttpContext) {
    this.#session.put('mark', MARK);
    ctx.cookies.set('bound_one', 'v');
    this.#session.bindCookie('bound_one', {});

    return { ok: true };
  }
}

/** The first visit: a session that exists, so the next request can take its lock. */
class StartController extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  handle() {
    this.#session.put('visits', 1);

    return { ok: true };
  }
}

const routes = openRoutes((Route) => {
  Route.get('/start', StartController);
  Route.post('/blocked', MarkController).block({ lock: 5, wait: 1 });
  Route.post('/plain', MarkController);
});

/** What another request does to the session just before this request's write-back. */
type Interference = 'race' | 'foreign' | 'dropped' | 'gone' | 'rewritten-then-gone';

// A block() route whose save fails, on every store (MySQL runs with MARMEON_TEST_MYSQL_URL, `pnpm test:mysql`).
describe.each(storeKinds)('a block() route that cannot save the session, on the %s store', (kind) => {
  // Each case opens a store (a database for Postgres and MySQL) and boots an app before a write-back of up to 2 s.
  vi.setConfig({ testTimeout: 30_000 });
  let current: StoreUnderTest | undefined;
  let application: { shutdown(): Promise<void> } | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    await application?.shutdown();
    application = undefined;
    await current?.close();
    current = undefined;
  });

  async function boot(interference: Interference, options: { warn?: 'rejects' | 'throws' } = {}) {
    current = await storeUnderTest(kind);
    const real = current.store;
    let conflicts = 0;
    // Another request gets there first, before every write-back over a version — so the version the write expects is stale and
    // the store itself answers: `conflict` (it rewrote the session), then what the read-again finds (a newer format, a payload without a mark, or nothing).
    let rewritten = false;
    const busy = wrapped(real, {
      // Rewritten once (the conflict), and gone when the write-back reads it again.
      read: async (key) => {
        if (interference === 'rewritten-then-gone' && rewritten) await real.destroy(key);

        return real.read(key);
      },
      write: async (key, data, options) => {
        if (options.expectedVersion !== undefined) {
          const stored = await real.read(key);

          if (interference === 'gone') await real.destroy(key);
          else if (stored) {
            rewritten = true;
            const data = { foreign: FOREIGN, dropped: '{}' }[interference as string] ?? stored.data;

            await real.write(key, data, {
              expectedVersion: stored.version,
              lifetimeSeconds: options.lifetimeSeconds,
              userId: options.userId,
            });
          }

          conflicts++;
        }

        return real.write(key, data, options);
      },
    });
    const logged: { level: string; message: string; context: unknown }[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn: (message, context) => {
        logged.push({ level: 'warn', message, context });
        // Plain functions, never vi.fn: a spy handles the rejection itself.
        if (options.warn === 'rejects') return Promise.reject(new Error('logger down')) as unknown as void;
        if (options.warn === 'throws') throw new Error('logger down');
      },
      error: (message, context) => void logged.push({ level: 'error', message, context }),
      child: () => logger,
    };
    const booted = await createApplication(
      {
        root: import.meta.dirname,
        discover: false,
        providers: [
          EncryptionServiceProvider,
          HttpServiceProvider,
          SessionServiceProvider,
          CacheServiceProvider,
          class {
            register = (container: Container) => container.instance(Logger, logger);
          },
        ],
        modules: [defineModule({ name: 'blocked', routes })],
      },
      {
        env: {
          NODE_ENV: 'test',
          APP_KEY: generateKey(),
          SESSION_DRIVER: 'memory',
          SESSION_LOTTERY: '0/1',
          CACHE_DRIVER: 'memory',
        },
        override: (container) => {
          container.make(CsrfProtection).disable();
          container.instance(SessionStore, busy);
        },
      },
    );

    application = booted;
    const kernel = createHttpKernel(booted);

    // Math.random() = 0: the pauses between the rounds of a lost race are none, so the 64 rounds take no time.
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const first = await kernel.request('/start', { headers: { accept: 'application/json' } });
    const sealed = decodeURIComponent(
      first.headers
        .getSetCookie()
        .find((header) => header.startsWith('marmeon_session='))!
        .split(';')[0]!
        .split('=')[1]!,
    );
    const id = await booted.container.make(Encrypter).decrypt(sealed, 'cookie:marmeon_session');
    const key = sessionKey(id);
    const before = (await real.read(key))!.data;

    // The session the first visit stored: the route's value is not in it, so a later read can tell it from a rewrite.
    expect(before).toContain('"visits":1');
    const post = (path: string) =>
      kernel.request(path, {
        method: 'POST',
        headers: { accept: 'application/json', cookie: `marmeon_session=${encodeURIComponent(sealed)}; bound_one=v` },
      });

    return { post, logged, real, id, key, before, conflicts: () => conflicts, application: booted };
  }

  const expired = (response: Response, name: string) =>
    response.headers.getSetCookie().filter((header) => header.startsWith(`${name}=`) && /Max-Age=0/i.test(header)).length === 1;
  const sessionCookies = (response: Response) =>
    response.headers.getSetCookie().filter((header) => header.startsWith('marmeon_session='));

  it('answers 500 like a failed save after 64 lost rounds: nothing of the route is stored, the session cookie stays, bound cookies expire, the answer is private', async () => {
    const { post, logged, real, key, before, conflicts } = await boot('race');
    const response = await post('/blocked');

    expect(response.status).toBe(500);
    expect(conflicts()).toBeGreaterThan(1); // the write-back lost rounds, it did not fail at once
    expect(logged.filter(({ level }) => level === 'error').map(({ message }) => message)).toEqual([
      expect.stringMatching(/^Route \/blocked gave up saving the session: other requests/),
    ]);
    expect(logged.some(({ message }) => message.includes('The session was not saved'))).toBe(false); // the failure speaks, not the warning
    expect((await real.read(key))!.data).toBe(before); // what the other requests left; nothing of the route
    expect((await real.read(key))!.data).not.toContain(MARK);
    expect(sessionCookies(response)).toEqual([]); // not deleted, not replaced
    expect(expired(response, 'bound_one')).toBe(true);
    expect(response.headers.get('cache-control')).toContain('private');
  });

  it('frees the lock when the save fails: the next request of the session runs, it is no 423', async () => {
    const { post } = await boot('race');

    expect([(await post('/blocked')).status, (await post('/blocked')).status]).toEqual([500, 500]);
  });

  it('a route that throws as well: the save failure wins, and the route’s own error is logged', async () => {
    const { logged, real, key, before, id, application } = await boot('race');
    // The middleware called directly: the router turns the errors of a route into a response, so only a caller of `handle()` sees `next()` reject.
    const scope = application.container.createScope();
    const session = scope.make(Session);
    const ctx = {
      cookies: new CookieJar(`marmeon_session=${id}; bound_one=v`),
      request: new Request('http://localhost/blocked-throws', { method: 'POST' }),
      route: { blocking: { lockSeconds: 5, waitSeconds: 1 }, routeName: 'blocked.throws', path: '/blocked-throws' },
    } as unknown as HttpContext;
    const outcome = scope.make(StartSession).handle(ctx, async () => {
      session.put('mark', MARK);
      ctx.cookies.set('bound_one', 'v');
      session.bindCookie('bound_one', {});
      throw new Error('the route itself failed');
    });

    await expect(outcome).rejects.toThrow('gave up saving the session');
    await expect(outcome).rejects.toThrow('blocked.throws');
    expect((await real.read(key))!.data).toBe(before);
    expect(logged.map(({ message }) => message)).toContain('The route failed as well, after the session could not be saved');
  });

  /** The middleware called directly with a route that queues an undo for a session that is not saved. */
  async function undoRan({ application: booted, id }: { application: { container: Container }; id: string }, route: unknown) {
    const ran: string[] = [];
    const scope = booted.container.createScope();
    const session = scope.make(Session);
    const ctx = {
      cookies: new CookieJar(`marmeon_session=${id}; bound_one=v`),
      request: new Request('http://localhost/undo', { method: 'POST' }),
      route,
    } as unknown as HttpContext;
    const outcome = scope.make(StartSession).handle(ctx, async () => {
      session.put('mark', MARK);
      session.afterSave(async () => void ran.push('saved'));
      session.unlessSaved(async () => void ran.push('unsaved'));

      return new Response('ok');
    });

    return { outcome, ran };
  }

  it.each(['race', 'foreign'] as const)(
    'runs unlessSaved on a block() route whose save fails (%s: abandoned or overtaken), and afterSave does not run',
    async (interference) => {
      const booted = await boot(interference);
      const { outcome, ran } = await undoRan(booted, {
        blocking: { lockSeconds: 5, waitSeconds: 1 },
        routeName: 'blocked.undo',
        path: '/blocked-undo',
      });

      await expect(outcome).rejects.toThrow('blocked.undo');
      expect(ran).toEqual(['unsaved']);
    },
  );

  it('runs unlessSaved without block() when another request rewrote the session unreadably (overtaken, not-written)', async () => {
    const booted = await boot('foreign');
    const { outcome, ran } = await undoRan(booted, undefined);

    expect((await outcome).status).toBe(200);
    expect(ran).toEqual(['unsaved']);
  });

  it('a session another request rewrote in a format this version does not read: 500 that says so, and the rewrite stays', async () => {
    const { post, logged, real, key } = await boot('foreign');
    const response = await post('/blocked');

    expect(response.status).toBe(500);
    expect(logged.filter(({ level }) => level === 'error').map(({ message }) => message)).toEqual([
      expect.stringMatching(
        /^Route \/blocked could not save the session: another request rewrote it in a form this version cannot read/,
      ),
    ]);
    expect((await real.read(key))!.data).toBe(FOREIGN);
    expect(logged.filter(({ level }) => level === 'warn')).toEqual([]); // the error speaks, no warning on top
    expect(sessionCookies(response)).toEqual([]);
    expect(expired(response, 'bound_one')).toBe(true);
    expect(response.headers.get('cache-control')).toContain('private');
  });

  it('a session another request rewrote without a format mark: 500 that says so, and the rewrite stays', async () => {
    const { post, logged, real, key } = await boot('dropped');
    const response = await post('/blocked');

    expect(response.status).toBe(500);
    expect(logged.filter(({ level }) => level === 'error').map(({ message }) => message)).toEqual([
      expect.stringMatching(
        /^Route \/blocked could not save the session: another request rewrote it in a form this version cannot read/,
      ),
    ]);
    expect((await real.read(key))!.data).toBe('{}');
    expect(logged.filter(({ level }) => level === 'warn')).toEqual([]); // the error speaks, no warning on top
    expect(sessionCookies(response)).toEqual([]);
    expect(expired(response, 'bound_one')).toBe(true);
  });

  it.each(['gone', 'rewritten-then-gone'] as const)(
    'a session another request ended meanwhile (%s) stays ended: 200, no failure — that is a sign-out winning, not a lost save',
    async (interference) => {
      const { post, logged, real, key } = await boot(interference);
      const response = await post('/blocked');

      expect(response.status).toBe(200);
      expect(logged.filter(({ level }) => level === 'error')).toEqual([]);
      expect(sessionCookies(response)).toEqual([]);
      expect(await real.read(key)).toBeUndefined();
    },
  );

  it('without block(): the same lost race stays a 200 and a warning that names the route', async () => {
    const { post, logged, real, key, before } = await boot('race');
    const response = await post('/plain');

    expect(response.status).toBe(200);
    expect((await real.read(key))!.data).toBe(before);
    expect(logged.filter(({ message }) => message.startsWith('The session was not saved'))).toEqual([
      { level: 'warn', message: expect.any(String), context: { route: '/plain' } },
    ]);
    expect(logged.filter(({ level }) => level === 'error')).toEqual([]);
    expect(expired(response, 'bound_one')).toBe(false);
  });

  it.each([
    ['foreign', FOREIGN],
    ['dropped', '{}'],
  ] as const)(
    'without block(): a session rewritten in a form this version cannot read (%s) stays a 200, with a warning that names the route',
    async (interference, rewrite) => {
      const { post, logged, real, key } = await boot(interference);
      const response = await post('/plain');

      expect(response.status).toBe(200);
      expect((await real.read(key))!.data).toBe(rewrite);
      expect(logged).toEqual([
        {
          level: 'warn',
          message: expect.stringMatching(
            /^The session was not saved: another request rewrote it in a form this version cannot read/,
          ),
          context: { route: '/plain' },
        },
      ]);
      expect(expired(response, 'bound_one')).toBe(false);
    },
  );

  it.each(['gone', 'rewritten-then-gone'] as const)(
    'without block(): a session another request ended meanwhile (%s) stays a 200, with no warning',
    async (interference) => {
      const { post, logged } = await boot(interference);
      const response = await post('/plain');

      expect(response.status).toBe(200);
      expect(logged).toEqual([]);
    },
  );

  it.each([
    ['rejects', 'foreign'],
    ['throws', 'foreign'],
    ['rejects', 'race'],
    ['throws', 'race'],
  ] as const)('without block(): a logger that %s on warn does not change the answer (%s)', async (warn, interference) => {
    const unhandled: unknown[] = [];
    const collect = (reason: unknown) => void unhandled.push(reason);

    process.on('unhandledRejection', collect);

    try {
      const { post, logged, real, key, before } = await boot(interference, { warn });
      const response = await post('/plain');

      expect(response.status).toBe(200);
      expect(logged.map(({ level }) => level)).toEqual(['warn']);
      expect((await real.read(key))!.data).toBe(interference === 'foreign' ? FOREIGN : before);
      // let a rejection that nobody handled surface before the check
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', collect);
    }
  });
});
