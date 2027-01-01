import { randomBytes } from 'node:crypto';
import { afterCommit, err, inTransaction, ok, type Result } from '@marmeon/core';
import { withCode, shownFor } from '@marmeon/core/internal';
import { EverySessionEnded } from './events.ts';
import { accountForgottenHooks } from './forget-hooks.ts';
import { dispatchForGuard, GuardContext } from './guard-context.ts';
import { APP_GUARD_NAMES } from './guard-names.ts';
import { forgetResetLinks } from './password-reset.ts';
import { logQuietly } from './quiet-log.ts';
import { factorSources, type TwoFactorState } from './two-factor/state.ts';
import { idOf, UserProvider, type AuthUserId, type Credentials } from './user.ts';

/** The error for a claim on the account's row that failed while the session still fits the account: the provider's `updateSessionKey(id, k, k)` did not return `true`. */
export function claimRefused(caller: string): Error {
  return new Error(
    withCode(
      'A5',
      `${caller}: UserProvider.updateSessionKey(id, key, expected) returned false for the key the session holds, which is still the stored one. ` +
        'It must return true when key equals the stored key and expected matches it, even if no value changes (do not skip no-op writes or count only changed rows).',
    ),
  );
}

/** The error for a provider whose `updateSessionKey()` does not answer with a boolean (the old contract). */
export function notABoolean(caller: string): Error {
  return new Error(
    withCode(
      'A5',
      `${caller}: UserProvider.updateSessionKey(id, key, expected) must return whether it stored the key (compare-and-set: write only ` +
        'when the stored key equals expected, in one statement). See docs/authentication.md#signing-out-other-devices-without-a-password.',
    ),
  );
}

/** The error for a provider without `updateSessionKey()` — a JavaScript app or a cast; a TypeScript provider cannot leave it out. */
export function missingSessionKeyMethod(caller: string): Error {
  return new Error(
    withCode(
      'A5',
      `${caller} needs UserProvider.updateSessionKey(id, key, expected): store the key in a column of the account ` +
        '(a session_key column) and hand it back as sessionKey from findById() and findForSignIn().',
    ),
  );
}

/**
 * Whether the provider wrote: `answer` of `UserProvider.updatePasswordHash()`, which must be a boolean. Anything else is a provider
 * that does not say — it could put an old hash back over a reset that landed meanwhile, and nobody would know.
 */
export function passwordHashWritten(answer: unknown, caller: string): boolean {
  if (typeof answer === 'boolean') return answer;
  throw new Error(
    withCode(
      'A5',
      `${caller}: UserProvider.updatePasswordHash(id, hash, { expected, sessionKey }) must return whether it wrote the hash (compare-and-set: ` +
        'with expected, write only when the stored hash equals it, in one statement). See docs/authentication.md#for-your-own-user-provider.',
    ),
  );
}

/** The error for a password write whose new session key `findById()` does not hand back: the provider ignored `sessionKey`, so no other session would end. */
export function keyNotStored(caller: string): Error {
  return new Error(
    withCode(
      'A5',
      `${caller}: UserProvider.updatePasswordHash(id, hash, { sessionKey }) must store the session key in the same statement and findById() must hand it back as sessionKey — ` +
        'the other sessions would stay signed in. Nothing is changed where the write runs in a transaction.',
    ),
  );
}

/**
 * The error for a guarded write (a reset, with `expectedSessionKey`) that answered `false` although the account still has the key it was
 * given: the provider's UPDATE filters by something else.
 */
export function guardedWriteRefused(caller: string): Error {
  return new Error(
    withCode(
      'A5',
      `${caller}: UserProvider.updatePasswordHash() answered false although the account still has the session key passed as expectedSessionKey: the provider filters its UPDATE by something else. ` +
        'Keep the comparison with expectedSessionKey, and write whenever it holds. Nothing was changed.',
    ),
  );
}

/** The error for a write without `expected` that answered `false`: it must write regardless, so the account is gone or the provider is scoped. A reset that passed `expectedSessionKey` is told a stale key or a deleted account from this by `NewPassword`. */
export function writeRefused(caller: string): Error {
  return new Error(
    withCode(
      'A5',
      `${caller}: UserProvider.updatePasswordHash(id, hash) answered false without expected: the account is gone, or the provider filters its UPDATE. ` +
        'It must write regardless of the stored hash. Nothing was changed.',
    ),
  );
}

