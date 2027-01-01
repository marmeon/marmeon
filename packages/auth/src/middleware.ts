import { durationToSeconds, type Duration, type Key } from '@marmeon/core';
import { isPrefetch } from '@marmeon/http';
import {
  addVary,
  EXPECTS_JSON_VARY,
  ownResponse,
  Router,
  type CheckRouteName,
  type HttpContext,
  type MiddlewareClass,
  type Next,
  type RouteNameInput,
} from '@marmeon/router';
import { answerAfterAuthorize } from '@marmeon/router/internal';
import { urlFor } from '@marmeon/router/url';
import { Session } from '@marmeon/session';
import { GuardContext } from './guard-context.ts';
import { authenticatedByToken, Gate } from './gate.ts';
import { formMayChangeIntended } from './intended.ts';
import { refererPage } from './referer-page.ts';
import { refuse } from './guard-stamp.ts';
import { markNamingMiddleware, markPackageUser, markSessionProof, markTokenMiddleware, RequestGuard } from './request-guard.ts';
import { AccessTokenStore, isGuardToken, tokenCan, type WithToken } from './tokens.ts';
import { UserProvider, type Authenticated } from './user.ts';

// These answers are chosen by `expectsJson`: a shared cache must not hand one variant to the other client.
const VARY = addVary(undefined, EXPECTS_JSON_VARY);

export interface AuthenticateOptions<N extends string = string> {
  /** Named route of the login page, where browsers are sent (default `auth.login`). */
  readonly loginRoute?: CheckRouteName<N>;
}

/**
 * Only for signed-in users: `Route.middleware(authenticate())` — then `ctx.user` is the user.
 * Others get 401 (JSON clients) or are sent to the login page, which brings them back afterwards
 * (`redirect().intended()`).
 *
 * `authenticate('api')` is the token guard of the stateless `api` group: `Authorization: Bearer <token>`,
 * then `ctx.user` and `ctx.token` (its abilities), and `can()` and the `Gate` ask their policies about the token's user; a policy
 * that a middleware asks before it in the route's list answers no.
 * Anything else is a 401 — a session cookie included.
 */
export function authenticate(guard: 'api'): MiddlewareClass<{}, Authenticated & WithToken>;
export function authenticate<const N extends RouteNameInput = never>(
  options?: AuthenticateOptions<N>,
): MiddlewareClass<{}, Authenticated>;
export function authenticate(
  options: AuthenticateOptions | 'api' = {},
): MiddlewareClass<{}, Authenticated> | MiddlewareClass<{}, Authenticated & WithToken> {
  if (options === 'api') return tokenGuardFor(undefined);

  return authenticateFor(APP_MIDDLEWARE_GUARD, options.loginRoute ?? 'auth.login');
}

/**
 * Whose users a middleware acts for: where it gets its {@link GuardContext}, and the guard's name it stamps on the request. The
 * app's guard has a name of no package guard, `undefined` here.
 *
 * @internal
 */
export interface MiddlewareGuard {
  /** The key of the guard's context: the app's `GuardContext`, or the token of a package guard. */
  readonly context: Key;
  readonly name: string | undefined;
}

/** The app's guard. @internal */
export const APP_MIDDLEWARE_GUARD: MiddlewareGuard = { context: GuardContext, name: undefined };

