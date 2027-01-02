import type { HttpContext } from '@marmeon/router';
import { describe, expect, it, vi } from 'vitest';
import { APP_GUARD_NAMES } from './guard-names.ts';
import { authenticate, confirmedPassword, type ConfirmedPasswordOptions } from './middleware.ts';
import { confirmedSecondFactor, twoFactor } from './two-factor/index.ts';

const KEY = APP_GUARD_NAMES.session.intended;

type Session = { started: boolean; readOnly: boolean };
type Middleware = new (...args: unknown[]) => {
  handle(ctx: HttpContext, next: () => Promise<Response>): Promise<Response>;
};

const spies = () => ({ put: vi.fn(), forget: vi.fn(), next: vi.fn(async () => new Response()) });

/** Runs a POST through `middleware` with a stub session; returns the calls the session saw. */
async function post(
  middleware: unknown,
  guard: object,
  session: Session,
  headers: Record<string, string>,
  json = false,
  { put, forget, next } = spies(),
) {
  const instance = new (middleware as Middleware)(
    { names: APP_GUARD_NAMES, ...guard },
    { ...session, get: () => undefined, put, forget },
    { findByName: () => ({ path: '/confirm' }), claimedByUrl: () => undefined, unprefixedLocale: undefined, locales: undefined },
    { requireApp() {}, requireGuard() {}, claim() {} },
  );
  const request = new Request('http://localhost/r/form', { method: 'POST', headers });
  const response = await instance.handle({ request, expectsJson: () => json } as unknown as HttpContext, next);

  return { response, put, forget };
}

const run = (
  session: Session,
  headers: Record<string, string>,
  options: ConfirmedPasswordOptions = { returnToReferer: true },
  json = false,
  check: () => Promise<boolean> = async () => true,
  calls = spies(),
) =>
  post(
    confirmedPassword(options),
    { auth: () => ({ passwordRecentlyConfirmed: () => false, check }) },
    session,
    headers,
    json,
    calls,
  );

/** A signed-in user with `factors` second factors, none of them proven. */
const factorGuard = (factors: unknown[]) => ({
  auth: () => ({ user: async () => ({ id: 1 }) }),
  clock: () => ({ now: () => Date.now() }),
  factors: () => ({ factors: async () => factors }),
});

const FACTOR_MIDDLEWARE = [
  [
    'twoFactor',
    twoFactor({ setup: 'app.setup', verify: 'app.verify' }),
    twoFactor({ setup: 'app.setup', verify: 'app.verify', returnToReferer: true }),
    factorGuard([]),
  ],
  [
    'confirmedSecondFactor',
    confirmedSecondFactor({ verify: 'app.verify' }),
    confirmedSecondFactor({ verify: 'app.verify', returnToReferer: true }),
    factorGuard([{}]),
  ],
] as const;

const UNTOUCHABLE = [
  ['not started', { started: false, readOnly: false }],
  ['read-only', { started: true, readOnly: true }],
] as const;

