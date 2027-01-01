import { createHash, timingSafeEqual } from 'node:crypto';
import type { Duration } from '@marmeon/core';
import { UrlSigner } from '@marmeon/http';
import {
  addVary,
  EXPECTS_JSON_VARY,
  Router,
  type CheckRouteName,
  type HttpContext,
  type MiddlewareClass,
  type Next,
  type RouteName,
  type RouteNameInput,
} from '@marmeon/router';
import { urlFor } from '@marmeon/router/url';
import { notedRequestGuard, refusePackageUser, RequestGuard } from './request-guard.ts';
import { turnAway } from './turn-away.ts';

// These answers are chosen by `expectsJson`: a shared cache must not hand one variant to the other client.
const VARY = addVary(undefined, EXPECTS_JSON_VARY);

/** What a verifiable user has: an id, an e-mail and when it was verified. */
export interface VerifiableUser {
  readonly id: string | number;
  readonly email: string;
  readonly email_verified_at: string | Date | null;
}

/** The hash of an e-mail in a verification link: a link for an old address stops working when the address changes. */
export function emailHash(email: string): string {
  return createHash('sha256').update(email.toLowerCase()).digest('hex');
}

export interface VerificationLinkOptions<N extends string = string> {
  /** Absolute links for mails: the app's URL. */
  readonly base: string;
  /** Default 60 minutes. */
  readonly expiresIn?: Duration;
  /** Default `auth.verification.verify` (a route with `:id` and `:hash`, behind `signed()`). */
  readonly route?: CheckRouteName<N>;
}

/**
 * E-mail verification links: signed, expiring, bound to the user's id and the hash of the address — the controller
 * behind `signed()` asks `matches()` before marking it verified.
 */
export class EmailVerification {
  readonly #signer: UrlSigner;

  /** @internal Built by the container. */
  constructor(signer: UrlSigner) {
    this.#signer = signer;
  }

  link<const N extends RouteNameInput = never>(
    user: { readonly id: string | number; readonly email: string },
    options: VerificationLinkOptions<N>,
  ): string {
    const { base, expiresIn = { minutes: 60 } } = options;
    // A configurable name is only known at runtime: checked there (`Route [...] is not defined`).
    const route = (options.route ?? 'auth.verification.verify') as RouteName;

    return this.#signer.signedRoute(route, { id: user.id, hash: emailHash(user.email) }, { expiresIn, base });
  }

  /**
   * Whether a (signed) link is for `user` and their current address. A signed link of someone else
   * opened while signed in is `false`: the signature proves the app made it, not that it is yours.
   */
  matches(
    user: { readonly id: string | number; readonly email: string },
    params: { readonly id: string; readonly hash: string },
  ): boolean {
    if (params.id !== String(user.id)) return false;
    const expected = Buffer.from(emailHash(user.email));
    const given = Buffer.from(params.hash);

    return expected.byteLength === given.byteLength && timingSafeEqual(expected, given);
  }
}

export interface VerifiedOptions<N extends string = string> {
  /** Named route of the "please verify your e-mail" page (default `auth.verification.notice`). */
  readonly noticeRoute?: CheckRouteName<N>;
}

/**
 * Only for users with a verified e-mail: after `authenticate()`; the user type
 * must have `email_verified_at`. Others get 403 (JSON) or the notice page. On a request with a token of `authenticate('api')` the
 * address has to be the token user's: otherwise a request it would let through fails with error A9. A middleware
 * that builds this one by hand must hand on the `ctx` it received: with a `request` of its own, no token is compared.
 */
export function verified<const N extends RouteNameInput = never>(
  options: VerifiedOptions<N> = {},
): MiddlewareClass<{ readonly user: VerifiableUser }, {}> {
  const noticeRoute: string = options.noticeRoute ?? 'auth.verification.notice';
  const EnsureEmailIsVerified = class {
    // Written out because `request` is optional: an app wraps this middleware and builds it by hand (`new Verified(router)`, as the
    // starter kit's `ConfirmedAddress` does). A hand-built instance finds the request's `RequestGuard` by `ctx.request`, and still refuses
    // a package guard's user by the user itself. Called with a `Request` the wrapper made itself, or outside the router, it finds none and
    // compares no token.
    static readonly inject = [Router, RequestGuard] as const;

    readonly #router: Router;
    readonly #request: RequestGuard | undefined;

    constructor(router: Router, request?: RequestGuard) {
      this.#router = router;
      this.#request = request;
    }

    handle(ctx: HttpContext<{ readonly user: VerifiableUser }>, next: Next<{}>): Promise<Response> | Response {
      // Verification is the app's: a package guard has no verified e-mail, and the app's column says nothing about its user.
      refusePackageUser(ctx.user, 'verified()');
      const request = this.#request ?? notedRequestGuard(ctx.request);

      request?.requireApp('verified()');
      // Fail closed: a user whose provider did not load the column (undefined) is not verified either.
      if (ctx.user.email_verified_at != null) {
        return request === undefined ? next() : this.#open(request, ctx.user, next);
      }

      if (ctx.expectsJson())
        return Response.json({ message: 'Your e-mail address is not verified.' }, { status: 403, headers: VARY });

      return turnAway(ctx.request, urlFor(this.#router, noticeRoute), VARY);
    }

    async #open(request: RequestGuard, user: VerifiableUser, next: Next<{}>): Promise<Response> {
      // It cannot answer `false`: the user is given.
      await request.proofPassed(undefined, 'verified()', () => user);

      return next();
    }
  };

  Object.defineProperty(EnsureEmailIsVerified, 'name', { value: 'verified' });

  return EnsureEmailIsVerified;
}
