import { TURNED_AWAY_HEADER } from '@marmeon/http/protocol';
import type { HttpContext } from '@marmeon/router';
import { describe, expect, it } from 'vitest';
import { APP_GUARD_NAMES } from './guard-names.ts';
import { authenticate, confirmedPassword, guest } from './middleware.ts';
import { confirmedSecondFactor, twoFactor } from './two-factor/index.ts';
import { verified } from './verification.ts';

/** What the middleware asks of the request's user: nobody, or a signed-in one with `factors` second factors, nothing confirmed or proven. */
const guardOf = (user: object | undefined, factors: readonly object[] = []) => ({
  names: APP_GUARD_NAMES,
  auth: () => ({ user: async () => user, check: async () => user !== undefined, passwordRecentlyConfirmed: () => false }),
  clock: () => ({ now: () => Date.now() }),
  factors: () => ({ factors: async () => factors }),
});
const session = { started: true, readOnly: false, get: () => undefined, put() {}, forget() {} };
const router = {
  findByName: () => ({ path: '/answer' }),
  claimedByUrl: () => undefined,
  unprefixedLocale: undefined,
  locales: undefined,
};
const stamp = { requireApp() {}, requireGuard() {}, claim() {} };
const user = { id: 1, email_verified_at: null };
const factorRoutes = { setup: 'app.setup', verify: 'app.verify' } as const;

/** Each middleware with the arguments of its constructor, for a request it turns away; `json` is what a JSON client gets instead. */
const MIDDLEWARE = [
  { name: 'authenticate()', middleware: authenticate(), args: [guardOf(undefined), session, router, stamp], json: 401 },
  { name: 'confirmedPassword()', middleware: confirmedPassword(), args: [guardOf(user), session, router, stamp], json: 423 },
  { name: 'verified()', middleware: verified(), args: [router, stamp], json: 403 },
  {
    name: 'twoFactor() without a factor',
    middleware: twoFactor(factorRoutes),
    args: [guardOf(user), session, router, stamp],
    json: 403,
  },
  {
    name: 'twoFactor() with an unproven factor',
    middleware: twoFactor(factorRoutes),
    args: [guardOf(user, [{}]), session, router, stamp],
    json: 403,
  },
  {
    name: 'twoFactor() for nobody',
    middleware: twoFactor(factorRoutes),
    args: [guardOf(undefined), session, router, stamp],
    json: 401,
  },
  {
    name: 'confirmedSecondFactor()',
    middleware: confirmedSecondFactor({ verify: 'app.verify' }),
    args: [guardOf(user, [{}]), session, router, stamp],
    json: 403,
  },
  {
    name: 'confirmedSecondFactor() for nobody',
    middleware: confirmedSecondFactor({ verify: 'app.verify' }),
    args: [guardOf(undefined), session, router, stamp],
    json: 401,
  },
] as const;

const GUEST = { name: 'guest()', middleware: guest('/answer'), args: [guardOf(user), router, stamp] } as const;

const STATUSES = [
  ['GET', 302],
  ['HEAD', 302],
  ['POST', 303],
  ['PUT', 303],
  ['PATCH', 303],
  ['DELETE', 303],
] as const;

const ASKS = { [TURNED_AWAY_HEADER]: '1' };

async function turnedAway(
  { middleware, args }: { middleware: unknown; args: readonly unknown[] },
  method: string,
  json = false,
  headers: Record<string, string> = {},
) {
  const instance = new (middleware as new (...args: readonly unknown[]) => {
    handle(ctx: HttpContext, next: () => Promise<Response>): Promise<Response>;
  })(...args);
  const response = await instance.handle(
    {
      request: new Request('http://localhost/form', { method, headers }),
      user,
      expectsJson: () => json,
    } as unknown as HttpContext,
    async () => new Response('let through'),
  );

  return {
    status: response.status,
    location: response.headers.get('location'),
    vary: response.headers.get('vary'),
    mark: response.headers.get(TURNED_AWAY_HEADER),
  };
}

describe.each([...MIDDLEWARE, GUEST])('a browser that $name turns away', (entry) => {
  it.each(STATUSES)('is redirected from a %s with a %i', async (method, status) => {
    expect(await turnedAway(entry, method)).toEqual({
      status,
      location: '/answer',
      // guest() chooses nothing by what the client accepts.
      vary: entry === GUEST ? null : 'Accept, X-Requested-With',
      mark: null,
    });
  });

  const writes = STATUSES.filter(([, status]) => status === 303);

  it.each(writes)('marks the redirect of a %s whose client asks', async (method, status) => {
    expect(await turnedAway(entry, method, false, ASKS)).toMatchObject({ status, location: '/answer', mark: '1' });
  });

  it.each(['GET', 'HEAD'])('does not mark a %s, even when asked', async (method) => {
    expect(await turnedAway(entry, method, false, ASKS)).toMatchObject({ status: 302, location: '/answer', mark: null });
  });

  it.each(writes)('does not mark the redirect of a %s whose client does not ask', async (method) => {
    expect((await turnedAway(entry, method)).mark).toBeNull();
  });
});

describe.each(MIDDLEWARE)('a JSON client that $name turns away', (entry) => {
  it.each(STATUSES)('gets no redirect for a %s', async (method) => {
    expect(await turnedAway(entry, method, true)).toEqual({
      status: entry.json,
      location: null,
      vary: 'Accept, X-Requested-With',
      mark: null,
    });
  });

  it.each(STATUSES)('gets no mark for a %s, even when asked', async (method) => {
    expect(await turnedAway(entry, method, true, ASKS)).toMatchObject({ status: entry.json, location: null, mark: null });
  });
});
