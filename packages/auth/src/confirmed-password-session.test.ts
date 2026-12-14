import type { HttpContext } from '@marmeon/router';
import { describe, expect, it, vi } from 'vitest';
import { APP_GUARD_NAMES } from './guard-names.ts';
import { confirmedPassword } from './middleware.ts';

const KEY = APP_GUARD_NAMES.session.intended;

/** Runs the middleware with a stub session; returns the calls the session saw. */
async function run(session: { started: boolean; readOnly: boolean }, headers: Record<string, string>) {
  const put = vi.fn();
  const forget = vi.fn();
  const Middleware = confirmedPassword({ returnToReferer: true }) as unknown as new (...args: unknown[]) => {
    handle(ctx: HttpContext, next: () => Promise<Response>): Promise<Response>;
  };
  const middleware = new Middleware(
    { auth: () => ({ passwordRecentlyConfirmed: () => false }), names: APP_GUARD_NAMES },
    { ...session, put, forget },
    { findByName: () => ({ path: '/confirm' }), claimedBy: () => undefined, unprefixedLocale: undefined, locales: undefined },
    { requireApp() {}, requireGuard() {} },
  );
  const request = new Request('http://localhost/r/form', { method: 'POST', headers });
  const response = await middleware.handle(
    { request, expectsJson: () => false } as unknown as HttpContext,
    async () => new Response(),
  );

  return { response, put, forget };
}

describe('confirmedPassword({ returnToReferer }) and the session', () => {
  const referer = { referer: 'http://localhost/r/page' };

  it('writes the page of a same-origin Referer into a session that was started and may change', async () => {
    const { put, forget } = await run({ started: true, readOnly: false }, referer);

    expect(put).toHaveBeenCalledWith(KEY, '/r/page');
    expect(forget).not.toHaveBeenCalled();
  });

  it.each([
    ['not started', { started: false, readOnly: false }],
    ['read-only', { started: true, readOnly: true }],
  ])('leaves a session that is %s alone, for a usable and for an unusable Referer', async (_name, session) => {
    for (const headers of [referer, { referer: 'https://evil.example/x' }]) {
      const { response, put, forget } = await run(session, headers);

      expect(response.status).toBe(302);
      expect(put).not.toHaveBeenCalled();
      expect(forget).not.toHaveBeenCalled();
    }
  });
});
