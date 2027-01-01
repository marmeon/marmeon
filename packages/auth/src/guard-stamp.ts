import { withCode } from '@marmeon/core/internal';
import { routeLabel, type LabeledRoute } from '@marmeon/router/internal';
import { idOf } from './user.ts';

/** The names an app guard stamps: the session guard and the token guard of the app. A package guard can have neither name. */
const APP_STAMPS: readonly string[] = ['web', 'api'];

export const isApp = (stamp: string): boolean => APP_STAMPS.includes(stamp);

/** The same guard, or the app's session and token guard, which are one circle of users. */
export const compatible = (a: string, b: string): boolean => a === b || (isApp(a) && isApp(b));

/** Set while `makeRequestGuard()` builds one: the constructor refuses every other caller, the container's own autowiring included. */
let making = false;

export const refuse = (message: string): never => {
  throw new Error(withCode('A9', message));
};

/**
 * A refusal for a call that needs a middleware the route lacks (error A13). `route` is {@link RequestGuard.describeRoute}, `undefined`
 * outside a request. See docs/errors.md#server-error-codes.
 */
export function missingMiddleware(call: string, needs: string, middleware: string, route: string | undefined): Error {
  return new Error(
    withCode('A13', `${call} needs ${needs} — put the route${route === undefined ? '' : ` ${route}`} behind ${middleware}.`),
  );
}

/** A session proof that opened the route: its guard (`undefined`: the app), its middleware, and the user it is of, `undefined` once it is nobody's. */
interface SessionProof {
  readonly guard: string | undefined;
  readonly by: string;
  readonly whose: () => object | undefined | Promise<object | undefined>;
}

// Identity first: an id that is neither a string nor a number must not fail a user compared with itself.
const sameUser = (a: object, b: object): boolean => a === b || String(idOf(a)) === String(idOf(b));

/** One text for both orders. It names no id, token or path. */
const refuseProof = ({ guard, by }: SessionProof): never => {
  const call = guard === undefined ? by : `${by} of the guard '${guard}'`;
  const token = guard === undefined ? "authenticate('api')" : 'authenticateToken()';
  // Unqualified, `authenticate()` reads as the app's.
  const alone =
    guard === undefined ? `authenticate() without ${token}` : "the guard's authenticate() without its authenticateToken()";

  return refuse(
    `${call} let the browser session through, but that does not count for the user of the token that ${token} read: the session is not signed in as that user, or its sign-in or confirmation ended on this request. A password, a second factor or a confirmed address counts only for the user it belongs to. Authenticate the route with the session alone (${alone}), or take ${by} off it.`,
  );
};

/** The part of a route definition the label of {@link RequestGuard.describeRoute} reads. */
type ServedRoute = LabeledRoute;

/**
 * The guard a request's route acts for, set by the first middleware that signs a user in or checks one (`authenticate()` stamps
 * `web`, `authenticate('api')` `api`, a package guard's `authenticate()` its own name) and read by every middleware and the `Gate`
 * after it. Whoever reads it decides on the stamp, so a sudo window or a policy of one guard never opens a route of another; a package guard's
 * confirmation also asks whether its own `authenticate()` has run, as the router sets the stamp before any middleware does.
 *
 * @internal
 */
export class RequestGuard {
  #name: string | undefined;
  /** The guard whose `authenticate()` has actually run on this request: the stamp is known before it, so it cannot say. */
  #authenticated: string | undefined;
  /** The guard whose `authenticateToken()` has run: a token proves no password and no second factor of a session. */
  #tokenAuthenticated: string | undefined;
  /** The guard whose `authenticateToken()` is reading the token or has read it: not set any more once it answered 401. */
  #tokenReading: string | undefined;
  /** The guard whose token middleware is on the route's list (`api` for the app's `authenticate('api')`): known before any middleware runs. */
  #tokenRoute: string | undefined;
  /** The package guards whose policies judged the session's user on this request. */
  readonly #sessionJudged = new Set<string>();
  /** The guards whose policies decided on this request while the route had no stamp. */
  readonly #judged = new Set<string>();
  /** The session users the app's policies judged on this request. */
  readonly #appJudged = new Set<object>();
  /** The session proofs that passed on this request. */
  readonly #proofs = new Set<SessionProof>();
  /** The users of the tokens read on this request, each once the proofs of its guard were compared with it. */
  readonly #tokenUsers = new Set<{ readonly guard: string | undefined; readonly user: object }>();
  #served: ServedRoute | undefined;

