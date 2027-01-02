import { createApplication, defineModule } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { protocolHeaders, VALIDATE_HEADER } from '@marmeon/http/internal';
import { HttpServiceProvider } from '@marmeon/http';
import { createHttpKernel } from '@marmeon/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StoreCache } from './cache.ts';
import { CacheServiceProvider } from './index.ts';
import { MemoryStore } from './stores/memory.ts';
import { limitsOf, throttleFor } from './internal.ts';
import { clientKey, Limit, limitOf, RateLimiter, throttle } from './rate-limiter.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

/** What the limiters `bad` and `open` answer next: set by a test before the app boots. */
let answer: () => unknown = () => Limit.perMinute(3);
/** How often the handler of a route behind `bad` ran. */
let ran = 0;

class LoginLimits {
  boot(app: { container: { make(key: typeof RateLimiter): RateLimiter } }) {
    app.container
      .make(RateLimiter)
      .for('login', async (ctx) => Limit.perMinute(3).by(`${String((await ctx.input()).email)}|${ctx.ip ?? ''}`))
      .for('client', (ctx) => Limit.perMinute(3).by(clientKey(ctx.ip)))
      .for('api', () => [Limit.perSecond(2), Limit.perMinute(100)])
      .for('unset', () => Limit.perMinute(Number(undefined)))
      .for('bad', () => answer() as Limit)
      .for('open', () => answer() as Limit);
  }
}

class OwnVerify {
  static verify(): void {
    throw new Error("the start check called an app's own static verify");
  }

  handle(_ctx: unknown, next: () => Promise<Response>) {
    return next();
  }
}

async function boot({ broken = false } = {}) {
  const application = await createApplication(
    {
      root: import.meta.dirname,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, CacheServiceProvider, LoginLimits],
      modules: [
        defineModule({
          name: 'limits',
          apiRoutes: openRoutes((Route) => {
            Route.middleware(throttle('login')).post('/login', () => ({ ok: true }));
            Route.middleware(throttle('client')).post('/client', () => ({ ok: true }));
            Route.middleware(throttle('api')).get('/items', () => []);
            Route.middleware(throttle('unset')).get('/unset', () => []);
            Route.middleware(throttle('bad')).get('/bad', () => ((ran += 1), { ok: true }));
            Route.middleware(throttle('open')).get('/open', () => ({ ok: true }));
            if (broken) Route.middleware(throttle('nope')).get('/broken', () => []);
            // An app's middleware with a `static verify` of its own: the server's start check never calls it.
            Route.middleware(OwnVerify).get('/own', () => []);
          }),
        }),
      ],
    },
    { env: { APP_KEY: generateKey(), CACHE_DRIVER: 'memory' } },
  );

  return createHttpKernel(application);
}

const login = (email: string, accept = 'application/json') => ({
  method: 'POST',
  body: JSON.stringify({ email }),
  headers: { 'content-type': 'application/json', accept },
});

const peer = (remoteAddress: string, headers: Record<string, string> = {}) => ({
  init: { method: 'POST', headers: { accept: 'application/json', ...headers } },
  env: { remoteAddress },
});

