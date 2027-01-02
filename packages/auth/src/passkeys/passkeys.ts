import { createHash } from 'node:crypto';
import { clientKey, RateLimiter } from '@marmeon/cache';
import { err, ok, type Clock, type EventDispatcher, type Logger, type Result } from '@marmeon/core';
import { afterTransactionEnds } from '@marmeon/core/internal';
import { logQuietly } from '../quiet-log.ts';
import type { Connections } from '@marmeon/database';
import { ClientInfo } from '@marmeon/http';
import { CookieJar } from '@marmeon/router';
import { Session, SessionConfig } from '@marmeon/session';
import { claimRefused, type AccountSessions } from '../account-sessions.ts';
import {
  ACCOUNT_STILL_CLAIMED,
  type Auth,
  CLAIM_ACCOUNT,
  DROP_REMEMBER_TOKEN,
  READ_PENDING,
  servedRouteOf,
  SIGN_IN_VERIFIED,
} from '../auth.ts';
import { missingMiddleware } from '../guard-stamp.ts';
import { claimTransaction, refuseInTransaction } from '../mysql.ts';
import { writeAuth } from '../session-keys.ts';
import type { AuthConfig } from '../config.ts';
import {
  PasskeyCloneSuspected,
  PasskeyRegistered,
  PasskeyRemoved,
  PasskeySignInFailed,
  RecoveryCodesGenerated,
  TwoFactorChallengeFailed,
  TwoFactorDisabled,
  TwoFactorEnabled,
} from '../events.ts';
import type { PasswordThrottled } from '../password-throttle.ts';
import { FACTOR_CHANGE_MAX_AGE_SECONDS, secondFactorProvenWithin } from '../two-factor/proof.ts';
import { generateRecoveryCodes, hashRecoveryCode } from '../two-factor/recovery-codes.ts';
import { dispatchForGuard, GUARD_FEATURE, GUARD_PASSKEYS, GuardContext, type GuardPasskeyKit } from '../guard-context.ts';
import type { GuardNames } from '../guard-names.ts';
import { confirmKey } from '../passkey-counters.ts';
import {
  NoTwoFactorState,
  type SecondFactor,
  VERIFY_SECOND_FACTOR,
  type PasskeyAssertion,
  type PasskeyVerdict,
  type TwoFactorState,
} from '../two-factor/state.ts';
import type { TwoFactorStore } from '../two-factor/store.ts';
import { idOf, type AuthUser, type AuthUserId, type Credentials, type UserProvider } from '../user.ts';
import { CHALLENGE_SECONDS, issueChallenge, takeChallenge, type ChallengePurpose } from './challenge.ts';
import { PasskeyConfig } from './config.ts';
import { PASSKEY_COLUMNS, PasskeyStore, type PasskeyRecord } from './store.ts';
import { authenticationOptions, registrationOptions, verifyAuthentication, verifyRegistration } from './webauthn.ts';
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from './json.ts';

/**
 * Failed passwordless attempts per address and minute. Only failures count (behind one shared address many people sign in, and an
 * attacker must not be able to lock the owner out by sending garbage). A bad response cannot be guessed, so this limits load, not guessing.
 */
const SIGN_IN_WINDOW = { attempts: 60, seconds: 60 } as const;
/** Passkey confirmations of sudo mode per account and minute; a response cannot be guessed, so this limits load and a signed-in thief's tries. */
const CONFIRM_WINDOW = { attempts: 10, seconds: 60 } as const;
const MAX_NAME_LENGTH = 100;
/** Passkeys per account: more is no use, and every one adds to what `excludeCredentials` and the list carry. */
const MAX_PASSKEYS = 20;

/** The challenge a response was signed for (from its `clientDataJSON`), or `undefined` when it does not carry one. */
function signedChallenge(response: AuthenticationResponseJSON): string | undefined {
  try {
    const raw = (response as { response?: { clientDataJSON?: unknown } } | null)?.response?.clientDataJSON;

    if (typeof raw !== 'string') return undefined;
    const challenge = (JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { challenge?: unknown } | null)?.challenge;

    return typeof challenge === 'string' ? challenge : undefined;
  } catch {
    return undefined;
  }
}

/** Why a passkey ceremony did not count. `clone-suspected`: the passkey's counter did not move forward, it may have been copied. */
export type PasskeyError =
  | { readonly kind: 'no-challenge' }
  | { readonly kind: 'expired' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'clone-suspected' }
  | { readonly kind: 'throttled'; readonly retryAfterSeconds: number };

/** Why `register()` did not add the passkey. */
export type RegisterError =
  | { readonly kind: 'no-challenge' }
  | { readonly kind: 'expired' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'invalid-password' }
  | PasswordThrottled
  | { readonly kind: 'limit' }
  | { readonly kind: 'duplicate' }
  /** The session ended while the passkey was being added (another device changed the password, `AccountSessions.end()`): nothing is kept. */
  | { readonly kind: 'signed-out' };

