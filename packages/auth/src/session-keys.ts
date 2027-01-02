import type { Session } from '@marmeon/session';
import { SESSION_USER_KEY } from '@marmeon/session';
import type { SignInVia } from './events.ts';
import type { GuardNames } from './guard-names.ts';
import type { SecondFactor } from './two-factor/state.ts';

/** Session keys of the signed-in user — `_`-prefixed: framework bookkeeping, left out of `session.all()`. */
export const AUTH_SESSION_KEYS = {
  /** The user's id (the session package's key: the `database` session driver copies it into `user_id`). */
  id: SESSION_USER_KEY,
  /** The account's fingerprint when the session signed in: its id and session key (`SessionFingerprints`). */
  password: '_auth_password',
  /** When the password was last typed (sign-in, confirmation), in Unix seconds — for `confirmedPassword()`. */
  confirmedAt: '_auth_confirmed_at',
  /** Signed in by the remember-me cookie, not by a password. */
  viaRemember: '_auth_via_remember',
  /** When the sign-in happened, in Unix seconds — the start of its absolute lifetime (`AUTH_SESSION_MAX_HOURS`); no activity extends it. */
  signedInAt: '_auth_signed_in_at',
  /** For a session restored by the remember-me cookie: when its token ends, in Unix seconds — the session never outlives it. */
  rememberUntil: '_auth_remember_until',
  /** A correct password whose account still owes a second factor — not a sign-in (see {@link PendingSecondFactor}). */
  pending: '_auth_pending',
  /** When this session proved a second factor, in Unix seconds — for the middleware that asks for one. */
  twoFactorAt: '_auth_two_factor_at',
  /** The sign-in's row in `SignInStore` — its end ends the session. */
  signIn: '_auth_sign_in',
  /** A random key of this sign-in (new at every sign-in): what its password checks are counted under, whatever the session id. */
  throttleKey: '_auth_throttle_key',
  /** Set when the sign-in began with a typed password (`attempt()`, including its second factor), never by a passkey or `signIn()`. */
  typedPassword: '_auth_typed_password',
} as const;

/**
 * The session key of the sign-in rows this browser ended whose delete has not committed (see {@link PendingSignInEnd}). One key for
 * every guard: a sign-out empties the whole session, and each guard keeps the entries of the others when it writes its own.
 */
export const PENDING_ENDS_KEY = '_auth_pending_ends';

/**
 * A sign-in row this browser ended (a sign-out, a sign-in over it) whose delete has not committed: the sign-in store failed, or a rollback
 * undid it. Its token would keep a copy of the remember-me cookie working, so the browser's session carries it and the guard's `Auth` ends
 * it at a later request. No secret: the row's id is what the session carried before, and the cookie's selector is never kept.
 */
export interface PendingSignInEnd {
  /** The guard whose sign-in store holds the row (`web` for the app's). */
  readonly guard: string;
  readonly userId: string | number;
  readonly id: string;
}

/**
 * What the session keeps between the password and the second factor. It names the account, but nothing in the session
 * signs anybody in until {@link COMPLETE_PENDING} has checked it again.
 */
export interface PendingSecondFactor {
  readonly id: string | number;
  /** The account's fingerprint at the password step: a new session key in between (a new password writes one) ends the wait. */
  readonly fingerprint: string;
  readonly remember: boolean;
  readonly via: SignInVia;
  /** Unix seconds when the password was typed (`via` is `attempt`); a sign-in nobody typed a password for has none. */
  readonly typedAt?: number;
  /** Unix seconds. */
  readonly until: number;
  readonly failures: number;
  readonly factors: readonly SecondFactor[];
}

/**
 * What each key of {@link AUTH_SESSION_KEYS} holds, by the key's name here. The session package does not know these keys (they are no
 * `SessionData` fields), so app code gets no typed way to write one: a forged `_auth_confirmed_at` would open the sudo window.
 */
export interface AuthSessionKeys {
  id: string | number;
  password: string;
  confirmedAt: number;
  viaRemember: boolean;
  signedInAt: number;
  rememberUntil: number;
  pending: PendingSecondFactor;
  twoFactorAt: number;
  signIn: string;
  throttleKey: string;
  typedPassword: boolean;
}

/** What a sign-in state change does with a field. `write-or-forget`: the caller says which, by a value or `undefined`. */
type FieldRule = 'write' | 'write-or-forget' | 'forget' | 'keep';

/**
 * `signedIn`: a sign-in, a restore by the remember-me cookie included. `held`: a sign-in that waits for its second factor.
 * `takenBack`: the sign-in this request just made is undone. `dated`: a session without `signedInAt` (from before it was kept, or
 * made by `actingAs()`) gets one.
 */
export type SignInChange = 'signedIn' | 'held' | 'takenBack' | 'dated';

/** A rule for every field of {@link AuthSessionKeys} at every {@link SignInChange}. */
export type SignInFields = { readonly [F in keyof AuthSessionKeys]: Readonly<Record<SignInChange, FieldRule>> };

/**
 * What each {@link SignInChange} does with each sign-in field of one guard: `write` a new value, `forget` it or `keep` it. A sign-out
 * is not in it, because `session.invalidate()` empties the session of every guard; `webauthn` and `intended` are not either, because no
 * change touches them.
 */
