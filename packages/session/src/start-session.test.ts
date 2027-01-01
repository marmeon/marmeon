import { CacheServiceProvider } from '@marmeon/cache';
import { MemoryStore } from '@marmeon/cache/internal';
import { CliServiceProvider } from 'marmeon';
import {
  createApplication,
  defineModule,
  Logger,
  type Container,
  type ModuleDefinition,
  type ServiceProviderClass,
} from '@marmeon/core';
import { showInstead } from '@marmeon/core/internal';
import { AesGcmEncrypter, Encrypter, EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { abort, cacheControl, Controller, HttpServiceProvider } from '@marmeon/http';
import { defineSchedule, SchedulerServiceProvider } from '@marmeon/scheduler';
import { CookieJar, type HttpContext } from '@marmeon/router';
import { createHttpKernel } from '@marmeon/server';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { CsrfProtection } from './csrf.ts';
import { SessionConfig, sessionCookieName } from './config.ts';
import { SessionServiceProvider } from './provider.ts';
import { sessionScope, SessionEndings } from './ended.ts';
import { sessionKey, SessionStore } from './store.ts';
import { Session } from './session.ts';
import { StartSession } from './start-session.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import { PAGE_HEADER, PROTOCOL_VERSION } from '@marmeon/http/protocol';

class CountVisitsController extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  handle() {
    const visits = Number(this.#session.get('visits') ?? 0) + 1;

    this.#session.put('visits', visits);

    return { visits, status: this.#session.get('status') ?? null };
  }
}

class RegenerateController extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  handle() {
    this.#session.regenerate();

    return { ok: true };
  }
}

class InvalidateController extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  handle() {
    this.#session.invalidate();
    this.#session.put('visits', 0);

    return { ok: true };
  }
}

class SaveController extends Controller {
  handle() {
    return this.redirect('/count').with('status', 'Saved.');
  }
}

class FailingController extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  handle() {
    this.#session.put('attempted', true);
    abort(422, 'Nope.');
  }
}

/** Reads the counter, takes its time, writes it back + 1 — a read-modify-write that concurrent requests break. */
class SlowCountController extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  async handle() {
    const visits = Number(this.#session.get('visits') ?? 0);

    await sleep(15);
    this.#session.put('visits', visits + 1);

    return { visits: visits + 1 };
  }
}

/** The request's session, kept where the test can read it after the response. */
class HeldSession {
  session: Session | undefined;
}

/** Signs in: a new id, and a cookie that holds only with the new session. */
class RegenerateBoundController extends Controller {
  readonly #session: Session;
  readonly #held: HeldSession;
  constructor(session: Session, held: HeldSession) {
    super();
    this.#session = session;
    this.#held = held;
  }

  handle(ctx: HttpContext) {
    this.#held.session = this.#session;
    this.#session.regenerate();
    this.#session.put('visits', 7);
    ctx.cookies.set('bound_one', 'v');
    this.#session.bindCookie('bound_one', {});

    return { ok: true };
  }
}

/** Signs in with two bound cookies; the first cannot be expired (a `__Host-` name needs `secure`, its binding says none). */
class RegenerateBadBoundController extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  handle(ctx: HttpContext) {
    this.#session.regenerate();
    this.#session.put('visits', 7);
    ctx.cookies.set('__Host-bad', 'v', { secure: true, path: '/' });
    this.#session.bindCookie('__Host-bad', {});
    ctx.cookies.set('bound_one', 'v');
    this.#session.bindCookie('bound_one', {});

    return { ok: true };
  }
}

class InvalidateBoundController extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  handle(ctx: HttpContext) {
    this.#session.invalidate();
    this.#session.put('visits', 0);
    ctx.cookies.set('bound_one', 'v');
    this.#session.bindCookie('bound_one', {});

    return { ok: true };
  }
}

/** A guest whose own data cannot be aged: the settlement fails before the store is asked for anything. */
class BrokenGuestController extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  handle() {
    this.#session.put('_flash' as never, 'x' as never);

    return { ok: true };
  }
}

class RegenerateThenAbortController extends RegenerateBoundController {
  override handle(ctx: HttpContext): { ok: boolean } {
    super.handle(ctx);
    abort(422, 'Nope.');
  }
}

class HeldVisit {
  readonly read = Promise.withResolvers<number>();
  readonly release = Promise.withResolvers<void>();
}

class HeldCountController extends Controller {
  readonly #session: Session;
  readonly #visit: HeldVisit;
  constructor(session: Session, visit: HeldVisit) {
    super();
    this.#session = session;
    this.#visit = visit;
  }

  async handle() {
    const visits = Number(this.#session.get('visits') ?? 0);

    this.#visit.read.resolve(visits);
    await this.#visit.release.promise;
    this.#session.put('visits', visits + 1);

    return { visits: visits + 1 };
  }
}

// Module routes join the `web` group, where the session provider put StartSession.
const routes = openRoutes((Route) => {
  Route.get('/count', CountVisitsController);
  Route.post('/slow', SlowCountController);
  Route.post('/slow/blocked', SlowCountController).block({ lock: 2, wait: 2 });
  Route.post('/abort/blocked', () => abort(422, 'Nope.')).block({ lock: 2, wait: 2 });
  Route.post('/count/held', CountVisitsController).block({ lock: 30, wait: 0.01 });
  Route.post('/slow/impatient', SlowCountController).block({ lock: 2, wait: 0.01 });
  Route.post('/save', SaveController);
  Route.post('/fail', FailingController);
  Route.post('/regenerate', RegenerateController);
  Route.post('/invalidate', InvalidateController);
  Route.post('/regenerate-bound', RegenerateBoundController);
  Route.post('/regenerate-abort', RegenerateThenAbortController);
  Route.post('/regenerate-bad-bound', RegenerateBadBoundController);
  Route.post('/invalidate-bound', InvalidateBoundController);
  Route.get('/broken-guest', BrokenGuestController);
  Route.get('/held-count', HeldCountController);
  // Pages that ask shared caches to keep them: one that never touches the session, one that keeps it.
  Route.middleware(cacheControl('public, max-age=60')).get('/public', () => ({ plans: ['basic'] }));
  Route.middleware(cacheControl('public, max-age=60')).get('/public/:id', CountVisitsController);
});
const apiRoutes = openRoutes((Route) => {
  Route.post('/no-session', () => new SaveController().handle());
});

const sessionCookie = (response: Response) =>
  response.headers.getSetCookie().find((header) => header.startsWith('marmeon_session='));
const sealedSession = (response: Response) => decodeURIComponent(sessionCookie(response)!.split(';')[0]!.split('=')[1]!);
const oldKeyEncrypter = (key: string) => new AesGcmEncrypter(Buffer.from(key.slice('base64:'.length), 'base64'));

async function boot(
  env: Record<string, string> = {},
  kernelOptions: { assetVersion?: string } = {},
  extra: {
    providers?: ServiceProviderClass[];
    schedule?: ModuleDefinition['schedule'];
    middleware?: { global: (new (...args: never[]) => unknown)[] };
  } = {},
) {
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, SessionServiceProvider, ...(extra.providers ?? [])],
      ...(extra.middleware ? { middleware: extra.middleware as never } : {}),
      modules: [defineModule({ name: 'visits', routes, apiRoutes, ...(extra.schedule ? { schedule: extra.schedule } : {}) })], // CSRF has its own tests
    },
    {
      env: {
        NODE_ENV: 'test',
        APP_KEY: generateKey(),
        SESSION_DRIVER: 'memory',
        SESSION_LOTTERY: '0/1',
        CACHE_DRIVER: 'memory',
        ...env,
      },
      override: (container) => container.make(CsrfProtection).disable(),
    },
  );
  const kernel = createHttpKernel(application, kernelOptions);

  Object.assign(application, { kernel });
  // A tiny browser: remembers the session cookie between requests.
  let cookie = '';
  const send = async (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) => {
    const response = await kernel.request(path, { ...init, headers: { cookie, accept: 'application/json', ...init.headers } });
    const set = response.headers.getSetCookie().find((header) => header.startsWith('marmeon_session='));

    if (set) cookie = set.split(';')[0]!;

    return response;
  };

  return { send, cookieHeader: () => cookie, application: application as typeof application & { kernel: typeof kernel } };
}

