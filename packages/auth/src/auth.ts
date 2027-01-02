import { setTimeout as sleep } from 'node:timers/promises';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  afterCommit,
  Clock,
  durationToSeconds,
  err,
  EventDispatcher,
  Logger,
  ok,
  type Duration,
  type Result,
} from '@marmeon/core';
import { logQuietly } from './quiet-log.ts';
import { afterTransactionEnds, withCode } from '@marmeon/core/internal';
import { ClientHistory, ClientInfo } from '@marmeon/http';
import { CookieJar } from '@marmeon/router';
import { Session, SessionConfig } from '@marmeon/session';
import { sessionScope } from '@marmeon/session/internal';
import {
  ANNOUNCE_ENDED,
  missingSessionKeyMethod,
  notABoolean,
  passwordHashWritten,
  rotateSessionKey,
} from './account-sessions.ts';
import { CLOCK_SKEW_SECONDS } from './clock-skew.ts';
import { APP_GUARD_NAMES } from './guard-names.ts';
import { CONFIRM_REAUTHENTICATED, PROOF_MAX_AGE_MS, takeProof, type ReauthenticationProof } from './reauthentication.ts';
import {
  SignInFailed,
  SignInLockedOut,
  SignedIn,
  MAX_USER_AGENT,
  SignedOut,
  PasswordChanged,
  RememberTokenReused,
  type SignInVia,
} from './events.ts';
import { Hasher } from './hashing.ts';
import { missingMiddleware, RequestGuard } from './guard-stamp.ts';
import {
  changeSignIn,
  noteActed,
  PENDING_ENDS_KEY,
  readAuth,
  writeAuth,
  type AuthSessionKeys,
  type PendingSecondFactor,
  type PendingSignInEnd,
  type SignInChange,
  type SignInValues,
} from './session-keys.ts';
import { dispatchForGuard, GuardContext } from './guard-context.ts';
import type { GuardNames } from './guard-names.ts';
import type { DeviceCookie } from './sign-in-throttle.ts';
import { AccountClaimLost } from './new-password.ts';
import {
  clearGuardPasswordCheck,
  guardPasswordCheckScope,
  takeGuardPasswordCheck,
  type PasswordCheckError,
  type PasswordCheckScope,
} from './password-throttle.ts';
import { describeDevice } from './device.ts';
import type { SignIn } from './sign-ins.ts';
import type { SecondFactor } from './two-factor/state.ts';
import { assertSignInFinder, idOf, type AuthUser, type AuthUserId, type Credentials } from './user.ts';
import { RateLimiter } from '@marmeon/cache';

export { AUTH_SESSION_KEYS, type PendingSecondFactor } from './session-keys.ts';

/** A sign-in row this request made, and the remember-me token it issued with it (the cookie value), if any. */
type MadeSignIn = { readonly userId: AuthUserId; readonly id: string; token?: string };

/** How long a correct password waits for the second factor, in seconds. */
export const PENDING_SECONDS = 300;

/** Reads the pending state (package-internal, for `TwoFactor`): the account it names, and how often a factor failed. `undefined` when none waits or it ran out. */
export const READ_PENDING = Symbol('marmeon.auth.readPending');

/** Describes the route this request is served by, for the missing-middleware errors of `Passkeys`, `TwoFactor` and `EmailChange` (package-internal). */
export const SERVED_ROUTE = Symbol('marmeon.auth.servedRoute');

/**
 * The route `auth` serves, for a missing-middleware error. Never throws: an `Auth` that cannot describe its route (a hand-built one) gives
 * `undefined`, so the refusal is thrown without the label instead of being lost.
 */
export function servedRouteOf(auth: Auth): string | undefined {
  try {
    return auth[SERVED_ROUTE]();
  } catch {
    return undefined;
  }
}

/**
 * Checks this session against the account, in the transaction of the caller. Shared with other packages through `@marmeon/auth/internal`:
 * `TwoFactor.confirm()`, `Passkeys.register()` and `SocialAccounts.link()` call it as the first step of the transaction that stores what
 * the caller adds to the account (a factor, a provider link). `false` refuses; the caller rolls back and runs `ACCOUNT_STILL_CLAIMED`.
 */
export const CLAIM_ACCOUNT = Symbol('marmeon.auth.claimAccount');

/**
 * The check of `CLAIM_ACCOUNT` without the lock: runs after every commit of what the caller stored (a provider whose compare-and-set takes no lock
 * needs it), and after a rollback that `CLAIM_ACCOUNT` asked for. `false`: the session ended meanwhile and is signed out; the
 * caller takes out what it stored. When the check after a commit throws, the caller takes it out as well and rethrows that error.
 * It assumes the caller's transaction was the outermost one. Shared through `@marmeon/auth/internal`
 * as `CLAIM_ACCOUNT` is.
 */
export const ACCOUNT_STILL_CLAIMED = Symbol('marmeon.auth.accountStillClaimed');

/** The session key of the account this request verified (package-internal): `string` (a verified sign-in always has one; `null` only defensively). Throws without a verified sign-in. */
export const VERIFIED_SESSION_KEY = Symbol('marmeon.auth.verifiedSessionKey');

/**
 * Takes the remember-me token off the sign-in of this session (package-internal): the factor that was just turned on makes this
 * device's token one that never proved it. The session and its row stay; the caller removes the cookie.
 */
export const DROP_REMEMBER_TOKEN = Symbol('marmeon.auth.dropRememberToken');

/** Counts a wrong second factor against the pending sign-in (package-internal): the failures so far, or `undefined` without one. The fifth drops it. */
export const RECORD_PENDING_FAILURE = Symbol('marmeon.auth.recordPendingFailure');

/**
 * Signs in an account whose passkey was just verified, without a password (package-internal, for the passkeys service): the passkey
 * with user verification is possession and inherence at once, so the session counts as having passed a second factor.
 */
export const SIGN_IN_VERIFIED = Symbol('marmeon.auth.signInVerified');

/**
 * `Auth.signIn()` while a check of the caller holds (package-internal, for a provider sign-in): a refused sign-in leaves no event,
 * sign-in row or cleared count.
 */
export const SIGN_IN_WHILE = Symbol('marmeon.auth.signInWhile');

const DROP_EXPIRED = Symbol('marmeon.auth.dropExpired');

/** How many ended sign-ins a session holds while the sign-in store refuses to delete them; the oldest goes first (and is logged). */
const MAX_PENDING_ENDS = 8;

/** Whether two account ids are the same, compared in constant time. */
const sameId = (a: string, b: string): boolean =>
  timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

const SIGN_IN_VIA: readonly unknown[] = Object.keys({ attempt: true, app: true, remember: true, passkey: true } satisfies Record<
  SignInVia,
  true
>);

/** Wrong second factors a pending sign-in survives: the fifth ends it, and the password has to be typed again. */
export const PENDING_MAX_FAILURES = 5;

/** What {@link READ_PENDING} hands out. */
export interface PendingView {
  readonly userId: AuthUserId;
  readonly factors: readonly SecondFactor[];
  readonly failures: number;
  readonly remember: boolean;
}

/** The way into the sign-in after the second factor — a package-internal key, so only `TwoFactor` can finish a pending sign-in. */
export const COMPLETE_PENDING = Symbol('marmeon.auth.completePending');

/**
 * Why `attempt()` did not sign anybody in. `two-factor-required` is no failure: the password was right, and the sign-in waits for a
 * factor (`auth.pendingSecondFactor()`). `throttled` checked nothing: `retryAfterSeconds` until the minute of this client and identifier
 * is free again, or, with `account: true`, the account's daily ceiling — then waiting does not help, the way out is a password reset or
 * a passkey.
 */
export type AttemptError =
  | { readonly kind: 'invalid-credentials' }
  | { readonly kind: 'two-factor-required'; readonly factors: readonly SecondFactor[] }
  | { readonly kind: 'throttled'; readonly retryAfterSeconds: number; readonly account?: true };

declare module '@marmeon/cache' {
  interface LimiterContext {
    /** The signed-in user, when `authenticate()` runs before `throttle()` on the route — else `undefined`. */
    readonly user?: AuthUser | undefined;
  }
}

export interface SignInOptions {
  /** Keeps this browser signed in for up to `AUTH_REMEMBER_DAYS` days without the password — a convenience, not a proof. See `docs/authentication.md#remember-me`. */
  readonly remember?: boolean;
  /**
   * The client's address for the `SignedIn` event (for "a new sign-in" notices, audit logs). Default: the request's (`ClientInfo`,
   * through `SERVER_TRUSTED_PROXIES` like `ctx.ip`) — pass it only to say something else.
   */
  readonly ip?: string | undefined;
  /** The browser's `User-Agent` header for the `SignedIn` event — default: the request's, like `ip`. */
  readonly userAgent?: string | undefined;
}

/** The longest a failed sign-in is padded to, whatever the hasher says. */
export const MAX_FLOOR_MS = 10_000;

/** What `Hasher.failureFloorMs()` answered, as the time to pad to: refused unless a finite number of 0 or more, and never above {@link MAX_FLOOR_MS}. */
export function paddedTo(floor: unknown): number {
  if (typeof floor !== 'number' || !Number.isFinite(floor) || floor < 0) {
    throw new Error(
      withCode(
        'A6',
        `Hasher.failureFloorMs() must answer a finite number of milliseconds, 0 or more; it answered ${String(floor)}.`,
      ),
    );
  }

  // A hasher that counts seconds instead of milliseconds would hold every failed sign-in for minutes: a lever for anyone sending wrong passwords.
  return Math.min(floor, MAX_FLOOR_MS);
}

/**
 * Who is signed in — for this request (scoped, injected like the `Session`). The session guard of
 * the `web` group: sign in with `attempt`/`signIn`, out with `signOut`, ask with `user`/`check`/`id`.
 *
 * ```ts
 * const signedIn = await this.#auth.attempt(ctx.body.email, ctx.body.password, { remember: ctx.body.remember });
 * if (!signedIn.ok) throw new ValidationError({ email: ['These credentials do not match our records.'] });
 * ```
 */
export class Auth {
  readonly #guard: GuardContext;
  readonly #keys: GuardNames['session'];
  readonly #session: Session;
  readonly #hasher: Hasher;
  readonly #events: EventDispatcher;
  readonly #cookies: CookieJar;
  readonly #sessionConfig: SessionConfig;
  readonly #rememberCookie: string;
  /** The remember-me cookie value this request queued last: what a row that ends must not leave behind in the response. */
  #queuedRemember: string | undefined;
  readonly #logger: Logger;
  readonly #history: ClientHistory;
  readonly #request: ClientInfo;
  readonly #route: RequestGuard;
  readonly #clock: Clock;
  readonly #limiter: RateLimiter;
  #user: Promise<AuthUser | undefined> | undefined;
  /**
   * The credentials this request checked its session against (`#resolve`) or signed in with (`#completeSignIn`).
   * Invariant: a new fingerprint of this session is built from these, never from a fresh `findById()`. If somebody else changes the
   * account in between (`AccountSessions.end()`), the fingerprint no longer matches at the next request and the session ends; a fresh
   * read would bind it to the new state and let it survive. A device cookie is signed over these for the same reason (`deviceCookie()`).
   */
  #verified: Credentials | undefined;

