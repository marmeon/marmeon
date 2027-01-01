import type { Container, Resolver } from '@marmeon/core';
import type { ClassResolver, Router } from '@marmeon/router';
import { slotProblem, slotsSealed } from './guard-slot.ts';
import { GuardSlotError } from './slot-bindings.ts';
import { compatible, makeRequestGuard, refuse, RequestGuard } from './guard-stamp.ts';

export { RequestGuard } from './guard-stamp.ts';

/** Binds {@link RequestGuard} per request, once: whichever provider needs it first. @internal */
export function bindRequestGuard(container: Container): void {
  if (!container.has(RequestGuard)) container.scoped(RequestGuard, makeRequestGuard);
}

/** The guard of the route `scope` serves: `web`, `api`, a package guard's name, or `undefined` before any middleware named one. @internal */
export function requestGuard(scope: Resolver): string | undefined {
  return scope.make(RequestGuard).name;
}

/** The middleware classes that name the guard of the route they stand on, by class identity: the one thing the router's start hook goes by. */
const NAMING = new WeakMap<object, (resolve: ClassResolver) => string>();

/**
 * Marks `Class`, a middleware class made by a guard's factory, as naming the route's guard: `authenticate()`, `authenticate('api')`
 * and a package guard's `authenticate()` and `guest()`. `guard` is read when a route is judged, not now (a slot is bound only at boot),
 * with the resolver of the container that judges it; it throws for a guard it cannot name, and then nothing is remembered.
 * Recognition is by the class itself, never by its name or shape. @internal
 */
export function markNamingMiddleware(Class: object, guard: (resolve: ClassResolver) => string): void {
  NAMING.set(Class, guard);
}

/** The token middleware of a guard, by class, with the guard's name: a package guard's `authenticateToken()`, the app's `authenticate('api')` as `api`. */
const TOKEN_MIDDLEWARE = new WeakMap<object, string>();

/** The session proofs (`confirmedPassword()`, `twoFactor()`, `confirmedSecondFactor()`), by class: the package guard whose session they read, `undefined` for the app's. */
const SESSION_PROOFS = new WeakMap<object, (resolve: ClassResolver) => string | undefined>();

/** Marks `Class` as the token middleware of `guard` (`api` for the app's): its route is a token route from the start, before any middleware runs. @internal */
export function markTokenMiddleware(Class: object, guard: string): void {
  TOKEN_MIDDLEWARE.set(Class, guard);
}

/**
 * Marks `Class` as a middleware that reads the browser session's password window or second factor. `guard` is the package guard it acts for,
 * or a function that tells it when the route is judged (a slot's target, `undefined` for the app's). @internal
 */
export function markSessionProof(Class: object, guard: string | ((resolve: ClassResolver) => string | undefined)): void {
  SESSION_PROOFS.set(Class, typeof guard === 'string' ? () => guard : guard);
}

/** A refusal for a route whose list has a guard's session proof and the same guard's `authenticateToken()`: a token proves neither. */
function sessionProofOnTokenRoute(pipeline: readonly object[], resolve: ClassResolver): string | undefined {
  for (const proof of pipeline) {
    const named = SESSION_PROOFS.get(proof);

    if (named === undefined) continue;
    let guard: string | undefined;

    try {
      guard = named(resolve);
    } catch (error) {
      // A slot nobody bound yet: the slot's own check says so; here nothing can be judged.
      if (error instanceof GuardSlotError) continue;
      throw error;
    }

    if (guard === undefined) continue;
    const token = pipeline.find((middleware) => TOKEN_MIDDLEWARE.get(middleware) === guard);

    if (token === undefined) continue;
    const name = (proof as { name?: unknown }).name;

    return `${typeof name === 'string' && name !== '' ? name : 'A session proof'} reads the session of the guard '${guard}', but this route is authenticated by its token (authenticateToken:${guard}): a token proves no password or second factor of a session.`;
  }

  return undefined;
}

/** What the middleware list of a route says about its guard: the one it names, or two that cannot share a route. */
export type RouteGuard = { readonly guard: string } | { readonly conflict: string };

/** Whether the guard `middleware` names can be told now: a middleware that names none, or a slot that is bound. */
function knows(middleware: object, resolve: ClassResolver): boolean {
  const named = NAMING.get(middleware);

  if (named === undefined) return true;
  try {
    named(resolve);

    return true;
  } catch (error) {
    if (error instanceof GuardSlotError) return false;
    throw error;
  }
}

const ROUTE_GUARDS = new WeakMap<readonly object[], RouteGuard | undefined>();

/** What stands in for a resolver where none is given: a middleware that needs one to name its guard cannot be judged, so it fails. */
const NO_RESOLVER: ClassResolver = () => {
  throw new TypeError('No container to resolve a guard slot with.');
};

/**
 * The guard a route's middleware list names, or `undefined` when no middleware in it does. The first naming middleware sets it; another
 * that names an incompatible guard (anything but equal, or `web` with `api`) makes it a `conflict` whose text names both. The router hands
 * the same frozen list for every request of a route, so the answer is worked out once per list: only an answer, never a failure, so a
 * slot that is not bound yet is asked again.
 * @internal
 */
