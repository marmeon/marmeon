import { Cache, CacheServiceProvider } from '@marmeon/cache';
import { createApplication, defineModule, type Application } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { cacheControl, Controller, HttpServiceProvider, Router, type HttpContext, type Next } from '@marmeon/http';
import { UPLOAD_HEADER } from '@marmeon/http/protocol';
import { UrlLocales } from '@marmeon/router/internal';
import { createHttpKernel } from '@marmeon/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { CsrfProtection } from './csrf.ts';
import { SessionServiceProvider } from './provider.ts';
import { Session } from './session.ts';
import { sessionKey } from './store.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

// The client writes `Accept` and `x-marmeon-upload`: neither may switch off the lock of a route that blocks, or the session
// writes of a request that is no GET or HEAD. The kernel runs as in production (`strictReadOnly: false`), where a dropped write is only logged.

let handled = 0;

class SeedController extends Controller {
  readonly #session: Session;
  constructor(session: Session) {
    super();
    this.#session = session;
  }

  handle() {
    this.#session.put('voucher', 'once');

    return { ok: true };
  }
}

/** Takes the value of the session, and says whether this request holds the lock of its session. */
class RedeemController extends Controller {
  readonly #session: Session;
  readonly #cache: Cache;
  constructor(session: Session, cache: Cache) {
    super();
    this.#session = session;
    this.#cache = cache;
  }

  async handle() {
    handled++;
    const probe = this.#cache.lock(`session:${sessionKey(this.#session.id)}`, 10);
    const locked = !(await probe.get());

    if (!locked) await probe.release();

    return { voucher: this.#session.pull('voucher') ?? null, locked };
  }
}

/** A stand-in for the interceptor of `@marmeon/storage`. */
class Uploads {
  boot(app: Application) {
    app.container.make(Router).intercept({
      claims: (request) => request.headers.has(UPLOAD_HEADER),
      answer: (_ctx: HttpContext) => Response.json({ target: true }),
    });
  }
}

/** A global middleware that lets a CDN keep the public page, with the headers that override `Cache-Control` there. */
class KeptByCdn {
  async handle(ctx: HttpContext, next: Next<{}>) {
    const response = await next();

    if (new URL(ctx.request.url).pathname === '/public') {
      response.headers.set('cdn-cache-control', 'max-age=600');
      response.headers.set('surrogate-control', 'max-age=600');
    }

    return response;
  }
}

/** An interceptor that never takes a request. */
class Declines {
  boot(app: Application) {
    app.container.make(Router).intercept({ claims: () => false, answer: () => Response.json({ target: true }) });
  }
}

const routes = openRoutes((Route) => {
  Route.post('/seed', SeedController);
  Route.post('/redeem', RedeemController);
  Route.get('/redeem', RedeemController);
  Route.middleware(cacheControl('public, max-age=600')).get('/public', () => ({ plans: ['basic'] }));
  Route.post('/blocked', RedeemController).block();
  Route.get('/blocked', RedeemController).block();
  Route.localized().get('/checkout', RedeemController).name('checkout').block();
});

async function boot(providers: (new () => object)[] = [], debug = false) {
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [
        EncryptionServiceProvider,
        HttpServiceProvider,
        SessionServiceProvider,
        CacheServiceProvider,
        ...(providers as []),
      ],
      middleware: { global: [KeptByCdn] },
      modules: [defineModule({ name: 'vouchers', routes })],
    },
    {
      env: { NODE_ENV: 'test', APP_KEY: generateKey(), SESSION_DRIVER: 'memory', CACHE_DRIVER: 'memory', LOG_LEVEL: 'silent' },
      override: (container) => container.make(CsrfProtection).disable(),
    },
  );

  application.container.instance(UrlLocales, { supported: ['en', 'de'], unprefixed: 'de', preferred: async () => 'de' });
  const kernel = createHttpKernel(application, { strictReadOnly: false, debug });
  const seeded = await kernel.request('/seed', { method: 'POST' });
  const cookie = seeded.headers
    .getSetCookie()
    .find((header) => header.startsWith('marmeon_session='))!
    .split(';')[0]!;

  return (method: string, path: string, headers: Record<string, string>) =>
    kernel.request(path, { method, headers: { cookie, ...headers } });
}

beforeEach(() => {
  handled = 0;
});