describe('Limit', () => {
  it.each([
    ['a number', 42, 'a number'],
    ['undefined', undefined, 'undefined'],
    ['null', null, 'null'],
  ])('refuses %s as a key, naming the kind and never the value', (_name, key, kind) => {
    const attempt = () => Limit.perMinute(5).by(key as never);

    expect(attempt).toThrow(TypeError);
    expect(attempt).toThrow(`A limit's key is a string (\`.by(String(ctx.user?.id ?? clientKey(ctx.ip)))\`), not ${kind}.`);
    expect(attempt).not.toThrow('42');
  });

  it('takes an empty string as a key', () => {
    expect(Limit.perMinute(5).by('').key).toBe('');
  });

  it('takes Infinity only as the limit of none(), with a window of 0', () => {
    expect(() => Limit.perMinute(Number.POSITIVE_INFINITY)).toThrow(TypeError);
    expect(() => Limit.perMinute(Number.POSITIVE_INFINITY, 0)).toThrow(TypeError);
    expect(() => Limit.perSecond(Number.POSITIVE_INFINITY, 0)).toThrow('For no limit, use Limit.none()');
    expect(() => new Limit(Number.POSITIVE_INFINITY, 60)).toThrow('For no limit, use Limit.none()');
    expect(Limit.none().by('k').maxAttempts).toBe(Number.POSITIVE_INFINITY);
    expect(new Limit(Number.POSITIVE_INFINITY, 0).decaySeconds).toBe(0);
  });

  it('refuses a number of attempts that is not positive and finite, so a limit never counts as none', () => {
    expect(() => Limit.perMinute(Number.NaN)).toThrow(TypeError);
    expect(() => Limit.perMinute('5' as never)).toThrow(TypeError);
    expect(() => Limit.perMinute(undefined as never)).toThrow(TypeError);
    expect(() => Limit.perMinute(0)).toThrow(TypeError);
    expect(() => Limit.perHour(-1)).toThrow(TypeError);
    expect(() => Limit.perSecond(Number.NEGATIVE_INFINITY)).toThrow(TypeError);
    expect(() => Limit.perDay(Number.NaN)).toThrow(TypeError);
    expect(Limit.none().maxAttempts).toBe(Number.POSITIVE_INFINITY);
  });

  it('refuses fewer than 1 attempt, which no attempt could ever pass, and rounds a fraction above 1 down', () => {
    expect(() => Limit.perMinute(0.5)).toThrow(TypeError);
    expect(() => Limit.perMinute(0.5)).toThrow('A limit needs a finite number of attempts of 1 or more, not 0.5.');
    expect(() => Limit.perSecond(0.999)).toThrow(TypeError);
    expect(() => Limit.perDay(Number.MIN_VALUE)).toThrow(TypeError);
    expect(() => new Limit(0.5, 60)).toThrow(TypeError);
    expect(Limit.perMinute(1).maxAttempts).toBe(1);
    expect(Limit.perMinute(2.5).maxAttempts).toBe(2);
    expect(limitOf(Limit.perMinute(2.5).by('k'))).toEqual({ maxAttempts: 2, decaySeconds: 60, key: 'k' });
  });

  it('refuses a window that is not a positive whole number of seconds', () => {
    expect(() => Limit.perMinute(5, Number.NaN)).toThrow();
    expect(() => Limit.perMinute(5, 0)).toThrow(RangeError);
    expect(() => new Limit(5, '60' as never)).toThrow(TypeError);
    expect(() => new Limit(5, undefined as never)).toThrow(TypeError);
  });

  it('takes its window as seconds or as a duration object, and keeps the seconds', () => {
    expect(new Limit(5, { minutes: 1 }).decaySeconds).toBe(60);
    expect(new Limit(5, 60).decaySeconds).toBe(60);
    expect(new Limit(5, { hours: 1 }).by('x').decaySeconds).toBe(3600);
    expect(Limit.perMinute(5).decaySeconds).toBe(60);
    expect(Limit.none().decaySeconds).toBe(0);
  });

  it('refuses a window that is not a whole number of seconds', () => {
    expect(() => new Limit(5, { milliseconds: 500 })).toThrow(RangeError);
    expect(() => new Limit(5, 1.5)).toThrow(RangeError);
    const weeks = Temporal.Duration.from({ weeks: 1 });

    expect(() => new Limit(5, weeks as never)).toThrow(TypeError);
    expect(() => new Limit(5, Temporal.Duration.from({ years: 1 }) as never)).toThrow(TypeError);
    expect(new Limit(5, Temporal.Duration.from({ minutes: 1 }) as never).decaySeconds).toBe(60);
    expect(() => new Limit(5, 0)).toThrow(RangeError);
    expect(() => new Limit(5, { minutes: -1 })).toThrow(RangeError);
    expect(new Limit(Number.POSITIVE_INFINITY, 0).decaySeconds).toBe(0);
    expect(() => new Limit(5, '1m' as never)).toThrow('write `{ minutes: 1 }`');
  });
});

