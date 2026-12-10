import { Cache, CacheServiceProvider } from '@marmeon/cache';
import { MemoryStore } from '@marmeon/cache/internal';
import { createApplication, defineModule } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider } from '@marmeon/http';
import { createHttpKernel } from '@marmeon/server';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CsrfProtection } from './csrf.ts';
import { SessionServiceProvider } from './provider.ts';
import { Session } from './session.ts';
import { sessionKey, SessionStore } from './store.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import { wrapped } from './test-helpers/wrapped-store.ts';
import { storeKinds, storeUnderTest, type StoreKind, type StoreUnderTest } from './__fixtures__/stores.ts';

// A blocked route keeps its session's lock for as long as its request lives, on every session store (MySQL runs with
// MARMEON_TEST_MYSQL_URL, `pnpm test:mysql`); the lock backends themselves are covered in `packages/cache`. The tests count events
// instead of timing them: what happens in what order. The locks last 4 s (a renewal every 1.3 s, the lease ends 2.7 s after the last one), so a timer that fires a second late (a loaded machine) does not lose a lease.

/** What the handlers and the wrapped store tell the test, in the order it happened. */
const state = {
  events: [] as string[],
  calls: 0,
  /** How long the first handler call works after it has read. */
  work: 0,
  /** Resolved when the first handler call has read the session. */
  read: Promise.withResolvers<void>(),
  /** The write that is slowed down (armed by the test), and resolved when it starts. */
  slowWrite: false,
  writeStarted: Promise.withResolvers<void>(),
  id: '',
  /** Set by the route that takes its own lock away. */
  lose: false,
};

function reset(): void {
  Object.assign(state, {
    events: [],
    calls: 0,
    work: 0,
    read: Promise.withResolvers<void>(),
    slowWrite: false,
    writeStarted: Promise.withResolvers<void>(),
    id: '',
    lose: false,
  });
}

/** Reads the counter, tells the test, works for `state.work`, writes it back + 1. */
class CountController extends Controller {
  readonly #session: Session;
  readonly #cache: Cache;
  constructor(session: Session, cache: Cache) {
    super();
    this.#session = session;
    this.#cache = cache;
  }

  async handle() {
    const call = ++state.calls;
    const visits = Number(this.#session.get('visits') ?? 0);

    state.id = this.#session.id;
    state.events.push(`${call === 1 ? 'A' : 'B'} read ${visits}`);
    if (call === 1) state.read.resolve();
    if (call === 1 && state.lose) {
      // Another owner takes the session's lock away from this request, and it works on for longer than the lock lasts.
      const name = `session:${sessionKey(this.#session.id)}`;

      await this.#cache.lock(name, 10).forceRelease();
      await this.#cache.lock(name, 10, 'someone-else').get();
    }

    if (call === 1) await sleep(state.work);
    this.#session.put('visits', visits + 1);

    return { visits: visits + 1 };
  }
}

/** Signs in on a blocked route whose lock another owner took away: a new id, and a cookie that holds only with it. */
class RotateController extends Controller {
  readonly #session: Session;
  readonly #cache: Cache;
  constructor(session: Session, cache: Cache) {
    super();
    this.#session = session;
    this.#cache = cache;
  }

  async handle() {
    state.id = this.#session.id;
    await this.#cache.lock(`session:${sessionKey(this.#session.id)}`, 10).forceRelease();
    this.#session.regenerate();
    this.#session.put('visits', 9);
    this.#session.bindCookie('remember_me', {});

    return { ok: true };
  }
}

class SeedController extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  handle() {
    this.#session.put('visits', 1);
    state.id = this.#session.id;

    return { ok: true };
  }
}

class PeekController extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  handle() {
    return { visits: this.#session.get('visits') ?? 0 };
  }
}

const routes = openRoutes((Route) => {
  Route.post('/seed', SeedController);
  Route.get('/peek', PeekController);
  Route.post('/count', CountController).block({ lock: 4, wait: 15 });
  Route.post('/lose', CountController).block({ lock: 3, wait: 2 });
  Route.post('/rotate', RotateController).block({ lock: 3, wait: 2 });
});

async function boot(store: SessionStore) {
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, SessionServiceProvider, CacheServiceProvider],
      modules: [defineModule({ name: 'blocked', routes })],
    },
    {
      env: { NODE_ENV: 'test', APP_KEY: generateKey(), SESSION_DRIVER: 'memory', CACHE_DRIVER: 'memory', LOG_LEVEL: 'silent' },
      override: (container) => {
        container.make(CsrfProtection).disable();
        container.instance(SessionStore, store);
      },
    },
  );
  const kernel = createHttpKernel(application);
  let cookie = '';
  const send = async (path: string, init: RequestInit = {}) => {
    const response = await kernel.request(path, { ...init, headers: { cookie, accept: 'application/json' } });
    const set = response.headers.getSetCookie().find((header) => header.startsWith('marmeon_session='));

    if (set) cookie = set.split(';')[0]!;

    return response;
  };

  return { send, application };
}