  /** @internal Built by the container. */
  constructor(
    guard: GuardContext,
    session: Session,
    hasher: Hasher,
    events: EventDispatcher,
    cookies: CookieJar,
    sessionConfig: SessionConfig,
    logger: Logger,
    history: ClientHistory,
    request: ClientInfo,
    clock: Clock,
    limiter: RateLimiter,
    route: RequestGuard,
  ) {
    this.#guard = guard;
    // Looked up now: an app without a `UserProvider` hears it at the first request that asks who is signed in, a guest's included.
    guard.users();
    this.#keys = guard.names.session;
    this.#limiter = limiter;
    this.#session = session;
    this.#hasher = hasher;
    this.#events = events;
    this.#cookies = cookies;
    this.#sessionConfig = sessionConfig;
    this.#rememberCookie = guard.names.rememberCookie(guard.settings, sessionConfig);
    this.#logger = logger;
    this.#history = history;
    this.#request = request;
    this.#route = route;
    this.#clock = clock;
  }

  /**
   * Whether the route of this request belongs to this guard's users: the app's Auth also says yes on a route no middleware gave a guard;
   * a package guard's only on its own routes. The answer is the route list's until a guard's middleware has run: one that another
   * middleware calls names its guard only then, so ask again where it matters. See `docs/authentication.md#whose-route-a-request-is-on`.
   */
  ownsRoute(): boolean {
    return this.#route.servesGuard(this.#guard.names.name);
  }

  #read(key: keyof AuthSessionKeys): unknown {
    return readAuth(this.#session, key, this.#guard.names);
  }

  #write<K extends keyof AuthSessionKeys>(key: K, value: AuthSessionKeys[K], completes = true): void {
    writeAuth(this.#session, key, value, this.#guard.names, completes);
  }

  #change<C extends SignInChange>(change: C, values: () => SignInValues<C>): void {
    changeSignIn(this.#session, change, this.#guard.names, values);
  }