/** What a settings page lists of a passkey. */
export interface PasskeySummary {
  readonly id: number;
  readonly name: string;
  readonly createdAt: Date;
  readonly lastUsedAt: Date | null;
  /** A possible clone: it signs nobody in until the password releases it. */
  readonly suspended: boolean;
  /** Synchronised to the user's other devices (the backup flag the authenticator reported). */
  readonly synced: boolean;
}

/**
 * Passkeys for the current request: register them, sign in without a password, prove one as the second factor of a sign-in or again in a signed-in session, and confirm sudo mode with one. See
 * `docs/passkeys.md#managing-passkeys`.
 *
 * Invariants: a challenge works once and only for its purpose (it leaves the stored session before anything is checked); user verification is
 * required everywhere; RP ID and origins come from configuration; a passkey signs in only its own account; a sign count that does not
 * move forward refuses the sign-in, is never written and ends every session of the account; the first passkey is a factor like an authenticator app and ends the other
 * devices' sessions, and so does removing one. Every failure refuses.
 */
export class Passkeys {
  /** @internal Read by `defineGuard()`, which takes this class as its `passkeys` option. */
  static readonly [GUARD_FEATURE] = 'passkeys';

  /** @internal What `defineGuard()` builds a guard's passkey store and readiness check from, without importing this folder. */
  static readonly [GUARD_PASSKEYS]: GuardPasskeyKit = {
    config: PasskeyConfig,
    columns: PASSKEY_COLUMNS,
    isStore: (store) => store instanceof PasskeyStore,
    store: (connections, clock, tables) => new PasskeyStore(connections, clock, { tables }),
  };

  readonly #guard: GuardContext;
  readonly #names: GuardNames;
  readonly #auth: Auth;
  readonly #accountSessions: AccountSessions;
  readonly #session: Session;
  readonly #store: PasskeyStore;
  readonly #twoFactorStore: TwoFactorStore;
  readonly #state: TwoFactorState;
  readonly #config: PasskeyConfig;
  readonly #authConfig: AuthConfig;
  readonly #rememberCookie: string;
  readonly #connections: Connections;
  readonly #limiter: RateLimiter;
  readonly #events: EventDispatcher;
  readonly #request: ClientInfo;
  readonly #users: UserProvider;
  readonly #cookies: CookieJar;
  readonly #clock: Clock;
  readonly #logger: Logger;

  /** @internal Built by the container. The users, stores, settings, names and events of the guard come from `guard`. */
  constructor(
    guard: GuardContext,
    session: Session,
    config: PasskeyConfig,
    limiter: RateLimiter,
    request: ClientInfo,
    cookies: CookieJar,
    sessionConfig: SessionConfig,
  ) {
    const store = guard.passkeyStore();
    const twoFactorStore = guard.totp();

    // The context types its passkey store loosely (the main entry may not reach this folder), so it is checked here: whatever is not a
    // `PasskeyStore` — nothing, or another kind of object — means the guard has no passkeys, and nothing is taken in its place.
    if (!(store instanceof PasskeyStore) || twoFactorStore === undefined)
      throw new TypeError(
        `Passkeys are not available for the guard "${guard.names.name}": it has no PasskeyStore and TwoFactorStore.`,
      );
    this.#guard = guard;
    this.#names = guard.names;
    this.#auth = guard.auth();
    this.#accountSessions = guard.accountSessions();
    this.#session = session;
    this.#store = store;
    this.#twoFactorStore = twoFactorStore;
    this.#state = guard.factors();
    this.#config = config;
    this.#authConfig = guard.settings;
    this.#connections = guard.connections();
    this.#limiter = limiter;
    this.#events = guard.events();
    this.#request = request;
    this.#users = guard.users();
    this.#cookies = cookies;
    this.#clock = guard.clock();
    this.#logger = guard.logger();
    this.#rememberCookie = guard.names.rememberCookie(guard.settings, sessionConfig);
  }

  /** Dispatches what the guard makes of `event`: the app's own event for the app, the guard's own class for a package guard. */
  async #emit(event: object): Promise<void> {
    await dispatchForGuard(this.#guard, this.#events, event);
  }

  // -- Registration ----------------------------------------------------------------------------------------------------------

  /**
   * The options for `navigator.credentials.create()`. Needs a signed-in user with a recent confirmation (`confirmedPassword()`: a password or a passkey);
   * opens the one challenge of this session, for registering. The user handle in the options is kept with the challenge, and
   * `register()` stores the passkey with that very handle.
   */
  async registrationOptions(): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const user = await this.#requireRecentPassword('registrationOptions');

