import { isPrefetch } from '@marmeon/http';
import {
  addVary,
  EXPECTS_JSON_VARY,
  HttpError,
  Router,
  type CheckRouteName,
  type HttpContext,
  type MiddlewareClass,
  type Next,
  type RouteNameInput,
} from '@marmeon/router';
import { urlFor } from '@marmeon/router/url';
import { Session } from '@marmeon/session';
import { GuardContext } from '../guard-context.ts';
import { dropIntendedForJson, rememberFormPage } from '../intended.ts';
import { APP_MIDDLEWARE_GUARD, type MiddlewareGuard } from '../middleware.ts';
import { returnsToReferer } from '../referer-page.ts';
import { markSessionProof, RequestGuard } from '../request-guard.ts';
import { turnAway } from '../turn-away.ts';
import { idOf, type Authenticated } from '../user.ts';
import { FACTOR_CHANGE_MAX_AGE_SECONDS, secondFactorProvenWithin } from './proof.ts';

const VARY = addVary(undefined, EXPECTS_JSON_VARY);

export interface ConfirmedSecondFactorOptions<V extends string = string> {
  /** Named route of the page that asks this session for its second factor (a form calling `TwoFactor.stepUp()`). */
  readonly verify: CheckRouteName<V>;
  /**
   * A form's request — POST, PUT, PATCH, DELETE — comes back, after the factor, to the page of this site it was sent from (its
   * `Referer`) instead of the fallback. Default `false`; anything but `true` or `false` throws a `TypeError`. See
   * `docs/authentication.md#back-to-a-forms-page`.
   */
  readonly returnToReferer?: boolean;
}

/**
 * Opens a route only to a session that proved its second factor within the last fifteen minutes, where the account has one: put it
 * in front of every route that changes the account's factors, beside `confirmedPassword()`. An account without a factor passes —
 * its first factor needs only the password — so the setup page stays reachable; use `twoFactor()` to require a factor. A stale
 * session is sent to `verify`; a visit comes back afterwards, a form's request goes to the fallback of the controller that
 * finishes the step, or to the form's page with `returnToReferer`; JSON clients get 403 with `{ error: 'two_factor_unverified' }`.
 * A refused write of such a client drops a page remembered earlier and remembers none. Next to a token of `authenticate('api')` the
 * session's pass counts only for the token's user: a request it would let through fails with error A9 when the session is not signed
 * in as that user, one it turns away gets the usual answer.
 *
 * The methods that change factors refuse the same sessions by themselves; this middleware makes the route say so instead of
 * answering 500. See `docs/two-factor-authentication.md#changing-the-factors`.
 */
export function confirmedSecondFactor<const V extends RouteNameInput = never>(
  options: ConfirmedSecondFactorOptions<V>,
): MiddlewareClass<Authenticated, {}> {
  return confirmedSecondFactorFor(APP_MIDDLEWARE_GUARD, 'auth.login', options);
}

/** `confirmedSecondFactor()` for `whose`: the guard's own proof and factors, and A9 on a route that belongs to another guard. @internal */
export function confirmedSecondFactorFor(
  whose: MiddlewareGuard,
  loginRoute: string | undefined,
  options: { readonly verify: string; readonly returnToReferer?: boolean },
): MiddlewareClass<Authenticated, {}> {
  const returnToReferer = returnsToReferer('confirmedSecondFactor', options.returnToReferer);
  const Confirmed = class {
    // Written out: the generated list cannot name a package guard's context.
    static readonly inject = [whose.context, Session, Router, RequestGuard] as const;

    readonly #guard: GuardContext;
    readonly #session: Session;
    readonly #router: Router;
    readonly #request: RequestGuard;

    constructor(guard: GuardContext, session: Session, router: Router, request: RequestGuard) {
      this.#guard = guard;
      this.#session = session;
      this.#router = router;
      this.#request = request;
    }

    async handle(ctx: HttpContext<Authenticated>, next: Next<{}>): Promise<Response> {
      // The proof is the guard's own: on a route of another guard it proves nothing about this guard's user.
      if (whose.name === undefined) this.#request.requireApp('confirmedSecondFactor()');
      else this.#request.requireGuard(whose.name, 'confirmedSecondFactor()');
      // Asked of the session itself, not of `ctx.user`: a pending sign-in, a token or a missing `authenticate()` are all "nobody" here.
      const user = await this.#guard.auth().user();

      if (!user) {
        if (ctx.expectsJson()) return Response.json({ message: 'Unauthenticated.' }, { status: 401, headers: VARY });
        // Past `requireGuard` only a middleware in between can have ended the sign-in. A package guard's middleware gets no login page
        // of its own and must never fall back to the app's `auth.login`: a browser gets the 401 page.
        if (loginRoute === undefined) throw new HttpError(401, undefined, VARY);

        return this.#redirect(ctx, loginRoute, returnToReferer);
      }

      // An account without a factor passes too: that opens the route for this user only, so it is compared like a proof.
      if (
        (await this.#guard.factors().factors(idOf(user))).length === 0 ||
        secondFactorProvenWithin(
          this.#session,
          FACTOR_CHANGE_MAX_AGE_SECONDS,
          Math.floor(this.#guard.clock().now() / 1000),
          this.#guard.names,
        )
      ) {
        // It cannot answer `false`: the user is loaded.
        if (whose.name === undefined) await this.#request.appProofPassed('confirmedSecondFactor()', () => user);

        return next();
      }

      if (ctx.expectsJson()) {
        dropIntendedForJson(ctx.request, this.#session, this.#guard.names.session.intended);

        return Response.json({ error: 'two_factor_unverified' }, { status: 403, headers: VARY });
      }

      return this.#redirect(ctx, options.verify, true);
    }

    /** `formDecides`: whether a turned-away form changes the wished page. */
    #redirect(ctx: HttpContext<Authenticated>, route: string, formDecides: boolean): Response {
      // A visit is remembered as itself, to come back to after the factor: not a prefetch and not a read-only island request. A form is
      // decided below.
      if (ctx.request.method === 'GET' && this.#session.started && !this.#session.readOnly && !isPrefetch(ctx.request)) {
        const url = new URL(ctx.request.url);

        this.#session.put(this.#guard.names.session.intended, url.pathname + url.search);
      }
      // A guest is still on the way to their page: without the option their form leaves it.
      else if (formDecides) {
        rememberFormPage(ctx.request, this.#session, this.#router, {
          key: this.#guard.names.session.intended,
          answer: route,
          returnToReferer,
        });
      }

      return turnAway(ctx.request, urlFor(this.#router, route), VARY);
    }
  };

  Object.defineProperty(Confirmed, 'name', {
    value: whose.name === undefined ? 'confirmedSecondFactor' : `confirmedSecondFactor:${whose.name}`,
  });
  // A token proves no second factor: the start refuses a route that has this and the guard's `authenticateToken()`.
  if (whose.name !== undefined) markSessionProof(Confirmed, whose.name);

  return Confirmed;
}
