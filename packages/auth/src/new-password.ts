import { randomBytes } from 'node:crypto';
import { afterCommit } from '@marmeon/core';
import { withCode } from '@marmeon/core/internal';
import {
  keyNotStored,
  missingEmailChangeMethod,
  missingSignInMethod,
  passwordHashWritten,
  guardedWriteRefused,
  writeRefused,
} from './account-sessions.ts';
import { PasskeyRemoved, TwoFactorDisabled } from './events.ts';
import type { PasswordHash } from './hashing.ts';
import { dispatchForGuard, GuardContext } from './guard-context.ts';
import { APP_GUARD_NAMES } from './guard-names.ts';
import { forgetResetLinks } from './password-reset.ts';
import { logQuietly } from './quiet-log.ts';
import { onMysql, readCommittedTransaction } from './mysql.ts';
import { passwordResetHooks } from './reset-hooks.ts';
import { factorSources, NoTwoFactorState } from './two-factor/state.ts';
import type { AuthUser, AuthUserId, UserProvider } from './user.ts';

/** Thrown by {@link NewPassword.store} when the session key of the account changed since the caller read it (an ending landed meanwhile): the password change is rolled back. */
export class AccountClaimLost extends Error {}

/**
 * Stores a new password — what `Auth.updatePassword()` and `PasswordBroker.reset()` share: the new hash with a new session key (that
 * ends every other session), every sign-in of the user ended but the current one of a change (tokens with them), and with `AUTH_REVOKE_TOKENS_ON_PASSWORD_CHANGE=true` every API token of the user revoked, in one
 * transaction with the new hash (the app's `UserProvider` joins it), the tokens first — a password that changed never
 * leaves a token behind, and a failed revocation keeps the old password. The token store and the connections are looked up
 * only then: an app that keeps its tokens is not asked for them.
 *
 * A reset of an account whose address was never confirmed (`email_verified_at` is `null` and so is `first_verified_at`, the mark an
 * address once confirmed leaves behind; a user without that property counts by `email_verified_at` alone) also removes every passkey, the authenticator and the recovery codes and revokes every API token, whatever
 * the setting: whoever registered the address first may have attached a way in of their own, and the reset is the owner proving the
 * mailbox. A reset of an address that is not confirmed (`email_verified_at` is `null`) revokes every API token even when the account was
 * confirmed once: the confirmation may have been of another address, whose holder made the tokens and then switched to this one.
 * The factors are read again afterwards; one that survived is logged as an error. See `docs/passwords.md#resetting-the-password`.
 */
export class NewPassword {
  readonly #guard: GuardContext;
  #warnedUnknownVerification = false;

  /**
   * @internal Built by the container. Everything comes from `guard`: its stores and settings (a new password drops the account's pending
   * change of address and reset link, and revokes API tokens only where the guard has them), and the connections, events, logger and live endings.
   */
  constructor(guard: GuardContext) {
    this.#guard = guard;
  }