describe.each(storeKinds)('a blocked route on the %s session store', { timeout: 40_000 }, (kind: StoreKind) => {
  let current: StoreUnderTest | undefined;
  let shutdown: (() => Promise<void>) | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    await shutdown?.();
    await current?.close();
    shutdown = current = undefined;
  });

  /** A booted app on a fresh store whose writes are told to the test (`slowWrite` makes the first one after seeding slow). */
  const open = async () => {
    reset();
    current = await storeUnderTest(kind);
    const inner = current.store;
    const store = wrapped(inner, {
      write: async (key, data, options) => {
        if (state.slowWrite) {
          state.slowWrite = false;
          state.writeStarted.resolve();
          await sleep(5000);
        }

        const result = await inner.write(key, data, options);

        state.events.push('write');

        return result;
      },
    });
    const { send, application } = await boot(store);

    shutdown = () => application.shutdown();
    await send('/seed', { method: 'POST' });
    state.events.length = 0;

    return { send, application };
  };

  it('a handler that runs longer than the lock keeps the next request of the session out until it saved', async () => {
    const { send } = await open();

    state.work = 5000;
    const first = send('/count', { method: 'POST' });

    await state.read.promise;
    const second = send('/count', { method: 'POST' });
    const answers = await Promise.all([first, second]);

    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    expect(state.events).toEqual(['A read 1', 'write', 'B read 2', 'write']);
    expect(await (await send('/peek')).json()).toEqual({ visits: 3 });
  });

  it('a write round slower than the lock keeps the next request out', async () => {
    const { send } = await open();

    state.slowWrite = true;
    const first = send('/count', { method: 'POST' });

    await state.writeStarted.promise;
    const second = send('/count', { method: 'POST' });
    const answers = await Promise.all([first, second]);

    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    expect(state.events).toEqual(['A read 1', 'write', 'B read 2', 'write']);
    expect(await (await send('/peek')).json()).toEqual({ visits: 3 });
  });

  /** The settlements of the requests so far, and what the memory store was asked to write. */
  const watch = () => {
    const original = Session.prototype.settle;
    const settled: Awaited<ReturnType<Session['settle']>>[] = [];

    vi.spyOn(Session.prototype, 'settle').mockImplementation(async function (this: Session) {
      const result = await original.call(this);

      settled.push(result);

      return result;
    });

    return settled;
  };

  // The lock lasts 3 s. Taken away at once, the lease finds out at its next renewal (1 s), long before the clock would end it (2 s):
  // a handler that works 1.5 s writes nothing because the store said so. A handler that ends at once is stopped by the check before the write.
  it.runIf(kind === 'memory').for([1500, 0])(
    'a lost lock writes nothing and answers with the error (the handler works %i ms)',
    async (work) => {
      const { send, application } = await open();
      const cache = application.container.make(Cache);
      const settled = watch();

      state.lose = true;
      state.work = work;
      try {
        const response = await send('/lose', { method: 'POST' });

        expect(response.status).toBe(500);
        expect(settled.at(-1)).toMatchObject({ outcome: 'failed', rotation: false });
        expect(state.events).toEqual(['A read 1']);
        expect(await (await send('/peek')).json()).toEqual({ visits: 1 }); // the browser keeps its session
      } finally {
        await cache.lock(`session:${sessionKey(state.id)}`, 10).forceRelease();
      }
    },
  );

  it.runIf(kind === 'memory')(
    'a sign-in whose lock was lost answers with the error, ends the old id, and the browser drops its cookies',
    async () => {
      const { send, application } = await open();
      const cache = application.container.make(Cache);
      const settled = watch();

      try {
        const response = await send('/rotate', { method: 'POST' });
        const cookies = response.headers.getSetCookie();
        const expired = (name: string) => cookies.some((cookie) => cookie.startsWith(`${name}=;`) && /max-age=0/i.test(cookie));

        expect(response.status).toBe(500);
        expect(settled.at(-1)).toMatchObject({ outcome: 'failed', rotation: true, ended: [state.id] });
        expect(expired('remember_me')).toBe(true);
        expect(expired('marmeon_session')).toBe(true);
        expect(state.events).toEqual([]); // nothing was written: the new id and the old one are gone
        expect(await current!.store.read(sessionKey(state.id))).toBeUndefined();
      } finally {
        await cache.lock(`session:${sessionKey(state.id)}`, 10).forceRelease();
      }
    },
  );

  it.runIf(kind === 'memory')('the lock is free right after the answer, and nothing renews it any more', async () => {
    const { send, application } = await open();
    const cache = application.container.make(Cache);
    const locks = vi.spyOn(MemoryStore.prototype, 'lock');
    const owners = vi.spyOn(MemoryStore.prototype, 'lockOwner');

    expect((await send('/count', { method: 'POST' })).status).toBe(200);
    const calls = () => locks.mock.calls.length + owners.mock.calls.length;
    const after = calls();

    expect(await cache.lock(`session:${sessionKey(state.id)}`, 10).get()).toBe(true);
    await sleep(2800); // more than two renewals of a lock of 4 s
    expect(calls()).toBe(after + 1); // only the check above
  });
});