describe('clientKey()', () => {
  it('keeps an IPv4 address and names a missing or empty one unknown', () => {
    expect(clientKey('203.0.113.9')).toBe('203.0.113.9');
    expect(clientKey(undefined)).toBe('unknown');
    expect(clientKey('')).toBe('unknown');
  });

  it('keeps an unreadable address as a key of its own instead of pooling clients', () => {
    expect(clientKey('not an address')).toBe('raw:not an address');
    expect(clientKey('not an address')).not.toBe(clientKey('another one'));
  });

  it('drops the port and the brackets a proxy may add', () => {
    expect(clientKey('203.0.113.9:54321')).toBe('203.0.113.9');
    expect(clientKey('[2001:db8:1:2::1]')).toBe('2001:db8:1:2::/64');
    expect(clientKey('[2001:db8:1:2::1]:443')).toBe('2001:db8:1:2::/64');
    expect(clientKey('[fe80::1%eth0]:443')).toBe('fe80:0:0:0::/64');
  });

  it('keys a NAT64 address like the IPv4 address it carries', () => {
    expect(clientKey('64:ff9b::203.0.113.9')).toBe('203.0.113.9');
    expect(clientKey('64:ff9b::cb00:7109')).toBe('203.0.113.9');
    expect(clientKey('64:ff9b:1::cb00:7109')).not.toBe('203.0.113.9');
  });

  it('keys an IPv6 address by its /64, however it is written', () => {
    const key = '2001:db8:1:2::/64';

    expect(clientKey('2001:db8:1:2::1')).toBe(key);
    expect(clientKey('2001:0db8:0001:0002:0000:0000:0000:0001')).toBe(key);
    expect(clientKey('2001:DB8:1:2:ffff:ffff:ffff:ffff')).toBe(key);
    expect(clientKey('2001:db8:1:2:3:4:5:6')).toBe(key);
    expect(clientKey('2001:db8:1:2::1%eth0')).toBe(key); // a zone id is not part of the client
    expect(clientKey('2001:db8:1:3::1')).not.toBe(key);
    expect(clientKey('2001:db8:2:2::1')).not.toBe(key);
    expect(clientKey('::1')).toBe('0:0:0:0::/64');
    expect(clientKey('::')).toBe('0:0:0:0::/64');
  });

  it('keys an IPv4-mapped address like the IPv4 address', () => {
    expect(clientKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(clientKey('::FFFF:cb00:7109')).toBe('203.0.113.9');
    expect(clientKey('0:0:0:0:0:ffff:203.0.113.9')).toBe('203.0.113.9');
  });
});

describe('throttle() by the client', () => {
  it('counts a whole IPv6 /64 as one client — rotating the address inside it opens no new budget', async () => {
    const app = await boot();
    const statuses: number[] = [];

    for (let i = 1; i <= 4; i++) {
      const { init, env } = peer(`2001:db8:1:2::${i.toString(16)}`);

      statuses.push((await app.request('/api/client', init, env)).status);
    }

    expect(statuses).toEqual([200, 200, 200, 429]);
    // Another /64 and an IPv4 address have budgets of their own.
    const other = peer('2001:db8:1:3::1');

    expect((await app.request('/api/client', other.init, other.env)).status).toBe(200);
    const v4 = peer('203.0.113.9');

    expect((await app.request('/api/client', v4.init, v4.env)).status).toBe(200);
  });

  it('counts an IPv4-mapped peer with its IPv4 address', async () => {
    const app = await boot();

    for (const remote of ['203.0.113.9', '::ffff:203.0.113.9', '203.0.113.9']) {
      const { init, env } = peer(remote);

      expect((await app.request('/api/client', init, env)).status).toBe(200);
    }

    const { init, env } = peer('::ffff:203.0.113.9');

    expect((await app.request('/api/client', init, env)).status).toBe(429);
  });

  it('is not escaped by X-Forwarded-For when no proxy is trusted', async () => {
    const app = await boot();
    const statuses: number[] = [];

    for (let i = 1; i <= 4; i++) {
      const { init, env } = peer('203.0.113.9', { 'x-forwarded-for': `2001:db8:${i}::1` });

      statuses.push((await app.request('/api/client', init, env)).status);
    }

    expect(statuses).toEqual([200, 200, 200, 429]);
  });
});

describe('throttle()', () => {
  it('never lets a route run unlimited because the limit came out of a missing setting', async () => {
    const app = await boot();

    for (let i = 0; i < 3; i++) expect((await app.request('/api/unset')).status).toBe(500);
  });

  it('lets the allowed attempts through, then answers 429 with Retry-After', async () => {
    const app = await boot();
    const statuses: number[] = [];
    let last: Response | undefined;

    for (let i = 0; i < 4; i++) {
      last = await app.request('/api/login', login('ada@example.com'));
      statuses.push(last.status);
    }

    expect(statuses).toEqual([200, 200, 200, 429]);
    expect(last!.headers.get('retry-after')).toMatch(/^(59|60)$/);
    expect(last!.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(await last!.json()).toEqual({ message: 'Too Many Attempts.' });
  });

  it('counts per key — another email has its own budget', async () => {
    const app = await boot();

    for (let i = 0; i < 3; i++) await app.request('/api/login', login('ada@example.com'));
    expect((await app.request('/api/login', login('grace@example.com'))).status).toBe(200);
  });

  it('reports the remaining budget and applies every limit of a limiter', async () => {
    const app = await boot();
    const first = await app.request('/api/items');

    // The tightest limit's headers — the one with the fewest attempts left, wherever it is in the list.
    expect([first.headers.get('x-ratelimit-limit'), first.headers.get('x-ratelimit-remaining')]).toEqual(['2', '1']);
    await app.request('/api/items');
    expect((await app.request('/api/items')).status).toBe(429);
  });

  it('shows the error page with Retry-After to browsers', async () => {
    const app = await boot();

    for (let i = 0; i < 3; i++) await app.request('/api/login', login('ada@example.com', 'text/html'));
    const page = await app.request('/api/login', login('ada@example.com', 'text/html'));

    expect(page.status).toBe(429);
    expect(page.headers.get('retry-after')).toBeTruthy();
    expect(await page.text()).toContain('Too Many Attempts.');
  });

  it('fails the start for an undefined limiter — not its first request', async () => {
    await expect(boot({ broken: true })).rejects.toThrow(
      "Rate limiter [nope] is not defined, but GET /api/broken uses throttle('nope'). Define it in a provider's boot(): app.container.make(RateLimiter).for('nope', …).",
    );
  });

  it('is named after its limiter (route:list)', () => {
    expect(throttle('login').name).toBe('throttle:login');
  });
});

/** The keys a test's app wrote to the counters of `prefix` (`limiter:bad:`) through `increment`, `put` or `add`. */
function spyOnWrites(prefix: string): () => string[] {
  const spies = (['increment', 'put', 'add'] as const).map((method) => vi.spyOn(StoreCache.prototype, method));

  return () => spies.flatMap((spy) => spy.mock.calls.map(([key]) => key)).filter((key) => key.startsWith(prefix));
}

describe('throttle() with a limiter that answers no valid Limit', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    answer = () => Limit.perMinute(3);
  });

  it.each([
    ['an empty list', () => []],
    ['an empty object', () => ({})],
    ['undefined', () => undefined],
    ['a list in a list', () => [[Limit.perMinute(3)]]],
    ['a plain object with the fields of a Limit', () => ({ maxAttempts: 3, decaySeconds: 60, key: 'k' })],
    ['a Limit with NaN attempts', () => Object.assign(Limit.perMinute(3), { maxAttempts: Number.NaN })],
    ['a Limit with a string for attempts', () => Object.assign(Limit.perMinute(3), { maxAttempts: '3' as never })],
    ['a Limit with 0 attempts', () => Object.assign(Limit.perMinute(3), { maxAttempts: 0 })],
    ['a Limit with a window of 0 seconds', () => Object.assign(Limit.perMinute(3), { decaySeconds: 0 })],
    ['a Limit with an object for a key', () => Object.assign(Limit.perMinute(3), { key: {} as never })],
    ['a Limit changed to Infinity', () => Object.assign(Limit.perMinute(3), { maxAttempts: Number.POSITIVE_INFINITY })],
  ])('answers 500 and counts nothing for %s', async (_name, give) => {
    answer = give;
    ran = 0;
    const written = spyOnWrites('limiter:bad:');
    const app = await boot();

    for (let i = 0; i < 3; i++) expect((await app.request('/api/bad')).status).toBe(500);
    expect(ran).toBe(0);
    expect(written()).toEqual([]);
  });

  it.each([
    ['an empty object', () => ({})],
    ['a Limit with a window of 0 seconds', () => Object.assign(Limit.perMinute(3), { decaySeconds: 0 })],
  ])('answers a live validation of the route with 500 and counts nothing for %s', async (_name, give) => {
    answer = give;
    ran = 0;
    const written = spyOnWrites('limiter:bad:');
    const app = await boot();
    const response = await app.request('/api/bad', {
      headers: { accept: 'application/json', ...protocolHeaders(), [VALIDATE_HEADER]: 'email' },
    });

    expect(response.status).toBe(500);
    expect(ran).toBe(0);
    expect(written()).toEqual([]);
  });

  it('throws a TypeError that names the limiter, from the middleware itself', async () => {
    const limiter = new RateLimiter(new StoreCache({ store: new MemoryStore(), locks: new MemoryStore() }));

    limiter.for('bad', () => [] as never);
    const Throttle = throttle('bad') as unknown as new (
      limiter: RateLimiter,
      clock: unknown,
    ) => { handle(ctx: unknown, next: () => Promise<Response>): Promise<Response> };
    const middleware = new Throttle(limiter, {});
    const error = await middleware
      .handle({ request: new Request('http://localhost/') }, async () => new Response())
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe('Rate limiter [bad] needs at least one Limit; for no limit, use Limit.none().');
  });

  it('answers 500 for by(undefined) instead of one counter for every client', async () => {
    answer = () => Limit.perMinute(2).by(undefined as never);
    const written = spyOnWrites('limiter:bad:');

    ran = 0;
    const app = await boot();

    for (let i = 0; i < 3; i++) expect((await app.request('/api/bad')).status).toBe(500);
    expect(ran).toBe(0);
    expect(written()).toEqual([]);
  });

  it('keeps a Limit.none() without a count or headers', async () => {
    answer = () => Limit.none();
    const written = spyOnWrites('limiter:open:');
    const app = await boot();

    for (let i = 0; i < 5; i++) {
      const response = await app.request('/api/open');

      expect(response.status).toBe(200);
      expect(response.headers.get('x-ratelimit-limit')).toBeNull();
      expect(response.headers.get('x-ratelimit-remaining')).toBeNull();
    }

    expect(written()).toEqual([]);
  });

  it('counts the finite limit next to a Limit.none() in a list', async () => {
    answer = () => [Limit.none(), Limit.perMinute(2)];
    const written = spyOnWrites('limiter:open:');
    const app = await boot();
    const statuses: number[] = [];

    for (let i = 0; i < 3; i++) statuses.push((await app.request('/api/open')).status);
    expect(statuses).toEqual([200, 200, 429]);
    expect(written().length).toBeGreaterThan(0);
  });
});