export function routeGuardOf(pipeline: readonly object[], resolve: ClassResolver = NO_RESOLVER): RouteGuard | undefined {
  if (ROUTE_GUARDS.has(pipeline)) return ROUTE_GUARDS.get(pipeline);
  let found: { guard: string; by: string } | undefined;
  let result: RouteGuard | undefined;

  for (const middleware of pipeline) {
    const named = NAMING.get(middleware);

    if (named === undefined) continue;
    const guard = named(resolve);
    const by = (middleware as { name?: unknown }).name;
    const label = typeof by === 'string' && by !== '' ? by : 'a middleware';

    if (found === undefined) found = { guard, by: label };
    else if (!compatible(found.guard, guard)) {
      result = {
        conflict: `${found.by} acts for the guard '${found.guard}' and ${label} for '${guard}': a route belongs to one guard.`,
      };
      break;
    }
  }

  result ??= found === undefined ? undefined : { guard: found.guard };
  ROUTE_GUARDS.set(pipeline, result);

  return result;
}

/** The users a package guard's `authenticate()` handed to the route, by guard: the object itself tells whose user it is. */
const PACKAGE_USERS = new WeakMap<object, string>();

/** Notes that `user` is a user of the package guard `guard`. @internal */
export function markPackageUser(user: unknown, guard: string): void {
  if (typeof user === 'object' && user !== null) PACKAGE_USERS.set(user, guard);
}

/**
 * The app's middleware that reads `ctx.user`, even when it was built by hand and has no stamp to read: A9 for a user a package guard
 * signed in. @internal
 */
export function refusePackageUser(user: unknown, by: string): void {
  const guard = typeof user === 'object' && user !== null ? PACKAGE_USERS.get(user) : undefined;

  if (guard !== undefined)
    refuse(`${by} asks the app's guard, but ctx.user is a user of the guard '${guard}': use the middleware of '${guard}'.`);
}

// Keyed by the request, not the user: a provider may hand one user object to two requests at once.
const REQUEST_GUARDS = new WeakMap<Request, RequestGuard>();

/** Notes `guard` as the `RequestGuard` of `request`, for a middleware of the app that was built by hand and got none. @internal */
export function noteRequestGuard(request: Request, guard: RequestGuard): void {
  REQUEST_GUARDS.set(request, guard);
}

/** The `RequestGuard` noted for `request`, or `undefined`. @internal */
export function notedRequestGuard(request: Request | undefined): RequestGuard | undefined {
  return request === undefined ? undefined : REQUEST_GUARDS.get(request);
}

/** A `RequestGuard` for a test that builds a middleware or a gate by hand. @internal */
export function newRequestGuard(): RequestGuard {
  return makeRequestGuard();
}

/** `resolve` that also hands out a fresh `RequestGuard`, for a test that builds a `Gate` with a resolver of its own. @internal */
export function withRequestGuard<R extends (Class: never) => unknown>(resolve: R): R {
  return ((Class: unknown) =>
    Class === RequestGuard ? newRequestGuard() : (resolve as unknown as (c: unknown) => unknown)(Class)) as unknown as R;
}

const WIRED = new WeakSet<Router>();

/**
 * Makes the router stamp the guard of a route before its first middleware runs (a middleware list that names two guards fails the
 * request with A9), and lets the kernel and `marmeon check` refuse such a route at start. A route that uses a guard slot nobody bound
 * is error A8 there. `start` resolves what the start check reads (a slot's binding). Once per router, whichever provider step calls first. @internal
 */
export function stampRoutes(router: Router, start: ClassResolver = NO_RESOLVER): void {
  if (WIRED.has(router)) return;
  WIRED.add(router);
  router.beforeMiddleware((route, pipeline, resolve, request) => {
    const found = routeGuardOf(pipeline, resolve);

    // Before the early return: a route with no naming middleware is the case a missing-middleware error (A13) describes, and a
    // middleware the app builds by hand needs the noted guard there too.
    resolve(RequestGuard).served(route);
    noteRequestGuard(request, resolve(RequestGuard));

    if (found === undefined) return;
    if ('conflict' in found) return refuse(found.conflict);
    resolve(RequestGuard).stamp(found.guard);
    // Before the first middleware: a policy of the guard that runs ahead of the token middleware has no token user yet and must say no.
    // Not compared with `found.guard`, which a slot bound to the app may have named `web`: a token middleware also names its guard, and two
    // incompatible guards are refused above.
    const token = pipeline.find((middleware) => TOKEN_MIDDLEWARE.has(middleware));

    if (token !== undefined) resolve(RequestGuard).tokenRoute(TOKEN_MIDDLEWARE.get(token)!);
  });
  router.checkPipelines((_route, pipeline) => {
    let found: RouteGuard | undefined;

    try {
      found = routeGuardOf(pipeline, start);
    } catch (error) {
      if (!(error instanceof GuardSlotError)) throw error;
      // Exact: a route uses a slot that has no guard. `marmeon check` registers the app and never boots it, so a slot a provider binds
      // at boot is unbound there: only the start, after the boot, may say so. Until then the rest of the list is still judged.
      if (slotsSealed(start)) return { message: error.detail, code: 'A8', docs: 'docs/errors.md#server-error-codes' };
      found = routeGuardOf(
        pipeline.filter((middleware) => knows(middleware, start)),
        start,
      );
    }

    const refused = slotProblem(pipeline, start);

    if (refused !== undefined) return { message: refused, code: 'A8', docs: 'docs/errors.md#server-error-codes' };

    if (found !== undefined && 'conflict' in found)
      return { message: found.conflict, code: 'A9', docs: 'docs/errors.md#server-error-codes' };
    const proof = sessionProofOnTokenRoute(pipeline, start);

    return proof === undefined ? undefined : { message: proof, code: 'A9', docs: 'docs/errors.md#server-error-codes' };
  });
}