    // Without a bound source of factors a registered passkey would never be asked for at sign-in: fail closed before anything is made.
    if (this.#state instanceof NoTwoFactorState)
      throw new Error(
        'Passkeys need a source of factors: bind TwoFactorState to combineFactors(TwoFactorStore, PasskeyStore) in a provider of your auth module.',
      );
    const id = idOf(user);

    await this.#requireRecentSecondFactor('registrationOptions', id);
    const relyingParty = this.#config.relyingParty();
    const userHandle = await this.#store.userHandle(id);
    const { bytes } = issueChallenge(this.#session, 'register', this.#now(), id, userHandle, this.#names);
    const account = user as { email?: unknown; name?: unknown };
    const email = typeof account.email === 'string' ? account.email : String(id);

    return registrationOptions({
      ...relyingParty,
      rpName: this.#authConfig.appName ?? relyingParty.rpId,
      userHandle: Buffer.from(userHandle, 'base64url'),
      userName: email,
      userDisplayName: typeof account.name === 'string' ? account.name : email,
      challenge: bytes,
      existing: (await this.#store.forUser(id)).map((passkey) => ({
        credentialId: passkey.credentialId,
        transports: passkey.transports,
      })),
    });
  }

  /**
   * Adds the passkey the browser made. Needs a signed-in user with a recent confirmation (`confirmedPassword()`: a password or a passkey), and the password again in the same form —
   * for every passkey, not only the first: a passkey outlives a password change, so a stolen session in the sudo window must not be able to add one.
   * The password check is throttled per sign-in (five a minute, twenty an hour), and per account where the sign-in did not begin with a typed password; see `Auth.checkPassword()`. When it is the account's first factor, the other
   * devices are signed out — sessions and remember-me tokens, a second time after the insert, as `TwoFactor.confirm()` does — and the
   * account gets recovery codes, shown now and never again. `recoveryCodes` is `null` for a later passkey.
   *
   * Order: the challenge leaves the stored session, the throttle counts, the password is checked, the response is verified, the other devices
   * are signed out, and the passkey and the recovery codes are stored in one transaction.
   * When a check after that transaction (of the session, or reading the factors) throws, what was stored is taken out again (a failure to do
   * that is logged) and you get that error.
   * Throws inside a database transaction, before it does anything; see docs/authentication.md#inside-a-transaction-of-your-own.
   */
  async register(
    response: RegistrationResponseJSON,
    name: string,
    password: string,
  ): Promise<Result<{ recoveryCodes: readonly string[] | null }, RegisterError>> {
    refuseInTransaction('Passkeys.register()');
    const user = await this.#requireRecentPassword('register');
    const id = idOf(user);

    // Before the challenge is taken: a session that may not add a passkey keeps the challenge it holds.
    await this.#requireRecentSecondFactor('register', id);
    // First of all, so that this challenge is spent whatever happens next.
    const taken = await takeChallenge(this.#session, 'register', () => this.#now(), id, this.#names);

    if (!taken.ok) return err(taken.error);
    if (!(await this.#spend(taken.value.challenge))) return err({ kind: 'no-challenge' });
    const handle = taken.value.userHandle;

    if (handle === undefined) return err({ kind: 'invalid' });
    if ((await this.#store.forUser(id)).length >= MAX_PASSKEYS) return err({ kind: 'limit' });

    const first = (await this.#state.factors(id)).length === 0;

    // The first factor is turned on with the account's password (checked below), and signs the other devices out with a new session key.
    if (first && ((await this.#users.findById(id as never))?.passwordHash ?? null) === null)
      throw new Error(
        'passkeys.register() needs an account with a password for its first factor: the password is checked before it is turned on.',
      );
    if (typeof password !== 'string' || password === '') return err({ kind: 'invalid-password' });
    const checked = await this.#auth.checkPassword(password);

    if (!checked.ok) return err(checked.error);

    const verified = await verifyRegistration(
      response,
      { ...this.#config.relyingParty(), challenge: taken.value.challenge },
      this.#logger,
    );

    if (!verified.ok) return err({ kind: 'invalid' });
    const cleanName = cleanedName(name);
    const recoveryCodes = first ? generateRecoveryCodes() : null;

    // Before the factor exists, so that a failure after this point leaves it off and the other devices out — never the factor on and an old session alive.
    // `false`: this device's remember-me cookie was a copy, and everything of the account is ended, this session too.
    if (first && !(await this.#auth.updateSessionKey())) return err({ kind: 'signed-out' });
    // `rerun`: the work writes only the database (the passkey, the recovery codes, the authenticator setup); its calls into the app are the claim's compare-and-set of
    // the `UserProvider` to the same key and its read `findById()`, and the codes and the verified key are made before it, so a run after a deadlock repeats nothing outside the rolled-back transaction.
    const created = await claimTransaction(
      this.#connections,
      async () => {
        // First, so the account's row is locked until the commit: a session that ended meanwhile stores no passkey.
        if (!(await this.#auth[CLAIM_ACCOUNT]())) return err({ kind: 'signed-out' } as const);
        const result = await this.#store.create({ userId: id, userHandle: handle, name: cleanName, ...verified.value });

        if (result.ok && recoveryCodes !== null) {
          await this.#twoFactorStore.replaceRecoveryCodes(
            id,
            recoveryCodes.map((code) => hashRecoveryCode(this.#names.recoveryCodeContext(id), code)),
          );
          // An authenticator setup begun before this first factor has no confirmed secret to protect: left over, it could later be confirmed as a further factor.
          await this.#twoFactorStore.removeTotp(id, { lastFactor: false });
        }

        return result; // an err rolls the transaction back
      },
      { rerun: true },
    );

    if (!created.ok) {
      if (created.error.kind !== 'signed-out') return err({ kind: 'duplicate' });
      // After the rollback: ends the session for good. A session that still fits means the claim itself failed.
      if (await this.#auth[ACCOUNT_STILL_CLAIMED]()) throw claimRefused('passkeys.register()');

      return err(created.error);
    }

    // Once more now that the passkey is committed, with a fresh read and no lock (also for a provider whose compare-and-set takes
    // no lock): an ending that landed in between takes it out again, and so does a check that throws. Before the second sign-out below,
    // which writes the key anew.
    let claimed: boolean;

    try {
      claimed = await this.#auth[ACCOUNT_STILL_CLAIMED]();
    } catch (error) {
      await this.#takeOut(id, created.value.id).catch(() => {}); // logged there; the error of the check is the one that counts
      throw error;
    }

    if (!claimed) {
      await this.#takeOut(id, created.value.id);

      return err({ kind: 'signed-out' });
    }

    if (first) {
      // Once more, now that the factor is committed: a session or token made in the window since the first sign-out dies here.
      // `false`, or a throw after which the session does not check out: it ended meanwhile (or nothing can tell), and the passkey does not stay.
      let stillSignedIn: boolean;

      try {
        stillSignedIn = await this.#auth.updateSessionKey();
        if (stillSignedIn) await this.#auth[DROP_REMEMBER_TOKEN]();
      } catch (error) {
        if (!(await this.#auth[ACCOUNT_STILL_CLAIMED]().catch(() => false))) {
          await this.#takeOut(id, created.value.id).catch(() => {}); // logged there, as above
          throw error;
        }

        logQuietly(
          this.#logger,
          'error',
          'A passkey was registered as the first factor, but signing out the other devices a second time failed: sessions made meanwhile may be open',
          { user: id, error },
        );
        throw error;
      }

      if (!stillSignedIn) {
        await this.#takeOut(id, created.value.id);

        return err({ kind: 'signed-out' });
      }

      this.#cookies.delete(this.#rememberCookie);
    }

    // The state must see the passkey, else sign-in would never ask for it: a state bound to something else fails closed here.
    let reported: readonly SecondFactor[];

    try {
      reported = await this.#state.factors(id);
    } catch (error) {
      await this.#takeOut(id, created.value.id).catch(() => {}); // logged there, as above
      throw error;
    }

    if (!reported.includes('passkey')) {
      await this.#takeOut(id, created.value.id).catch(() => {}); // logged there; the configuration error is what the caller has to see
      throw new Error(
        'The TwoFactorState does not report the passkey that was just registered: bind it to combineFactors(TwoFactorStore, PasskeyStore). The registration is rolled back; a failure to do that is logged.',
      );
    }

    if (first) writeAuth(this.#session, 'twoFactorAt', this.#now(), this.#names);
    await this.#emit(new PasskeyRegistered(user, cleanName));
    if (first) {
      await this.#emit(new TwoFactorEnabled(user, 'passkey'));
      await this.#emit(new RecoveryCodesGenerated(user));
    }

    return ok({ recoveryCodes });
  }

  /** Takes the passkey just registered out again; a failure is logged and thrown, since the passkey may then be on. */
  async #takeOut(userId: AuthUserId, passkeyId: number): Promise<void> {
    try {
      await this.#store.remove(userId, passkeyId, { lastFactorAllowed: true });
    } catch (error) {
      logQuietly(
        this.#logger,
        'error',
        'A passkey was registered, but a check after it did not pass, and taking it out again failed: the passkey may be on without its owner having added it',
        { user: userId, error },
      );
      throw error;
    }
  }

  // -- Signing in ------------------------------------------------------------------------------------------------------------

  /** The options for a passwordless sign-in: no list of credentials (nothing is learnt about who exists), user verification required. */
  async signInOptions(): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const { bytes } = issueChallenge(this.#session, 'sign-in', this.#now(), undefined, undefined, this.#names);

    return authenticationOptions({ rpId: this.#config.relyingParty().rpId, challenge: bytes });
  }

  /**
   * Signs in with a passkey alone — the verified passkey with user verification is the whole sign-in, no second factor follows. The user is
   * the passkey's own account, and the response must carry that account's user handle. `remember` keeps the device signed in.
   * The `SignedIn` event says `via: 'passkey'`.
   */
  async signIn(
    response: AuthenticationResponseJSON,
    options: { readonly remember?: boolean } = {},
  ): Promise<Result<AuthUser, PasskeyError>> {
    const wait = await this.#waitForSignIn();

    if (wait !== undefined) return err({ kind: 'throttled', retryAfterSeconds: wait });
    const account: { credentials?: Credentials | undefined } = {};
    const checked = await this.#check(response, 'sign-in', undefined, account);
    // Only the account state the assertion was checked against is signed in: a reset or an ending in between makes it `expired` (and so `invalid` here).
    const signedIn =
      checked.ok && account.credentials !== undefined
        ? await this.#auth[SIGN_IN_VERIFIED](checked.value.userId, options, account.credentials, () =>
            this.#stillTheirs(checked.value),
          )
        : undefined;

    if (checked.ok && signedIn?.ok) return ok(signedIn.value);
    // Counted: a failure of any kind (not a success — many people sign in from behind one address).
    await this.#limiter.hit(this.#signInKey(), SIGN_IN_WINDOW.seconds);

    return checked.ok ? err({ kind: 'invalid' }) : checked;
  }

  /**
   * Whether `passkey` is still that account's: the account may have been replaced under its id while the session key was written (an
   * account without a password and without a key looks the same to the key write), and then its passkey is gone or another row's.
   */
  async #stillTheirs(passkey: PasskeyRecord): Promise<boolean> {
    const still = await this.#store.findByCredentialId(passkey.credentialId);

    return still !== undefined && still.id === passkey.id && String(still.userId) === String(passkey.userId);
  }

  /**
   * The options for proving a passkey as the second factor of the waiting sign-in: only the account's own passkeys are allowed.
   * `no-challenge` or `expired` without a good pending sign-in.
   */
  async challengeOptions(): Promise<
    Result<PublicKeyCredentialRequestOptionsJSON, { readonly kind: 'no-challenge' } | { readonly kind: 'expired' }>
  > {
    const pending = await this.#auth[READ_PENDING]();

    if (pending === undefined) return err({ kind: 'no-challenge' });
    if (pending === 'expired') return err({ kind: 'expired' });
    const { bytes } = issueChallenge(this.#session, 'second-factor', this.#now(), pending.userId, undefined, this.#names);
    const allow = (await this.#store.forUser(pending.userId))
      .filter((passkey) => passkey.suspendedAt === null)
      .map((passkey) => ({ credentialId: passkey.credentialId, transports: passkey.transports }));

    return ok(await authenticationOptions({ rpId: this.#config.relyingParty().rpId, challenge: bytes, allow }));
  }

  /**
   * The options for proving a passkey again in the session that is signed in, for `TwoFactor.stepUp({ passkey })`: only the signed-in
   * account's own passkeys are allowed, and the challenge is bound to that account. Needs a signed-in user. `no-challenge` when the
   * account has no usable passkey. The route that serves it needs its own limit — it opens a challenge per call.
   */
  async stepUpOptions(): Promise<Result<PublicKeyCredentialRequestOptionsJSON, { readonly kind: 'no-challenge' }>> {
    const user = await this.#requireUser('stepUpOptions');
    const id = idOf(user);
    const allow = (await this.#store.forUser(id))
      .filter((passkey) => passkey.suspendedAt === null)
      .map((passkey) => ({ credentialId: passkey.credentialId, transports: passkey.transports }));

    if (allow.length === 0) return err({ kind: 'no-challenge' });
    const { bytes } = issueChallenge(this.#session, 'step-up', this.#now(), id, undefined, this.#names);

    return ok(await authenticationOptions({ rpId: this.#config.relyingParty().rpId, challenge: bytes, allow }));
  }

  /**
   * The options for confirming sudo mode with a passkey, for `confirm()`: only the signed-in account's own passkeys are allowed, and the
   * challenge is bound to that account and to this purpose. Needs a signed-in user. `no-challenge` when the account has no usable
   * passkey. The route that serves it needs its own limit — it opens a challenge per call.
   */
  async confirmOptions(): Promise<Result<PublicKeyCredentialRequestOptionsJSON, { readonly kind: 'no-challenge' }>> {
    const user = await this.#requireUser('confirmOptions');
    const id = idOf(user);
    const allow = (await this.#store.forUser(id))
      .filter((passkey) => passkey.suspendedAt === null)
      .map((passkey) => ({ credentialId: passkey.credentialId, transports: passkey.transports }));

    if (allow.length === 0) return err({ kind: 'no-challenge' });
    const { bytes } = issueChallenge(this.#session, 'confirm', this.#now(), id, undefined, this.#names);

    return ok(await authenticationOptions({ rpId: this.#config.relyingParty().rpId, challenge: bytes, allow }));
  }

  /**
   * Confirms sudo mode (`confirmedPassword()`) with a passkey of the signed-in account from `confirmOptions()`, like a typed password
   * would: the verified response (user verification required) is the proof, the challenge works once. The session gets a new id and
   * counts as having proven a second factor. A wrong answer to the open challenge fires `TwoFactorChallengeFailed` with `during: 'confirm'`; an answer to a challenge that was replaced is `expired` and fires nothing. Throttled per account (ten a minute). Needs a signed-in user.
   */
  async confirm(response: AuthenticationResponseJSON): Promise<Result<void, PasskeyError>> {
    const user = await this.#requireUser('confirm');
    const id = idOf(user);
    const key = confirmKey(id, this.#names);

    if (!(await this.#limiter.attempt(key, { maxAttempts: CONFIRM_WINDOW.attempts, decay: CONFIRM_WINDOW.seconds })))
      return err({ kind: 'throttled', retryAfterSeconds: Math.max(1, await this.#limiter.availableInSeconds(key)) });
    // No open challenge, or an answer signed for another one (a second tab, a double click), is not judged: the owner's own correct passkey can meet it.
    const challenge = await this.#takeChallenge('confirm', id);

    if (!challenge.ok) return err(challenge.error);
    // Such an answer can never succeed, and staying silent only hides answers that were never judged; the client starts again.
    const signed = signedChallenge(response);

    if (signed !== undefined && signed !== challenge.value) return err({ kind: 'expired' });
    const checked = await this.#answer(response, challenge.value, id);

    if (!checked.ok) {
      // An answer that was given and failed: the owner may want to know. The client learns nothing more.
      if (checked.error.kind === 'invalid' || checked.error.kind === 'clone-suspected') {
        await this.#emit(
          new TwoFactorChallengeFailed(
            user,
            { ip: this.#request.ip, userAgent: this.#request.userAgent, during: 'confirm' },
            new Date(this.#clock.now()),
          ),
        );
      }

      return err(checked.error);
    }

    await this.#limiter.clear(key);
    // The session gains a privilege it did not have: a new id, as at sign-in and in a step-up.
    this.#session.regenerate();
    const now = this.#now();

    writeAuth(this.#session, 'confirmedAt', now, this.#names);
    writeAuth(this.#session, 'twoFactorAt', now, this.#names);

    return ok();
  }

  /** @internal What `TwoFactor.challenge({ passkey })` and `stepUp({ passkey })` call, after they have found the account and counted the attempt. */
  async [VERIFY_SECOND_FACTOR](
    userId: AuthUserId,
    assertion: PasskeyAssertion,
    during: 'sign-in' | 'step-up' = 'sign-in',
  ): Promise<PasskeyVerdict> {
    // No challenge to answer (a timeout, a double submit) is `stale`; only an answer that was given and failed is `wrong`.
    const challenge = await this.#takeChallenge(during === 'step-up' ? 'step-up' : 'second-factor', userId);

    if (!challenge.ok) return 'stale';

    return (await this.#answer(assertion as AuthenticationResponseJSON, challenge.value, userId)).ok ? 'valid' : 'wrong';
  }

  // -- Managing --------------------------------------------------------------------------------------------------------------

  /** The signed-in user's passkeys, oldest first. */
  async list(): Promise<readonly PasskeySummary[]> {
    const user = await this.#requireUser('list');

    return (await this.#store.forUser(idOf(user))).map((passkey) => ({
      id: passkey.id,
      name: passkey.name,
      createdAt: passkey.createdAt,
      lastUsedAt: passkey.lastUsedAt,
      suspended: passkey.suspendedAt !== null,
      synced: passkey.backedUp,
    }));
  }

  /** Renames a passkey of the signed-in user (a recent confirmation: `confirmedPassword()`); `false` for an empty or too long name, or one that is not theirs. */
  async rename(id: number, name: string): Promise<boolean> {
    const user = await this.#requireRecentPassword('rename');
    const clean = name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim();

    if (clean === '' || [...clean].length > MAX_NAME_LENGTH) return false;

    return this.#store.rename(idOf(user), id, clean);
  }

  /**
   * Removes a passkey of the signed-in user (a recent confirmation: `confirmedPassword()`) and asks for the password again in the same
   * form, for every passkey: a passkey alone can confirm sudo mode, and taking the other passkeys away is how a holder of one session
   * would lock the owner out. When it is the account's last factor — no other passkey, no authenticator app — the recovery codes go
   * with it, as with `TwoFactor.disable()`. The store decides inside its transaction, so parallel removals cannot both pass. The
   * password is checked under the throttle of `Auth.checkPassword()` (five a minute, twenty an hour).
   *
   * Once the passkey is gone, the account's other sessions and remember-me sign-ins end and this one stays: whatever a stolen passkey
   * started elsewhere ends with it. When this session itself ended meanwhile, the removal stands and the result is still `ok`.
   */
  async remove(
    id: number,
    password: string,
  ): Promise<Result<void, { readonly kind: 'invalid-password' } | { readonly kind: 'not-found' } | PasswordThrottled>> {
    const user = await this.#requireRecentPassword('remove');
    const userId = idOf(user);

    await this.#requireRecentSecondFactor('remove', userId);
    // Without a password (an empty form field is none) nothing is counted: there is nothing to guess.
    if (typeof password !== 'string' || password === '') return err({ kind: 'invalid-password' });
    const checked = await this.#auth.checkPassword(password);

    if (!checked.ok) return err(checked.error);
    // Typed now, so the last factor may go too — and a suspended passkey (a possible clone) goes only this way.
    const removed = await this.#store.remove(userId, id, { lastFactorAllowed: true });

    if (!removed.ok) return err(removed.error.kind === 'last-factor' ? { kind: 'invalid-password' } : { kind: 'not-found' });
    // Before the events: a listener that throws (a queue that cannot be reached) must not leave the thief's sessions alive. The other devices'
    // sessions and remember-me tokens end here and this one stays.
    await this.#auth.updateSessionKey();
    await this.#emit(new PasskeyRemoved(user));
    if (removed.value.lastFactor) await this.#emit(new TwoFactorDisabled(user, 'user'));

    return ok();
  }

  /**
   * Lets a suspended passkey sign in again — the password typed now, under the throttle of `Auth.checkPassword()`. `not-found` when the account has
   * no suspended passkey with this id. Suspending is the answer to a sign count that went backwards (a possible clone): the owner decides.
   */
  async release(
    id: number,
    password: string,
  ): Promise<Result<void, { readonly kind: 'invalid-password' } | { readonly kind: 'not-found' } | PasswordThrottled>> {
    const user = await this.#requireRecentPassword('release');
    const userId = idOf(user);

    await this.#requireRecentSecondFactor('release', userId);
    if (!(await this.#store.forUser(userId)).some((passkey) => passkey.id === id && passkey.suspendedAt !== null))
      return err({ kind: 'not-found' });
    const checked = await this.#auth.checkPassword(password ?? '');

    if (!checked.ok) return err(checked.error);

    return (await this.#store.release(userId, id)) ? ok() : err({ kind: 'not-found' });
  }

  // -- Checking a response ---------------------------------------------------------------------------------------------------

  /**
   * The one check behind a passwordless sign-in and a second factor. The challenge leaves the stored session first; then the passkey is found by
   * its credential id and must belong to `expectedUser` (a second factor) — a passwordless response needs its user handle instead. The sign
   * count is written only for a response that passed everything, and only if no other request moved it meanwhile.
   */
  async #check(
    response: AuthenticationResponseJSON,
    purpose: ChallengePurpose,
    expectedUser?: number | string,
    account?: { credentials?: Credentials | undefined },
  ): Promise<Result<PasskeyRecord, PasskeyError>> {
    const taken = await this.#takeChallenge(purpose, expectedUser);

    if (!taken.ok) return err(taken.error);

    return this.#answer(response, taken.value, expectedUser, account);
  }

  /**
   * The challenge step: the open challenge leaves the stored session (it must be for `purpose` and `expectedUser`, and not past its time),
   * so that of parallel requests with one cookie only one gets it — a synchronised passkey (counter 0) has no other guard against a replay.
   * A request that gives the session a new id meanwhile keeps a copy; the rate limiter refuses that one.
   */
  async #takeChallenge(purpose: ChallengePurpose, expectedUser?: number | string): Promise<Result<string, PasskeyError>> {
    const taken = await takeChallenge(this.#session, purpose, () => this.#now(), expectedUser, this.#names);

    if (!taken.ok) return err(taken.error);
    if (!(await this.#spend(taken.value.challenge))) return err({ kind: 'no-challenge' });

    return ok(taken.value.challenge);
  }

  /** The answer step: the passkey, the signature and flags, the sign count — for a challenge already taken. */
  async #answer(
    response: AuthenticationResponseJSON,
    challenge: string,
    expectedUser?: number | string,
    account?: { credentials?: Credentials | undefined },
  ): Promise<Result<PasskeyRecord, PasskeyError>> {
    const purposeIsSignIn = expectedUser === undefined;
    const credentialId = typeof (response as { id?: unknown } | null)?.id === 'string' ? response.id : '';
    const record = credentialId === '' ? undefined : await this.#store.findByCredentialId(credentialId);

    if (record === undefined) return err({ kind: 'invalid' });
    // A passkey proves its own account only: one of another account never completes this sign-in.
    if (expectedUser !== undefined && String(record.userId) !== String(expectedUser)) return err({ kind: 'invalid' });

    // The account as it stands before the assertion is verified: what a passwordless sign-in then binds (`SIGN_IN_VERIFIED`).
    if (account !== undefined) account.credentials = await this.#users.findById(record.userId as never);
    const verified = await verifyAuthentication(
      response,
      { ...this.#config.relyingParty(), challenge, discoverable: purposeIsSignIn },
      {
        credentialId: record.credentialId,
        publicKey: record.publicKey,
        signCount: record.signCount,
        transports: record.transports,
        userHandle: record.userHandle,
        backupEligible: record.backupEligible,
      },
      this.#logger,
    );

    if (!verified.ok) {
      const found = await this.#users.findById(record.userId as never);

      if (verified.error.kind === 'clone-suspected') {
        // The counter is not written: the stored one stays the last that was honest. The passkey is suspended — it signs nobody in until
        // its owner releases it with the password — and the owner is told.
        // Every session of the account ends, this one too, whatever the copy started must not outlive the suspicion: at once, or — inside an app
        // transaction — after it, so the owner is told first. Registered before the suspension is written: when that fails, the sessions still end.
        await this.#endSessionsOfClone(record);
        await this.#store.suspend(record.id);
        // A logger that throws never skips the suspension, an ending or the owner's notice, and never changes the refusal.
        logQuietly(
          this.#logger,
          'warn',
          'A passkey answered with a sign count that did not move forward: it may have been copied, and is suspended',
          { user: record.userId, passkey: record.id },
        );
        if (found) await this.#emit(new PasskeyCloneSuspected(found.user, record.id));
      } else if (purposeIsSignIn && found) {
        // A passkey that exists answered wrongly (signature, user handle): the owner may want to know. The client learns nothing.
        await this.#emit(
          new PasskeySignInFailed(
            found.user,
            { ip: this.#request.ip, userAgent: this.#request.userAgent },
            new Date(this.#clock.now()),
          ),
        );
      }

      return err(verified.error);
    }

    if (!(await this.#store.updateCounter(record.id, record.signCount, verified.value.signCount, verified.value.backedUp)))
      return err({ kind: 'invalid' });

    return ok(record);
  }

  /**
   * `AccountSessions.end()` must run outside a database transaction, and an app may call this inside one. In a transaction it runs once the
   * outermost transaction has finished, committed or rolled back. A rollback of the transaction or savepoint the sign-in ran in, or of
   * one around it, takes the suspension back (a returned `err` rolls back), so the suspension is written first, whatever the outcome (outside a transaction it runs
   * before the caller writes it): a copy was seen all the same. Never throws: the event and the refusal must stand even when this fails.
   */
  async #endSessionsOfClone(record: PasskeyRecord): Promise<void> {
    const end = async () => {
      try {
        const ended = await this.#accountSessions.end(record.userId as never, { accessTokens: false });

        if (!ended.ok)
          logQuietly(this.#logger, 'warn', 'A passkey looked copied, but its account is gone, so no sessions were ended', {
            user: record.userId,
            passkey: record.id,
          });
      } catch (error) {
        logQuietly(
          this.#logger,
          'error',
          'A passkey looked copied and was suspended, but the sessions of its account could not be ended',
          { user: record.userId, passkey: record.id, error },
        );
      }
    };

    await afterTransactionEnds(async () => {
      // Whatever the outcome, the suspension comes first: outside a transaction this runs before the caller writes it, and a rollback
      // takes it back. It is a conditional UPDATE, so writing it again changes nothing.
      try {
        await this.#store.suspend(record.id);
      } catch (error) {
        logQuietly(
          this.#logger,
          'error',
          'A passkey looked copied, but its suspension could not be written before its sessions were ended',
          { user: record.userId, passkey: record.id, error },
        );
      }

      await end();
    });
  }

  /** The seconds to wait when this address failed too often a minute ago, else `undefined`. */
  async #waitForSignIn(): Promise<number | undefined> {
    const key = this.#signInKey();

    return (await this.#limiter.tooManyAttempts(key, SIGN_IN_WINDOW.attempts))
      ? Math.max(1, await this.#limiter.availableInSeconds(key))
      : undefined;
  }

  /** Uses a challenge up, atomically for every process that shares the cache: `false` when another request already did. */
  async #spend(challenge: string): Promise<boolean> {
    return this.#limiter.attempt(
      this.#names.limiterKey(`passkey-challenge:${createHash('sha256').update(challenge).digest('base64url')}`),
      // The count comes later than the check of the challenge's time, so the entry outlives the challenge.
      { maxAttempts: 1, decay: CHALLENGE_SECONDS + 60 },
    );
  }

  #signInKey(): string {
    return this.#names.limiterKey(`passkey-sign-in:${clientKey(this.#request.ip)}`);
  }

  #now(): number {
    return Math.floor(this.#clock.now() / 1000);
  }

  async #requireUser(method: string): Promise<AuthUser> {
    const user = await this.#auth.user();

    if (!user) throw missingMiddleware(`passkeys.${method}()`, 'a signed-in user', 'authenticate()', servedRouteOf(this.#auth));

    return user;
  }

  async #requireRecentPassword(method: string): Promise<AuthUser> {
    const user = await this.#requireUser(method);

    if (!this.#auth.passwordRecentlyConfirmed())
      throw missingMiddleware(
        `passkeys.${method}()`,
        'a recent confirmation (a password or a passkey)',
        'confirmedPassword()',
        servedRouteOf(this.#auth),
      );

    return user;
  }

  /** On an account that has a factor, the session must have proven one lately: the password alone does not change the factors. */
  async #requireRecentSecondFactor(method: string, userId: AuthUserId): Promise<void> {
    if (
      (await this.#state.factors(userId)).length > 0 &&
      !secondFactorProvenWithin(this.#session, FACTOR_CHANGE_MAX_AGE_SECONDS, this.#now(), this.#names)
    ) {
      throw missingMiddleware(
        `passkeys.${method}()`,
        'a second factor proven within 15 minutes on an account that has one',
        'confirmedSecondFactor()',
        servedRouteOf(this.#auth),
      );
    }
  }
}

/** A name for the list: trimmed, control and invisible format characters (bidi overrides, zero-width marks) out, at most 100 characters; `Passkey` when nothing is left. */
function cleanedName(name: string): string {
  const clean = [...name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim()].slice(0, MAX_NAME_LENGTH).join('');

  return clean === '' ? 'Passkey' : clean;
}