describe('limitsOf', () => {
  const refuse = (reason: string) => new TypeError(reason);

  it('returns every limit in order, a Limit.none() included', () => {
    expect(limitsOf([Limit.perMinute(2).by('a'), Limit.none(), Limit.perHour(5)], refuse)).toEqual([
      { maxAttempts: 2, decaySeconds: 60, key: 'a' },
      { maxAttempts: Number.POSITIVE_INFINITY, decaySeconds: 0, key: '' },
      { maxAttempts: 5, decaySeconds: 3600, key: '' },
    ]);
    expect(limitsOf(Limit.perMinute(1), refuse)).toHaveLength(1);
  });

  it.each([
    ['an empty list', [], 'needs at least one Limit; for no limit, use Limit.none()'],
    ['a hole in a list', Object.assign([Limit.perMinute(1)], { length: 2 }), 'not undefined'],
    ['a list in a list', [[Limit.perMinute(1)]], 'not a list'],
    ['a plain object', { maxAttempts: 3, decaySeconds: 60, key: 'k' }, 'not an object'],
    ['null', null, 'not null'],
    ['a string', 'x', 'not a string'],
    ['a number', 5, 'not a number'],
    [
      'a Limit changed to Infinity',
      Object.assign(Limit.perMinute(5), { maxAttempts: Number.POSITIVE_INFINITY }),
      'whose numbers were changed into ones it could not have been made with',
    ],
    [
      'a Limit changed afterwards',
      Object.assign(Limit.perMinute(1), { decaySeconds: 0 }),
      'whose numbers were changed into ones it could not have been made with',
    ],
  ])('refuses %s with its reason', (_name, given, reason) => {
    expect(() => limitsOf(given, refuse)).toThrow(reason);
  });

  it('never puts the value into the reason', () => {
    expect(() => limitsOf({ email: 'ada@example.com' }, refuse)).toThrow('not an object');
    try {
      limitsOf({ email: 'ada@example.com' }, refuse);
    } catch (error) {
      expect((error as Error).message).not.toContain('ada@');
    }
  });
});