export const SIGN_IN_FIELDS = {
  id: { signedIn: 'write', held: 'forget', takenBack: 'forget', dated: 'keep' },
  password: { signedIn: 'write', held: 'forget', takenBack: 'forget', dated: 'keep' },
  // A proof belongs to the account signed in when it was given: a caller with a new one writes it once the sign-in stands. At `dated`
  // it would predate the sign-in time written now, and the clock skew would let one from just before count.
  confirmedAt: { signedIn: 'forget', held: 'forget', takenBack: 'forget', dated: 'forget' },
  // A restore writes `viaRemember` and `rememberUntil`, every other sign-in forgets those of the session before. At `dated` the token's end still bounds it.
  viaRemember: { signedIn: 'write-or-forget', held: 'forget', takenBack: 'forget', dated: 'keep' },
  signedInAt: { signedIn: 'write', held: 'forget', takenBack: 'forget', dated: 'write' },
  rememberUntil: { signedIn: 'write-or-forget', held: 'forget', takenBack: 'forget', dated: 'keep' },
  // At `takenBack`, the sign-in has forgotten an older wait already: what is there is the wait this request wrote when it held.
  pending: { signedIn: 'forget', held: 'write', takenBack: 'keep', dated: 'keep' },
  // A proof, as above. At `dated` it is checked against the clock only, never against `signedInAt`: `actingAs()` sets it without one.
  twoFactorAt: { signedIn: 'forget', held: 'forget', takenBack: 'forget', dated: 'keep' },
  signIn: { signedIn: 'write', held: 'forget', takenBack: 'forget', dated: 'keep' },
  // At `dated`, a running count of password checks must not start over.
  throttleKey: { signedIn: 'write', held: 'forget', takenBack: 'forget', dated: 'keep' },
  // A proof, as `confirmedAt`.
  typedPassword: { signedIn: 'forget', held: 'forget', takenBack: 'forget', dated: 'forget' },
} as const satisfies SignInFields;

type FieldsWith<C extends SignInChange, R extends FieldRule> = {
  [F in keyof AuthSessionKeys]: [Extract<(typeof SIGN_IN_FIELDS)[F][C], R>] extends [never] ? never : F;
}[keyof AuthSessionKeys];

/** The values a change needs: every field it writes, and none it forgets or keeps. */
export type SignInValues<C extends SignInChange> = { readonly [F in FieldsWith<C, 'write'>]: AuthSessionKeys[F] } & {
  readonly [F in FieldsWith<C, 'write-or-forget'>]: AuthSessionKeys[F] | undefined;
} & { readonly [F in FieldsWith<C, 'forget' | 'keep'>]?: never };

/**
 * Reads a sign-in key — the app guard's, or `names`' (a package guard's). The value came from the session store, so it is `unknown`:
 * every reader checks the type it needs.
 */
export function readAuth(session: Session, key: keyof AuthSessionKeys, names?: Pick<GuardNames, 'session'>): unknown {
  return session.get((names?.session ?? AUTH_SESSION_KEYS)[key]);
}

/** The keys whose write is a completed password confirmation or second factor. Not `id`: a sign-in can still be held or taken back after it. */
const COMPLETING = new Set<keyof AuthSessionKeys>(['confirmedAt', 'twoFactorAt']);

/** The guards that completed something on this request, by session. Only {@link noteActed} adds to it. */
const ACTED = new WeakMap<Session, Set<string>>();

/**
 * The guards (`web` for the app's) that signed in, confirmed the password or proved a second factor on the request `session` belongs to:
 * the page `redirect().intended()` follows is the one of whoever acted, whatever the route's middleware says.
 */
export function guardsThatActed(session: Session): ReadonlySet<string> {
  return ACTED.get(session) ?? new Set();
}

/**
 * Notes that `guard` completed something on this request. For a sign-in, call it only once the sign-in stands: a note is never taken back.
 */
export function noteActed(session: Session, guard: string): void {
  const acted = ACTED.get(session) ?? new Set<string>();

  acted.add(guard);
  ACTED.set(session, acted);
}

/**
 * Writes a sign-in key with the type {@link AuthSessionKeys} names for it. A completed password confirmation or second factor notes the guard
 * as having acted, unless `completes` is false: a restore from the remember-me cookie proves nothing on this request.
 */
export function writeAuth<K extends keyof AuthSessionKeys>(
  session: Session,
  key: K,
  value: AuthSessionKeys[K],
  names?: Pick<GuardNames, 'session' | 'name'>,
  completes = true,
): void {
  session.put<string>((names?.session ?? AUTH_SESSION_KEYS)[key], value);
  if (completes && COMPLETING.has(key)) noteActed(session, names?.name ?? 'web');
}

/**
 * Applies `change` to the sign-in fields of the guard `names`, as {@link SIGN_IN_FIELDS} says. It forgets before it asks `values`, so at
 * `signedIn` and `held` a value that cannot be computed leaves no sign-in in the session; `session.regenerate()` is the caller's.
 */
export function changeSignIn<C extends SignInChange>(
  session: Session,
  change: C,
  names: Pick<GuardNames, 'session' | 'name'>,
  values: () => SignInValues<C>,
): void {
  const fields = Object.keys(SIGN_IN_FIELDS) as (keyof AuthSessionKeys)[];

  session.forget(...fields.filter((field) => SIGN_IN_FIELDS[field][change] !== 'keep').map((field) => names.session[field]));
  const given = values() as Partial<AuthSessionKeys>;

  for (const field of fields) {
    const rule: FieldRule = SIGN_IN_FIELDS[field][change];
    const value = given[field];

    if ((rule === 'write' || rule === 'write-or-forget') && value !== undefined)
      writeAuth<keyof AuthSessionKeys>(session, field, value, names);
  }
}