/** `authenticate()` for `whose`: the class is the same, only the context it is injected with and the stamp differ. @internal */
export function authenticateFor(whose: MiddlewareGuard, loginRoute: string): MiddlewareClass<{}, Authenticated> {
  const Authenticate = class {
    /** Read by `marmeon check`: a guest never gets past. See docs/middleware.md#declaring-what-a-middleware-ensures. */
    static readonly ensures = ['authenticated'] as const;
    /** The keys it adds to the context: the router refuses a route with two middleware that add `user`. */
    static readonly adds = ['user'] as const;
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

    async handle(ctx: HttpContext, next: Next<Authenticated>): Promise<Response> {
      this.#request.claim(whose.name ?? 'web', 'authenticate()');
      const user = await this.#guard.auth().user();

      if (user) {
        this.#request.authenticated(whose.name ?? 'web');
        if (whose.name !== undefined) markPackageUser(user, whose.name);

        return next({ user });
      }

      if (ctx.expectsJson()) return Response.json({ message: 'Unauthenticated.' }, { status: 401, headers: VARY });
      // A prefetch (a hovered link) is not where the guest wanted to go — only a visit is remembered (an island's request,
      // read-only, is no visit either: it gets its `unauthorized` fallback).
      if (ctx.request.method === 'GET' && this.#session.started && !this.#session.readOnly && !isPrefetch(ctx.request)) {
        const url = new URL(ctx.request.url);

        this.#session.put(this.#guard.names.session.intended, url.pathname + url.search);
      }

      return ownResponse(new Response(null, { status: 302, headers: { location: urlFor(this.#router, loginRoute), ...VARY } }));
    }
  };

  Object.defineProperty(Authenticate, 'name', {
    value: whose.name === undefined ? 'authenticate' : `authenticate:${whose.name}`,
  });
  // Names the route's guard before its first middleware runs (see `markNamingMiddleware`).
  markNamingMiddleware(Authenticate, () => whose.name ?? 'web');

  return Authenticate as unknown as MiddlewareClass<{}, Authenticated>;
}

export interface GuestOptions<N extends string = string> {
  /**
   * Named route signed-in users are sent to, resolved when the request arrives (the route may be defined in a file that loads
   * later). It takes no path parameters.
   */
  readonly homeRoute: CheckRouteName<N>;
}

/**
 * Only for guests — the login and registration pages: `Route.middleware(guest('/dashboard'))` or, by the name of a route,
 * `Route.middleware(guest({ homeRoute: 'dashboard' }))`. Signed-in users are sent there instead (`/` without one).
 */
export function guest(home?: string): MiddlewareClass<{}, {}>;
export function guest<const N extends RouteNameInput>(options: GuestOptions<N>): MiddlewareClass<{}, {}>;
export function guest(home: string | GuestOptions = '/'): MiddlewareClass<{}, {}> {
  return guestFor(APP_MIDDLEWARE_GUARD, typeof home === 'string' ? home : home.homeRoute, typeof home === 'string');
}

/** `guest()` for `whose`; a package guard's names itself as the route's guard, the app's leaves the stamp alone. @internal */
export function guestFor(whose: MiddlewareGuard, home: string, isPath: boolean): MiddlewareClass<{}, {}> {
  const RedirectIfAuthenticated = class {
    static readonly inject = [whose.context, Router, RequestGuard] as const;

    readonly #guard: GuardContext;
    readonly #router: Router;
    readonly #request: RequestGuard;

    constructor(guard: GuardContext, router: Router, request: RequestGuard) {
      this.#guard = guard;
      this.#router = router;
      this.#request = request;
    }

    async handle(_ctx: HttpContext, next: Next<{}>): Promise<Response> {
      if (whose.name !== undefined) this.#request.claim(whose.name, 'guest()');
      if (!(await this.#guard.auth().check())) return next();
      const location = isPath ? home : urlFor(this.#router, home);

      return ownResponse(new Response(null, { status: 302, headers: { location } }));
    }
  };

  Object.defineProperty(RedirectIfAuthenticated, 'name', { value: whose.name === undefined ? 'guest' : `guest:${whose.name}` });
  // The app's `guest()` names no guard: a public page may carry it next to a package guard's routes.
  if (whose.name !== undefined) markNamingMiddleware(RedirectIfAuthenticated, () => whose.name!);

  return RedirectIfAuthenticated as unknown as MiddlewareClass<{}, {}>;
}

export interface ConfirmedPasswordOptions<N extends string = string> {
  /** Named route of the confirmation page (default `auth.password.confirm`). */
  readonly confirmRoute?: CheckRouteName<N>;
  /** How long a confirmation counts, a {@link Duration} above zero (a number is seconds; default `AUTH_PASSWORD_TIMEOUT_SECONDS`, 15 minutes). */
  readonly maxAge?: Duration;
  /**
   * A form's request — POST, PUT, PATCH, DELETE — comes back, after the confirmation, to the page of this site it was sent from (its
   * `Referer`) instead of the fallback. Default `false`; anything but `true` or `false` throws a `TypeError`. See
   * `docs/authentication.md#back-to-a-forms-page`.
   */
  readonly returnToReferer?: boolean;
  /**
   * Ask only once the route's bindings and checks let the request through: an account without the right gets the 403 (or 404)
   * instead of the confirmation page. Default `false`: the password is asked before the bindings and checks. Anything but a boolean
   * throws a TypeError. See docs/authentication.md#sudo-mode-after-the-checks.
   */
  readonly afterAuthorize?: boolean;
}

/**
 * Sensitive pages ask for the password (or a passkey) again — "sudo mode":
 * `Route.middleware(authenticate()).middleware(confirmedPassword())`. Without a recent confirmation,
 * JSON clients get 423, browsers the confirmation page. Afterwards a visit comes back to its page, a form's request to the fallback of
 * the confirmation's controller, or to the form's page with `returnToReferer`.
 */
export function confirmedPassword<const N extends RouteNameInput = never>(
  options: ConfirmedPasswordOptions<N> = {},
): MiddlewareClass<Authenticated, {}> {
  return confirmedPasswordFor(APP_MIDDLEWARE_GUARD, options.confirmRoute ?? 'auth.password.confirm', options);
}

/** `confirmedPassword()` for `whose`: the password window of the guard's own `Auth`, and A9 on a route that belongs to another guard. @internal */
export function confirmedPasswordFor(
  whose: MiddlewareGuard,
  confirmRoute: string,
  options: { readonly maxAge?: Duration; readonly returnToReferer?: boolean; readonly afterAuthorize?: boolean },
): MiddlewareClass<Authenticated, {}> {
  // An untyped caller passing `seconds` would silently get the default window.
  if (Object.hasOwn(options, 'seconds'))
    throw new TypeError(
      'confirmedPassword(): `seconds` was renamed `maxAge`, a Duration where a number is seconds — `{ seconds: 60 }` is `{ maxAge: { minutes: 1 } }`.',
    );
  const maxAgeSeconds = options.maxAge === undefined ? undefined : durationToSeconds(options.maxAge);

  if (maxAgeSeconds !== undefined && !(Number.isFinite(maxAgeSeconds) && maxAgeSeconds > 0))
    throw new TypeError('confirmedPassword({ maxAge }) takes a Duration above zero.');
  // An untyped `'yes'` must not switch the option on silently.
  if (options.returnToReferer !== undefined && typeof options.returnToReferer !== 'boolean')
    throw new TypeError('confirmedPassword({ returnToReferer }) takes true or false.');
  const returnToReferer = options.returnToReferer === true;

  // An untyped `'yes'` must not silently pick an order.
  if (options.afterAuthorize !== undefined && typeof options.afterAuthorize !== 'boolean')
    throw new TypeError('confirmedPassword({ afterAuthorize }) takes true or false.');
  const afterAuthorize = options.afterAuthorize === true;
  const RequirePassword = class {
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

    /** Whether the router answers the page with the confirmation route, however its path is spelled (`/%63onfirm`, an optional parameter). */
    #isConfirmPage(page: string): boolean {
      try {
        const claim = this.#router.claimedBy(decodeURI(page.split('?', 1)[0]!));

        return claim?.by === 'route' && claim.route.routeName === confirmRoute;
      } catch {
        // A path that cannot be decoded cannot be judged: it is not kept as the way back.
        return true;
      }
    }

    async handle(ctx: HttpContext<Authenticated>, next: Next<{}>): Promise<Response> {
      // The window is the guard's own: one that the other guard opened is no confirmation here.
      if (whose.name === undefined) this.#request.requireApp('confirmedPassword()');
      else this.#request.requireGuard(whose.name, 'confirmedPassword()');
      if (this.#guard.auth().passwordRecentlyConfirmed(maxAgeSeconds)) return next();

      // Asked here, where `afterAuthorize` needs it or the form branch below does, and only once: `answer()` cannot wait for it.
      const signedIn =
        afterAuthorize || (!returnToReferer && !ctx.expectsJson() && formMayChangeIntended(ctx.request, this.#session))
          ? await this.#guard.auth().check()
          : false;
      // A guest is still on the way to the page: without the option their form leaves it.
      const keepsWish = !returnToReferer && !signedIn;

      // What the refusal does (the 423, or the `intended` write and the redirect) happens only when this is the answer.
      const answer = (): Response => {
        if (ctx.expectsJson())
          return Response.json({ message: 'Password confirmation required.' }, { status: 423, headers: VARY });
        if (ctx.request.method === 'GET' && !this.#session.readOnly && !isPrefetch(ctx.request)) {
          const url = new URL(ctx.request.url);

          this.#session.put(this.#guard.names.session.intended, url.pathname + url.search);
        } else if (!keepsWish && formMayChangeIntended(ctx.request, this.#session)) {
          const key = this.#guard.names.session.intended;
          const page = returnToReferer ? refererPage(ctx.request) : undefined;

          // An older wish (an abandoned GET, which a link on another site can plant) must not steer where this form's confirmation
          // ends. The confirmation page itself is no page to return to: a form sent from it would send the user back to it.
          if (page === undefined || this.#isConfirmPage(page)) this.#session.forget(key);
          else this.#session.put(key, page);
        }

        return ownResponse(
          new Response(null, { status: 302, headers: { location: urlFor(this.#router, confirmRoute), ...VARY } }),
        );
      };

      // The router answers it after the route's bindings and checks, or `false`: then it is answered at once. Only for a signed-in
      // account: the app's guard does not need `authenticate()` before this, and bindings and checks of a guest must not run
      // ahead of the answer (a missing record would tell a 404 from the redirect).
      if (afterAuthorize && signedIn && answerAfterAuthorize(ctx, answer)) return next();

      return answer();
    }
  };

  Object.defineProperty(RequirePassword, 'name', {
    value:
      (whose.name === undefined ? 'confirmedPassword' : `confirmedPassword:${whose.name}`) +
      (afterAuthorize ? ':afterAuthorize' : ''),
  });
  // A token proves no password: the start refuses a route that has this and the guard's `authenticateToken()`.
  if (whose.name !== undefined) markSessionProof(RequirePassword, whose.name);

  return RequirePassword as unknown as MiddlewareClass<Authenticated, {}>;
}

/**
 * A package guard's token circle: its name, its `AccessTokens` key and its `UserProvider` key.
 *
 * @internal
 */
export interface TokenGuard {
  readonly name: string;
  /** The guard's `AccessTokens` key. */
  readonly tokens: Key;
  /** The guard's `UserProvider` key. */
  readonly users: Key;
}

/**
 * The stateless token middleware: `Authorization: Bearer <token>`, the token's user from the same circle as the token (the app's, or the
 * guard's own) and 401 for anything else. A guard's token never reaches the app's store or users, nor the other way round. @internal
 */
export function tokenGuardFor(whose: TokenGuard | undefined): MiddlewareClass<{}, Authenticated & WithToken> {
  const name = whose?.name;
  const AuthenticateToken = class {
    static readonly ensures = ['authenticated'] as const;
    static readonly adds = ['user', 'token'] as const;
    // Written out: the generated list cannot name a package guard's keys.
    static readonly inject = [whose?.tokens ?? AccessTokenStore, whose?.users ?? UserProvider, Gate, RequestGuard] as const;

    readonly #tokens: AccessTokenStore;
    readonly #users: UserProvider;
    readonly #gate: Gate;
    readonly #request: RequestGuard;

    constructor(tokens: AccessTokenStore, users: UserProvider, gate: Gate, request: RequestGuard) {
      this.#tokens = tokens;
      this.#users = users;
      this.#gate = gate;
      this.#request = request;
    }

    async handle(ctx: HttpContext, next: Next<Authenticated & WithToken>): Promise<Response> {
      if (name === undefined) this.#request.claim('api', "authenticate('api')");
      else {
        this.#request.claim(name, `${name}.authenticateToken()`);
        // Not `authenticated()`: the guard's sudo window and second factor are the browser session's, a token has neither.
        this.#request.tokenAuthenticated(name);
      }

      const header = ctx.request.headers.get('authorization') ?? '';
      const presented = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
      const token = presented === undefined ? undefined : await this.#tokens.find(presented);
      const found = token && (await this.#users.findById(token.userId as never));

      if (!token || !found) {
        if (name !== undefined) this.#request.tokenRefused(name);

        return Response.json({ message: 'Unauthenticated.' }, { status: 401, headers: { 'www-authenticate': 'Bearer' } });
      }

      // Checked twice: before `touch()`, so a refused request notes no use of the token, and after it, for a policy that judged while it
      // was waiting. The gate switches only once the use is noted.
      if (name === undefined) this.#request.appTokenAuthenticated(found.user);
      await this.#tokens.touch(token);
      if (name === undefined) this.#request.appTokenAuthenticated(found.user);
      // Again, too: a second attempt on this request may have been refused in between, and a policy judged the session after it.
      else this.#request.tokenAuthenticated(name);
      // The policies of this request see the token's user — the api group has no session to ask (`abilities()` still checks the token).
      authenticatedByToken(this.#gate, found.user, name);
      if (name !== undefined) markPackageUser(found.user, name);

      return next({ user: found.user, token });
    }
  };

  Object.defineProperty(AuthenticateToken, 'name', {
    value: name === undefined ? 'authenticate:api' : `authenticateToken:${name}`,
  });
  markNamingMiddleware(AuthenticateToken, () => name ?? 'api');
  markTokenMiddleware(AuthenticateToken, name ?? 'api');

  return AuthenticateToken;
}

/**
 * The token must grant every ability: `Route.middleware(authenticate('api'), …)` then
 * `.middleware(abilities('users:read'))` — 403 otherwise. Names at least one ability. Only after the token guard.
 */
export function abilities(first: string, ...more: string[]): MiddlewareClass<WithToken, {}> {
  return abilitiesFor([first, ...more], 'abilities()', 'abilities');
}

/**
 * `abilities()` for the app's tokens, or for a package guard's with `guard` (the token must be the guard's: another guard's token or the
 * app's on the route is a wiring error, A9, never a pass). @internal
 */
export function abilitiesFor(
  required: readonly string[],
  call: string,
  label: string,
  guard?: string,
): MiddlewareClass<WithToken, {}> {
  // Fail closed: without a name nothing would be checked and every token would pass.
  if (required.length === 0 || required.some((ability) => typeof ability !== 'string' || ability === '')) {
    throw new TypeError(`${call}: name at least one ability; a route every token may call needs no abilities().`);
  }

  const CheckAbilities = class {
    handle(ctx: HttpContext<WithToken>, next: Next<{}>): Promise<Response> | Response {
      const token = ctx.token as { guard?: unknown } | undefined;

      // The brand is what tells a token of a guard's store from one with a `guard` key of its own (a store of the app's may set one).
      if (guard !== undefined && !(isGuardToken(token) && token?.guard === guard)) {
        refuse(`${call} needs a token of the guard '${guard}': put the route behind the guard's authenticateToken().`);
      }

      if (guard === undefined && isGuardToken(token)) {
        refuse(
          `${call} is the app's, but the token on this route is of the guard '${String(token?.guard)}': use that guard's abilities().`,
        );
      }

      const missing = required.filter((ability) => !tokenCan(ctx.token, ability));

      return missing.length === 0
        ? next()
        : Response.json({ message: `This token may not: ${missing.join(', ')}.` }, { status: 403 });
    }
  };

  Object.defineProperty(CheckAbilities, 'name', { value: `${label}:${required.join(',')}` });

  return CheckAbilities;
}