describe('StartSession and shared caches', () => {
  const capture = (warned: string[]): Logger => {
    const logger: Logger = { debug() {}, info() {}, warn: (message) => warned.push(message), error() {}, child: () => logger };

    return logger;
  };
  const bootCapturing = (warned: string[]) =>
    boot(
      {},
      {},
      {
        providers: [
          class {
            register = (container: Container) => container.instance(Logger, capture(warned));
          },
        ],
      },
    );

  it('leaves a guest without a session its public answer, and sends no cookie', async () => {
    const { send } = await boot();
    const response = await send('/public');

    expect(response.headers.get('cache-control')).toBe('public, max-age=60');
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it('sends the answer of a session as private, and its cookie only when the id is new', async () => {
    const warned: string[] = [];
    const { send } = await bootCapturing(warned);
    const first = await send('/public/1');

    expect(first.headers.get('cache-control')).toBe('private, max-age=60');
    expect(sessionCookie(first)).toBeDefined();

    // The second request of the same session: no cookie to hand to a cache, and still not shareable.
    const second = await send('/public/2');

    expect(await second.json()).toMatchObject({ visits: 2 });
    expect(sessionCookie(second)).toBeUndefined();
    expect(second.headers.get('cache-control')).toBe('private, max-age=60');
    expect(second.headers.get('cache-control')).not.toContain('public');
    expect(warned.filter((message) => message.includes('belongs to a session'))).toHaveLength(1); // once for GET /public/:id
  });

  it('keeps the answer of a session private although a middleware around it asks for public', async () => {
    class ForcePublic {
      async handle(_ctx: unknown, next: () => Promise<Response>) {
        const response = await next();
        const edited = new Response(response.body, response);

        edited.headers.set('cache-control', 'public, max-age=60');

        return edited;
      }
    }
    const warned: string[] = [];
    const { send } = await boot(
      {},
      {},
      {
        middleware: { global: [ForcePublic] },
        providers: [
          class {
            register = (container: Container) => container.instance(Logger, capture(warned));
          },
        ],
      },
    );
    // The browser holds both cookies after the first request, so the second sets none.
    const first = await send('/count');
    const jar = first.headers
      .getSetCookie()
      .map((header) => header.split(';')[0])
      .join('; ');
    const second = await send('/count', { headers: { cookie: jar } });

    expect(second.headers.getSetCookie()).toEqual([]);
    expect(second.headers.get('cache-control')).toBe('private, max-age=60');
    expect(warned.some((message) => message.includes('belongs to a session'))).toBe(true);
  });

  it('sends the error answer of an existing session as private when saving it fails', async () => {
    const { send, application } = await boot();
    const first = await send('/count');
    const jar = first.headers
      .getSetCookie()
      .map((header) => header.split(';')[0])
      .join('; ');
    const write = vi.spyOn(application.container.make(SessionStore), 'write').mockRejectedValue(new Error('store down'));

    try {
      const failed = await send('/count', { headers: { cookie: jar } });

      expect(failed.status).toBe(500);
      expect(failed.headers.get('cache-control')).toContain('private');
      // A blip of the store signs nobody out: the session cookie stays as the browser holds it.
      expect(sessionCookie(failed)).toBeUndefined();
    } finally {
      write.mockRestore();
    }

    expect(await (await send('/count', { headers: { cookie: jar } })).json()).toMatchObject({ visits: 2 });
  });

  it('sends the cookie again when the browser holds it sealed with a key that is now only a previous one', async () => {
    const retired = generateKey();
    const { send, application } = await boot({ APP_PREVIOUS_KEYS: retired });
    const first = await send('/count');
    const current = sealedSession(first);
    const id = await application.container
      .make(Encrypter)
      .decrypt(current, `cookie:${sessionCookieName(application.container.make(SessionConfig))}`);
    const old = await oldKeyEncrypter(retired).encrypt(
      id,
      `cookie:${sessionCookieName(application.container.make(SessionConfig))}`,
    );
    const again = await send('/count', { headers: { cookie: `marmeon_session=${encodeURIComponent(old)}` } });

    expect(await again.json()).toMatchObject({ visits: 2 }); // the old cookie still works
    const fresh = sessionCookie(again);

    expect(fresh, 'the cookie sealed with the retired key is sent again').toBeDefined();
    // Under the current key now: a later request needs nothing more.
    const value = decodeURIComponent(fresh!.split(';')[0]!.split('=')[1]!);

    expect(
      await application.container
        .make(Encrypter)
        .decrypt(value, `cookie:${sessionCookieName(application.container.make(SessionConfig))}`),
    ).toBe(id);
    expect(
      sessionCookie(await send('/count', { headers: { cookie: `marmeon_session=${encodeURIComponent(value)}` } })),
    ).toBeUndefined();
  });

  it('sends the cookie again when the session id changes', async () => {
    const { send } = await boot();

    await send('/count');
    expect(sessionCookie(await send('/count'))).toBeUndefined();
    expect(sessionCookie(await send('/regenerate', { method: 'POST' }))).toBeDefined();
  });

  it('does not reissue a stale cookie if another request invalidated its session while it was in use', async () => {
    const retired = generateKey();
    const { send, application, cookieHeader } = await boot({ APP_PREVIOUS_KEYS: retired });
    const visit = new HeldVisit();

    application.container.instance(HeldVisit, visit);
    try {
      const first = await send('/count');

      expect(await first.json()).toMatchObject({ visits: 1 });
      const encrypter = application.container.make(Encrypter);
      const cookieContext = 'cookie:marmeon_session';
      const id = await encrypter.decrypt(sealedSession(first), cookieContext);
      const stale = await oldKeyEncrypter(retired).encrypt(id, cookieContext);
      const late = send('/held-count', { headers: { cookie: `marmeon_session=${encodeURIComponent(stale)}` } });

      try {
        expect(
          await Promise.race([visit.read.promise, late.then((response) => `response completed with ${response.status}`)]),
        ).toBe(1);
        const ended = await send('/invalidate', { method: 'POST' });

        expect(ended.status).toBe(200);
        expect(await encrypter.decrypt(sealedSession(ended), cookieContext)).not.toBe(id);
        const replacement = cookieHeader();

        visit.release.resolve();
        const response = await late;

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ visits: 2 });
        expect(sessionCookie(response)).toBeUndefined();
        expect(cookieHeader()).toBe(replacement);
        expect(await application.container.make(SessionStore).read(sessionKey(id))).toBeUndefined();
        expect(await (await send('/count')).json()).toMatchObject({ visits: 1 });
      } finally {
        visit.release.resolve();
        await late;
      }
    } finally {
      await application.shutdown();
    }
  });

  it('keeps state across requests through an encrypted, HttpOnly session cookie', async () => {
    const { send } = await boot();
    const first = await send('/count');

    expect(await first.json()).toEqual({ visits: 1, status: null });
    expect(sessionCookie(first)).toMatch(/^marmeon_session=[\w-]{60,}; Path=\/; HttpOnly; SameSite=Lax$/);
    expect(await (await send('/count')).json()).toEqual({ visits: 2, status: null });
  });

  it('ends a session on the server after SESSION_LIFETIME_MINUTES although its cookie carries no expiry', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { send } = await boot({ SESSION_LIFETIME_MINUTES: '30' });
      const first = await send('/count');

      expect(sessionCookie(first)).not.toMatch(/Max-Age|Expires/i);
      expect(await (await send('/count')).json()).toMatchObject({ visits: 2 });
      vi.setSystemTime(Date.now() + 31 * 60_000);
      const later = await send('/count');

      expect(await later.json()).toMatchObject({ visits: 1 });
      expect(sessionCookie(later)!.split(';')[0]).not.toBe(sessionCookie(first)!.split(';')[0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('SESSION_LIFETIME_MINUTES=1 keeps a session at 59 seconds of silence and ends it at 61', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const alive = await boot({ SESSION_LIFETIME_MINUTES: '1' });

      await alive.send('/count');
      vi.setSystemTime(Date.now() + 59_000);
      expect(await (await alive.send('/count')).json()).toMatchObject({ visits: 2 });

      const gone = await boot({ SESSION_LIFETIME_MINUTES: '1' });

      await gone.send('/count');
      vi.setSystemTime(Date.now() + 61_000);
      expect(await (await gone.send('/count')).json()).toMatchObject({ visits: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('flashes redirect().with() data for the next request only', async () => {
    const { send } = await boot();
    const saved = await send('/save', { method: 'POST' });

    expect(saved.status).toBe(303);
    expect(await (await send('/count')).json()).toMatchObject({ status: 'Saved.' });
    expect(await (await send('/count')).json()).toMatchObject({ status: null });
  });

  it('saves the session even when the route throws', async () => {
    const { send } = await boot();
    const failed = await send('/fail', { method: 'POST' });

    expect(failed.status).toBe(422);
    expect(sessionCookie(failed)).toMatch(/^marmeon_session=/);
  });

  it('fails loudly (500) for redirect().with() on a route without a session', async () => {
    const { send } = await boot({ LOG_LEVEL: 'silent' });
    const response = await send('/api/no-session', { method: 'POST' });

    expect(response.status).toBe(500);
  });

  it('cleans up expired sessions after the response, by lottery (SESSION_LOTTERY)', async () => {
    const { send, application } = await boot({ SESSION_LOTTERY: '1/1' });
    const store = application.container.make(SessionStore);

    await store.write('e'.repeat(64), '{}', { expectedVersion: undefined, lifetimeSeconds: -1 });
    await send('/count');
    await application.kernel.settle();
    expect(await store.gc(0)).toBe(0); // the expired session was already collected by terminate()
  });

  it('asks the store to collect what is idle for SESSION_LIFETIME_MINUTES, in seconds', async () => {
    const { send, application } = await boot({ SESSION_LOTTERY: '1/1', SESSION_LIFETIME_MINUTES: '7' });
    const store = application.container.make(SessionStore);
    const asked: number[] = [];

    store.gc = (lifetimeSeconds) => (asked.push(lifetimeSeconds), Promise.resolve(0));
    await send('/count');
    await application.kernel.settle();
    expect(asked).toEqual([420]);
  });

  it("logs a failed clean-up masked by the app's Redactor — this package's cookie an error quotes stays out of the log", async () => {
    const logged: string[] = [];
    const capture: Logger = {
      debug() {},
      info() {},
      warn: (message, context) => logged.push(`${message}: ${String(context?.exception)}`),
      error() {},
      child: () => capture,
    };
    const { send, application } = await boot(
      { SESSION_LOTTERY: '1/1' },
      {},
      {
        providers: [
          class {
            register = (container: Container) => container.instance(Logger, capture);
          },
        ],
      },
    );
    const store = application.container.make(SessionStore);

    store.gc = () => Promise.reject(new Error('the store refused Cookie: a=1; marmeon_session=s3ss10nvalue'));
    await send('/count');
    await application.kernel.settle();
    expect(JSON.stringify(logged), JSON.stringify(logged)).not.toContain('s3ss10nvalue');
    expect(logged).toContain(
      'Session garbage collection failed: Error: the store refused Cookie: [redacted]; marmeon_session=[redacted]',
    );
  });

  it.each(['throws', 'rejects'] as const)(
    'a logger that %s on the failed clean-up warning changes nothing: no error, no unhandled rejection',
    async (how) => {
      const unhandled: unknown[] = [];
      const errors: string[] = [];
      const collect = (reason: unknown) => void unhandled.push(reason);

      process.on('unhandledRejection', collect);

      try {
        // Plain functions, never vi.fn: a spy handles the rejection itself.
        const broken: Logger = {
          debug() {},
          info() {},
          warn: () => {
            if (how === 'throws') throw new Error('logger down');

            return Promise.reject(new Error('logger down')) as unknown as void;
          },
          // The kernel catches a throwing terminate hook and logs it here: that is what a throwing warn would leave.
          error: (message: string) => void errors.push(message),
          child: () => broken,
        };
        const { send, application } = await boot(
          { SESSION_LOTTERY: '1/1' },
          {},
          {
            providers: [
              class {
                register = (container: Container) => container.instance(Logger, broken);
              },
            ],
          },
        );
        const store = application.container.make(SessionStore);

        store.gc = () => Promise.reject(new Error('the store refused'));
        expect((await send('/count')).status).toBe(200);
        await application.kernel.settle();
        await sleep(0);
        expect(unhandled).toEqual([]);
        expect(errors).toEqual([]);
      } finally {
        process.off('unhandledRejection', collect);
      }
    },
  );

  it('draws no lottery when the scheduler runs session:prune — then that is the one sweeper', async () => {
    const providers = [CliServiceProvider, CacheServiceProvider, SchedulerServiceProvider];
    const scheduled = await boot(
      { SESSION_LOTTERY: '1/1' },
      {},
      { providers, schedule: defineSchedule((s) => void s.command('session:prune').everyFifteenMinutes()) },
    );
    const store = scheduled.application.container.make(SessionStore);

    await store.write('e'.repeat(64), '{}', { expectedVersion: undefined, lifetimeSeconds: -1 });
    await scheduled.send('/count');
    await scheduled.application.kernel.settle();
    expect(await store.gc(0)).toBe(1); // still there for session:prune
    // A schedule without it: the lottery as configured.
    const other = await boot(
      { SESSION_LOTTERY: '1/1' },
      {},
      { providers, schedule: defineSchedule((s) => void s.command('cache:prune').hourly()) },
    );
    const otherStore = other.application.container.make(SessionStore);

    await otherStore.write('e'.repeat(64), '{}', { expectedVersion: undefined, lifetimeSeconds: -1 });
    await other.send('/count');
    await other.application.kernel.settle();
    expect(await otherStore.gc(0)).toBe(0);
  });

  it('keeps flash data through an asset-version reload (409)', async () => {
    const { send } = await boot({ SERVER_ASSET_VERSION: 'v2' }, { assetVersion: 'v2' });

    await send('/save', { method: 'POST' });
    const stale = await send('/count', { headers: { [PAGE_HEADER]: PROTOCOL_VERSION, 'x-marmeon-version': 'v1' } });

    expect(stale.status).toBe(409);
    expect(await (await send('/count')).json()).toMatchObject({ status: 'Saved.' }); // still there after the reload
  });

  it('block(): requests of one session run one at a time — a read-modify-write keeps every increment', async () => {
    const { send } = await boot({}, {}, { providers: [CacheServiceProvider] });

    await send('/count'); // the session exists: visits 1
    const responses = await Promise.all(Array.from({ length: 5 }, () => send('/slow/blocked', { method: 'POST' })));

    expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200, 200]);
    expect(await (await send('/count')).json()).toMatchObject({ visits: 7 }); // 1 + 5 + this one
  });

  describe('block() when the lock cannot be freed after the request', () => {
    const failRelease = () => {
      const spy = vi
        .spyOn(MemoryStore.prototype, 'unlock')
        .mockRejectedValue(Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' }));

      onTestFinished(() => spy.mockRestore());

      return spy;
    };
    const logger = (warned: string[]): Logger => {
      const log: Logger = { debug() {}, info() {}, warn: (message) => warned.push(message), error() {}, child: () => log };

      return log;
    };
    const bootWarned = (warned: string[]) =>
      boot(
        {},
        {},
        {
          providers: [
            CacheServiceProvider,
            class {
              register = (container: Container) => container.instance(Logger, logger(warned));
            },
          ],
        },
      );

    it('keeps the saved answer of the request and warns', async () => {
      const warned: string[] = [];
      const { send, application } = await bootWarned(warned);
      const first = await send('/count'); // the session exists: visits 1
      const id = await application.container
        .make(Encrypter)
        .decrypt(sealedSession(first), `cookie:${sessionCookieName(application.container.make(SessionConfig))}`);

      const unlock = failRelease();
      const response = await send('/slow/blocked', { method: 'POST' });

      expect(unlock).toHaveBeenCalled();
      expect(response.status).toBe(200);
      expect(await (await send('/count')).json()).toMatchObject({ visits: 3 }); // 1 + the blocked one + this one
      expect(warned).toHaveLength(1);
      expect(warned[0]).toMatch(/^The session lock could not be freed/);
      expect(warned[0]).not.toContain(sessionKey(id));
    });

    it('keeps the error of the route', async () => {
      const warned: string[] = [];
      const { send } = await bootWarned(warned);

      await send('/count');

      const unlock = failRelease();
      const response = await send('/abort/blocked', { method: 'POST' });

      expect(unlock).toHaveBeenCalled();
      expect(response.status).toBe(422);
      expect(warned).toHaveLength(1);
      expect(warned[0]).toMatch(/^The session lock could not be freed/);
    });

    // A plain function in place of `unlock`: a spy that returns a rejecting promise would handle the rejection itself.
    const hangRelease = () => {
      const original = MemoryStore.prototype.unlock;
      let fail: (error: Error) => void = () => {};
      let calls = 0;

      MemoryStore.prototype.unlock = function () {
        calls++;

        return new Promise<boolean>((_, reject) => {
          fail = reject;
        });
      };

      onTestFinished(() => {
        MemoryStore.prototype.unlock = original;
      });

      return { calls: () => calls, fail: (error: Error) => fail(error) };
    };
    const contextLogger = (warned: { message: string; context: unknown }[]): Logger => {
      const log: Logger = {
        debug() {},
        info() {},
        warn: (message, context) => void warned.push({ message, context }),
        error() {},
        child: () => log,
      };

      return log;
    };
    const bootHeld = () => {
      const warned: { message: string; context: unknown }[] = [];
      const booted = boot(
        {},
        {},
        {
          providers: [
            CacheServiceProvider,
            class {
              register = (container: Container) => container.instance(Logger, contextLogger(warned));
            },
          ],
        },
      );

      return { warned, booted };
    };
    const cookieJar = (response: Response) =>
      response.headers
        .getSetCookie()
        .map((header) => header.split(';')[0])
        .join('; ');

    it('answers a blocked request whose session lock does not free, and warns', { timeout: 10_000 }, async () => {
      const { warned, booted } = bootHeld();
      const { send, application } = await booted;
      const first = await send('/count');
      const id = await application.container
        .make(Encrypter)
        .decrypt(sealedSession(first), `cookie:${sessionCookieName(application.container.make(SessionConfig))}`);
      const hung = hangRelease();
      const response = await send('/count/held', { method: 'POST', headers: { cookie: cookieJar(first) } });

      expect(hung.calls()).toBe(1);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ visits: 2 });
      expect(warned).toHaveLength(1);
      expect(warned[0]!.message).toMatch(/^The session lock could not be freed/);
      expect(JSON.stringify(warned[0]!.context)).toContain('did not answer within 2000 ms');
      expect(JSON.stringify(warned[0])).not.toContain(sessionKey(id));
    });

    it(
      'keeps the lock of a request whose release did not answer: the next blocked request of the session answers 423',
      { timeout: 10_000 },
      async () => {
        const { booted } = bootHeld();
        const { send } = await booted;
        const first = await send('/count');
        const headers = { cookie: cookieJar(first) };

        hangRelease();
        expect((await send('/count/held', { method: 'POST', headers })).status).toBe(200);

        const refused = await send('/count/held', { method: 'POST', headers });

        expect(refused.status).toBe(423);
        expect(refused.headers.get('retry-after')).toBe('30');
      },
    );

    it('leaves no timer behind after a release that answered in time', async () => {
      const { booted } = bootHeld();
      const { send } = await booted;
      const first = await send('/count');
      const headers = { cookie: cookieJar(first) };

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => void vi.useRealTimers());

      const before = vi.getTimerCount();
      const response = await send('/count/held', { method: 'POST', headers });

      expect(response.status).toBe(200);
      expect(vi.getTimerCount(), 'the 2 seconds wait of the release is still pending').toBe(before);
    });

    it(
      'drops a release that fails after the bound, without an unhandled rejection or a second warning',
      { timeout: 10_000 },
      async () => {
        const unhandled: unknown[] = [];
        const collect = (reason: unknown) => void unhandled.push(reason);

        process.on('unhandledRejection', collect);

        try {
          const { warned, booted } = bootHeld();
          const { send } = await booted;
          const first = await send('/count');
          const hung = hangRelease();

          expect((await send('/count/held', { method: 'POST', headers: { cookie: cookieJar(first) } })).status).toBe(200);
          hung.fail(new Error('EMFILE: too many open files'));
          await sleep(20);
          expect(unhandled).toEqual([]);
          expect(warned).toHaveLength(1);
        } finally {
          process.off('unhandledRejection', collect);
        }
      },
    );
  });

  it('without block(): concurrent read-modify-writes of one key — the last write wins (the compare-and-set merges, it cannot add)', async () => {
    const { send } = await boot({}, {}, { providers: [CacheServiceProvider] });

    await send('/count');
    await Promise.all(Array.from({ length: 5 }, () => send('/slow', { method: 'POST' })));
    expect(((await (await send('/count')).json()) as { visits: number }).visits).toBeLessThan(7);
  });

  it('block(): busy longer than the route waits → 423 Locked; no cache → says what to install', async () => {
    const { send } = await boot({ LOG_LEVEL: 'silent' }, {}, { providers: [CacheServiceProvider] });

    await send('/count');
    const [held, refused] = await Promise.all([
      send('/slow/blocked', { method: 'POST' }),
      sleep(2).then(() => send('/slow/impatient', { method: 'POST' })),
    ]);

    expect(held.status).toBe(200);
    expect(refused.status).toBe(423);
    expect(refused.headers.get('retry-after')).toBe('2');
    // A page request gets the error page — the session readable, never written.
    const [, page] = await Promise.all([
      send('/slow/blocked', { method: 'POST' }),
      sleep(2).then(() => send('/slow/impatient', { method: 'POST', headers: { accept: 'text/html' } })),
    ]);

    expect(page.status).toBe(423);
    expect(page.headers.getSetCookie().filter((header) => header.startsWith('marmeon_session='))).toEqual([]);
    // Without a session cookie there is nothing to lock: a new session is nobody else's.
    const fresh = await boot({ LOG_LEVEL: 'silent' });

    expect((await fresh.send('/slow/blocked', { method: 'POST' })).status).toBe(200);
    const uncached = await boot({ LOG_LEVEL: 'silent' });

    await uncached.send('/count');
    const failed = await uncached.send('/slow/blocked', { method: 'POST' });

    expect(failed.status).toBe(500);
  });

  it('reads the cookie settings from the config', async () => {
    const { send } = await boot({
      SESSION_COOKIE: 'shop_session',
      SESSION_LIFETIME_MINUTES: '30',
      SESSION_SECURE_COOKIE: 'true',
      SESSION_SAME_SITE: 'strict',
    });
    const cookie = (await send('/count')).headers.getSetCookie().find((header) => header.startsWith('__Host-shop_session='));

    expect(cookie).toMatch(/^__Host-shop_session=[\w-]+; Path=\/; HttpOnly; Secure; SameSite=Strict$/);
  });

  it('names the cookie with __Host- when Secure — Path=/, no Domain — and reads that name only', async () => {
    const { send } = await boot({ SESSION_SECURE_COOKIE: 'true' });
    const cookies = (await send('/count')).headers.getSetCookie();

    expect(cookies.find((header) => header.startsWith('marmeon_session='))).toBeUndefined();
    const cookie = cookies.find((header) => header.startsWith('__Host-marmeon_session='));

    expect(cookie).toMatch(/^__Host-marmeon_session=[\w-]+; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
    expect(cookie).not.toMatch(/Domain/i);
    expect(sessionCookieName({ cookie: 'marmeon_session', secure: true })).toBe('__Host-marmeon_session');
    expect(sessionCookieName({ cookie: 'marmeon_session', secure: false })).toBe('marmeon_session');
  });

  it('sets no __Host- name without Secure (plain HTTP)', async () => {
    const { send } = await boot({ SESSION_SECURE_COOKIE: 'false' });
    const cookies = (await send('/count')).headers.getSetCookie();

    expect(cookies.some((header) => header.startsWith('marmeon_session='))).toBe(true);
    expect(cookies.some((header) => header.startsWith('__Host-'))).toBe(false);
  });

  describe('a stored session of another format', () => {
    const NEW = { expectedVersion: undefined, lifetimeSeconds: 600 };

    /** A browser with a session, and the store key it is kept under (the last key a write used). */
    async function withSession() {
      const app = await boot();
      const store = app.application.container.make(SessionStore);
      const keys: string[] = [];
      const write = store.write.bind(store);

      store.write = (key, data, options) => (keys.push(key), write(key, data, options));
      await app.send('/count');
      const key = keys.at(-1)!;
      const replace = async (data: object) => {
        await store.destroy(key);
        await store.write(key, JSON.stringify(data), NEW);

        return (await store.read(key))!;
      };

      return { ...app, store, key, replace };
    }

    it("of a newer format is a guest's request: the entry is not written, destroyed or replaced, and no cookie is sent", async () => {
      const { send, store, key, replace } = await withSession();
      const before = await replace({ visits: 40, status: 'kept', _v: 3 });
      const read = await send('/count');

      expect(await read.json()).toEqual({ visits: 1, status: null });
      expect(sessionCookie(read)).toBeUndefined();
      const flashed = await send('/save', { method: 'POST' });

      expect(flashed.status).toBe(303);
      expect(sessionCookie(flashed)).toBeUndefined();
      const failed = await send('/fail', { method: 'POST' });

      expect(failed.status).toBe(422);
      expect(sessionCookie(failed)).toBeUndefined();
      expect(await store.read(key)).toEqual(before); // byte-equal, same version
    });

    it('without a mark is dropped: a new session starts under a new cookie — the old entry is only left to expire', async () => {
      const { send, store, key, replace, cookieHeader } = await withSession();
      const before = await replace({ visits: 40, _auth_id: 1, _auth_password: 'x' });
      const oldCookie = cookieHeader();
      const response = await send('/count');

      expect(await response.json()).toEqual({ visits: 1, status: null });
      expect(sessionCookie(response)).toBeDefined();
      expect(cookieHeader()).not.toBe(oldCookie);
      expect(await store.read(key)).toEqual(before);
    });
  });
});

describe('when the store fails while the session is settled', () => {
  const deleted = (response: Response, name: string) => {
    const headers = response.headers.getSetCookie().filter((header) => header.startsWith(`${name}=`));

    return headers.length === 1 && /^[^=]+=;/.test(headers[0]!) && /Max-Age=0/i.test(headers[0]!);
  };

  /** A signed-in-looking visitor: one request made, its cookie, the id behind it, and who hears endings. */
  async function visitor(env: Record<string, string> = {}, options: { warnThrows?: boolean } = {}) {
    const logged: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn: (message) => {
        if (options.warnThrows) throw new Error('logger down');
        logged.push(`warn ${message}`);
      },
      error: (message) => void logged.push(`error ${message}`),
      child: () => logger,
    };
    const booted = await boot(
      env,
      {},
      {
        providers: [
          class {
            register = (container: Container) => container.instance(Logger, logger);
          },
        ],
      },
    );
    const { application } = booted;
    const held = new HeldSession();

    application.container.instance(HeldSession, held);
    const first = await booted.send('/count');
    const sealed = sealedSession(first);
    const id = await application.container.make(Encrypter).decrypt(sealed, 'cookie:marmeon_session');
    const heard: string[] = [];

    application.container.make(SessionEndings).listen((scope) => void heard.push(scope));

    return {
      ...booted,
      logged,
      held,
      id,
      jar: `marmeon_session=${encodeURIComponent(sealed)}`,
      heard,
      store: application.container.make(SessionStore),
    };
  }

  it('answers 500 for a failed sign-in, yet ends the old id: listeners hear it, the browser keeps no cookie, nothing revives', async () => {
    const { send, id, jar, heard, store, held } = await visitor();
    const write = vi.spyOn(store, 'write').mockRejectedValue(new Error('store down'));
    let failed: Response;

    try {
      failed = await send('/regenerate-bound', { method: 'POST', headers: { cookie: jar } });
    } finally {
      write.mockRestore();
    }

    expect(failed.status).toBe(500);
    expect(heard).toEqual([sessionScope(id)]);
    expect(await store.read(sessionKey(id))).toBeUndefined();
    expect(deleted(failed, 'marmeon_session')).toBe(true);
    expect(deleted(failed, 'bound_one')).toBe(true);
    expect(failed.headers.getSetCookie().filter((header) => /^[^=]+=[^;]/.test(header))).toEqual([]);
    expect(failed.headers.get('cache-control')).toContain('private');
    expect(held.session).toBeDefined();
    // The session the failed request held is read-only now: nothing in it reaches the store any more.
    expect(held.session!.readOnly).toBe(true);
    // Nothing of the old cookie is alive, and a request without cookie starts a new session.
    expect(await (await send('/count', { headers: { cookie: jar } })).json()).toMatchObject({ visits: 1 });
    expect(await (await send('/count', { headers: { cookie: '' } })).json()).toMatchObject({ visits: 1 });
  });

  it('keeps the old session in the store, writes nothing and expires the cookie when the destroy fails', async () => {
    const { send, id, jar, heard, store } = await visitor();
    const destroy = vi.spyOn(store, 'destroy').mockRejectedValue(new Error('store down'));
    const write = vi.spyOn(store, 'write');
    let failed: Response;

    try {
      failed = await send('/regenerate-bound', { method: 'POST', headers: { cookie: jar } });
      expect(write).not.toHaveBeenCalled();
    } finally {
      destroy.mockRestore();
      write.mockRestore();
    }

    expect(failed.status).toBe(500);
    expect(heard).toEqual([]);
    expect(await store.read(sessionKey(id))).toBeDefined();
    expect(deleted(failed, 'marmeon_session')).toBe(true);
    expect(deleted(failed, 'bound_one')).toBe(true);
  });

  it('answers with the store error when a 4xx came back from the route, and the old id still ends', async () => {
    const { send, id, jar, heard, store } = await visitor();
    const write = vi.spyOn(store, 'write').mockRejectedValue(new Error('store down'));

    try {
      const failed = await send('/regenerate-abort', { method: 'POST', headers: { cookie: jar } });

      expect(failed.status).toBe(500);
    } finally {
      write.mockRestore();
    }

    expect(heard).toEqual([sessionScope(id)]);
  });

  it("closes the body of the route's answer when the session cannot be saved", async () => {
    const { application, id, store } = await visitor();
    const cancelled = vi.fn();
    const scope = application.container.createScope();
    const session = scope.make(Session);
    const ctx = {
      cookies: new CookieJar(`marmeon_session=${id}`),
      request: new Request('http://localhost/x'),
      route: undefined,
    } as unknown as HttpContext;
    const write = vi.spyOn(store, 'write').mockRejectedValue(new Error('store down'));

    try {
      const outcome = scope.make(StartSession).handle(ctx, async () => {
        session.put('visits', 7);

        return new Response(new ReadableStream({ cancel: cancelled }));
      });

      await expect(outcome).rejects.toThrow('store down');
    } finally {
      write.mockRestore();
    }

    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  /** For `callDirectly()`: the route answers instead of throwing (`undefined` takes the default error). */
  const SUCCEEDS = Symbol('succeeds');

  /** The middleware called directly: the router turns every error of a layer into a response, so only a caller of `handle()` sees `next()` reject. */
  async function callDirectly(
    application: Awaited<ReturnType<typeof boot>>['application'],
    id: string,
    route: (session: Session, ctx: HttpContext) => void,
    fails: unknown = new Error('route broke'),
  ) {
    const scope = application.container.createScope();
    const session = scope.make(Session);
    const ctx = {
      cookies: new CookieJar(`marmeon_session=${id}`),
      request: new Request('http://localhost/x'),
      route: undefined,
    } as unknown as HttpContext;
    const outcome = scope.make(StartSession).handle(ctx, async () => {
      route(session, ctx);
      if (fails !== SUCCEEDS) throw fails;

      return new Response('ok');
    });

    return { session, outcome, ctx };
  }

  it('throws the store error when next() rejects as well, reports the route error, and the old id still ends', async () => {
    const { application, id, heard, store, logged } = await visitor();
    const write = vi.spyOn(store, 'write').mockRejectedValue(new Error('store down'));

    try {
      const { outcome } = await callDirectly(application, id, (session) => {
        session.regenerate();
        session.put('visits', 7);
      });

      await expect(outcome).rejects.toThrow('store down');
    } finally {
      write.mockRestore();
    }

    expect(logged).toContain('warn The route failed as well, after the session could not be saved');
    expect(heard).toEqual([sessionScope(id)]);
  });

  it('logs what stands for the error of a failed route or clean-up, not the error itself', async () => {
    const error = new Error('got payload-secret-77');

    showInstead(error, new Error('left out'));

    const logged: string[] = [];
    const capture: Logger = {
      debug() {},
      info() {},
      warn: (message, context) => logged.push(`${message}: ${String(context?.exception)}`),
      error() {},
      child: () => capture,
    };
    const { send, application } = await boot(
      { SESSION_LOTTERY: '1/1' },
      {},
      {
        providers: [
          class {
            register = (container: Container) => container.instance(Logger, capture);
          },
        ],
      },
    );
    const store = application.container.make(SessionStore);

    store.gc = () => Promise.reject(error);
    await send('/count');
    await application.kernel.settle();
    vi.spyOn(store, 'write').mockRejectedValue(new Error('store down'));
    const { outcome } = await callDirectly(application, 'a'.repeat(40), (session) => session.put('visits', 1), error);

    await expect(outcome).rejects.toThrow('store down');
    expect(logged).toContain('Session garbage collection failed: Error: left out');
    expect(logged).toContain('The route failed as well, after the session could not be saved: Error: left out');
    expect(logged.join()).not.toContain('payload-secret-77');
  });

  it('throws the route error after the session is saved when the store is fine', async () => {
    const { application, id, store, logged } = await visitor();
    const { session, outcome } = await callDirectly(application, id, (held) => {
      held.regenerate();
      held.put('visits', 7);
    });

    await expect(outcome).rejects.toThrow('route broke');
    expect(await store.read(sessionKey(id))).toBeUndefined();
    expect(await store.read(sessionKey(session.id))).toBeDefined();
    expect(session.readOnly).toBe(true);
    expect(logged).not.toContain('warn The route failed as well, after the session could not be saved');
  });

  /** A sign-in that queues an effect of each kind; each records what the store held when it ran. */
  const queueEffects = (store: SessionStore, id: string, order: string[], failing?: Error) => (session: Session) => {
    session.regenerate();
    session.put('visits', 7);
    const stored = async () =>
      `new ${(await store.read(sessionKey(session.id))) ? 'stored' : 'missing'}, old ${(await store.read(sessionKey(id))) ? 'stored' : 'gone'}`;

    session.afterSave(async () => {
      order.push(`saved: ${await stored()}`);
      if (failing) throw failing;
    });
    session.afterEnd(async () => void order.push(`ended: ${await stored()}`));
    session.unlessSaved(async () => void order.push(`unsaved: ${await stored()}`));
  };

  it('runs afterSave once the new session is written and afterEnd once the old id is destroyed, in the order queued', async () => {
    const { application, id, store } = await visitor();
    const order: string[] = [];
    const { outcome } = await callDirectly(application, id, queueEffects(store, id, order), SUCCEEDS);

    expect((await outcome).status).toBe(200);
    expect(order).toEqual(['saved: new stored, old gone', 'ended: new stored, old gone']);
  });

  it('runs afterEnd and unlessSaved but not afterSave when the new session cannot be written', async () => {
    const { application, id, store } = await visitor();
    const order: string[] = [];
    const write = vi.spyOn(store, 'write').mockRejectedValue(new Error('store down'));

    try {
      const { outcome } = await callDirectly(application, id, queueEffects(store, id, order), SUCCEEDS);

      await expect(outcome).rejects.toThrow('store down');
    } finally {
      write.mockRestore();
    }

    expect(order).toEqual(['ended: new missing, old gone', 'unsaved: new missing, old gone']);
  });

  it('runs only unlessSaved while the old id is still stored', async () => {
    const { application, id, store } = await visitor();
    const order: string[] = [];
    const destroy = vi.spyOn(store, 'destroy').mockRejectedValue(new Error('store down'));

    try {
      const { outcome } = await callDirectly(application, id, queueEffects(store, id, order), SUCCEEDS);

      await expect(outcome).rejects.toThrow('store down');
    } finally {
      destroy.mockRestore();
    }

    expect(order).toEqual(['unsaved: new missing, old stored']);
  });

  it('runs unlessSaved when a new session has nothing to keep and is not written', async () => {
    const { application } = await visitor();
    const ran: string[] = [];
    const { session, outcome } = await callDirectly(
      application,
      '',
      (session) => {
        session.regenerate();
        session.unlessSaved(async () => void ran.push('unsaved'));
      },
      SUCCEEDS,
    );

    expect((await outcome).status).toBe(200);
    expect(ran).toEqual(['unsaved']);
    expect(session.readOnly).toBe(true);
  });

  it('runs unlessSaved and answers with the error when the settlement itself throws', async () => {
    const { application, id } = await visitor();
    const ran: string[] = [];
    const settle = vi.spyOn(Session.prototype, 'settle').mockRejectedValue(new Error('bug'));

    try {
      const { outcome } = await callDirectly(
        application,
        id,
        (session) => {
          session.regenerate();
          session.afterSave(async () => void ran.push('saved'));
          session.afterEnd(async () => void ran.push('ended'));
          session.unlessSaved(async () => void ran.push('unsaved'));
        },
        SUCCEEDS,
      );

      await expect(outcome).rejects.toThrow('bug');
    } finally {
      settle.mockRestore();
    }

    expect(ran).toEqual(['unsaved']);
  });

  it('answers with the store error and reports an unlessSaved effect that fails as well', async () => {
    const { application, id, store, logged } = await visitor();
    const write = vi.spyOn(store, 'write').mockRejectedValue(new Error('store down'));

    try {
      const { outcome } = await callDirectly(
        application,
        id,
        (session) => {
          session.regenerate();
          session.put('visits', 7);
          session.unlessSaved(async () => {
            throw new Error('undo broke');
          });
        },
        SUCCEEDS,
      );

      await expect(outcome).rejects.toThrow('store down');
    } finally {
      write.mockRestore();
    }

    expect(logged).toContain(
      'warn An effect that runs once the session is settled (a SignedIn or SignedOut listener, or an unlessSaved() effect) failed as well',
    );
  });

  it('answers with the error of an effect that fails, runs the others all the same, and the session stays saved', async () => {
    const { application, id, store } = await visitor();
    const order: string[] = [];
    const { session, outcome } = await callDirectly(
      application,
      id,
      queueEffects(store, id, order, new Error('listener broke')),
      SUCCEEDS,
    );

    await expect(outcome).rejects.toThrow('listener broke');
    expect(order).toEqual(['saved: new stored, old gone', 'ended: new stored, old gone']);
    expect(await store.read(sessionKey(session.id))).toBeDefined();
  });

  it('answers with the first error of the effects and reports each further one', async () => {
    const { application, id, logged } = await visitor();
    const ran: string[] = [];
    const { outcome } = await callDirectly(
      application,
      id,
      (session) => {
        session.regenerate();
        session.put('visits', 7);
        session.afterSave(async () => {
          ran.push('first');
          throw new Error('first broke');
        });
        session.afterSave(async () => void ran.push('second'));
        session.afterEnd(async () => {
          ran.push('third');
          throw new Error('third broke');
        });
      },
      SUCCEEDS,
    );

    await expect(outcome).rejects.toThrow('first broke');
    expect(ran).toEqual(['first', 'second', 'third']);
    expect(logged.filter((line) => line.startsWith('warn A further effect'))).toHaveLength(1);
  });

  it('refuses a write of an effect with an error, and locks the session as before afterwards', async () => {
    const { application, id } = await visitor();
    let refusal: unknown;
    const { session, outcome } = await callDirectly(
      application,
      id,
      (held) => {
        held.regenerate();
        held.put('visits', 7);
        held.afterSave(async () => {
          try {
            held.put('late', 1);
          } catch (error) {
            refusal = error;
            throw error;
          }
        });
      },
      SUCCEEDS,
    );

    await expect(outcome).rejects.toThrow(/session\.put\('late'\) in a listener of SignedIn or SignedOut/);
    expect(String(refusal)).toContain('refuse a sign-in in the route or the UserProvider');
    // The normal lock again: this container's request is no island, so it permits (a streamed page's deferred props go on as before).
    expect(session.readOnly).toBe(true);
    session.put('after', 1);
    expect(session.get('after')).toBe(1);
  });

  it('throws the route error when an effect fails as well, and reports the effect', async () => {
    const { application, id, store, logged } = await visitor();
    const order: string[] = [];
    const { outcome } = await callDirectly(application, id, queueEffects(store, id, order, new Error('listener broke')));

    await expect(outcome).rejects.toThrow('route broke');
    expect(order).toEqual(['saved: new stored, old gone', 'ended: new stored, old gone']);
    expect(logged).toContain(
      'warn An effect that runs once the session is settled (a SignedIn or SignedOut listener, or an unlessSaved() effect) failed as well',
    );
  });

  it('afterSave and afterEnd on a locked session throw instead of queueing what never runs', async () => {
    const { application, id } = await visitor();
    const late = vi.fn(async () => {});
    const scope = application.container.createScope();
    const session = scope.make(Session);

    await session.start(id);
    session.regenerate(); // an ended id is waiting
    session.lock(() => false);
    expect(() => session.afterSave(late)).toThrow(/afterSave\(\) on a session that is saved already/);
    expect(() => session.afterEnd(late)).toThrow(/afterEnd\(\) on a session that is saved already/);
    expect(() => session.unlessSaved(late)).toThrow(/unlessSaved\(\) on a session that is saved already/);
    expect((await session.settle()).effects).toEqual([]);
    expect(late).not.toHaveBeenCalled();
  });

  it('runs an afterEnd only when every id it was queued with is destroyed', async () => {
    const { application, id, store } = await visitor();
    const scope = application.container.createScope();
    const session = scope.make(Session);
    const effect = vi.fn(async () => {});
    const destroy = store.destroy.bind(store);
    const refuse = vi.spyOn(store, 'destroy').mockImplementation(async (key) => {
      if (key === sessionKey(id)) throw new Error('store down');

      return destroy(key);
    });

    try {
      await session.start(id);
      session.regenerate();
      session.regenerate(); // two ids end; the store destroys only the second
      session.put('visits', 1);
      session.afterEnd(effect);

      const settled = await session.settle();

      expect(settled.ended).toHaveLength(1);
      expect(settled.effects).toEqual([]);
      expect(effect).not.toHaveBeenCalled();
    } finally {
      refuse.mockRestore();
    }
  });

  it('never runs an afterEnd of a request that ended no session id', async () => {
    const { application, id } = await visitor();
    const scope = application.container.createScope();
    const session = scope.make(Session);
    const effect = vi.fn(async () => {});

    await session.start(id);
    session.put('visits', 1);
    session.afterEnd(effect);

    expect((await session.settle()).effects).toEqual([]);
    expect(effect).not.toHaveBeenCalled();
  });

  const signIn = (session: Session, ctx: HttpContext) => {
    session.regenerate();
    session.put('visits', 7);
    ctx.cookies.set('bound_one', 'v');
    session.bindCookie('bound_one', {});
  };

  it('throws the store error and expires the cookies although the logger throws and the route error has no string form', async () => {
    const { application, id, store, heard } = await visitor({}, { warnThrows: true });
    const write = vi.spyOn(store, 'write').mockRejectedValue(new Error('store down'));

    try {
      const { outcome, ctx } = await callDirectly(application, id, signIn, Object.create(null));

      await expect(outcome).rejects.toThrow('store down');
      const queued = await ctx.cookies.queued();

      expect(queued.some((header) => /^bound_one=;.*Max-Age=0/i.test(header))).toBe(true);
      expect(queued.some((header) => /^marmeon_session=;.*Max-Age=0/i.test(header))).toBe(true);
    } finally {
      write.mockRestore();
    }

    expect(heard).toEqual([sessionScope(id)]);
  });

  it('expires the bound cookies and tells the endings although the session cookie cannot be expired', async () => {
    const { application, id, store, heard } = await visitor();
    const write = vi.spyOn(store, 'write').mockRejectedValue(new Error('store down'));
    const original = CookieJar.prototype.set;
    const set = vi.spyOn(CookieJar.prototype, 'set').mockImplementation(function (this: CookieJar, name, value, options) {
      if (name === 'marmeon_session' && value === '') throw new TypeError('refused');

      return original.call(this, name, value, options);
    });

    try {
      const { outcome, ctx } = await callDirectly(application, id, signIn);

      await expect(outcome).rejects.toThrow('store down');
      const queued = await ctx.cookies.queued();

      expect(queued.some((header) => /^bound_one=;.*Max-Age=0/i.test(header))).toBe(true);
      expect(queued.some((header) => header.startsWith('marmeon_session='))).toBe(false);
    } finally {
      set.mockRestore();
      write.mockRestore();
    }

    expect(heard).toEqual([sessionScope(id)]);
  });

  it('tells the endings of the old id although the cookie of the new session cannot be set', async () => {
    const { application, id, heard } = await visitor();
    const set = vi.spyOn(CookieJar.prototype, 'set').mockImplementation((name) => {
      if (name === 'marmeon_session') throw new TypeError('refused');
    });

    try {
      const { outcome } = await callDirectly(
        application,
        id,
        (session) => {
          session.regenerate();
          session.put('visits', 7);
        },
        SUCCEEDS,
      );

      await expect(outcome).rejects.toThrow('refused');
    } finally {
      set.mockRestore();
    }

    expect(heard).toEqual([sessionScope(id)]);
  });

  it('expires the other cookies, and the session cookie, although one deletion cannot be written; the old id still ends', async () => {
    const { send, id, jar, heard, store, logged } = await visitor();
    const write = vi.spyOn(store, 'write').mockRejectedValue(new Error('store down'));
    let failed: Response;

    try {
      failed = await send('/regenerate-bad-bound', { method: 'POST', headers: { cookie: jar } });
    } finally {
      write.mockRestore();
    }

    expect(failed.status).toBe(500);
    expect(deleted(failed, 'bound_one')).toBe(true);
    expect(deleted(failed, 'marmeon_session')).toBe(true);
    expect(logged.some((line) => line.includes('__Host-bad could not be expired'))).toBe(true);
    expect(heard).toEqual([sessionScope(id)]);
  });

  it('expires the cookies of a failed sign-out too', async () => {
    const { send, id, jar, heard, store } = await visitor();
    const write = vi.spyOn(store, 'write').mockRejectedValue(new Error('store down'));
    let failed: Response;

    try {
      failed = await send('/invalidate-bound', { method: 'POST', headers: { cookie: jar } });
    } finally {
      write.mockRestore();
    }

    expect(failed.status).toBe(500);
    expect(deleted(failed, 'marmeon_session')).toBe(true);
    expect(deleted(failed, 'bound_one')).toBe(true);
    expect(heard).toEqual([sessionScope(id)]);
    expect(await store.read(sessionKey(id))).toBeUndefined();
  });

  it('marks the error answer of a guest private when its settlement fails', async () => {
    const { send } = await visitor();
    const failed = await send('/broken-guest', { headers: { cookie: '' } });

    expect(failed.status).toBe(500);
    expect(failed.headers.get('cache-control')).toContain('private');
  });

  it('marks the answer of a guest private when settling itself throws', async () => {
    const { send } = await visitor();
    const settle = vi.spyOn(Session.prototype, 'settle').mockRejectedValue(new Error('bug'));

    try {
      const failed = await send('/broken-guest', { headers: { cookie: '' } });

      expect(failed.status).toBe(500);
      expect(failed.headers.get('cache-control')).toContain('private');
    } finally {
      settle.mockRestore();
    }
  });

  it('expires the cookies when settling itself throws', async () => {
    const { send, jar, application } = await visitor();
    const settle = vi.spyOn(Session.prototype, 'settle').mockRejectedValue(new Error('bug'));

    try {
      const failed = await send('/regenerate-bound', { method: 'POST', headers: { cookie: jar } });

      expect(failed.status).toBe(500);
      expect(deleted(failed, 'marmeon_session')).toBe(true);
      expect(deleted(failed, 'bound_one')).toBe(true);
      expect(failed.headers.get('cache-control')).toContain('private');
    } finally {
      settle.mockRestore();
      await application.shutdown();
    }
  });
});