describe('RateLimiter.attempts()', () => {
  const open = () => {
    const store = new MemoryStore();
    const cache = new StoreCache({ store, locks: store });

    return { cache, limiter: new RateLimiter(cache) };
  };

  it('reads 0 when the key holds no count, whatever else it holds', async () => {
    const { cache, limiter } = open();

    expect(await limiter.attempts('k')).toBe(0);
    await cache.put('limiter:k', 'abc');
    expect(await limiter.attempts('k')).toBe(0);
    expect(await limiter.tooManyAttempts('k', 1)).toBe(false);
    await cache.put('limiter:k', { n: 5 });
    expect(await limiter.attempts('k')).toBe(0);
    await cache.put('limiter:k', 2 ** 53);
    expect(await limiter.attempts('k')).toBe(0);
    expect(await limiter.hit('k', 60)).toBe(1);
    expect(await limiter.attempts('k')).toBe(1);
  });
});

describe('RateLimiter.tooManyAttempts() checks its limit', () => {
  const counted = async () => {
    const store = new MemoryStore();
    const limiter = new RateLimiter(new StoreCache({ store, locks: store }));

    for (let i = 0; i < 3; i++) await limiter.hit('k', 60);

    return limiter;
  };

  it.each([
    ['NaN', Number.NaN],
    ['undefined', undefined],
    ['a string that is no number', '1h'],
    ['an object', {}],
  ])('tooManyAttempts() rejects %s', async (_name, max) => {
    const limiter = await counted();

    await expect(limiter.tooManyAttempts('k', max as number)).rejects.toThrow(
      new TypeError('RateLimiter.tooManyAttempts() needs maxAttempts to be a number: `tooManyAttempts(key, 5)`.'),
    );
  });

  it.each([
    [0, true],
    [-1, true],
    [null, true],
    [2.5, true],
    ['3', true],
    [Number.POSITIVE_INFINITY, false],
  ])('tooManyAttempts() still takes %s', async (max, expected) => {
    const limiter = await counted();

    expect(await limiter.tooManyAttempts('k', max as number)).toBe(expected);
  });
});