describe('a turned-away form and the session', () => {
  const referer = { referer: 'http://localhost/r/page' };

  it('writes the page of a same-origin Referer into a session that was started and may change', async () => {
    const { put, forget } = await run({ started: true, readOnly: false }, referer);

    expect(put).toHaveBeenCalledWith(KEY, '/r/page');
    expect(forget).not.toHaveBeenCalled();
  });

  it('forgets the wish without the option, and reads no Referer', async () => {
    const { put, forget } = await run({ started: true, readOnly: false }, referer, {});

    expect(forget).toHaveBeenCalledWith(KEY);
    expect(put).not.toHaveBeenCalled();
  });

  it.each(UNTOUCHABLE)('leaves a session that is %s alone, for a usable and for an unusable Referer', async (_name, session) => {
    for (const options of [{ returnToReferer: true }, {}]) {
      for (const headers of [referer, { referer: 'https://evil.example/x' }]) {
        const { response, put, forget } = await run(session, headers, options);

        expect(response.status).toBe(303);
        expect(put).not.toHaveBeenCalled();
        expect(forget).not.toHaveBeenCalled();
      }
    }
  });

  describe('authenticate({ returnToReferer }) for a guest', () => {
    const nobody = { auth: () => ({ user: async () => undefined }) };
    const back = authenticate({ returnToReferer: true });

    it('writes the page of a same-origin Referer', async () => {
      const { response, put, forget } = await post(back, nobody, { started: true, readOnly: false }, referer);

      expect(response.status).toBe(303);
      expect(put).toHaveBeenCalledWith(KEY, '/r/page');
      expect(forget).not.toHaveBeenCalled();
    });

    it.each(UNTOUCHABLE)('leaves a session that is %s alone', async (_state, session) => {
      const { response, put, forget } = await post(back, nobody, session, referer);

      expect(response.status).toBe(303);
      expect(put).not.toHaveBeenCalled();
      expect(forget).not.toHaveBeenCalled();
    });
  });

  describe.each(FACTOR_MIDDLEWARE)('%s()', (_name, middleware, back, guard) => {
    it('forgets the wish in a session that was started and may change', async () => {
      const { response, put, forget } = await post(middleware, guard, { started: true, readOnly: false }, referer);

      expect(response.status).toBe(303);
      expect(forget).toHaveBeenCalledWith(KEY);
      expect(put).not.toHaveBeenCalled();
    });

    it('writes the page of a same-origin Referer with returnToReferer', async () => {
      const { response, put, forget } = await post(back, guard, { started: true, readOnly: false }, referer);

      expect(response.status).toBe(303);
      expect(put).toHaveBeenCalledWith(KEY, '/r/page');
      expect(forget).not.toHaveBeenCalled();
    });

    it.each(UNTOUCHABLE)('leaves a session that is %s alone', async (_state, session) => {
      for (const either of [middleware, back]) {
        const { response, put, forget } = await post(either, guard, session, referer);

        expect(response.status).toBe(303);
        expect(put).not.toHaveBeenCalled();
        expect(forget).not.toHaveBeenCalled();
      }
    });
  });
});

describe('a refused JSON write and the session', () => {
  const referer = { referer: 'http://localhost/r/page' };
  const writable = { started: true, readOnly: false };
  const BOTH = [{ returnToReferer: true }, {}];

  it('forgets the wish and writes none, with the option and without it', async () => {
    for (const options of BOTH) {
      const { response, put, forget } = await run(writable, referer, options, true);

      expect(response.status).toBe(423);
      expect(forget).toHaveBeenCalledWith(KEY);
      expect(put).not.toHaveBeenCalled();
    }
  });

  it.each(UNTOUCHABLE)('leaves a session that is %s alone, and asks nobody', async (_state, session) => {
    for (const options of BOTH) {
      const check = vi.fn(async () => true);
      const { response, put, forget } = await run(session, referer, options, true, check);

      expect(response.status).toBe(423);
      expect(check).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
      expect(forget).not.toHaveBeenCalled();
    }
  });

  it('leaves the wish of a guest, with the option and without it', async () => {
    for (const options of BOTH) {
      const { response, put, forget } = await run(writable, referer, options, true, async () => false);

      expect(response.status).toBe(423);
      expect(put).not.toHaveBeenCalled();
      expect(forget).not.toHaveBeenCalled();
    }
  });

  it('ends with the error when it cannot tell who is signed in', async () => {
    for (const options of BOTH) {
      const calls = spies();
      const down = () => {
        throw new Error('store down');
      };

      await expect(run(writable, referer, options, true, down, calls)).rejects.toThrow('store down');
      expect(calls.put).not.toHaveBeenCalled();
      expect(calls.forget).not.toHaveBeenCalled();
      expect(calls.next).not.toHaveBeenCalled();
    }
  });

  describe.each(FACTOR_MIDDLEWARE)('%s()', (_name, middleware, back, guard) => {
    it('forgets the wish and writes none, with the option and without it', async () => {
      for (const either of [middleware, back]) {
        const { response, put, forget } = await post(either, guard, writable, referer, true);

        expect(response.status).toBe(403);
        expect(forget).toHaveBeenCalledWith(KEY);
        expect(put).not.toHaveBeenCalled();
      }
    });

    it.each(UNTOUCHABLE)('leaves a session that is %s alone', async (_state, session) => {
      for (const either of [middleware, back]) {
        const { response, put, forget } = await post(either, guard, session, referer, true);

        expect(response.status).toBe(403);
        expect(put).not.toHaveBeenCalled();
        expect(forget).not.toHaveBeenCalled();
      }
    });
  });
});