describe('Accept: text/event-stream', () => {
  const stream = { accept: 'text/event-stream' };

  it.each([
    ['POST', '/blocked'],
    ['GET', '/blocked'],
    ['GET', '/en/checkout'],
    ['GET', '/checkout'], // the address without a prefix: the page's block() holds for it too
  ])('%s %s with block() takes the lock, and pull() removes the value', async (method, path) => {
    const send = await boot();

    expect(await (await send(method, path, stream)).json()).toEqual({ voucher: 'once', locked: true });
    expect(await (await send(method, path, stream)).json()).toEqual({ voucher: null, locked: true });
  });

  it('a HEAD to a route with block() removes the value too', async () => {
    const send = await boot();

    expect((await send('HEAD', '/blocked', stream)).status).toBe(200);
    expect(handled).toBe(1);
    expect(await (await send('GET', '/blocked', {})).json()).toMatchObject({ voucher: null });
  });

  it('a POST without block() writes its session: pull() removes the value', async () => {
    const send = await boot();

    expect(await (await send('POST', '/redeem', stream)).json()).toEqual({ voucher: 'once', locked: false });
    expect(await (await send('POST', '/redeem', stream)).json()).toEqual({ voucher: null, locked: false });
  });

  it('a GET without block() stays read-only: pull() leaves the value', async () => {
    const send = await boot();

    expect(await (await send('GET', '/redeem', stream)).json()).toMatchObject({ voucher: 'once' });
    expect(await (await send('GET', '/redeem', stream)).json()).toMatchObject({ voucher: 'once' });
  });
});

describe('a HEAD with Accept: text/event-stream', () => {
  it('stays read-only without block(): pull() leaves the value', async () => {
    const send = await boot();

    expect((await send('HEAD', '/redeem', { accept: 'text/event-stream' })).status).toBe(200);
    expect(handled).toBe(1);
    expect(await (await send('GET', '/redeem', {})).json()).toMatchObject({ voucher: 'once' });
  });
});

describe('x-marmeon-upload', () => {
  const upload = { 'x-marmeon': '1', [UPLOAD_HEADER]: 'avatar', accept: 'application/json' };

  it.each([
    ['POST', '/redeem'],
    ['POST', '/blocked'],
    ['GET', '/blocked'],
  ])('%s %s answers 404 and reaches no controller when nothing answers uploads', async (method, path) => {
    const send = await boot();

    expect((await send(method, path, upload)).status).toBe(404);
    expect(handled).toBe(0);
    expect(await (await send('POST', '/redeem', {})).json()).toMatchObject({ voucher: 'once' });
  });

  it('answers 404 and reaches no controller when the interceptors decline the request', async () => {
    const send = await boot([Declines]);

    expect((await send('POST', '/blocked', upload)).status).toBe(404);
    expect(handled).toBe(0);
  });

  it.each([
    [
      true,
      "POST /redeem is an upload's request (x-marmeon-upload), and nothing in this app answers uploads: add @marmeon/storage, with @marmeon/database and @marmeon/encryption (docs/storage.md#uploads).",
    ],
    [false, 'Not Found'],
  ])('names the reason only to a debugging app (debug: %s)', async (debug, message) => {
    const send = await boot([], debug);

    expect(await (await send('POST', '/redeem', upload)).json()).toMatchObject({ message });
  });

  it('is never kept by a shared cache under the URL of the page', async () => {
    const send = await boot();
    const page = await send('GET', '/public', {});
    const refused = await send('GET', '/public', upload);

    expect([page.status, page.headers.get('cache-control')]).toEqual([200, 'private, max-age=600']);
    expect([refused.status, refused.headers.get('cache-control')]).toEqual([404, 'no-store']);
    expect([refused.headers.get('cdn-cache-control'), refused.headers.get('surrogate-control')]).toEqual([null, null]);
    expect(refused.headers.get('vary')?.toLowerCase().split(', ')).toEqual(expect.arrayContaining(['accept', UPLOAD_HEADER]));
  });

  it('goes to the interceptor when one answers uploads', async () => {
    const send = await boot([Uploads]);
    const response = await send('POST', '/redeem', upload);

    expect([response.status, await response.json()]).toEqual([200, { target: true }]);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(handled).toBe(0);
  });
});
