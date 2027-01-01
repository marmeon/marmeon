import { SystemClock } from '@marmeon/core';
import type { EncryptionConfig } from '@marmeon/encryption';
import { generateKey } from '@marmeon/encryption';
import { UrlSigner } from '@marmeon/http';
import { Router } from '@marmeon/router';
import { describe, expect, it } from 'vitest';
import { authenticate, EmailVerification, verified } from './index.ts';
import { emailHash } from './verification.ts';
import { markPackageUser, newRequestGuard } from './request-guard.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

const router = new Router().load(
  openRoutes((Route) => {
    Route.get('/email/verify', () => 'notice').name('auth.verification.notice');
    Route.get('/email/verify/:id/:hash', () => 'verify').name('auth.verification.verify');
  }),
);
const key = Buffer.from(generateKey().slice('base64:'.length), 'base64');
const signer = new UrlSigner(router, { key, previousKeys: [] } as unknown as EncryptionConfig, new SystemClock());
const verification = new EmailVerification(signer);
const ada = { id: 1, email: 'ada@example.com', email_verified_at: null };

describe('EmailVerification', () => {
  it('links to the verify route, signed and expiring, with the hash of the address', () => {
    const link = new URL(verification.link(ada, { base: 'https://app.example' }));

    expect(link.pathname).toBe(`/email/verify/1/${emailHash('ada@example.com')}`);
    expect(link.searchParams.get('expires')).toMatch(/^\d+$/);
    expect(signer.hasValidSignature(link)).toBe(true);
  });

  it('lasts 60 minutes unless told otherwise', () => {
    const expires = (options: { expiresIn?: { hours: number } }) =>
      Number(new URL(verification.link(ada, { base: 'https://app.example', ...options })).searchParams.get('expires'));
    const now = Math.floor(Date.now() / 1000);

    expect(expires({})).toBeGreaterThanOrEqual(now + 3600 - 1);
    expect(expires({})).toBeLessThanOrEqual(now + 3600 + 1);
    expect(expires({ expiresIn: { hours: 2 } })).toBeGreaterThanOrEqual(now + 7200 - 1);
  });

  it('another user’s link or an old address does not match', () => {
    const params = { id: '1', hash: emailHash('ada@example.com') };

    expect(verification.matches(ada, params)).toBe(true);
    expect(verification.matches({ id: 2, email: 'alan@example.com' }, params)).toBe(false); // signed, but not yours
    expect(verification.matches({ id: 1, email: 'ada@new.example' }, params)).toBe(false); // the address changed since
    expect(verification.matches(ada, { id: '1', hash: 'short' })).toBe(false);
  });
});

describe('verified()', () => {
  const Verified = verified();
  const run = (user: { email_verified_at: string | null }, accept = 'text/html') =>
    new Verified(router, newRequestGuard()).handle(
      {
        request: new Request('http://localhost/notes'),
        user: { ...ada, ...user },
        expectsJson: () => accept.includes('json'),
      } as never,
      async () => new Response('ok'),
    );

  it('lets verified users through, sends others to the notice (403 for JSON)', async () => {
    expect((await run({ email_verified_at: '2026-10-01T00:00:00.000Z' })).status).toBe(200);
    const away = await run({ email_verified_at: null });

    expect([away.status, away.headers.get('location')]).toEqual([302, '/email/verify']);
    expect((await run({ email_verified_at: null }, 'application/json')).status).toBe(403);
  });

  it("still works when an app builds it by hand with the router alone, as the starter kit's wrapper does", async () => {
    const byHand = new Verified(router);
    const answer = await byHand.handle(
      { user: { ...ada, email_verified_at: '2026-10-01T00:00:00.000Z' }, expectsJson: () => true } as never,
      async () => new Response('ok'),
    );

    expect(answer.status).toBe(200);
  });

  it('asks the RequestGuard it is built with, also for a request no route noted', () => {
    const office = newRequestGuard();

    office.stamp('office');
    const ctx = { request: new Request('http://localhost/notes'), user: ada, expectsJson: () => true } as never;

    expect(() => new Verified(router, office).handle(ctx, async () => new Response('ok'))).toThrow(/A9.*'office'/);
  });

  it("refuses a package guard's user even when built by hand without the stamp (A9), and the app's own user still passes", async () => {
    const byHand = new Verified(router);
    const officer = { ...ada, email_verified_at: '2026-10-01T00:00:00.000Z' };

    markPackageUser(officer, 'office');
    expect(() => byHand.handle({ user: officer, expectsJson: () => true } as never, async () => new Response('ok'))).toThrow(
      /A9.*'office'/,
    );
    const appUser = { ...ada, email_verified_at: '2026-10-01T00:00:00.000Z' };

    expect(
      (await byHand.handle({ user: appUser, expectsJson: () => true } as never, async () => new Response('ok'))).status,
    ).toBe(200);
  });

  it('names the headers that choose between the redirect and the 403 in Vary — on both', async () => {
    expect((await run({ email_verified_at: null })).headers.get('vary')).toBe('Accept, X-Requested-With');
    expect((await run({ email_verified_at: null }, 'application/json')).headers.get('vary')).toBe('Accept, X-Requested-With');
  });

  it('a user without the column (a provider that did not select it) is not verified — fail closed', async () => {
    expect((await run({ email_verified_at: undefined as never })).status).toBe(302);
    expect((await run({ email_verified_at: undefined as never }, 'application/json')).status).toBe(403);
  });
});

// --- Type guarantees (never called) -----------------------------------------------------------

export function verifiedTypes() {
  openRoutes((Route) => {
    // @ts-expect-error — verified() needs the user: authenticate() first
    Route.middleware(verified());
    // @ts-expect-error — the package's test user type (AuthTypes in auth.test.ts) has no email_verified_at
    Route.middleware(authenticate()).middleware(verified());
  });
}