describe('RateLimiter.hit() and attempt() check their numbers', () => {
  const open = () => {
    const store = new MemoryStore();
    const cache = new StoreCache({ store, locks: store });

    return { cache, limiter: new RateLimiter(cache) };
  };

  it.each([
    ['no decay', undefined, 'needs a decay'],
    ['null', null, 'needs a decay'],
    ['a window of 0', 0, 'needs decay to be longer than 0 seconds'],
    ['a negative window', { minutes: -1 }, 'needs decay to be longer than 0 seconds'],
    ['a negative number', -5, 'needs decay to be longer than 0 seconds'],
    ['Infinity', Number.POSITIVE_INFINITY, 'needs decay to be whole seconds or a duration'],
    ['NaN', Number.NaN, 'needs decay to be whole seconds or a duration'],
    ['a text', '60', 'needs decay to be whole seconds or a duration'],
  ])('hit() rejects %s before anything is counted', async (_name, decay, message) => {
    const { cache, limiter } = open();
    const hit = limiter.hit('k', decay as never);

    await expect(hit).rejects.toThrow(TypeError);
    await expect(hit).rejects.toThrow(`RateLimiter.hit() ${message}`);
    expect(await cache.get('limiter:k')).toBeUndefined();
  });

  it('hit() counts within one window, given as seconds or as a duration', async () => {
    const store = new MemoryStore();
    const cache = new StoreCache({ store, locks: store });
    const limiter = new RateLimiter(cache);

    expect(await limiter.hit('k', { minutes: 1 })).toBe(1);
    expect(await limiter.hit('k', 60)).toBe(2);
    expect(await limiter.availableInSeconds('k')).toBe(60);
  });

  it.each([
    ['fewer than 1 attempt', { maxAttempts: 0.5, decay: 60 }, 'needs maxAttempts to be a finite number of 1 or more'],
    ['a window of 0', { maxAttempts: 5, decay: 0 }, 'needs decay to be longer than 0 seconds'],
    ['no decay', { maxAttempts: 5 }, 'needs a decay'],
  ])('attempt() rejects %s before anything is counted', async (_name, limit, message) => {
    const { cache, limiter } = open();
    const attempt = limiter.attempt('k', limit as never);

    await expect(attempt).rejects.toThrow(TypeError);
    await expect(attempt).rejects.toThrow(`RateLimiter.attempt() ${message}`);
    expect(await cache.get('limiter:k')).toBeUndefined();
  });

  it('attempt() lets 1 attempt through a limit of 1, and 2 through a limit of 2.5', async () => {
    const { limiter } = open();

    expect(await limiter.attempt('one', { maxAttempts: 1, decay: 60 })).toBe(true);
    expect(await limiter.attempt('one', { maxAttempts: 1, decay: 60 })).toBe(false);
    expect(await limiter.attempt('two', { maxAttempts: 2.5, decay: 60 })).toBe(true);
    expect(await limiter.attempt('two', { maxAttempts: 2.5, decay: 60 })).toBe(true);
    expect(await limiter.attempt('two', { maxAttempts: 2.5, decay: 60 })).toBe(false);
  });
});

