/**
 * The framework's own entry points, for its packages and their tests: not API, can change in any release.
 * @internal
 */
export { authenticatedToken } from './test-token.ts';
export { withRequestGuard } from './request-guard.ts';
export {
  CONFIRM_REAUTHENTICATED,
  reauthenticator,
  type ReauthenticationProof,
  type Reauthenticator,
} from './reauthentication.ts';
export { onAccountForgotten } from './forget-hooks.ts';
export { onPasswordReset } from './reset-hooks.ts';
/** The app's passkey store, the one `Passkeys.signIn()` reads; unbound without `PasskeyServiceProvider`. */
export { APP_PASSKEY_STORE, type AppPasskeys } from './app-guard-context.ts';
export { idOf } from './user.ts';
/**
 * How a package that stores something for the signed-in account claims it: inside one transaction, `await auth[CLAIM_ACCOUNT]()` first
 * (a compare-and-set of the session key that locks the account's row until the commit; `false` means the session ended, so refuse and let
 * the transaction roll back), then write. After the rollback and again after the commit, `await auth[ACCOUNT_STILL_CLAIMED]()`: `false`
 * means the session ended meanwhile (it is signed out for good), and what was written is taken out again. A check that throws after the commit
 * takes the write out too, and its error is rethrown. `claimTransaction` opens that transaction (at READ COMMITTED). It is always the outermost transaction: it refuses inside another one on every driver, and its callers refuse before they do anything. A claim only restricts, it
 * refuses or signs out and never grants. `claimRefused` is the error for a claim that failed while the session still fits.
 */
export { ACCOUNT_STILL_CLAIMED, CLAIM_ACCOUNT } from './auth.ts';
/** `signIn()` while a check holds: `await auth[SIGN_IN_WHILE](user, stillHolds)` asks before the session is signed in and again before the sign-in stands; `false` leaves no trace of one. */
export { SIGN_IN_WHILE } from './auth.ts';
export { claimRefused } from './account-sessions.ts';
export { claimTransaction, refuseInTransaction } from './mysql.ts';
export { AUTH_STUBS } from './stub-files.ts';
export { isTokenGuard } from './define-guard.ts';
export { tokenOfGuard } from './tokens.ts';
/** The check a database store makes of the tables it reads and writes, on MySQL, on its first use (see `docs/authentication.md#mysql`). */
export { StoreTableCheck } from './store-drivers.ts';