  // The container builds a class nobody bound, on its own and for every caller: a gate and a middleware would each get an empty stamp and
  // every check would open. So only `bindRequestGuard()` can make one, and an unbound `RequestGuard` fails where it is asked for.
  constructor() {
    if (!making)
      throw new TypeError(
        'RequestGuard is made by the container binding of the auth package only: register AuthServiceProvider (or a package guard) to bind it.',
      );
  }

  /** The route the router dispatched this request to; only the declared route is ever described, never the request's own path or query. */
  served(route: ServedRoute): void {
    this.#served = route;
  }

  /**
   * The served route as the code declares it (methods, pattern with secrets masked, name), or `undefined` outside a request. Never the
   * request's path, query or parameters: an error message reaches logs and reporters, and those can carry tokens.
   */
  describeRoute(): string | undefined {
    return this.#served === undefined ? undefined : routeLabel(this.#served);
  }

  /** The guard of the route, or `undefined` while no middleware has named one. */
  get name(): string | undefined {
    return this.#name;
  }

  /**
   * A middleware of `guard` that signs in or checks a user names it as the route's guard. Two package guards, or a package guard and the
   * app's, on one route are error A9; the app's two guards (`web`, `api`) may follow each other. So is a guard that a policy has already
   * judged for on this route (see {@link RequestGuard.admit}): the controller must not act for a user other than the one the policy saw.
   */
  claim(guard: string, by: string): void {
    const current = this.#name;

    if (current !== undefined && !compatible(current, guard)) {
      refuse(
        `${by} acts for the guard '${guard}', but an earlier middleware of this route acts for '${current}': a route belongs to one guard.`,
      );
    }

    for (const judged of this.#judged) {
      if (!compatible(judged, guard))
        refuse(
          `${by} acts for the guard '${guard}', but a policy of '${judged}' decided on this request before it: a route belongs to one guard.`,
        );
    }

    this.#name = guard;
  }

  /** The guard the router found in the route's middleware list, before its first middleware runs: {@link RequestGuard.claim} by the route itself. */
  stamp(guard: string): void {
    this.claim(guard, 'The middleware of this route');
  }

  /** The app's middleware: A9 on a route that belongs to a package guard; on a route with no guard yet it takes the app's, so a later package middleware cannot mix in. */
  requireApp(by: string): void {
    const current = this.#name;

    if (current !== undefined && !isApp(current)) {
      refuse(
        `${by} asks the app's guard, but this route belongs to the guard '${current}': use the middleware of '${current}' (its sign-in, password confirmation and second factor are not the app's).`,
      );
    }

    for (const judged of this.#judged) {
      if (!isApp(judged))
        refuse(
          `${by} asks the app's guard, but a policy of '${judged}' decided on this request before it: a route belongs to one guard.`,
        );
    }

    this.#name ??= 'web';
  }

  /**
   * Whether the route is `guard`'s: the app's guard also owns a route no middleware named (nothing is claimed), a package guard only its own.
   * Reads the stamp, never sets it.
   */
  servesGuard(guard: string): boolean {
    const current = this.#name;

    return isApp(guard) ? current === undefined || isApp(current) : current === guard;
  }

  /**
   * Whether a policy of `policyGuard` may decide on this request. On a route with a stamp only a policy of that guard may (`web` and
   * `api` count as one); another one gets no, never yes. On a route without a stamp every policy may, and the guard is noted: a middleware
   * that names an incompatible guard afterwards is A9 ({@link RequestGuard.claim}).
   */
  admit(policyGuard: string): boolean {
    const current = this.#name;

    if (current !== undefined) return compatible(current, policyGuard);
    this.#judged.add(policyGuard);

    return true;
  }

  /** `guard`'s `authenticate()` runs now: what {@link RequestGuard.requireGuard} asks for. */
  authenticated(guard: string): void {
    this.#authenticated = guard;
  }

  /** The route's list has `guard`'s token middleware (`api` for the app's `authenticate('api')`): until it has run, a policy of that guard has no user to judge. */
  tokenRoute(guard: string): void {
    this.#tokenRoute = guard;
  }

  /** The guard whose token route this is, or `undefined`. */
  get tokenRouteGuard(): string | undefined {
    return this.#tokenRoute;
  }