describe('limitOf', () => {
  it('reads the numbers of a Limit and its key', () => {
    expect(limitOf(Limit.perMinute(5).by('user:1'))).toEqual({ maxAttempts: 5, decaySeconds: 60, key: 'user:1' });
    expect(limitOf(Limit.none())).toEqual({ maxAttempts: Number.POSITIVE_INFINITY, decaySeconds: 0, key: '' });
  });

  it('is undefined for a plain object with the same fields, and for anything else', () => {
    expect(limitOf({ maxAttempts: 5, decaySeconds: 60, key: 'x' })).toBeUndefined();
    expect(limitOf(null)).toBeUndefined();
    expect(limitOf(undefined)).toBeUndefined();
    expect(limitOf(5)).toBeUndefined();
    expect(limitOf('x')).toBeUndefined();
  });

  it('is undefined for a Limit whose numbers were changed after it was made', () => {
    expect(limitOf(Object.assign(Limit.perMinute(5), { maxAttempts: Number.NaN }))).toBeUndefined();
    expect(limitOf(Object.assign(Limit.perMinute(5), { maxAttempts: '1' as never }))).toBeUndefined();
    expect(limitOf(Object.assign(Limit.perMinute(5), { maxAttempts: 0 }))).toBeUndefined();
    expect(limitOf(Object.assign(Limit.perMinute(5), { maxAttempts: 0.5 }))).toBeUndefined();
    expect(limitOf(Object.assign(Limit.perMinute(5), { maxAttempts: 2.5 }))).toBeUndefined();
    expect(limitOf(Object.assign(Limit.perMinute(5), { maxAttempts: -1 }))).toBeUndefined();
    expect(limitOf(Object.assign(Limit.perMinute(5), { decaySeconds: 0 }))).toBeUndefined();
    expect(limitOf(Object.assign(Limit.perMinute(5), { decaySeconds: 1.5 }))).toBeUndefined();
    expect(limitOf(Object.assign(Limit.perMinute(5), { decaySeconds: '60' as never }))).toBeUndefined();
    expect(limitOf(Object.assign(Limit.perMinute(5), { key: 1 as never }))).toBeUndefined();
    expect(limitOf(Object.assign(Limit.none(), { decaySeconds: Number.NaN }))).toBeUndefined();
  });
});