/**
 * Replaces the session key of the account `id` by a new random one, so every other session's fingerprint stops matching.
 * `expected` is a string or `null` (compare-and-set: only while the stored key is that, `conflict` otherwise), or `undefined` to
 * write regardless — only for ending every session of an account. Throws when the provider cannot store a key, answers with the
 * old contract (no boolean), or does not hand the column back from `findById()`, since nobody would be signed out. `read` is the account as `findById()` answered after the
 * write (`undefined`: gone), for a caller that must know it is still the account it meant to write to.
 */
export async function rotateSessionKey(
  users: UserProvider,
  id: string | number,
  expected: string | null | undefined,
  caller: string,
): Promise<
  { readonly kind: 'rotated'; readonly key: string; readonly read: Credentials | undefined } | { readonly kind: 'conflict' }
> {
  if (typeof users.updateSessionKey !== 'function') throw missingSessionKeyMethod(caller);
  const notReturned = () =>
    new Error(
      withCode(
        'A5',
        `${caller} stored a new key, but UserProvider.findById() does not hand it back as sessionKey — the other ` +
          'sessions would stay signed in. Return the session_key column as sessionKey from findById() and findForSignIn().',
      ),
    );
  const key = randomBytes(32).toString('base64url');
  const stored: unknown = await users.updateSessionKey(id as never, key, expected);

  if (typeof stored !== 'boolean') throw notABoolean(caller);
  const credentials = await users.findById(id as never);

  if (!stored) {
    // Somebody else's key stands: the provider has to hand it back, or nothing here could tell a conflict from a lost write.
    if (credentials !== undefined && typeof credentials.sessionKey !== 'string') throw notReturned();

    return { kind: 'conflict' };
  }

  if (credentials === undefined) return { kind: 'rotated', key, read: undefined };
  // A string that is not ours is a later rotation by somebody else, which ends the sessions as well. The old key, or none, means
  // the provider said it wrote and did not (or does not hand the column back).
  if (
    typeof credentials.sessionKey !== 'string' ||
    (expected === undefined ? credentials.sessionKey !== key : credentials.sessionKey === expected)
  ) {
    throw notReturned();
  }

  return { kind: 'rotated', key, read: credentials };
}

/** The error for a sign-in store without a method that ends sign-ins (JavaScript, a cast; a TypeScript store cannot leave it out). */
export function missingSignInMethod(caller: string, method: string): Error {
  return new Error(
    withCode(
      'A6',
      `${caller} needs SignInStore.${method}(): ending the sign-ins of an account ends their remember-me tokens with them. A store extends SignInStore and implements every method. ` +
        'Nothing was changed. See docs/authentication.md#your-own-stores.',
    ),
  );
}

/** The error for a change-of-address store without a method that drops changes (JavaScript, a cast; a TypeScript store cannot leave it out). */
export function missingEmailChangeMethod(caller: string, method: string): Error {
  return new Error(
    withCode(
      'A6',
      `${caller} needs EmailChangeStore.${method}(): a change of address a thief asked for must not outlive the end of the sessions or a new password. A store extends EmailChangeStore and implements every method. ` +
        'Nothing was changed. See docs/authentication.md#your-own-stores.',
    ),
  );
}

/** The error for a store without a method `AccountSessions` uses in `caller` (JavaScript, a cast; a TypeScript store cannot leave it out). */
function refuseStore(caller: string, store: string, method: string): Error {
  return new Error(
    withCode(
      'A6',
      `${caller} needs ${store}.${method}(). A store extends ${store} and implements every method. Nothing was changed.`,
    ),
  );
}

/** The key of `AccountSessions`' announcement that sign-ins ended — for `Auth`, not re-exported from the package. */
export const ANNOUNCE_ENDED = Symbol('announceEnded');

/** What `AccountSessions.end()` did right away. */
export interface EndedSessions {
  /** How many sessions the store deleted at once (only the `database` driver can); the others end at their next request. */
  readonly removed: number;
  /** How many API tokens it revoked (0 when kept with `accessTokens: false`, or when no token store is bound). */
  readonly accessTokens: number;
}

/** What `AccountSessions.endEveryone()` did. */
export interface EveryoneEnded {
  /** How many accounts got a new session key. */
  readonly accounts: number;
  /** How many password-reset tokens it deleted (0 when kept with `resetTokens: false`). */
  readonly resetTokens: number;
  /** How many API tokens it revoked (0 when kept with `accessTokens: false`). */
  readonly accessTokens: number;
  /** How many sign-ins it deleted, their remember-me tokens with them. */
  readonly signIns: number;
}

