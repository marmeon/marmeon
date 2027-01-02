import type { RateLimiter } from '@marmeon/cache';
import { APP_GUARD_NAMES, type GuardNames } from './guard-names.ts';

/**
 * Whose password check this is: the sign-in's own random key (it survives `regenerate()` within a sign-in, a new sign-in has a new one),
 * and whether that sign-in began with a typed password (`attempt()`), as opposed to a passkey or `signIn()`.
 */
export interface PasswordCheckScope {
  readonly session: string;
  readonly typed: boolean;
}

/** Per sign-in: five a minute and twenty an hour. */
const SESSION_WINDOWS = [
  { name: 'minute', attempts: 5, seconds: 60 },
  { name: 'hour', attempts: 20, seconds: 3600 },
] as const;

/** Per account, for sign-ins that did not begin with a typed password: twenty an hour across all of them. */
const ACCOUNT_WINDOW = { attempts: 20, seconds: 3600 } as const;

/** Per account, for every sign-in, typed or not: stolen sessions cannot add their own limits up past it. */
const ACCOUNT_DAY_WINDOW = { attempts: 100, seconds: 86_400 } as const;

type Names = Pick<GuardNames, 'limiterKey'>;

/**
 * The guard a scope comes from. An enumerable symbol and not a WeakMap: `{ ...scope, typed: false }` must keep its guard, or the check
 * would count against the app's user with the same id. `Symbol.for`, so that a second installed copy of the package reads it too.
 */
const SCOPE_GUARD: unique symbol = Symbol.for('marmeon.auth.passwordCheckGuard');

interface GuardScope extends PasswordCheckScope {
  readonly [SCOPE_GUARD]?: Names;
}

/** `scope` as the guard of `names` hands it out; the app guard's stays as it is, since a scope without a guard is the app's. @internal */
export function guardPasswordCheckScope(scope: PasswordCheckScope, names: Names): PasswordCheckScope {
  if (names === APP_GUARD_NAMES) return scope;
  const bound: GuardScope = { ...scope, [SCOPE_GUARD]: names };

  return bound;
}

const namesOf = (scope: GuardScope): Names => scope[SCOPE_GUARD] ?? APP_GUARD_NAMES;

const sessionKey = (window: string, scope: PasswordCheckScope, names: Names) =>
  names.limiterKey(`password-check-${window}:session:${scope.session}`);
const accountKey = (userId: number | string, names: Names) => names.limiterKey(`password-check-hour:account:${userId}`);
const accountDayKey = (userId: number | string, names: Names) => names.limiterKey(`password-check-day:account:${userId}`);

// The day of an app's own secrets, counted apart: a password reset, which whoever controls the mailbox can ask for, replaces
// the password and not that secret, so it must not hand out fresh attempts at it.
export const ownSecretDayKey = (userId: number | string, names: Names): string =>
  names.limiterKey(`own-secret-check-day:account:${userId}`);

/** A password check that is held up: the seconds to wait, and `account: true` when it is the account's cap and not the sign-in's own windows. */
export interface PasswordThrottled {
  readonly kind: 'throttled';
  readonly retryAfterSeconds: number;
  readonly account?: true;
}

/** Why a signed-in user's password was not accepted: it is wrong, or the checks are held up (`Auth.checkPassword()`). */
export type PasswordCheckError = { readonly kind: 'invalid-password' } | PasswordThrottled;

/**
 * Counts one check of a signed-in user's password, before it is made (atomically: parallel guesses cannot all slip under the limit).
 * Returns the wait when a window is used up, else `undefined`. Every sign-in has its own windows, so one cannot use up
 * another's; the account's cap is shared by the sign-ins that did not begin with a typed password — a stolen passkey-only session
 * cannot lock the owner (who typed the password to sign in) out of the check, but cannot guess across sessions either.
 * One generous cap of a day holds for the account across all its sign-ins, typed or not.
 * `account: true` says the account's cap held the check up. The hourly cap is passed by signing in again with the password
 * (`attempt()`), the hourly and daily count of password checks start over with a completed password reset, and the daily cap of
 * an app's own secret only by waiting: it is counted apart and a reset leaves it.
 * For a password, `Auth.checkPassword()` is the way: it counts, checks and clears. This is for the app's own secrets of a signed-in user.
 * It counts under the names of the guard whose `passwordCheckScope()` gave the scope, also for a copy by spread or `Object.assign()`.
 * Every other scope counts as the app guard's: one you build yourself, also from the `session` and `typed` of another, a
 * `structuredClone()`, one read back from JSON. Take the scope and `userId` from the same guard.
 */