describe('throttleFor()', () => {
  class FallbackedLimits {
    boot(app: { container: { make(key: typeof RateLimiter): RateLimiter } }) {
      app.container.make(RateLimiter).for('fallbacked', () => Limit.perMinute(2).by('all'));
    }
  }

  async function bootFor(withFallback: boolean, atBoot = false) {
    const application = await createApplication(
      {
        root: import.meta.dirname,
        discover: false,
        providers: [EncryptionServiceProvider, HttpServiceProvider, CacheServiceProvider, ...(atBoot ? [FallbackedLimits] : [])],
        modules: [
          defineModule({
            name: 'limits-for',
            apiRoutes: openRoutes((Route) => {
              Route.middleware(throttleFor('fallbacked', withFallback ? () => Limit.perMinute(10).by('all') : undefined)).get(
                '/items',
                () => ({ ok: true }),
              );
            }),
          }),
        ],
      },
      { env: { APP_KEY: generateKey(), CACHE_DRIVER: 'memory' } },
    );

    return { application, app: await createHttpKernel(application) };
  }

  it('limits by the fallback while the app defines no limiter: the 11th request in a minute answers 429', async () => {
    const { app } = await bootFor(true);
    const statuses: number[] = [];

    for (let i = 0; i < 11; i++) statuses.push((await app.request('/api/items')).status);

    expect(statuses).toEqual([...Array<number>(10).fill(200), 429]);
  });

  it('lets a limiter the app defines after the middleware was built replace the fallback', async () => {
    const { application, app } = await bootFor(true);

    application.container.make(RateLimiter).for('fallbacked', () => Limit.perMinute(2).by('all'));
    const statuses: number[] = [];

    for (let i = 0; i < 3; i++) statuses.push((await app.request('/api/items')).status);

    expect(statuses).toEqual([200, 200, 429]);
  });

  it('lets a limiter the app defines at boot replace the fallback', async () => {
    const { app } = await bootFor(true, true);
    const statuses: number[] = [];

    for (let i = 0; i < 3; i++) statuses.push((await app.request('/api/items')).status);

    expect(statuses).toEqual([200, 200, 429]);
  });

  it('fails the start without a fallback and without a limiter, as throttle() does', async () => {
    await expect(bootFor(false)).rejects.toThrow(
      "Rate limiter [fallbacked] is not defined, but GET /api/items uses throttle('fallbacked').",
    );
  });
});