/**
 * Ends every session and every remember-me cookie of one account, such as after an incident or an operator's reset, and tidies up
 * after a deleted one with `forget()`. Inject it into
 * a command, a job or an admin controller. With sign-ins switched on, their rows go too. See `docs/authentication.md#ending-every-session-of-a-user`.
 */
export class AccountSessions {
  readonly #guard: GuardContext;

  /**
   * @internal Built by the container. The users, stores, events, clock, logger and live endings come from `guard`; a guard without API
   * tokens, change-of-address store or user sessions (`accessTokens()`, `emailChanges()` or `userSessions()` answering `undefined`) has
   * nothing of that kind to end.
   */
  constructor(guard: GuardContext) {
    this.#guard = guard;
  }

  /**
   * @internal
   * Tells the live streams of the account that its sign-ins ended (they close, and the browsers still signed in connect again).
   * Tidying up after the real effect: a failure is logged, never thrown. Internal, like the sign-out of other devices: `Auth` calls it.
   */
  async [ANNOUNCE_ENDED](userId: string | number): Promise<void> {
    try {
      await this.#guard.endings()?.endAccount(this.#guard.names.accountScope(userId));
    } catch (error) {
      logQuietly(this.#guard.logger(), 'error', 'The live streams of an account could not be told its sign-ins ended', { error });
    }
  }

  /**
   * Ends the account's sign-ins (their remember-me tokens with them), replaces its session key, then deletes the sessions a store can find,
   * the account's password-reset link and its API tokens (`{ accessTokens: false }` keeps the tokens, such as for an integration that outlives a sign-out). Answers
   * `missing` when the id is not valid or no such account exists, with nothing written. Throws, naming the remedy, when the
   * `UserProvider` cannot store a session key: without one a running remember-me sign-in could outlive the call. Throws inside
   * a database transaction: each step commits on its own, and a rollback would bring the deleted tokens back.
   */
  async end(
    userId: AuthUserId,
    options: { readonly accessTokens?: boolean } = {},
  ): Promise<Result<EndedSessions, { readonly kind: 'missing' }>> {
    // `end(id, false)` is the obvious mix-up with the options object; a non-object would silently mean the default.
    if (typeof options !== 'object' || options === null) {
      throw new TypeError('AccountSessions.end() takes its options as an object: end(userId, { accessTokens: false }).');
    }

    const { accessTokens = true } = options;

    if (typeof this.#guard.signIns().endAll !== 'function') throw missingSignInMethod('AccountSessions.end()', 'endAll');
    if (inTransaction()) {
      throw new Error(
        'AccountSessions.end() must run outside a database transaction: each step commits on its own, and a rollback would bring the ended sign-ins back.',
      );
    }

    if (typeof this.#guard.users().updateSessionKey !== 'function') {
      throw missingSessionKeyMethod('AccountSessions.end()');
    }

    const changes = this.#guard.emailChanges();

    if (changes && typeof changes.forget !== 'function') throw missingEmailChangeMethod('AccountSessions.end()', 'forget');
    const resets = this.#guard.passwordResets();

    if (resets && typeof resets.forget !== 'function')
      throw refuseStore('AccountSessions.end()', 'PasswordResetTokenStore', 'forget');
    const access = accessTokens ? this.#guard.accessTokens() : undefined;

    if (access && typeof access.revokeAll !== 'function')
      throw refuseStore('AccountSessions.end()', 'AccessTokenStore', 'revokeAll');
    const id = userId as string | number;

    if (id === '' || (typeof id === 'number' && !Number.isSafeInteger(id))) return err({ kind: 'missing' });
    const found = await this.#guard.users().findById(id as never);

    if (found === undefined) return err({ kind: 'missing' });
    // The order is the invariant: tokens first, so that when a later step fails no remember-me cookie signs in again (and a
    // sign-in that is running finds its token gone); then the key, which ends the sessions of every driver; the store last, as a
    // tidy-up that frees the rows at once.
    await this.#guard.signIns().endAll(idOf(found.user));
    // Written regardless of the stored key (`expected` undefined): a request replacing it at the same time cannot make this fail.
    // A request that checked its session against an older key cannot bind itself to this one (`Auth` anchors to what it verified).
    if ((await rotateSessionKey(this.#guard.users(), id, undefined, 'AccountSessions.end()')).kind === 'conflict') {
      if ((await this.#guard.users().findById(id as never)) === undefined) return err({ kind: 'missing' });
      throw new Error(
        'AccountSessions.end(): UserProvider.updateSessionKey(id, key, undefined) answered false for an account that exists — it must write regardless of the stored key.',
      );
    }

    // The key is rotated: every session is over, and the open streams close, whatever the tidying up below does.
    try {
      const removed = (await this.#guard.userSessions()?.end(id)) ?? 0;

      // Rows a request made since the first `endAll()` (a sign-in that was running) go too; the key has ended their sessions already.
      await this.#guard.signIns().endAll(idOf(found.user));
      // Last, after the key: every session is over whatever fails above, and a store that fails here leaves only the steps after it to run again.
      // The API tokens, the live credential, come first; then the reset link (a mailbox a thief read) and the pending change of address.
      const revoked = access ? await access.revokeAll(idOf(found.user)) : 0;

      if (resets) await forgetResetLinks(resets, found.user);
      await changes?.forget(idOf(found.user));

      return ok({ removed, accessTokens: revoked });
    } finally {
      await this[ANNOUNCE_ENDED](idOf(found.user)); // the account's own id, not the one the caller wrote
    }
  }

  /**
   * Ends what belongs to an account whose row is deleted: its sign-ins (remember-me tokens with them), API tokens, password-reset links
   * (the address in both forms), pending change of address, second factors, recovery codes and passkeys at once, what other packages keep under the id (the linked provider accounts of `@marmeon/oauth`; a hook that throws reaches the caller, and inside a transaction rolls the delete back, and inside a transaction each hook runs again after the commit, where a failure is logged and a link a new account with the same id makes in the moment before that run is removed too: it can only take access away, and linking again works), its stored sessions, live streams and the counters keyed by its id (sign-ins, password checks, second-factor codes, passkey confirmation) once the transaction commits (with a second pass over what a request stored meanwhile).
   * Call it inside the transaction that deletes the row, right after the delete. It also clears a chosen id in the transaction that creates the new account, before the insert (`docs/authentication.md#when-an-id-is-used-again`). Answers `exists`, with nothing written, while
   * `UserProvider.findById()` still finds the id (use `end()` for an account that stays). Throws a `TypeError` for an argument that is
   * not an id and an address (`email: null` for none), and error A6 before writing anything when a store lacks a method it needs; a
   * failure of the stored sessions or live streams after the commit is logged, not thrown. See `docs/authentication.md#after-an-account-is-deleted`.
   */
  async forget(account: {
    readonly id: AuthUserId;
    readonly email: string | null;
  }): Promise<Result<void, { readonly kind: 'exists' }>> {
    const refused = () =>
      new TypeError("AccountSessions.forget() takes the deleted account's id and address: forget({ id, email }).");

    if (typeof account !== 'object' || account === null) throw refused();
    const { id, email } = account as { readonly id: unknown; readonly email: unknown };

    if (!((typeof id === 'string' && id !== '') || (typeof id === 'number' && Number.isSafeInteger(id)))) throw refused();
    if (email !== null && typeof email !== 'string') throw refused();

    const caller = 'AccountSessions.forget()';
    const signIns = this.#guard.signIns();

    if (typeof signIns.endAll !== 'function') throw missingSignInMethod(caller, 'endAll');
    const resets = this.#guard.passwordResets();

    if (resets && typeof resets.forget !== 'function') throw refuseStore(caller, 'PasswordResetTokenStore', 'forget');
    const access = this.#guard.accessTokens();

    if (access && typeof access.revokeAll !== 'function') throw refuseStore(caller, 'AccessTokenStore', 'revokeAll');
    const changes = this.#guard.emailChanges();

    if (changes && typeof changes.forget !== 'function') throw missingEmailChangeMethod(caller, 'forget');
    const factors = this.#guard.factors();

    if (typeof factors.removeAll !== 'function') throw refuseStore(caller, 'TwoFactorState', 'removeAll');
    const passkeys = this.#guard.passkeyStore() as TwoFactorState | undefined;
    // A store the state lists as a source is emptied by `factors.removeAll()`; one it does not list (an app's own state) is reached by its handle.
    const passkeysOutside = passkeys !== undefined && !factorSources(factors).includes(passkeys) ? passkeys : undefined;

    if (passkeysOutside !== undefined && typeof passkeysOutside.removeAll !== 'function')
      throw refuseStore(caller, 'PasskeyStore', 'removeAll');
    // No key is rotated: there is no row to hold one. An account that is still there is refused rather than half-ended with `end()`'s
    // steps: dropping its tokens but leaving its session would look like a sign-out and is not one.
    if ((await this.#guard.users().findById(id as never)) !== undefined) return err({ kind: 'exists' });
    const inside = inTransaction();
    const forgotten = id as AuthUserId;

    await signIns.endAll(forgotten);
    await access?.revokeAll(forgotten);
    if (resets && email !== null) await forgetResetLinks(resets, { email });
    await changes?.forget(forgotten);
    // A factor, a passkey, a setup or new recovery codes are stored under a claim on the account's row and checked again after the commit,
    // which finds no account once the delete committed (and takes what it stored out again): no second pass here.
    await factors.removeAll(forgotten);
    await passkeysOutside?.removeAll(forgotten);
    // Last of the writes, in the caller's transaction when there is one: what other packages keep under the id (their own tables) goes with the rest; a throw reaches the caller of `forget()`.
    for (const hook of accountForgottenHooks(this.#guard.reauthenticationRoot())) await hook({ userId: forgotten });

    const logger = () => this.#guard.logger();

    // Stored sessions and live streams cannot join a transaction, and must not end for a delete that rolls back. Each failure is logged
    // and not thrown: `afterCommit` errors reach the caller of the committing `transaction()` as if the delete had failed, and the
    // account is gone, so each session ends at its next request anyway.
    await afterCommit(async () => {
      try {
        await this.#guard.userSessions()?.end(forgotten);
      } catch (error) {
        logQuietly(logger(), 'error', 'The stored sessions of a deleted account could not be ended', { error });
      }

      if (inside) {
        // Sign-ins, links, tokens and changes a request stored between the steps above and the commit; this narrows the window and does not close it.
        try {
          await signIns.endAll(forgotten);
        } catch (error) {
          logQuietly(logger(), 'error', 'The sign-ins of a deleted account could not be ended after the commit', { error });
        }

        try {
          if (resets && email !== null) await forgetResetLinks(resets, { email });
        } catch (error) {
          logQuietly(logger(), 'error', 'The reset links of a deleted account could not be deleted after the commit', { error });
        }

        try {
          await access?.revokeAll(forgotten);
        } catch (error) {
          logQuietly(logger(), 'error', 'The API tokens of a deleted account could not be revoked after the commit', { error });
        }

        try {
          await changes?.forget(forgotten);
        } catch (error) {
          logQuietly(
            logger(),
            'error',
            'The pending change of address of a deleted account could not be dropped after the commit',
            {
              error,
            },
          );
        }

        // A link another package wrote between its hook and the commit (it does not see the rows of this transaction, nor this transaction its row) is taken now.
        for (const hook of accountForgottenHooks(this.#guard.reauthenticationRoot())) {
          try {
            await hook({ userId: forgotten });
          } catch (error) {
            logQuietly(
              logger(),
              'error',
              'What another package keeps for a deleted account could not be deleted after the commit',
              {
                error,
              },
            );
          }
        }
      }

      // After the commit, so that a delete that rolls back keeps the count the owner may still need.
      await this.#guard.signInThrottle.clearDeletedAccount(forgotten);
      await this[ANNOUNCE_ENDED](id);
    });

    return ok();
  }

  /**
   * Ends every session of every account at once, such as after a leak: deletes every sign-in (the remember-me tokens with them), writes
   * one fresh session key into every account in a single statement, then deletes the sign-ins once more (one made in between) and the rest. Only the sign-ins go before the keys; the
   * rest follows them, so a store that fails never keeps a session alive. It also deletes every password-reset token and revokes
   * every API token, since a thief may hold either; `resetTokens: false` and `accessTokens: false` keep them. Each session of every driver and
   * instance ends at its next request. Throws, naming the remedy and before anything is deleted, when the `UserProvider` has no
   * `updateEverySessionKey()` or a store it will use lacks its `forgetEveryone()`/`revokeEveryone()` (JavaScript, a cast); throws when the
   * provider's `sampleId` account cannot be read back with the new key (a missing `sampleId` is an error too); throws inside a
   * database transaction, as `end()` does. A later failure leaves the earlier steps done (the error says which); calling again is safe. The thrown message quotes the cause
   * and stays raw (the log gets it masked): redact it before showing it. See
   * `docs/authentication.md#ending-every-session-of-every-account`.
   */
  async endEveryone({
    accessTokens = true,
    resetTokens = true,
  }: { readonly accessTokens?: boolean; readonly resetTokens?: boolean } = {}): Promise<EveryoneEnded> {
    // It would tell the live streams of every account, the app's too: nothing of a package guard's own ends every account's sessions.
    if (this.#guard.names !== APP_GUARD_NAMES)
      throw new Error(
        `AccountSessions.endEveryone() is not available to the guard '${this.#guard.names.name}': it ends the sessions of the app's accounts.`,
      );
    if (inTransaction()) {
      throw new Error(
        'AccountSessions.endEveryone() must run outside a database transaction: each step commits on its own, and a rollback would bring the ended sign-ins back.',
      );
    }

    const users = this.#guard.users();

    if (typeof users.updateEverySessionKey !== 'function') {
      throw new Error(
        withCode(
          'A5',
          'AccountSessions.endEveryone() needs UserProvider.updateEverySessionKey(key): write the key into the session_key column of every account ' +
            'with one UPDATE, and hand it back as sessionKey from findById() and findForSignIn().',
        ),
      );
    }

    // Every store this call will use is checked now: a store without the method (JavaScript, a cast) must refuse before anything is deleted.
    const refuse = (store: string, method: string, keep?: string) =>
      new Error(
        withCode(
          'A6',
          `AccountSessions.endEveryone() needs ${store}.${method}() — delete every row of the store in one statement${keep === undefined ? '' : `, or keep what it holds with ${keep}`}. Nothing was changed.`,
        ),
      );

    if (typeof this.#guard.signIns().endEveryone !== 'function') throw refuse('SignInStore', 'endEveryone');
    const revokeResets = resetTokens;
    const resets = revokeResets ? this.#guard.passwordResets() : undefined;

    if (revokeResets && typeof resets?.forgetEveryone !== 'function')
      throw refuse('PasswordResetTokenStore', 'forgetEveryone', '{ resetTokens: false } (--keep-reset-tokens)');
    const changes = this.#guard.emailChanges();

    if (changes && typeof changes.forgetEveryone !== 'function') throw refuse('EmailChangeStore', 'forgetEveryone');
    const revokeAccess = accessTokens;
    const access = revokeAccess ? this.#guard.accessTokens() : undefined;

    if (revokeAccess && typeof access?.revokeEveryone !== 'function')
      throw refuse('AccessTokenStore', 'revokeEveryone', '{ accessTokens: false } (--keep-api-tokens)');
    // The order is the invariant. Only the sign-ins go before the keys: no remember-me cookie may sign in again once a later
    // step fails (and a remember-me sign-in that is running finds its token gone). Then the keys, which end the sessions of every
    // driver and, by writing every account's row, hold back a second factor that is being stored (`CLAIM_ACCOUNT`) and end a waiting
    // second-factor step. Everything else follows the keys, so a store that cannot be emptied (a missing table) never keeps a session
    // alive. A step that fails leaves the ones before it done, and a second call finishes.
    const done: Record<string, number> = {};
    const later = [...(resets ? ['resetTokens'] : []), ...(access ? ['accessTokens'] : []), ...(changes ? ['emailChanges'] : [])];
    let keys: 'not-rotated' | 'unconfirmed' | 'rotated' = 'not-rotated';
    const step = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
      try {
        return await run();
      } catch (error) {
        const state =
          Object.keys(done).length === 0
            ? 'nothing was changed yet'
            : `done: ${Object.entries(done)
                .map(([key, count]) => `${key} ${count}`)
                .join(', ')}`;
        const missing = later.filter((key) => !(key in done)).join(', ');
        const keysState =
          keys === 'rotated'
            ? `every session is already ended; still missing: ${missing}`
            : keys === 'unconfirmed'
              ? 'the keys were written but could not be confirmed'
              : 'the keys are NOT rotated, so every session is still live';
        // A store that cannot be emptied fails the same way on every run: name the way out.
        const optOut =
          name === 'password-reset tokens'
            ? '; if that store cannot be emptied, keep the reset tokens with --keep-reset-tokens ({ resetTokens: false })'
            : name === 'API tokens'
              ? '; if that store cannot be emptied, keep the API tokens with --keep-api-tokens ({ accessTokens: false })'
              : '';
        const advice = `${keys === 'unconfirmed' ? 'fix the UserProvider, then run it again' : 'run it again'}${optOut}`;

        // A log message is never masked, and the cause may quote a secret: the log gets the error as a field, the thrown error keeps the cause in its message.
        logQuietly(
          this.#guard.logger(),
          'error',
          `AccountSessions.endEveryone() failed at "${name}" (${state}; ${keysState}) — ${advice}.`,
          { step: name, done, error },
        );
        const shown = shownFor(error) ?? error;
        const cause = shown instanceof Error ? shown.message : String(shown);

        throw new Error(`AccountSessions.endEveryone() failed at "${name}" (${state}; ${keysState}): ${cause} — ${advice}.`, {
          cause: error,
        });
      }
    };
    let signIns = (done.signIns = await step('sign-ins', () => this.#guard.signIns().endEveryone()));
    const key = randomBytes(32).toString('base64url');
    // 'unconfirmed' too: the keys may have been written, and a stream that stays open is the worse mistake.
    const rotated = () => keys !== 'not-rotated';

    try {
      const accounts = await step('session keys', async () => {
        const written: unknown = await users.updateEverySessionKey!(key);

        keys = 'unconfirmed';
        const count = (written as { accounts?: unknown } | null | undefined)?.accounts;

        if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
          throw new Error(
            withCode(
              'A5',
              'UserProvider.updateEverySessionKey(key) must return { accounts, sampleId }: how many accounts it wrote, as a count (a whole number, 0 or more).',
            ),
          );
        }

        const sampleId = (written as { sampleId?: unknown }).sampleId;

        if (sampleId === undefined) {
          if (count > 0) {
            throw new Error(
              withCode(
                'A5',
                'UserProvider.updateEverySessionKey(key) must return the id of one account it wrote (sampleId), so that the new key can be read back.',
              ),
            );
          }
        } else {
          const credentials = await users.findById(sampleId as never);

          if (credentials?.sessionKey !== key) {
            throw new Error(
              withCode(
                'A5',
                'cannot confirm the new key: UserProvider.updateEverySessionKey(key) wrote, but findById(sampleId) ' +
                  (credentials === undefined
                    ? 'finds no account'
                    : 'does not hand the new key back as sessionKey (is it cached, or not returned?)') +
                  ' — every session may still be live. findById() must return the session_key column as sessionKey, read after the write.',
              ),
            );
          }
        }

        keys = 'rotated';

        return count;
      });

      done.accounts = accounts;
      // Once more now that the keys are written: a sign-in that was running between the first pass and the keys made a row (and maybe a token), which no key ends.
      done.signIns = signIns += await step('sign-ins', () => this.#guard.signIns().endEveryone());
      const revokedResets = (done.resetTokens = resets ? await step('password-reset tokens', () => resets.forgetEveryone!()) : 0);
      const revokedAccess = (done.accessTokens = access ? await step('API tokens', () => access.revokeEveryone!()) : 0);

      // Last: the opt-in store must not hold back the API tokens when it fails.
      if (changes) done.emailChanges = await step('changes of address', () => changes.forgetEveryone());
      const ended: EveryoneEnded = { accounts, resetTokens: revokedResets, accessTokens: revokedAccess, signIns };

      logQuietly(this.#guard.logger(), 'warn', 'Ended every session of every account', {
        ...ended,
        emailChanges: done.emailChanges,
      });
      // The work is done: a listener that fails must not make the caller run it again.
      try {
        await dispatchForGuard(
          this.#guard,
          this.#guard.events(),
          new EverySessionEnded(ended, new Date(this.#guard.clock().now())),
        );
      } catch (error) {
        logQuietly(this.#guard.logger(), 'error', 'A listener of EverySessionEnded failed', { error });
      }

      return ended;
    } finally {
      // As soon as the keys are rotated every session is over, whatever a later step does: the open streams close either way.
      if (rotated()) {
        try {
          await this.#guard.endings()?.endEverySession();
        } catch (error) {
          logQuietly(this.#guard.logger(), 'error', 'The live streams could not be told every sign-in ended', { error });
        }
      }
    }
  }
}