  /** The guard whose token is being read or has been read, or `undefined`: a policy of that guard has no session user to judge. */
  get tokenReadingGuard(): string | undefined {
    return this.#tokenReading;
  }

  /** `guard`'s `authenticateToken()` answers 401: whoever goes on acts for the session again. */
  tokenRefused(guard: string): void {
    if (this.#tokenReading === guard) this.#tokenReading = undefined;
  }

  /** A policy of `guard` judged that guard's session user on this request: a token that authenticates afterwards would act as someone else. */
  sessionJudged(guard: string): void {
    this.#sessionJudged.add(guard);
  }

  /** `guard`'s `authenticateToken()` runs now. A9 when a policy of the guard has judged the session's user before it. It does not count as {@link RequestGuard.authenticated}: the session's proofs are not the token's. */
  tokenAuthenticated(guard: string): void {
    if (this.#sessionJudged.has(guard))
      refuse(
        `authenticateToken() of the guard '${guard}' runs after a policy of '${guard}' judged the session's user on this request: the token's user may be someone else.`,
      );
    this.#tokenAuthenticated = guard;
    this.#tokenReading = guard;
  }

  /** A policy of the app judged the session's user on this request. */
  appSessionJudged(user: object): void {
    this.#appJudged.add(user);
  }

  /** The app's token middleware found `user`. A9 when a policy of the app has judged another user's session before it; the same user passes. */
  appTokenAuthenticated(user: object): void {
    for (const judged of this.#appJudged) {
      if (!sameUser(judged, user))
        refuse(
          "authenticate('api') runs after a policy of the app judged the session's user on this request, and the token belongs to another user.",
        );
    }
  }

  /**
   * A session proof of `guard` (`undefined`: the app) is about to open the route: its middleware `by`, and `whose` it is. A9 when a
   * token of the same guard is another user's. `false` when the proof turns out to be nobody's: the middleware then refuses as without
   * it. Before a token is read it only notes the proof, for {@link RequestGuard.tokenRead}.
   */
  async proofPassed(guard: string | undefined, by: string, whose: SessionProof['whose']): Promise<boolean> {
    const proof: SessionProof = { guard, by, whose };

    // Noted before anything is awaited, so that a token read meanwhile compares it.
    this.#proofs.add(proof);

    if (![...this.#tokenUsers].some((owner) => owner.guard === guard)) return true;
    const user = await whose();

    if (user === undefined) {
      this.#proofs.delete(proof);

      return false;
    }

    for (const owner of this.#tokenUsers) if (owner.guard === guard && !sameUser(user, owner.user)) refuseProof(proof);

    return true;
  }

  /** The token middleware of `guard` found `user`: A9 unless every session proof of the guard that has passed is this user's. */
  async tokenRead(guard: string | undefined, user: object): Promise<void> {
    // The loop walks the live set, so a proof noted during an `await` is visited too, and one noted after the last visit sees
    // `#tokenUsers`, which is extended with no `await` in between. No proof falls through.
    for (const proof of this.#proofs) {
      if (proof.guard !== guard) continue;
      const proven = await proof.whose();

      // A proof that is nobody's by now cannot be judged: refused.
      if (proven === undefined || !sameUser(proven, user)) refuseProof(proof);
    }

    this.#tokenUsers.add({ guard, user });
  }

  /** A package guard's middleware that needs a user already checked: A9 unless that guard's own `authenticate()` has run before it (the stamp alone is set ahead of every middleware), and always after its `authenticateToken()`. */
  requireGuard(guard: string, by: string): void {
    const current = this.#name;

    // First: whatever else ran, a request a token authenticated never reads the browser session's window or factor.
    if (this.#tokenAuthenticated === guard)
      refuse(
        `${by} of the guard '${guard}' runs after its authenticateToken(): a token proves no password or second factor of a session.`,
      );
    if (current === guard && this.#authenticated === guard) return;
    if (current === guard)
      refuse(`${by} of the guard '${guard}' needs the guard's authenticate() before it: it has not run on this request yet.`);
    if (current === undefined)
      refuse(`${by} of the guard '${guard}' needs the guard's authenticate() before it: this route belongs to no guard yet.`);
    refuse(`${by} acts for the guard '${guard}', but this route belongs to '${current}': a route belongs to one guard.`);
  }
}

export function makeRequestGuard(): RequestGuard {
  making = true;
  try {
    return new RequestGuard();
  } finally {
    making = false;
  }
}