export async function takePasswordCheck(
  limiter: RateLimiter,
  scope: PasswordCheckScope,
  userId: number | string,
): Promise<PasswordThrottled | undefined> {
  const names = namesOf(scope);
  const key = ownSecretDayKey(userId, names);
  const heldByTheDay = async (): Promise<PasswordThrottled> => ({
    kind: 'throttled',
    retryAfterSeconds: Math.max(1, await limiter.availableInSeconds(key)),
    account: true,
  });

  // A check this day refuses anyway must not use up the counts of the password checks, which `checkPassword()` shares.
  if (await limiter.tooManyAttempts(key, ACCOUNT_DAY_WINDOW.attempts)) return heldByTheDay();
  const held = await takeGuardPasswordCheck(limiter, scope, userId, names);

  if (held !== undefined) return held;
  // The gate: the read above alone would let parallel checks slip past the cap.
  if (await limiter.attempt(key, { maxAttempts: ACCOUNT_DAY_WINDOW.attempts, decay: ACCOUNT_DAY_WINDOW.seconds }))
    return undefined;

  return heldByTheDay();
}

/** {@link takePasswordCheck} for the guard of `names`: its counters carry the guard's name. @internal */
export async function takeGuardPasswordCheck(
  limiter: RateLimiter,
  scope: PasswordCheckScope,
  userId: number | string,
  names: Names,
): Promise<PasswordThrottled | undefined> {
  const waits: number[] = [];
  let account = false;

  for (const window of SESSION_WINDOWS) {
    const key = sessionKey(window.name, scope, names);

    if (!(await limiter.attempt(key, { maxAttempts: window.attempts, decay: window.seconds })))
      waits.push(await limiter.availableInSeconds(key));
  }

  // Only a check the sign-in itself allows counts against the account: one that is held up has guessed nothing.
  if (waits.length === 0 && !scope.typed) {
    const key = accountKey(userId, names);

    if (!(await limiter.attempt(key, { maxAttempts: ACCOUNT_WINDOW.attempts, decay: ACCOUNT_WINDOW.seconds }))) {
      waits.push(await limiter.availableInSeconds(key));
      account = true;
    }
  }

  if (waits.length === 0) {
    const key = accountDayKey(userId, names);

    if (!(await limiter.attempt(key, { maxAttempts: ACCOUNT_DAY_WINDOW.attempts, decay: ACCOUNT_DAY_WINDOW.seconds }))) {
      waits.push(await limiter.availableInSeconds(key));
      account = true;
    }
  }

  if (waits.length === 0) return undefined;

  return { kind: 'throttled', retryAfterSeconds: Math.max(1, ...waits), ...(account ? { account: true as const } : {}) };
}

/**
 * A right password clears the sign-in's minute (the hours stay: a slow guesser is still counted). It clears the minute of the guard
 * the scope comes from, chosen as in {@link takePasswordCheck}.
 */
export function clearPasswordCheck(limiter: RateLimiter, scope: PasswordCheckScope): Promise<void> {
  return clearGuardPasswordCheck(limiter, scope, namesOf(scope));
}

/** {@link clearPasswordCheck} for the guard of `names`. @internal */
export async function clearGuardPasswordCheck(limiter: RateLimiter, scope: PasswordCheckScope, names: Names): Promise<void> {
  await limiter.clear(sessionKey('minute', scope, names));
}

/** Every counter of the password checks that is keyed by the account's id. */
export const accountCheckKeys = (userId: number | string, names: Names): string[] => [
  accountKey(userId, names),
  accountDayKey(userId, names),
];