  /** This request knows nobody any more. */
  #forgetUser(): void {
    this.#user = Promise.resolve(undefined);
    this.#verified = undefined;
  }

  /** Dispatches what the guard makes of `event`: the app's own event for the app, the guard's own class for a package guard. */
  async #emit(event: object): Promise<void> {
    await dispatchForGuard(this.#guard, this.#events, event);
  }

  /**
   * Checks the credentials and signs the user in: `ok` with the user, or an `err` — `invalid-credentials`, or `two-factor-required`
   * when the password was right but the account has a second factor (see {@link TwoFactorState}). Then nobody is signed in: the
   * session waits for the factor (`pendingSecondFactor()`), and an app that does not handle that case shows a failed sign-in at worst.
   * See `docs/errors.md#results`. There is one kind for an unknown identifier, a wrong password and an
   * account without a password alike — in the same time (`dummyVerify`), so neither the answer nor its duration
   * tells which addresses have an account. An account without a session key gets one (`updateSessionKey(id, key, null)`) before it is signed in. Rehashes the password when the costs changed — only over the hash it verified (see `UserProvider.updatePasswordHash()`); a reset that landed meanwhile makes it `invalid-credentials`. Both `findForSignIn()` and `findById()` must
   * hand back `sessionKey` when the account has one; a provider that returns it from only one makes `attempt()` throw.
   */
  async attempt(identifier: string, password: string, options: SignInOptions = {}): Promise<Result<AuthUser, AttemptError>> {
    // A hasher without failureFloorMs() (JavaScript, a cast) would let the response time tell which addresses have an account.
    if (typeof this.#hasher.failureFloorMs !== 'function') {
      throw new Error(
        withCode(
          'A6',
          'The Hasher needs failureFloorMs(): the time a failed sign-in is padded to, in milliseconds (0 gives up the padding). See docs/hashing.md#making-and-checking-hashes.',
        ),
      );
    }

    assertSignInFinder(this.#guard.users());
    const ip = options.ip ?? this.#request.ip;
    // Counted BEFORE anything is read or checked (see `SignInThrottle.takeClient()`).
    const wait = await this.#guard.signInThrottle.takeClient(identifier, ip);

    if (wait !== undefined) {
      await this.#emit(new SignInLockedOut(identifier, ip, 'client'));

      return err({ kind: 'throttled', retryAfterSeconds: wait });
    }

    const started = performance.now();
    const found = await this.#guard.users().findForSignIn(identifier);
    // The account's own ceiling, whichever clients the guesses come from, counted before the password is checked. Past it nothing is
    // checked — the right password included — and an unknown identifier gets the same answer and does the same work.
    // The one exception is the owner's own browser: a valid device cookie for exactly this account counts on a limit of its own instead.
    // A cookie that does not fit (none, forged, expired, of another account, from before a new key, or an unknown account) takes the
    // same path as no cookie, and the answer does not tell which it was.
    const device =
      found && this.#guard.signInThrottle.deviceNonce(this.#cookies.get(this.#guard.signInThrottle.deviceCookieName), found);
    const held =
      device !== undefined && (await this.#guard.signInThrottle.takeDevice(device))
        ? undefined
        : await this.#guard.signInThrottle.takeAccount(identifier, found === undefined ? undefined : idOf(found.user));

    if (held !== undefined) {
      if (held.first) await this.#emit(new SignInLockedOut(identifier, ip, 'account'));
      // Padded like a wrong password: the refusal is no faster than a check, and an unknown account costs the same.
      await this.#padFailure(started);

      return err({ kind: 'throttled', retryAfterSeconds: held.retryAfterSeconds, account: true as const });
    }

    const credentials = await this.#check(identifier, password, found, started);

    if (!credentials) return err({ kind: 'invalid-credentials' });
    // The fingerprint from the account as findById() sees it — what every later request compares with (the session key included).
    const current = await this.#credentials(credentials.user);

    // Only what was verified is bound (see `#verified`). A reset, a password change or an ending (each writes a new key) that committed during the slow
    // check changed the account since; the request cannot tell that from a wrong password, and a new attempt checks the new state.
    if (!(await this.#sameAccount(identifier, credentials, current))) {
      await this.#emit(new SignInFailed(identifier, credentials.user));

      return err({ kind: 'invalid-credentials' });
    }

    // An account without a session key gets one first: a binding over none could not be told apart from one of a deleted account. A key
    // written meanwhile by another request is the same race as a change during the check.
    const keyed = await this.#withSessionKey(current, 'auth.attempt()');

    if (!keyed) {
      await this.#emit(new SignInFailed(identifier, credentials.user));

      return err({ kind: 'invalid-credentials' });
    }

    // The password was right: the minute of this client starts over (the account's count is cleared by the sign-in, or below when a factor holds it).
    await this.#guard.signInThrottle.clearClient(identifier, ip);
    // The one fork for every password sign-in: an account with a factor is never signed in here, whatever the caller does with the err.
    const factors = await this.#passwordSignIn(keyed, options, 'attempt');

    if (factors.length > 0) {
      await this.#guard.signInThrottle.clearAccount(idOf(keyed.user));

      return err({ kind: 'two-factor-required', factors });
    }

    this.#write('confirmedAt', this.#now()); // the password was just typed
    this.#write('typedPassword', true);

    return ok(credentials.user);
  }

  /**
   * The device cookie for the signed-in user's browser, to set after `attempt()` signed it in with the password (`ctx.cookies.set(cookie.name,
   * cookie.value, cookie.options)`): it keeps the owner's browser past the account's daily ceiling of password sign-ins, on a limit of its
   * own. It is signed over the session key this request was checked against or wrote, so a key replaced elsewhere leaves it worthless.
   * `undefined` when `AUTH_DEVICE_COOKIE_DAYS` is `0` or nobody is signed in. See `docs/authentication.md#limits-on-password-sign-ins`.
   */
  async deviceCookie(): Promise<DeviceCookie | undefined> {
    const user = await this.user();

    return user && this.#guard.signInThrottle.issueDevice(this.#requireVerified());
  }

  /**
   * Signs `user` in (after registration, say): new session id and CSRF token, fingerprint of the account's id and current session key. `'signed-in'`, or
   * `'two-factor-required'` for an account with a second factor — then nobody is signed in, exactly as with `attempt()`. For a new
   * authentication only: called in a request that is signed in already, it reads the account anew and binds the session to it. An account without a
   * session key gets one (`updateSessionKey(id, key, null)`) before it is signed in.
   */
  async signIn(user: AuthUser, options: SignInOptions = {}): Promise<'signed-in' | 'two-factor-required'> {
    const factors = await this.#passwordSignIn(await this.#bindable(user), options, 'app');

    return factors.length > 0 ? 'two-factor-required' : 'signed-in';
  }

  /**
   * @internal
   * `signIn()`, asking `stillHolds` before the session is signed in and, unless a second factor holds the sign-in, again before it stands.
   * `false` is `'refused'` with no sign-in, sign-in row, event, cleared count or waiting second factor; a throw of `stillHolds`
   * propagates, equally without them (a session key the account got first stays). Unlinking or another change after the last answer
   * ends neither the session nor a sign-in that waits for its second factor. Only an answer of exactly `true` holds.
   * The caller has checked that nobody is signed in: a refusal of the second check has already replaced an earlier sign-in of this session.
   * Invariant: the credentials are read BEFORE the check and those are bound, so a password reset or an ending that lands after the
   * check rotates the key, and the session no longer fits at its next request. Do not reorder. (It takes a `UserProvider` that writes
   * in the transaction of the reset: with one that does not, the new key is readable before what the reset removes is gone.)
   */
  async [SIGN_IN_WHILE](
    user: AuthUser,
    stillHolds: () => Promise<boolean>,
  ): Promise<'signed-in' | 'two-factor-required' | 'refused'> {
    // Without a check this would be a plain `signIn()`.
    if (typeof stillHolds !== 'function') throw new TypeError('auth[SIGN_IN_WHILE]() needs a check to ask.');
    const factors = await this.#passwordSignIn(await this.#bindable(user), {}, 'app', stillHolds);

    if (factors === 'refused') return 'refused';

    return factors.length > 0 ? 'two-factor-required' : 'signed-in';
  }

  /** The account as a sign-in of the app's binds it: read now, with a session key. */
  async #bindable(user: AuthUser): Promise<Credentials> {
    const read = await this.#credentials(user);

    // A key written meanwhile by another request wins: the app vouches for the user now, so the account is read once more and bound as it stands.
    return (await this.#withSessionKey(read, 'auth.signIn()')) ?? (await this.#credentials(user));
  }

  /** The factors a sign-in waits for, or `undefined` when none waits (or it ran out). The waiting account is not signed in: `user()` is `undefined`. */
  pendingSecondFactor(): { readonly factors: readonly SecondFactor[] } | undefined {
    const pending = this.#pending();

    return pending === undefined ? undefined : { factors: pending.factors };
  }

  /** @internal */
  [SERVED_ROUTE](): string | undefined {
    return this.#route.describeRoute();
  }

  /**
   * @internal
   * The waiting sign-in, if it is still good: `undefined` without one, `'expired'` when it ran out or its account is gone or changed its
   * password or session key since the password step (it is dropped then). Checked here, before any factor is looked at.
   */
  async [READ_PENDING](): Promise<PendingView | 'expired' | undefined> {
    const pending = this.#pending();

    if (pending === undefined)
      return this.#session.started && this.#session.has(this.#keys.pending) ? this[DROP_EXPIRED]() : undefined;
    const found = await this.#guard.users().findById(pending.id as never);

    if (!found || !this.#guard.fingerprints.matches(pending.fingerprint, found)) return this[DROP_EXPIRED]();

    return { userId: pending.id as AuthUserId, factors: pending.factors, failures: pending.failures, remember: pending.remember };
  }

  /** @internal */
  [DROP_EXPIRED](): 'expired' {
    this.#session.forget(this.#keys.pending);

    return 'expired';
  }

  /** @internal */
  [RECORD_PENDING_FAILURE](): number | undefined {
    const pending = this.#pending();

    if (pending === undefined) return undefined;
    const failures = pending.failures + 1;

    if (failures >= PENDING_MAX_FAILURES) this.#session.forget(this.#keys.pending);
    else this.#write('pending', { ...pending, failures });

    return failures;
  }

  /**
   * @internal
   * Finishes a pending sign-in after the second factor of `verifiedUserId` was proven — package-internal (`TwoFactor` calls it). Checks it
   * again: `no-challenge` without a pending sign-in, `expired` when it ran out, belongs to another account than the one that proved a
   * factor, or the account is gone or changed its password or session key since the password step (the pending state is dropped then).
   * Invariant: a factor proves the account it was checked for, never the one the session happens to wait for.
   */
  async [COMPLETE_PENDING](
    verifiedUserId: AuthUserId | string | number,
  ): Promise<Result<AuthUser, { readonly kind: 'no-challenge' } | { readonly kind: 'expired' }>> {
    const pending = this.#pending();

    if (pending === undefined) {
      const stale = this.#session.started && this.#session.has(this.#keys.pending);

      if (stale) this.#session.forget(this.#keys.pending);

      return err({ kind: stale ? 'expired' : 'no-challenge' });
    }

    this.#session.forget(this.#keys.pending);
    if (String(pending.id) !== String(verifiedUserId)) return err({ kind: 'expired' });
    const found = await this.#guard.users().findById(pending.id as never);

    if (!found || !this.#guard.fingerprints.matches(pending.fingerprint, found)) return err({ kind: 'expired' });
    await (await this.#completeSignIn(found, { remember: pending.remember }, pending.via)).stand();
    // Only a typed password confirms, dated when it was typed. The sign-in starts then too, so the confirmation stays inside it (`passwordRecentlyConfirmed`).
    if (pending.via === 'attempt' && typeof pending.typedAt === 'number') {
      this.#write('signedInAt', pending.typedAt);
      this.#write('confirmedAt', pending.typedAt);
      this.#write('typedPassword', true);
    }

    this.#write('twoFactorAt', this.#now());

    return ok(found.user);
  }

  /**
   * @internal
   * Signs in `verifiedUserId`, whose passkey was just checked for a passwordless sign-in. New session id and CSRF token as at any sign-in; a
   * password sign-in that waits for a factor is dropped. `expired` when the account is gone. The password was not typed, so the session
   * counts as a fresh confirmation instead: the passkey with user verification is the proof `confirmedPassword()` asks for.
   * Invariant: the caller has proven a passkey of exactly this account, with user verification, a challenge used once.
   * `checkedAgainst` is the account as the caller read it before it verified the assertion: only that state is bound (see `#verified`).
   * A fresh read that no longer fits it — a reset, a new key or an ending landed meanwhile — is `expired`, as at `attempt()`.
   * `stillHolds` is the caller's last check, asked after the session key is written and before anything is signed in: `false` is
   * `expired` with nothing written (no sign-in, no event, no cleared count); a throw leaves nothing signed in either.
   */
  async [SIGN_IN_VERIFIED](
    verifiedUserId: AuthUserId | string | number,
    options: { readonly remember?: boolean } = {},
    checkedAgainst?: Credentials,
    stillHolds?: () => Promise<boolean>,
  ): Promise<Result<AuthUser, { readonly kind: 'expired' }>> {
    const found = await this.#guard.users().findById(verifiedUserId as never);

    if (!found) return err({ kind: 'expired' });
    if (checkedAgainst !== undefined && !this.#guard.fingerprints.sameState(found, checkedAgainst))
      return err({ kind: 'expired' });
    const keyed = await this.#withSessionKey(checkedAgainst ?? found, 'Passkeys.signIn()');

    if (!keyed) return err({ kind: 'expired' });
    if (stillHolds !== undefined && (await stillHolds()) !== true) return err({ kind: 'expired' });
    await (await this.#completeSignIn(keyed, { remember: options.remember === true }, 'passkey')).stand();
    this.#write('confirmedAt', this.#now());
    this.#write('twoFactorAt', this.#now());

    return ok(found.user);
  }

  /**
   * Signs out on this device: the session's data, id and CSRF token are all replaced, the remember-me token is dropped.
   * The browser loads the next page fully (its in-memory pages are gone) and clears the site's storage
   * (`Clear-Site-Data: "storage"`; signed-in answers are `no-store`, so the HTTP cache holds none of them) — see `ClientHistory`; an app that keeps something in
   * the browser's storage across a sign-out takes that back with `history.clear({ siteData: false })` after `signOut()`.
   * `SignedOut` is dispatched after the route, once the store has destroyed the old session (`docs/authentication.md#events`).
   * A token the sign-in store cannot remove is thrown after all of that; a row it cannot delete is logged. The row is ended by a later
   * request of this browser that looks up the user (`docs/authentication.md#signing-out`).
   */
  async signOut(): Promise<void> {
    const user = await this.user();
    const signIn = this.#ownSignIn();

    try {
      await this.#forgetDevice();
    } finally {
      // The row first: a sign-out whose session write is refused still ends it, and the session's sign-in is refused at the next request.
      await this.#endSignIn(signIn);
      // Before anything that can throw (a session that is saved already refuses the writes below): this request knows nobody any more.
      this.#forgetUser();
      // A token that could not be removed must not sign this browser in again: its cookie goes and so does its row (which ends the token).
      if (this.#cookies.get(this.#rememberCookie) !== undefined) this.#cookies.delete(this.#rememberCookie);
      // Signed out whatever the stores do: a failing store must not keep the user signed in.
      this.#invalidate();
      // Heard once the store destroyed the signed-in session, also when writing the new one then fails or the token store failed; never while it is still stored.
      if (user) this.#session.afterEnd(() => this.#emit(new SignedOut(user)));
      this.#history.clear({ siteData: ['storage'] });
    }
  }

  /** The signed-in user — looked up once per request; from the session, else from the remember-me cookie. */
  user(): Promise<AuthUser | undefined> {
    this.#user ??= this.#resolve();

    return this.#user;
  }

  async check(): Promise<boolean> {
    return (await this.user()) !== undefined;
  }

  async id(): Promise<AuthUserId | undefined> {
    const user = await this.user();

    return user === undefined ? undefined : (idOf(user) as AuthUserId);
  }

  /** Whether this session was signed in by the remember-me cookie rather than a password. */
  viaRemember(): boolean {
    return this.#session.started && this.#read('viaRemember') === true;
  }

  /**
   * Checks the signed-in user's password again (before sensitive actions) and, if right, notes the time for `confirmedPassword()`.
   * The check is counted before it is made, in one atomic step, per sign-in and per account (see `takePasswordCheck()`), and a right
   * password clears the sign-in's minute: a stolen session cannot guess the password at the speed of the hasher. `throttled` is
   * answered without hashing, also for the right password. An empty password is `invalid-password` and counts nothing: there is
   * nothing to guess. Takes as long when there is no password. A right password gives the session a new id (the data stays): an id
   * that leaked earlier does not reach the confirmation. Throws without a signed-in user.
   *
   * Also `invalid-password`, with nothing confirmed, when the account's session key was replaced elsewhere since this request looked its
   * user up, or the account is gone; the session is not ended here. See `docs/authentication.md#how-password-checks-are-counted` and,
   * for a transaction of the app, `docs/authentication.md#inside-a-transaction-of-your-own`.
   */
  async checkPassword(password: string): Promise<Result<void, PasswordCheckError>> {
    const user = await this.#requireUser('checkPassword');

    if (password === '') return err({ kind: 'invalid-password' });
    // Invariant: the hash checked below is from this read, whose session key is the one this session was checked against, so an older
    // session never tests a newer password. Before the count: a session from before a new key uses up none of the account's checks.
    // Do not read the hash again.
    const verified = this.#requireVerified();
    const credentials = await this.#current(verified);

    // Not ended here: the key may be the one this very sign-in wrote in another tab, and then the session lives on. One that is over ends
    // at its next request.
    if (credentials === undefined) return err({ kind: 'invalid-password' });
    const scope = this.passwordCheckScope();
    const held = await takeGuardPasswordCheck(this.#limiter, scope, idOf(user), this.#guard.names);

    if (held !== undefined) return err(held);
    const right = credentials.passwordHash
      ? await this.#hasher.verify(password, credentials.passwordHash)
      : await this.#hasher.dummyVerify(password);

    if (!right) return err({ kind: 'invalid-password' });
    await clearGuardPasswordCheck(this.#limiter, scope, this.#guard.names);
    // The hash took its time, and callers act on `ok` without a claim of their own: nothing is awaited between this comparison and the
    // confirmation. Clearing the minute of a right password is harmless even when it is then refused.
    if (!(await this.#fits(verified))) return err({ kind: 'invalid-password' });
    // A session id leaked before the confirmation must not ride into the window it opens (`throttleKey` stays, so the counts do).
    this.#session.regenerate();
    this.#write('confirmedAt', this.#now());

    return ok();
  }

  /**
   * @internal Opens the confirmation window from a proof of re-authentication that `reauthenticator()` issued: the window opens for the
   * time the user authenticated, not for now. A refusal opens no window and spends the proof (`user()` may restore a sign-in from the
   * remember-me cookie). `true` means the window is open. Only the app's guard has it, and only for proofs issued on its own container.
   */
  async [CONFIRM_REAUTHENTICATED](proof: ReauthenticationProof): Promise<boolean> {
    // The proof is spent first, whatever follows: a refused proof is not kept for another try. Only the record is read from here on.
    const record = takeProof(proof, this.#guard.reauthenticationRoot());

    if (record === undefined) return false;
    if (this.#guard.names !== APP_GUARD_NAMES) return false;
    const age = this.#clock.now() - record.issuedAt;

    if (!(age >= 0 && age <= PROOF_MAX_AGE_MS)) return false;
    if (!this.#session.started || this.#session.readOnly) return false;
    const user = await this.user();

    if (user === undefined || !sameId(String(idOf(user)), record.userId)) return false;
    const at = Math.floor(record.at / 1000);
    const signedInAt = this.#read('signedInAt');
    const confirmedAt = this.#read('confirmedAt');
    const now = this.#now();

    // Stricter than `passwordRecentlyConfirmed()`: no skew before the sign-in, a confirmation counts only in the sign-in it happened in.
    // And `true` must mean an open window: an authentication outside the timeout, or not later than the confirmation already held (a
    // proof with an old time would otherwise close a window that is open), opens nothing.
    if (
      !Number.isFinite(at) ||
      typeof signedInAt !== 'number' ||
      !Number.isFinite(signedInAt) ||
      at < signedInAt ||
      at > now + CLOCK_SKEW_SECONDS
    )
      return false;
    if (!(now - at < this.#guard.settings.passwordTimeoutSeconds)) return false;
    if (typeof confirmedAt === 'number' && Number.isFinite(confirmedAt) && at <= confirmedAt) return false;
    // Invariant, as in `checkPassword()`: the new id comes before the window opens, so an id that leaked earlier does not ride into it.
    this.#session.regenerate();
    this.#write('confirmedAt', at);

    return true;
  }

  /**
   * Whose password checks these are, for `takePasswordCheck()`: this sign-in's own key, and whether it began with a typed password.
   * A session without a key gets one now; on a read-only request it is counted under a hash of the session id, with the account's cap.
   * The scope keeps its guard: `takePasswordCheck()` counts under that guard's names.
   * Throws without a started session: a password check needs a signed-in user.
   */
  passwordCheckScope(): PasswordCheckScope {
    if (!this.#session.started)
      throw new Error('auth.passwordCheckScope() needs a started session — a password check belongs to a signed-in user.');
    const stored = this.#read('throttleKey');
    let key: string;

    if (typeof stored === 'string') key = stored;
    else {
      if (this.#session.readOnly)
        return guardPasswordCheckScope({ session: sessionScope(this.#session.id), typed: false }, this.#guard.names);
      key = randomBytes(16).toString('base64url');
      this.#write('throttleKey', key);
    }

    return guardPasswordCheckScope({ session: key, typed: this.#read('typedPassword') === true }, this.#guard.names);
  }

  /** Whether a password was typed, a passkey proven (`passkeys.confirm()`, a passwordless sign-in) or a linked provider confirmed (see `docs/oauth.md#confirming-with-a-provider`) within `within`, a {@link Duration} (a number is seconds; default `AUTH_PASSWORD_TIMEOUT_SECONDS`). An invalid `within` throws; a missing or implausible confirmation time is `false`. */
  passwordRecentlyConfirmed(within?: Duration): boolean {
    const seconds = within === undefined ? this.#guard.settings.passwordTimeoutSeconds : durationToSeconds(within);
    const at = this.#session.started ? this.#read('confirmedAt') : undefined;
    // A confirmation counts only inside the sign-in it was typed for: one dated before the sign-in began is not its own.
    const signedInAt = this.#session.started ? this.#read('signedInAt') : undefined;
    const current = this.#now();

    // A time further in the future than the clock skew is no confirmation (a clock that moved back, a value that did not come from
    // here). An earlier sign-in cannot slip in through the skew before `signedInAt`, because `#completeSignIn` forgets `confirmedAt`.
    return (
      typeof at === 'number' &&
      Number.isFinite(at) &&
      at <= current + CLOCK_SKEW_SECONDS &&
      typeof signedInAt === 'number' &&
      Number.isFinite(signedInAt) &&
      at >= signedInAt - CLOCK_SKEW_SECONDS &&
      Math.max(0, current - at) < seconds
    );
  }

  /**
   * The browsers the signed-in user is signed in on, the current one first and marked `current`, then by last request. Only sign-ins
   * that are alive: within `SESSION_LIFETIME_MINUTES` and `AUTH_SESSION_MAX_HOURS`, or kept by a remember-me cookie. See
   * `docs/authentication.md#sign-ins`.
   */
  async signIns(): Promise<readonly SignIn[]> {
    const user = await this.#requireUser('signIns');
    const current = this.#ownSignIn()?.id;
    const records = await this.#guard.signIns().list(idOf(user), {
      idleSeconds: this.#sessionConfig.lifetimeMinutes * 60,
      maxSeconds: this.#guard.settings.sessionMaxSeconds,
    });
    const list = records.map((record): SignIn => ({
      id: record.id,
      current: record.id === current,
      remembered: record.remembered,
      signedInAt: record.signedInAt,
      lastSeenAt: record.lastSeenAt,
      createdAt: record.createdAt,
      userAgent: record.userAgent,
      device: describeDevice(record.userAgent),
    }));

    return [...list.filter((signIn) => signIn.current), ...list.filter((signIn) => !signIn.current)];
  }

  /**
   * Signs the user out of one of the browsers listed by `signIns()`: from its next request on, that browser is a guest, and its
   * remember-me cookie signs nobody in again. Only the user's own sign-ins can be ended — an id of anybody else's is `missing`, like
   * an unknown or malformed one. `current`: that is this browser's — end it with `signOut()`. Throws without a recent confirmation, a
   * password or a passkey (error A13: put the route behind `confirmedPassword()`): a stolen session cookie must not be able to sign its owner out
   * everywhere else.
   */
  async endSignIn(id: string): Promise<Result<void, { readonly kind: 'missing' } | { readonly kind: 'current' }>> {
    const user = await this.#requireUser('endSignIn');

    if (!this.passwordRecentlyConfirmed())
      throw missingMiddleware(
        'auth.endSignIn()',
        'a recent confirmation (a password or a passkey)',
        'confirmedPassword()',
        this[SERVED_ROUTE](),
      );
    if (id === this.#ownSignIn()?.id) return err({ kind: 'current' });
    if (!(await this.#guard.signIns().end(idOf(user), id))) return err({ kind: 'missing' });
    await this.#announceEnded(idOf(user));

    return ok(undefined);
  }

  /**
   * Sets a new password for the signed-in user, together with a new session key. Every other session ends (their fingerprint no
   * longer matches) and every remember-me token is dropped — this device's too; this session stays.
   * With `AUTH_REVOKE_TOKENS_ON_PASSWORD_CHANGE=true`, every API token of the user is revoked in the transaction of the new hash.
   * Throws without a recent confirmation, a password or a passkey (error A13: put the route behind `confirmedPassword()`): a stolen session
   * cookie must not be able to take the account over by choosing a password.
   */
  async updatePassword(password: string): Promise<void> {
    const user = await this.#requireUser('updatePassword');

    if (!this.passwordRecentlyConfirmed())
      throw missingMiddleware(
        'auth.updatePassword()',
        'a recent confirmation (a password or a passkey)',
        'confirmedPassword()',
        this[SERVED_ROUTE](),
      );
    const verified = this.#requireVerified();
    const hash = await this.#hasher.make(password);
    // The hash took its time: an `AccountSessions.end()` that landed meanwhile must not be written over — a session it ended stays ended.
    const stored = await this.#guard
      .newPassword()
      .store(this.#guard.users(), idOf(user), hash, 'change', undefined, verified.sessionKey ?? null, this.#ownSignIn()?.id)
      .catch(async (error: unknown) => {
        if (!(error instanceof AccountClaimLost)) throw error;
        await this.#end();
        throw new Error('auth.updatePassword() needs a signed-in user — this session was ended while the password was changed.', {
          cause: error,
        });
      });
    const { revoked, sessionKey } = stored;

    this.#cookies.delete(this.#rememberCookie);
    this.#anchor({ ...verified, passwordHash: hash, sessionKey });
    this.#write('confirmedAt', this.#now());
    await this.#endOtherSignIns(idOf(user), true); // after the key: the key is what ends the other sessions, the rows only leave the list
    try {
      await this.#emit(new PasswordChanged(user, revoked));
    } finally {
      // Whatever a listener does: the other tabs' streams close. Last: this tab's new session is saved by the time its stream connects again.
      await this.#announceEnded(idOf(user));
    }
  }

  /**
   * Signs out every other device — after `checkPassword()` where the account has a password, or whenever the app
   * confirmed the user its own way (a link, OAuth): stores a new random session key (`UserProvider.updateSessionKey()`), so the other
   * sessions' fingerprints stop matching, and drops the other devices' remember-me tokens; this session stays. Throws when the
   * provider cannot store a key, or does not hand it back from `findById()` — it never pretends to have signed anybody out.
   * `false`: this session was ended meanwhile (another device or `AccountSessions.end()` replaced the key) — it is signed out now. Also `false` when this device's remember-me cookie turns out to be a copy
   * (its validator is stale: somebody else holds a newer one): then every token and session of the account is ended, like at a copied
   * cookie, and this device is signed out too.
   *
   * Does not ask for a recent confirmation, because the app may have confirmed the user its own way: call it after `checkPassword()` or
   * behind `confirmedPassword()`, or a stolen session cookie can sign its owner out everywhere else.
   */
  async updateSessionKey(): Promise<boolean> {
    const user = await this.#requireUser('updateSessionKey');
    const verified = this.#requireVerified();

    // The other sign-ins, tokens with them, before the key, for the same reason as at `AccountSessions.end()`; this device's stays.
    await this.#guard.signIns().endAll(idOf(user), this.#ownSignIn()?.id);
    const rotated = await rotateSessionKey(
      this.#guard.users(),
      idOf(user),
      verified.sessionKey ?? null,
      'auth.updateSessionKey()',
    );

    if (rotated.kind === 'conflict') {
      // The key is not the one this request checked: this session is over, and so is this device's token.
      await this.#end();

      return false;
    }

    this.#anchor({ ...verified, sessionKey: rotated.key });
    if (!(await this.#rebindOwnToken())) return false; // this device's token stays, for the new state — unless it is a copy
    await this.#endOtherSignIns(idOf(user), false); // after the key, see updatePassword()
    await this.#announceEnded(idOf(user));

    return true;
  }

  /** @internal */
  async [DROP_REMEMBER_TOKEN](): Promise<void> {
    const own = this.#ownSignIn();

    if (own !== undefined) await this.#guard.signIns().dropToken(own.userId, own.id);
  }

  /**
   * @internal
   * Whether this session still fits the account, decided inside the transaction that stores what the caller adds (a factor, a provider link): `false` means it ended meanwhile
   * (`AccountSessions.end()`, a password change or a key rotation elsewhere) and the caller rolls back. It ends nothing itself — the
   * caller runs `ACCOUNT_STILL_CLAIMED` after the rollback, so that dropping the device's remember-me token is not rolled back too.
   * Invariant: what the caller stored stays only while the session still fits the account. With an account that has a session key, the same-key compare-and-set takes the row's lock until the commit (on the connection of the
   * transaction), so an ending cannot land between this check and what is stored. A verified session always has a key, so the
   * branch for none is defensive (it cannot be locked, and a rotation would sign the other devices out). Every ending writes the account's row (the key, which every new password writes too, or the row itself), so a
   * fresh read sees each ending that committed before it.
   */
  async [CLAIM_ACCOUNT](): Promise<boolean> {
    const verified = this.#requireVerified();

    if (typeof verified.sessionKey === 'string') {
      // A provider without the method (JavaScript, a cast) would skip the lock without a word: refuse it.
      if (typeof this.#guard.users().updateSessionKey !== 'function') throw missingSessionKeyMethod('Auth');
      // The same key, compare-and-set: writes nothing new, but takes the row's lock until the commit.
      const held: unknown = await this.#guard
        .users()
        .updateSessionKey(idOf(verified.user) as never, verified.sessionKey, verified.sessionKey);

      if (typeof held !== 'boolean') throw notABoolean('Auth');
      if (!held) return false;
    }

    return this.#fits(verified);
  }

  /** @internal */
  [VERIFIED_SESSION_KEY](): string | null {
    return this.#requireVerified().sessionKey ?? null;
  }

  /**
   * @internal
   * The check of `CLAIM_ACCOUNT` without a lock: the whole fingerprint (id and key) is read afresh, the row too, and a session that no longer fits
   * is signed out (outside any transaction, so it stays ended). Callers run it after the factor is committed — it also covers a
   * provider whose compare-and-set takes no lock for this transaction — and after a rollback
   * that `CLAIM_ACCOUNT` asked for. `false`: the session ended meanwhile.
   */
  async [ACCOUNT_STILL_CLAIMED](): Promise<boolean> {
    if (await this.#fits(this.#requireVerified())) return true;
    await this.#end();

    return false;
  }

  /**
   * Whether the account is still what `findForSignIn()` verified: `false` for a real change (the session key, the password hash) during the check. Throws when
   * the provider hands the session key back from only one of `findForSignIn()` and `findById()` — that is the provider's contract, not a race.
   */
  async #sameAccount(identifier: string, credentials: Credentials, current: Credentials): Promise<boolean> {
    const contract = (missing: string, has: string) =>
      new Error(
        withCode(
          'A5',
          `auth: ${this.#guard.users().constructor.name}.${missing}() returned no sessionKey, but ${has}() returns one for this account. ` +
            'Hand the stored key back from both methods (see docs/authentication.md#the-user-type-and-where-users-come-from).',
        ),
      );

    if (credentials.sessionKey != null && current.sessionKey === undefined) throw contract('findById', 'findForSignIn');
    if (credentials.sessionKey === undefined && current.sessionKey != null) {
      // A key that appeared during the check is a race (a mismatch); a provider that still omits it on a second read breaks its contract.
      const again = await this.#guard.users().findForSignIn(identifier);

      if (again !== undefined && again.sessionKey === undefined) throw contract('findForSignIn', 'findById');
    }

    // An account created under the id of the one that was verified (a delete and a new row during the slow check) has no other trace
    // when neither has a key, the one case `sameState()` cannot tell apart: its password hash is not the one that was verified.
    if (
      typeof credentials.sessionKey !== 'string' &&
      typeof current.sessionKey !== 'string' &&
      current.passwordHash !== credentials.passwordHash
    )
      return false;

    return this.#guard.fingerprints.sameState(current, credentials);
  }

  /** The account read afresh while it still is what this request checked its session against: `undefined` once it is gone or has another session key. */
  async #current(verified: Credentials): Promise<Credentials | undefined> {
    const found = await this.#guard.users().findById(idOf(verified.user) as never);

    return found !== undefined && this.#guard.fingerprints.sameState(found, verified) ? found : undefined;
  }

  async #fits(verified: Credentials): Promise<boolean> {
    return (await this.#current(verified)) !== undefined;
  }

  /**
   * Tells the live streams of the account that some of its sign-ins ended: they close and the browsers still signed in connect again
   * (this one included — it is checked and stays). After the commit of the request's transaction, so a reconnecting stream cannot read
   * the old key; a failure is logged by `AccountSessions`, never thrown.
   */
  async #announceEnded(userId: AuthUserId): Promise<void> {
    await afterCommit(() => this.#guard.accountSessions()[ANNOUNCE_ENDED](userId));
  }

  /**
   * Deletes the rows of the user's other sign-ins (the other devices were signed out by the caller's new key already; this takes
   * them off the list). `ownTokenGone`: the caller dropped this device's remember-me token too, so this row stops claiming one.
   */
  async #endOtherSignIns(userId: AuthUserId, ownTokenGone: boolean): Promise<void> {
    const own = this.#ownSignIn();

    // Clean-up after the real effect (the new key is stored): a failing store is logged, never turned into a failed password change.
    try {
      await this.#guard.signIns().endAll(userId, own?.id);
      if (ownTokenGone && own !== undefined) await this.#guard.signIns().dropToken(userId, own.id);
    } catch (error) {
      logQuietly(this.#logger, 'error', 'The sign-in rows of the other devices could not be ended', { error });
    }
  }

  /** Ends this session and this device's remember-me token, as `signOut()` does without the event. */
  async #end(): Promise<void> {
    const signIn = this.#ownSignIn();

    try {
      await this.#forgetDevice();
    } finally {
      // Signed out whatever the stores do: a failing store must not keep the user signed in.
      this.#invalidate();
      this.#forgetUser();
      // A token that could not be removed must not sign this browser in again: its cookie goes and so does its row (which ends the token).
      if (this.#cookies.get(this.#rememberCookie) !== undefined) this.#cookies.delete(this.#rememberCookie);
      await this.#endSignIn(signIn);
    }
  }

  /** Binds this session to `credentials`, which are built from what this request verified and wrote itself (see `#verified`). */
  #anchor(credentials: Credentials): void {
    this.#write('password', this.#guard.fingerprints.of(credentials));
    this.#verified = credentials;
  }

  /**
   * Stamps the remember-me token of this device with the state this request just wrote, so that it fits the account it stays for.
   * Invariant: only a cookie that carries the row's validator is kept. A stale validator means the token was rotated by somebody else
   * (a copy): the theft path runs as at `consume()`, no token is kept and this device is signed out. `false` then.
   */
  async #rebindOwnToken(): Promise<boolean> {
    const cookie = this.#cookies.get(this.#rememberCookie);

    if (cookie === undefined) return true;
    const verified = this.#requireVerified();
    const result = await this.#guard.signIns().rebind(idOf(verified.user), cookie, this.#guard.fingerprints.of(verified));

    if (result.ok) return true;
    if (result.error.kind === 'invalid') {
      this.#cookies.delete(this.#rememberCookie); // no row to keep: the cookie is of no use

      return true;
    }

    this.#cookies.delete(this.#rememberCookie);
    await this.#endSessionsOfThief(result.error.userId, {
      ip: this.#request.ip,
      userAgent: this.#request.userAgent?.slice(0, MAX_USER_AGENT),
    });
    // A logger that throws never skips an ending or the owner's notice, and never changes how the request ends. Logged before `#end()`, which can throw.
    this.#logTheft(
      'A rotated remember-me token was presented again while signing out other devices: all remember-me tokens and sessions of the user are being ended',
      result.error.userId,
    );
    await this.#end();

    return false;
  }

  #requireVerified(): Credentials {
    if (this.#verified === undefined) throw new Error('auth: this request has no verified sign-in to change.');

    return this.#verified;
  }

  /**
   * Waits out what is left of `failureFloorMs()`, so a failed sign-in answers no faster than a check over the slowest hash
   * parameters this process has verified. A parameter set it has not verified yet (after a restart, on another node) is not known.
   */
  async #padFailure(started: number): Promise<undefined> {
    const left = paddedTo(await this.#hasher.failureFloorMs()) - (performance.now() - started);

    if (left > 0) await sleep(left); // real time, not the app Clock: waiting costs no CPU

    return undefined;
  }

  async #check(
    identifier: string,
    password: string,
    found: Credentials | undefined,
    started: number,
  ): Promise<Credentials | undefined> {
    if (!found || found.passwordHash === null) {
      await this.#hasher.dummyVerify(password);
      await this.#emit(new SignInFailed(identifier, found?.user));

      return this.#padFailure(started);
    }

    if (!(await this.#hasher.verify(password, found.passwordHash))) {
      await this.#emit(new SignInFailed(identifier, found.user));

      return this.#padFailure(started);
    }

    if (!this.#hasher.needsRehash(found.passwordHash)) return found;
    const passwordHash = await this.#hasher.make(password);

    // Only over the hash that was verified: a reset that landed during the slow check stays. The sign-in is then refused like a wrong
    // password (without a `SignInFailed` event); the next attempt checks the new state.
    if (
      !passwordHashWritten(
        await this.#guard.users().updatePasswordHash(idOf(found.user) as never, passwordHash, { expected: found.passwordHash }),
        'auth.attempt()',
      )
    )
      return undefined;

    return { ...found, passwordHash };
  }

  /**
   * The fork of every password sign-in: the factors are read, an account with one is held back (`#hold`); else it is signed in. The
   * factors are read once more when the session and the remember-me token exist: a factor switched on in between (the commit of
   * `TwoFactor.confirm()` landing meanwhile) takes the sign-in back, token and cookie included. The factors that hold it, else none.
   * `stillHolds` (`SIGN_IN_WHILE`) is asked before the session is signed in and again before a sign-in that no factor holds at first is
   * announced or held: `false` takes it back and answers `'refused'`. Only a sign-in that stays clears the count and is announced.
   */
  #passwordSignIn(credentials: Credentials, options: SignInOptions, via: SignInVia): Promise<readonly SecondFactor[]>;
  #passwordSignIn(
    credentials: Credentials,
    options: SignInOptions,
    via: SignInVia,
    stillHolds: () => Promise<boolean>,
  ): Promise<readonly SecondFactor[] | 'refused'>;
  async #passwordSignIn(
    credentials: Credentials,
    options: SignInOptions,
    via: SignInVia,
    stillHolds?: () => Promise<boolean>,
  ): Promise<readonly SecondFactor[] | 'refused'> {
    const id = idOf(credentials.user);
    const factors = await this.#guard.factors().factors(id);

    if (stillHolds !== undefined && (await stillHolds()) !== true) return 'refused';

    if (factors.length > 0) {
      await this.#hold(credentials, factors, options, via);

      return factors;
    }

    const signedIn = await this.#completeSignIn(credentials, options, via);

    try {
      const after = await this.#guard.factors().factors(id);

      if (stillHolds !== undefined && (await stillHolds()) !== true) {
        await this.#takeBack(credentials, signedIn);

        return 'refused';
      }

      if (after.length === 0) {
        await signedIn.stand(); // only a sign-in that stays is announced: no listener sees one that is taken back

        return [];
      }

      // Taken back first, synchronously, then the token is forgotten: whatever fails later, nobody stays signed in.
      await this.#hold(credentials, after, options, via); // also ends the row the sign-in just made
      this.#cookies.delete(this.#rememberCookie);
      if (signedIn.token !== undefined) await this.#guard.signIns().forgetToken(signedIn.token);

      return after;
    } catch (error) {
      // Fail closed: an error here (the second read of the factors or check, the removal of the token) must not leave the sign-in standing.
      await this.#takeBack(credentials, signedIn);
      throw error;
    }
  }

  /** Takes back the sign-in `#completeSignIn` just made: the session synchronously, then its row and token, neither of which throws. */
  async #takeBack(
    credentials: Credentials,
    signedIn: { readonly token: string | undefined; readonly signIn: string },
  ): Promise<void> {
    this.#change('takenBack', () => ({}));
    this.#forgetUser();
    this.#cookies.delete(this.#rememberCookie);
    // An ending the store refuses is noted, and a later request of this browser tries it again.
    await this.#endSignIn({ userId: idOf(credentials.user) as AuthUserId, id: signedIn.signIn });
    // A token that cannot be removed now is refused later by its date, once the factor is committed (`enabledSince`).
    if (signedIn.token !== undefined)
      await this.#guard
        .signIns()
        .forgetToken(signedIn.token)
        .catch(() => undefined);
  }

  /**
   * Signs in. The remember-me token it made, if any (the cookie value), the sign-in's row, and `stand()`, the caller's to await once the
   * sign-in stands: it clears the account's count of password sign-ins (not for a remember-me sign-in) and queues the `SignedIn` event,
   * dispatched when the request's session is written (a request whose session is not written announces nothing). It also notes the guard as
   * having acted (not for a remember-me sign-in). `resumed`: the row of the remember-me token that signs in, which continues.
   */
  async #completeSignIn(
    credentials: Credentials,
    { remember = false, ip = this.#request.ip, userAgent = this.#request.userAgent }: SignInOptions,
    via: SignInVia,
    rememberUntil?: number,
    resumed?: string,
  ): Promise<{ readonly token: string | undefined; readonly signIn: string; stand(): Promise<void> }> {
    const { user } = credentials;
    const viaRemember = via === 'remember';
    const previous = this.#ownSignIn(); // the row of the sign-in this one replaces

    // Queued before any store write: a session that refuses it (locked, read-only) throws before a row or token exists. The row ends
    // when the session is not written, and when the written session no longer names it (the route emptied the session afterwards).
    // A sign-in by the remember-me cookie queues nothing: its rotated cookie is unbound and is the browser's only working credential, so its row must stay.
    let made: MadeSignIn | undefined;

    if (resumed === undefined) {
      this.#session.unlessSaved(() => this.#endUnsavedSignIn(made));
      this.#session.afterSave(() => this.#endDroppedSignIn(made));
    }

    // The writes that can fail come first, before the session says anything: a store that throws leaves no half sign-in behind
    // (the session is saved even when the request fails, and a signed-in session without a row would be given one lazily).
    // One token per device, and a guest carrying the cookie of another sign-in must not end up with two live rows: the cookie's row
    // goes (and the row of another user's token with it, a shared browser's: the cookie is replaced or removed below either way).
    if (!viaRemember) await this.#forgetDevice();
    // The row first, then its token: a token never exists without the row that is its authority.
    const signIn = resumed ?? (await this.#guard.signIns().create({ userId: idOf(user), userAgent }));

    if (resumed === undefined) made = { userId: idOf(user), id: signIn };
    let token: string | undefined;
    let expiresAt: Date | undefined;

    // The app may have turned remember-me off while a form still sends the value: the sign-in stands, without a token.
    if (remember && !viaRemember && this.#guard.settings.remember) {
      expiresAt = new Date(this.#clock.now() + this.#guard.settings.rememberDays * 86_400_000);
      try {
        // Stamped with the fingerprint that was verified, never a fresh read: if the account changed since, the token no longer fits it
        // and `#fromRememberCookie` refuses it at its first use.
        token = await this.#guard
          .signIns()
          .issueToken(idOf(user), signIn, { until: expiresAt, fingerprint: this.#guard.fingerprints.of(credentials) });
      } catch (error) {
        await this.#guard
          .signIns()
          .end(idOf(user), signIn)
          .catch(() => undefined);
        throw error;
      }
    }

    // A session id (and CSRF token) handed out before sign-in must not survive it: session fixation.
    this.#session.regenerate();
    // The cookie before the fields: a jar that refuses it throws here, and the new sign-in is nowhere in the session.
    if (token !== undefined && expiresAt !== undefined) {
      // Bound: a failed save expires it. A sign-in by the remember-me cookie sets its rotated cookie in `#fromRememberCookie`, unbound —
      // it is the only one that keeps working.
      const { secure, sameSite } = this.#sessionConfig;

      this.#session.bindCookie(this.#rememberCookie, { secure, sameSite });
      this.#setCookie(token, expiresAt);
      if (made !== undefined) made.token = token;
    }

    this.#forgetUser();
    this.#change('signedIn', () => ({
      throttleKey: randomBytes(16).toString('base64url'),
      id: idOf(user),
      password: this.#guard.fingerprints.of(credentials), // what the caller read just now: the rule at `#verified` holds
      signedInAt: this.#now(),
      viaRemember: viaRemember ? true : undefined,
      rememberUntil: viaRemember ? rememberUntil : undefined,
      signIn,
    }));
    this.#verified = credentials;
    this.#user = Promise.resolve(user);
    // Another person may sit at this browser now: pages kept from before the sign-in must not come back.
    // (A remember-me sign-in continues the same person's session — no reload for that.)
    if (!viaRemember) this.#history.clear();
    if (previous && previous.id !== signIn) await this.#endSignIn(previous); // a sign-in over a sign-in leaves no orphan
    const at = new Date(this.#clock.now());

    return {
      token,
      signIn,
      stand: async () => {
        // The owner is in (their password, a passkey or a second factor): the account's count and notice start over. A remember-me cookie is not that proof.
        if (!viaRemember) await this.#guard.signInThrottle.clearAccount(idOf(user));
        this.#session.afterSave(() =>
          this.#emit(new SignedIn(user, { remember: token !== undefined || viaRemember, via, ip, userAgent }, at)),
        );
        // Last, so that a sign-in undone because something above threw is not counted.
        if (!viaRemember) noteActed(this.#session, this.#guard.names.name);
      },
    };
  }

  /**
   * Parks a correct password: a new session id (as at sign-in), every sign-in key gone, only {@link PendingSecondFactor} left.
   * Invariant: no `SignedIn` event, no remember-me token or cookie, no `_auth_id` — the account is not signed in until a factor is proven.
   */
  async #hold(
    credentials: Credentials,
    factors: readonly SecondFactor[],
    { remember = false }: SignInOptions,
    via: SignInVia,
  ): Promise<void> {
    const previous = this.#ownSignIn();

    this.#session.regenerate();
    this.#forgetUser();
    this.#change('held', () => ({
      pending: {
        id: idOf(credentials.user),
        fingerprint: this.#guard.fingerprints.of(credentials),
        remember,
        via,
        ...(via === 'attempt' ? { typedAt: this.#now() } : {}),
        until: this.#now() + PENDING_SECONDS,
        failures: 0,
        factors,
      },
    }));
    // Pages of the person before may still be in the browser; the next person is at the keyboard (as at sign-in).
    this.#history.clear();
    // Everything above ran before the first await: the session is held back whatever the store does.
    await this.#endSignIn(previous);
  }

  /** The pending sign-in if it is well-formed and has not run out; anything else counts as none. */
  #pending(): PendingSecondFactor | undefined {
    if (!this.#session.started) return undefined;
    const pending = this.#read('pending') as Partial<Record<keyof PendingSecondFactor, unknown>> | null | undefined;

    if (typeof pending !== 'object' || pending === null || typeof pending.until !== 'number' || pending.until <= this.#now())
      return undefined;
    if (!Array.isArray(pending.factors) || typeof pending.fingerprint !== 'string') return undefined;
    // A wait that an earlier release began (`via: 'login'`) is not read: the user signs in again, as for any other unreadable wait.
    if (!SIGN_IN_VIA.includes(pending.via)) return undefined;

    return pending as unknown as PendingSecondFactor;
  }

  async #resolve(): Promise<AuthUser | undefined> {
    if (!this.#session.started) return undefined; // the stateless `api` group has no session
    // Only a delete that no rollback undoes may take a row off the session: inside the app's transaction, the retry waits for its end. Whether
    // the session may be written is decided now: a transaction around the session's middleware ends after the session is saved and locked,
    // and the deletes must run all the same.
    if (!this.#session.readOnly) {
      const forgotten = await this.#forgetEndedRows();

      await afterTransactionEnds(() => this.#retryPendingEnds(forgotten));
    }

    const id = this.#read('id');

    if (id === undefined) return this.#fromRememberCookie();
    const found = await this.#guard.users().findById(id as never);
    const fingerprint = this.#read('password');

    if (!found || !this.#guard.fingerprints.matches(fingerprint, found)) {
      // Deleted, or the session key changed since this session signed in (a new password writes one): this session ends — by the next request that may
      // write it (an island's is read-only: for it, nobody is signed in).
      if (!this.#session.readOnly) this.#invalidate();

      return undefined;
    }

    const signedInAt = this.#read('signedInAt');

    // Invariant: a sign-in ends at most `AUTH_SESSION_MAX_HOURS` after it began, however active; after that only a still-valid
    // remember-me cookie signs in again, and `AUTH_REMEMBER_DAYS` bounds that. Unreadable times end it too (fail closed).
    if (this.#lifetimeOver(signedInAt)) {
      if (this.#session.readOnly) return undefined;
      this.#invalidate();

      return this.#fromRememberCookie();
    }

    // A session from before the lifetime was kept: its clock starts now, so a deploy signs nobody out.
    if (signedInAt === undefined && !this.#session.readOnly) {
      this.#change('dated', () => ({ signedInAt: this.#now() }));
    }

    // Invariant: the row in the store is the authority over a sign-in. A session whose row is gone — ended from another device, by
    // the user's list or by `prune` — is over, whatever the session driver still holds; its remember-me cookie hangs on the same row.
    const signIn = this.#read('signIn');

    if (signIn === undefined) {
      // A session made without a row (`actingAs()` in a test, a session that predates the rows): its row is made now. Only a session
      // without a key gets one — a session whose row was ended has the key and takes the branch below.
      if (!this.#session.readOnly) {
        // Queued first, like in `#completeSignIn`: a session that is not saved leaves no row behind, so a failing store adds none per request.
        // Unlike there, the browser already holds this session's cookie: a write that landed although the store reported a failure
        // ends the row the stored session now names, and the next request signs out. Failing closed beats a row per failed request.
        let made: MadeSignIn | undefined;

        this.#session.unlessSaved(() => this.#endUnsavedSignIn(made));
        this.#session.afterSave(() => this.#endDroppedSignIn(made));
        const id = await this.#guard.signIns().create({ userId: idOf(found.user), userAgent: this.#request.userAgent });

        made = { userId: idOf(found.user), id };
        this.#write('signIn', id);
      }
    } else if (
      typeof signIn !== 'string' ||
      !(await this.#guard.signIns().seen(idOf(found.user), signIn, !this.#session.readOnly))
    ) {
      if (this.#session.readOnly) return undefined;
      this.#invalidate();

      return this.#fromRememberCookie();
    }

    this.#verified = found;

    return found.user;
  }

  /** The warning of a detected theft; the address and browser are those of the request that presented the cookie. */
  #logTheft(message: string, userId: AuthUserId): void {
    logQuietly(this.#logger, 'warn', message, {
      user: userId,
      ip: this.#request.ip,
      userAgent: this.#request.userAgent?.slice(0, MAX_USER_AGENT),
    });
  }

  /**
   * A rotated validator coming back means two browsers hold one cookie, and the one that used it first already has a session:
   * deleting the tokens would leave that session signed in. `consume()` runs in the request's transaction when there is one, and
   * its deletes hold row locks there, so `end()` (which must run outside a transaction) runs once the outermost transaction has
   * finished, committed or rolled back, also when the check ran in a savepoint that rolled back: a rollback brings the deleted
   * tokens back, and `end()` deletes them again. Never throws (a provider
   * without a session key, say): this request is a guest anyway, and the error reaches the log.
   */
  async #endSessionsOfThief(
    userId: AuthUserId,
    details: { readonly ip?: string | undefined; readonly userAgent?: string | undefined },
  ): Promise<void> {
    const end = async () => {
      let sessionsEnded = false;

      try {
        sessionsEnded = (await this.#guard.accountSessions().end(userId as AuthUserId, { accessTokens: false })).ok;
      } catch (error) {
        logQuietly(
          this.#logger,
          'error',
          'A rotated remember-me token was used again, but the sessions of the user could not be ended',
          { user: userId, error },
        );
      }

      let tokensGone = sessionsEnded;

      if (!sessionsEnded) {
        // After a rollback the tokens are back, and `end()` did not take them again: without this every replay would find them.
        try {
          await this.#guard.signIns().endAll(userId as AuthUserId);
          tokensGone = true;
        } catch (error) {
          logQuietly(
            this.#logger,
            'error',
            'A rotated remember-me token was used again, but the remember-me tokens of the user could not be deleted',
            { user: userId, error },
          );
        }
      }

      // Announced only once the tokens are gone: a replay would find them and repeat the event.
      if (tokensGone) await this.#announceReuse(userId, { ...details, sessionsEnded });
    };

    await afterTransactionEnds(end);
  }

  /** Dispatches `RememberTokenReused` for an account that still exists; a failing listener is logged, never thrown (the request is a guest anyway). */
  async #announceReuse(
    userId: AuthUserId,
    details: { readonly ip?: string | undefined; readonly userAgent?: string | undefined; readonly sessionsEnded: boolean },
  ): Promise<void> {
    try {
      const found = await this.#guard.users().findById(userId as never);

      if (found) await this.#emit(new RememberTokenReused(found.user, details, new Date()));
    } catch (error) {
      logQuietly(this.#logger, 'error', 'A rotated remember-me token was used again, but the event could not be dispatched', {
        user: userId,
        error,
      });
    }
  }

  /**
   * Whether the sign-in is over: past its maximum, dated in the future (beyond {@link CLOCK_SKEW_SECONDS}, for servers whose clocks
   * differ), its remember-me token over, or any of those times unreadable. A missing sign-in time is no end (see the caller).
   */
  #lifetimeOver(signedInAt: unknown): boolean {
    const at = this.#now();

    if (signedInAt !== undefined) {
      if (
        typeof signedInAt !== 'number' ||
        !Number.isFinite(signedInAt) ||
        signedInAt > at + CLOCK_SKEW_SECONDS ||
        at - signedInAt >= this.#guard.settings.sessionMaxSeconds
      )
        return true;
    }

    const until = this.#read('rememberUntil');

    return until !== undefined && (typeof until !== 'number' || !Number.isFinite(until) || until <= at);
  }

  async #fromRememberCookie(): Promise<AuthUser | undefined> {
    const cookie = this.#cookies.get(this.#rememberCookie);

    // A read-only request (an island) cannot sign in: consuming the token rotates it, and the new one would never
    // reach the browser (the next request would present the old one — "stolen"). The page's request signs in.
    if (!cookie || this.#session.readOnly) return undefined;
    // Remember-me is off: no cookie signs in, and its token goes (a lower `AUTH_REMEMBER_DAYS` ends what a higher one issued).
    if (!this.#guard.settings.remember) {
      await this.#guard.signIns().forgetToken(cookie);
      this.#cookies.delete(this.#rememberCookie);

      return undefined;
    }

    const result = await this.#guard.signIns().consume(cookie);

    if (!result.ok) {
      this.#cookies.delete(this.#rememberCookie);
      if (result.error.kind === 'stolen') {
        await this.#endSessionsOfThief(result.error.userId, {
          ip: this.#request.ip,
          userAgent: this.#request.userAgent?.slice(0, MAX_USER_AGENT),
        });
        // A logger that throws never skips an ending or the owner's notice, and never changes how the request ends.
        this.#logTheft(
          'A rotated remember-me token was used again: all remember-me tokens and sessions of the user are being ended',
          result.error.userId,
        );
      }

      return undefined;
    }

    const device = result.value;
    const current = device.cookie ?? cookie;
    // The token is refused whole: its sign-in goes with it, so a refused cookie leaves no row that is listed as kept signed in.
    const refuse = async (): Promise<undefined> => {
      await this.#guard.signIns().forgetToken(current);
      this.#cookies.delete(this.#rememberCookie);

      return undefined;
    };
    const found = await this.#guard.users().findById(device.userId as never);

    if (!found) return refuse();
    // Invariant: a token signs in only the account state it was issued under (the fingerprint sessions are bound to as well). A token
    // made before a reset, a new password or an ending, or one without a fingerprint, is refused whatever the order of those writes was;
    // it is never re-bound to the account's present key.
    if (device.fingerprint == null || !this.#guard.fingerprints.matches(device.fingerprint, found)) return refuse();
    // Refused: a token made before the account's second factor existed (it proved none; a sign-in racing the activation can make one),
    // one past `AUTH_REMEMBER_DAYS` from its creation (also when issued under a longer setting), and any with an unreadable time
    // (an Invalid Date compares false with everything) — never taken as "after" or "not yet over".
    const since = await this.#guard.factors().enabledSince(idOf(found.user));
    const madeAt = device.createdAt?.getTime();
    const cap = Number.isFinite(madeAt) ? madeAt! + this.#guard.settings.rememberDays * 86_400_000 : Number.NaN;
    const expired = !(cap > this.#clock.now()) || !Number.isFinite(device.expiresAt.getTime());
    const refused = expired || (since !== undefined && !(madeAt! > since.getTime()));

    if (refused) return refuse();
    // A token that `AccountSessions.end()` deleted meanwhile is gone here (the fingerprint above covers the key it replaced).
    if (!(await this.#guard.signIns().remembered(current))) {
      this.#cookies.delete(this.#rememberCookie);

      return undefined;
    }

    const until = Math.min(device.expiresAt.getTime(), cap);

    if (device.cookie) this.#setCookie(device.cookie, new Date(until));
    // The sign-in continues the row of its token: one browser, one entry.
    await (await this.#completeSignIn(found, {}, 'remember', Math.floor(until / 1000), device.signIn)).stand();
    // Every token of an account with a factor was made on a device that proved it (tokens made before the factor existed are dropped
    // when it is turned on), so this device has proven it too — at the time the token was made, which rotation keeps: a stolen cookie
    // does not turn into a fresh proof for the middleware's `maxAge`.
    if ((await this.#guard.factors().factors(idOf(found.user))).length > 0)
      this.#write('twoFactorAt', Math.floor(madeAt! / 1000), false);

    return found.user;
  }

  /** The row of this session's sign-in, with the user it belongs to — `undefined` without a started session, a user or a row. */
  #ownSignIn(): { readonly userId: AuthUserId; readonly id: string } | undefined {
    if (!this.#session.started) return undefined;
    const userId = this.#read('id');
    const id = this.#read('signIn');

    return userId === undefined || typeof id !== 'string' ? undefined : { userId: userId as AuthUserId, id };
  }

  async #endSignIn(signIn: { readonly userId: AuthUserId; readonly id: string } | undefined): Promise<void> {
    if (signIn === undefined) return;
    // Noted before the delete, while the session can still be written: a row that stays keeps its remember-me token, if it has one, and a
    // copy of the cookie would keep signing in. The session (its store may work when the sign-in store does not) then carries the row, and a
    // later request of this browser ends it. A rollback of the request's transaction, even one after the session is saved, finds it noted.
    const kept = this.#keepPendingEnd(signIn);

    // A store that throws before it returns a promise is caught as well: sign-out ends the row first and must go on.
    try {
      await this.#guard.signIns().end(signIn.userId, signIn.id);
      // Off the session once no rollback can bring the row back. A session locked by then keeps the note; a later lookup finds the row gone.
      await afterCommit(() => this.#dropPendingEnd(signIn.id));
    } catch (error) {
      if (kept) this.#capPendingEnds();
      logQuietly(
        this.#logger,
        'error',
        kept
          ? 'A sign-in row could not be ended: the next requests of this browser that look up the user try again'
          : 'A sign-in row could not be ended: it stays until it ages out (a remember-me row: until its token expires), and auth:prune-tokens then deletes it',
        { error },
      );
    }
  }

  /** Takes a row off the rows to end once its delete has committed. Never throws. */
  #dropPendingEnd(id: string): void {
    if (this.#session.readOnly) return;
    try {
      const ends = this.#pendingEnds();

      if (ends.some((end) => end.id === id)) this.#storePendingEnds(ends.filter((end) => end.id !== id));
    } catch {
      // A session that is saved already refuses the write: the note stays, and the next retry finds the row gone.
    }
  }

  /** The rows this session still has to end, of every guard, as far as they are well-formed (the value comes from the session store). */
  #allPendingEnds(): PendingSignInEnd[] {
    const stored = this.#session.get(PENDING_ENDS_KEY);

    if (!Array.isArray(stored)) return [];

    return stored.filter(
      (entry): entry is PendingSignInEnd =>
        typeof entry === 'object' &&
        entry !== null &&
        typeof entry.guard === 'string' &&
        (typeof entry.userId === 'string' || typeof entry.userId === 'number') &&
        typeof entry.id === 'string',
    );
  }

  /** The rows this guard still has to end. */
  #pendingEnds(): PendingSignInEnd[] {
    return this.#allPendingEnds().filter((end) => end.guard === this.#guard.names.name);
  }

  /** Writes this guard's rows still to end, the other guards' as they are; no key when none is left. */
  #storePendingEnds(own: readonly PendingSignInEnd[]): void {
    this.#putPendingEnds([...this.#allPendingEnds().filter((end) => end.guard !== this.#guard.names.name), ...own]);
  }

  /**
   * Keeps at most {@link MAX_PENDING_ENDS} rows of this guard, the newest, once a delete has failed (the note made before a delete may go
   * one over, so that a delete that then succeeds pushes no other row out). Never throws.
   */
  #capPendingEnds(): void {
    try {
      const own = this.#pendingEnds();

      if (own.length <= MAX_PENDING_ENDS) return;
      logQuietly(this.#logger, 'error', 'A sign-in row that could not be ended is no longer tried again: too many are waiting', {
        user: own[0]!.userId,
      });
      this.#storePendingEnds(own.slice(-MAX_PENDING_ENDS));
    } catch {
      // A session that is saved already refuses the write: it keeps what it has.
    }
  }

  /**
   * Forgets the noted rows the store no longer has: their delete committed, but the note could not leave a session that was saved by then
   * (a transaction around the session's middleware). Returns the rows it forgot: asked inside the request's transaction, a row deleted
   * earlier in that transaction reads as gone too, and a rollback brings it back, so the retry deletes each of them once more after the
   * transaction. A store that fails keeps every note. Never throws.
   */
  async #forgetEndedRows(): Promise<PendingSignInEnd[]> {
    const ends = this.#pendingEnds();
    const gone: PendingSignInEnd[] = [];

    for (const end of ends) {
      try {
        if (!(await this.#guard.signIns().seen(end.userId as AuthUserId, end.id, false))) gone.push(end);
      } catch {
        return []; // the store fails: every note stays, and the deferred retry logs it
      }
    }

    try {
      if (gone.length > 0) this.#storePendingEnds(this.#pendingEnds().filter((end) => !gone.includes(end)));
    } catch {
      // A session that is saved already refuses the write: the next lookup asks again.
    }

    return gone;
  }

  #putPendingEnds(ends: readonly PendingSignInEnd[]): void {
    if (ends.length === 0) this.#session.forget(PENDING_ENDS_KEY);
    else this.#session.put<string>(PENDING_ENDS_KEY, ends);
  }

  /** Notes a row this session ends until its delete has committed; `false` when the session cannot take it (none, read-only, or saved already). */
  #keepPendingEnd(signIn: { readonly userId: AuthUserId; readonly id: string }): boolean {
    if (!this.#session.started || this.#session.readOnly) return false;
    try {
      const ends = this.#pendingEnds().filter((end) => end.id !== signIn.id);

      this.#storePendingEnds([
        ...ends,
        { guard: this.#guard.names.name, userId: signIn.userId as string | number, id: signIn.id },
      ]);

      return true;
    } catch {
      return false; // a session that is saved already refuses the write
    }
  }

  /**
   * Tries again to end the rows this session carries, and the `forgotten` ones of {@link #forgetEndedRows}; a row the store still refuses
   * stays for the next request (a forgotten one is noted again). A session locked by now keeps the rows it ended, and the next lookup
   * finds them gone. Never throws.
   */
  async #retryPendingEnds(forgotten: readonly PendingSignInEnd[]): Promise<void> {
    const noted = this.#pendingEnds();
    const ends = [...noted, ...forgotten.filter((end) => !noted.some((other) => other.id === end.id))];

    if (ends.length === 0) return;
    const ended = new Set<string>();

    for (const end of ends) {
      try {
        await this.#guard.signIns().end(end.userId as AuthUserId, end.id); // `false`: gone already, which is the goal too
        ended.add(end.id);
      } catch (error) {
        // A forgotten row left the session already: noted again, or, in a session saved by now, logged as lost.
        if (forgotten.includes(end) && !this.#keepPendingEnd({ userId: end.userId as AuthUserId, id: end.id })) {
          logQuietly(
            this.#logger,
            'error',
            'A sign-in row could not be ended: it stays until it ages out (a remember-me row: until its token expires), and auth:prune-tokens then deletes it',
            { error },
          );
          continue;
        }

        logQuietly(
          this.#logger,
          'warn',
          'A sign-in row this browser ended still could not be deleted; the next request tries again',
          {
            error,
          },
        );
      }
    }

    try {
      // Read again: a row noted while the deletes ran stays.
      if (ended.size > 0) this.#storePendingEnds(this.#pendingEnds().filter((end) => !ended.has(end.id)));
    } catch {
      // A session that is saved already refuses the write: the rows stay noted, and the next request finds them gone.
    }
  }

  /** `session.invalidate()`, keeping the rows still to end, every guard's: a new session of this browser must not forget them. */
  #invalidate(): void {
    const ends = this.#allPendingEnds();

    this.#session.invalidate();
    if (ends.length > 0) this.#putPendingEnds(ends);
  }

  /**
   * Ends the row of a session that was not written (a failed save, or a new session the route threw away), its token with it, so the token
   * is worthless even when its cookie reached the browser (a settlement that writes nothing still delivers it). A written session that
   * no longer names the row is `#endDroppedSignIn`'s. Only if the store fails here too does the row stay: listed until it ages out (a remember-me row: until its token expires), then `prune` removes it. Never throws.
   */
  async #endUnsavedSignIn(row: MadeSignIn | undefined): Promise<void> {
    if (row === undefined) return;
    try {
      await this.#guard.signIns().end(row.userId, row.id);
    } catch (error) {
      this.#dropQueuedCookie(row);
      logQuietly(
        this.#logger,
        'error',
        'The sign-in row of a sign-in whose session could not be saved could not be ended: it stays listed until it ages out (a remember-me token: until it expires), and auth:prune-tokens then deletes it',
        { error },
      );
    }
  }

  /**
   * Ends the row of a sign-in that this request made when the written session no longer names it (the route emptied the session
   * after the sign-in), its token with it; a row made lazily (a session that predates the rows) is covered as well. Reading the session
   * after the save is exact: the in-memory payload is what was written (a sign-in writes a new session id, and a write-back keeps the
   * merged payload in memory). Never throws.
   */
  async #endDroppedSignIn(row: MadeSignIn | undefined): Promise<void> {
    if (row === undefined || this.#ownSignIn()?.id === row.id) return;

    try {
      await this.#guard.signIns().end(row.userId, row.id);
    } catch (error) {
      this.#dropQueuedCookie(row);
      // A row that `signOut()` noted (see `#endSignIn`) is tried again by the next requests, and that failure said so: no second, contradicting line.
      if (this.#pendingEnds().some((end) => end.id === row.id)) return;
      logQuietly(
        this.#logger,
        'error',
        'The sign-in row of a sign-in that its saved session no longer holds could not be ended: it stays listed until it ages out (a remember-me token: until it expires), and auth:prune-tokens then deletes it',
        { error },
      );
    }
  }

  /**
   * Takes the remember-me cookie of a row that could not be ended out of the response: the token stays valid, and its cookie must not
   * reach the browser (the jar still builds the response after the session's effects ran). Only the cookie this row's sign-in queued, never a later one's.
   */
  #dropQueuedCookie(row: MadeSignIn): void {
    if (row.token === undefined || this.#queuedRemember !== row.token) return;
    this.#cookies.delete(this.#rememberCookie);
    this.#queuedRemember = undefined;
  }

  async #forgetDevice(): Promise<void> {
    const cookie = this.#cookies.get(this.#rememberCookie);

    if (cookie) await this.#guard.signIns().forgetToken(cookie);
    if (cookie !== undefined) this.#cookies.delete(this.#rememberCookie);
  }

  #setCookie(value: string, expiresAt: Date): void {
    const { secure, sameSite } = this.#sessionConfig;
    const left = Math.floor((expiresAt.getTime() - this.#clock.now()) / 1000);
    const maxAge = Number.isFinite(left) ? Math.max(0, left) : 0;

    this.#cookies.set(this.#rememberCookie, value, { httpOnly: true, secure, sameSite, maxAge });
    this.#queuedRemember = value;
  }

  #now(): number {
    return Math.floor(this.#clock.now() / 1000);
  }

  /**
   * `credentials`, with a session key: an account without one gets a fresh one (`updateSessionKey(id, key, null)`, which only writes over
   * none), because a binding over no key could not be told apart from one of a deleted account that had the same id. `undefined` when
   * another request wrote a key first, or when the account read back after the write is not the one that was read: a delete and a new
   * account under the same id before the write puts the key on the new row, where its password hash tells it apart. It cannot tell two
   * accounts apart that have neither a key nor a password (a passwordless sign-in): `Passkeys.signIn()` looks its passkey up again after the
   * sign-in for that.
   */
  async #withSessionKey(credentials: Credentials, caller: string): Promise<Credentials | undefined> {
    if (typeof credentials.sessionKey === 'string') return credentials;
    const rotated = await rotateSessionKey(this.#guard.users(), idOf(credentials.user), null, caller);

    if (rotated.kind !== 'rotated') return undefined;
    const { read } = rotated;

    if (read === undefined || read.sessionKey !== rotated.key || read.passwordHash !== credentials.passwordHash) return undefined;

    return { ...credentials, sessionKey: rotated.key };
  }

  async #credentials(user: AuthUser): Promise<Credentials> {
    const credentials = await this.#guard.users().findById(idOf(user) as never);

    if (!credentials) throw new Error(`Cannot sign in user ${idOf(user)}: the UserProvider does not find them.`);

    return credentials;
  }

  async #requireUser(method: string): Promise<AuthUser> {
    const user = await this.user();

    if (!user) throw missingMiddleware(`auth.${method}()`, 'a signed-in user', 'authenticate()', this[SERVED_ROUTE]());

    return user;
  }
}