  /**
   * Stores `hash` as the password of the user `id` (`via`: a change or a reset), together with a new session key — how many API tokens it
   * revoked and the key (`Auth.updatePassword()` anchors its own session with it). A reset passes the
   * `user` it was made for: with `email_verified_at` of `null` it revokes the account's tokens too, and removes its factors where
   * `first_verified_at` is not set either. A user without that
   * property (an app that does not verify addresses, or a provider that did not load the column) loses nothing; with a factor source
   * bound, that is logged once. A change passes `read`, the session key its session was checked against (`null`: none), and so does a reset, the key its link was sealed against: the provider
   * writes the new key only over that one, in the statement of the hash (`expectedSessionKey`), and `keep`, the id of its own sign-in,
   * which stays without its remember-me token (every other sign-in ends). A new key written over the key of an
   * `AccountSessions.end()` that landed meanwhile would bring the ended session back, so a refused write throws {@link AccountClaimLost}
   * (for a reset: only when the account is gone or its key is not `read`; a refusal over an unchanged key is error A5; inside a transaction of the app on MySQL: every refusal). A change also loses
   * its claim over a later key found when it is read back; a reset stands, since its write held. Everything runs in one transaction, so that also rolls the tokens back.
   */
  async store(
    users: UserProvider,
    id: AuthUserId,
    hash: PasswordHash,
    via: 'change' | 'reset',
    user?: AuthUser,
    read?: string | null,
    keep?: string,
  ): Promise<{ readonly revoked: number; readonly sessionKey: string; readonly failure?: { readonly error: unknown } }> {
    const sessionKey = randomBytes(32).toString('base64url');
    const unconfirmed = via === 'reset' && user !== undefined && neverConfirmed(user);

    if (via === 'reset' && user !== undefined && (user as { email_verified_at?: unknown }).email_verified_at === undefined)
      this.#warnVerificationUnknown();
    const changes = this.#guard.emailChanges();

    if (changes && typeof changes.forget !== 'function') throw missingEmailChangeMethod('NewPassword', 'forget');
    const removed: { passkeys: boolean; factors: boolean } = { passkeys: false, factors: false };
    // A reset passes the key its link was sealed against, a change the key its session was checked against: the write holds only over it.
    const guarded = read !== undefined;
    const write = async (revoke: boolean): Promise<number> => {
      const state = unconfirmed ? this.#guard.factors() : undefined;

      if (state) {
        const had = await state.factors(id);

        // Always: `factors()` counts only confirmed factors, and an authenticator still being set up (its secret included) must go too.
        await state.removeAll(id);
        const left = await state.factors(id);

        removed.passkeys = had.includes('passkey') && !left.includes('passkey');
        // The owner is told only when nothing is left, so the mail is true.
        removed.factors = had.length > 0 && left.length === 0;
        if (left.length > 0)
          logQuietly(
            this.#guard.logger(),
            'error',
            'A password reset could not remove every second factor of an account whose address is not confirmed',
            { user: id, left },
          );
      }

      // The tokens go first: a revocation that fails writes no hash, also where the provider keeps its accounts outside this
      // transaction — a new password never stands next to live tokens.
      const revoked = revoke ? ((await this.#guard.accessTokens()?.revokeAll(id)) ?? 0) : 0;
      // The sign-ins go before the hash and key, tokens with them: a remember-me sign-in that is running (it consumed its token, then
      // reads the account) must not see the new key next to a token that still exists. A change keeps its own sign-in, but not its token.
      const signIns = this.#guard.signIns();

      if (typeof signIns.endAll !== 'function' || typeof signIns.dropToken !== 'function')
        throw missingSignInMethod('NewPassword', typeof signIns.endAll !== 'function' ? 'endAll' : 'dropToken');
      await signIns.endAll(id, via === 'change' ? keep : undefined);
      if (via === 'change' && keep !== undefined) await signIns.dropToken(id, keep);
      // A change of address a thief asked for under the old password must not survive the new one.
      await changes?.forget(id);
      // Inside the transaction: the tokens revoked above come back when the provider refuses to write. The new key is what ends every
      // other session (the fingerprint is made of the id and the key), written in the same statement as the hash.
      // The key a reset replaces is read now, so the read-back below can tell an ignored `sessionKey` from a later ending.
      const previous = read !== undefined ? read : ((await users.findById(id as never))?.sessionKey ?? null);
      const wrote = passwordHashWritten(
        await users.updatePasswordHash(id as never, hash, guarded ? { sessionKey, expectedSessionKey: read } : { sessionKey }),
        'NewPassword',
      );

      if (!wrote) {
        if (guarded && via === 'change')
          throw new AccountClaimLost('The sessions of the account ended before its password was changed.');

        if (guarded) {
          // Inside a transaction of the app on MySQL (REPEATABLE READ) the read below sees the snapshot from before the refused write, so it
          // cannot tell: the compare-and-set already decided, and a refusal is a lost claim.
          if (joined)
            throw new AccountClaimLost('The account was deleted or got a new session key before its password was reset.');
          // A reset tells an account that was deleted or got a new key since its link was sealed (the race it guards against) from a
          // provider that refuses for another reason (error A5).
          const now = await users.findById(id as never);

          if (now === undefined || now.sessionKey !== read)
            throw new AccountClaimLost('The account was deleted or got a new session key before its password was reset.');
          throw guardedWriteRefused('NewPassword');
        }

        throw writeRefused('NewPassword');
      }

      // Read back, as `rotateSessionKey()` does: a key that is not a string, or the old one, means the provider ignored `sessionKey` and
      // no other session would end. Another string is a later ending, which ended them as well.
      const stored = await users.findById(id as never);

      if (stored !== undefined && stored.sessionKey !== sessionKey) {
        if (typeof stored.sessionKey !== 'string' || stored.sessionKey === previous) throw keyNotStored('NewPassword');
        // Only a change loses its claim here: a reset's write held over the key its link was sealed against, and a later ending ended
        // every session as well; undoing it could leave the new hash next to tokens a provider outside the transaction kept.
        if (guarded && via === 'change')
          throw new AccountClaimLost('The sessions of the account ended before its password was changed.');
      }

      // A link mailed before the new password (to a mailbox a thief read) must not set another one.
      await forgetResetLinks(this.#guard.passwordResets(), stored?.user ?? user ?? {});
      // What a package holds as a way in of its own goes in this transaction too: a hook that throws undoes the reset. Only the app's
      // guard has hooks, and only a reset runs them (a change is made by the signed-in owner).
      if (via === 'reset') {
        // Unconfirmed when either view says so: the account as the reset found it, and as it reads back after the write (a provider whose write
        // also confirms the address must not make the reset keep what the owner never had).
        const emailConfirmed = isConfirmed(user) && (stored === undefined || isConfirmed(stored.user));

        for (const hook of passwordResetHooks(this.#guard.reauthenticationRoot())) await hook({ userId: id, emailConfirmed });
      }

      return revoked;
    };
    // The tokens go with every reset of an address nobody confirmed, also where `first_verified_at` keeps the factors: that mark may
    // be of an earlier address, whose holder made the tokens and then switched the account to this one (written at once with open
    // registration). The factors stay there, so the holder of a mistyped new address cannot wipe them; losing the tokens lets nobody in.
    const revokeTokens =
      this.#guard.settings.revokeTokensOnPasswordChange ||
      (via === 'reset' && user !== undefined && (user as { email_verified_at?: unknown }).email_verified_at === null);
    // Always in a transaction: a provider that breaks its contract (error A5) or a lost claim leaves neither the hash nor the revocations.
    // MySQL: the outermost transaction runs at READ COMMITTED, so that the factors read again after their removal are what is committed now, not the snapshot of the first read.
    const connections = this.#guard.connections();
    // Whether the transaction below joins one of the caller's: on MySQL it keeps that one's snapshot, where it would run at READ COMMITTED.
    const joined = onMysql(connections) && connections.inTransaction();
    const revoked = await readCommittedTransaction(connections, () => write(revokeTokens));

    if (revokeTokens)
      logQuietly(this.#guard.logger(), 'info', 'A new password revoked the API tokens of the user', {
        user: id,
        tokens: revoked,
        via,
        ...(this.#guard.names === APP_GUARD_NAMES ? {} : { guard: this.#guard.names.name }),
      });
    // A listener that throws must not keep the reset from ending the streams of the account: the new password already stands. A reset hands the failure
    // back, so that its caller can finish (free the account) before it throws it.
    let failure: { readonly error: unknown } | undefined;

    try {
      if (unconfirmed && user !== undefined) {
        if (removed.passkeys) await this.#dispatch(new PasskeyRemoved(user, 'reset'));
        if (removed.factors) await this.#dispatch(new TwoFactorDisabled(user, 'reset'));
      }
    } catch (error) {
      failure = { error };
    }

    // A reset ends every sign-in: the live streams of the account close once it committed (a change is announced by `Auth`, which
    // keeps its own session). Clean-up after the real effect: a failure is logged, never thrown.
    if (via === 'reset') {
      await afterCommit(async () => {
        try {
          await this.#guard.endings()?.endAccount(this.#guard.names.accountScope(id));
        } catch (error) {
          logQuietly(this.#guard.logger(), 'error', 'The live streams of an account could not be told its sign-ins ended', {
            error,
          });
        }
      });
    }

    if (failure !== undefined) return { revoked, sessionKey, failure };

    return { revoked, sessionKey };
  }

  /**
   * Throws, before a reset token is spent, when a source of the bound `TwoFactorState` cannot remove its factors (no `removeAll()`: JavaScript, a cast):
   * the reset of an account with an unconfirmed address would otherwise fail after the token is used up, and the owner could never reset.
   */
  assertReady(): void {
    const changes = this.#guard.emailChanges();

    if (changes && typeof changes.forget !== 'function') throw missingEmailChangeMethod('NewPassword', 'forget');
    const state = this.#guard.factors();

    if (factorSources(state).some((source) => typeof source.removeAll !== 'function')) {
      throw new TypeError(
        withCode(
          'A6',
          'The bound TwoFactorState has a source without removeAll(userId): a password reset could not remove the factors of an account with an unconfirmed address. Implement removeAll() in your source (docs/two-factor-authentication.md#setting-up).',
        ),
      );
    }
  }

  async #dispatch(event: object): Promise<void> {
    await dispatchForGuard(this.#guard, this.#guard.events(), event);
  }

  /** A user without `email_verified_at` is never treated as unconfirmed — which with factors bound means the rule is off, and the app should know. */
  #warnVerificationUnknown(): void {
    if (this.#warnedUnknownVerification || this.#guard.factors() instanceof NoTwoFactorState) return;
    this.#warnedUnknownVerification = logQuietly(
      this.#guard.logger(),
      'warn',
      'The user has no email_verified_at, so a password reset cannot tell an unconfirmed account and keeps its second factors and API tokens. Load the column in the UserProvider, or ignore this if the app does not verify addresses.',
    );
  }
}

/** Whether `email_verified_at` of `user` is set; a user that does not say counts as unconfirmed. */
function isConfirmed(user: AuthUser | undefined): boolean {
  const confirmed = (user as { email_verified_at?: unknown } | undefined)?.email_verified_at;

  return confirmed !== null && confirmed !== undefined;
}

/** Whether the address of `user` never was confirmed — not once before a later change of address cleared `email_verified_at`. */
function neverConfirmed(user: AuthUser): boolean {
  const { email_verified_at: confirmed, first_verified_at: first } = user as {
    email_verified_at?: unknown;
    first_verified_at?: unknown;
  };

  return confirmed === null && (first === null || first === undefined);
}
