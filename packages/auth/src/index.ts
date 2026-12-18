import {
  Clock,
  defineConfig,
  env,
  environment,
  Logger,
  Redactor,
  type Application,
  type ConfigOf,
  type Container,
  type ServiceProvider,
} from '@marmeon/core';
import type { ProviderMigrations } from '@marmeon/database';
import { RateLimiter } from '@marmeon/cache';
import { guardedWarn, withCode } from '@marmeon/core/internal';
import { LiveAudience } from '@marmeon/http';
import { Session, SessionConfig } from '@marmeon/session';
import { MiddlewarePriority, Router } from '@marmeon/router';
import { AccountSessions } from './account-sessions.ts';
import { AppGuardContext } from './app-guard-context.ts';
import { bootGuards, guardRegistry, hasPackageGuards } from './define-guard.ts';
import { Auth } from './auth.ts';
import { sealReauthentication } from './reauthentication.ts';
import { sealAccountForgottenHooks } from './forget-hooks.ts';
import { sealPasswordResetHooks } from './reset-hooks.ts';
import { NoStoreWhenSignedIn } from './caching.ts';
import { AuthConfig, PRIVATE_REGISTRATION_OFF_WARNING, rememberCookieName } from './config.ts';
import { DEFAULT_HASHER_OPTIONS, HASH_LIMITS, Hasher, PasswordHasher } from './hashing.ts';
import { Gate } from './gate.ts';
import { bindIntendedKey } from './intended.ts';
import { bindRequestGuard, stampRoutes } from './request-guard.ts';
import { bootGuardSlots, slotBindings } from './guard-slot.ts';
import { GuardContext } from './guard-context.ts';
import { OperatorGuards } from './operator-guard.ts';
import { SignInAudience } from './live-audience.ts';
import { MakeAuthCommand } from './make-auth.ts';
import { EncryptionConfig } from '@marmeon/encryption';
import { SessionFingerprints } from './fingerprint.ts';
import { SignInThrottle } from './sign-in-throttle.ts';
import { NewPassword } from './new-password.ts';
import { EndAllSessionsCommand } from './end-all-sessions.ts';
import { EndSessionsCommand } from './end-sessions.ts';
import { ResetTwoFactorCommand } from './reset-two-factor.ts';
import { defineAuthRouteLimits, defineGuardRouteLimits } from './route-limits.ts';
import { PruneTokensCommand } from './prune-tokens.ts';
import { MakeSignInsTableCommand } from './make-sign-ins-table.ts';
import { DatabaseSignIns, SignInStore } from './sign-ins.ts';
import { EmailChange } from './email-change.ts';
import { DatabasePasswordResetTokens, PasswordResetTokenStore } from './password-reset.ts';
import { AccessTokenStore, DatabaseAccessTokens } from './tokens.ts';
import { NoSecondFactorPasskeys, NoTwoFactorState, SecondFactorPasskeys, TwoFactorState } from './two-factor/state.ts';
import { TwoFactorStore } from './two-factor/store.ts';
import { UserProvider } from './user.ts';
import { authenticationIsSetUp, requireAuthTables, requireSignInFinder, UserProviderNotBound } from './upgrades.ts';
import type { AppCheckClass, CommandClass } from 'marmeon';
import { GuardSlotsCheck, guardSlotProblems } from './guard-slot-check.ts';

export { AccountSessions } from './account-sessions.ts';
export type { EveryoneEnded } from './account-sessions.ts';
export type { EndedSessions } from './account-sessions.ts';
export { Auth } from './auth.ts';
export { defineGuard } from './define-guard.ts';
export type { GuardEvents, SlotEvents } from './guard-events.ts';
export { defineGuardSlot } from './guard-slot.ts';
export type { GuardSlot, TwoFactorGuardSlot } from './guard-slot.ts';
export type {
  EffectiveGuardSettings,
  GuardAccessTokensDefinition,
  GuardAccountSessions,
  GuardAuth,
  GuardAuthenticateOptions,
  GuardConfirmedPasswordOptions,
  GuardConfirmedSecondFactorOptions,
  GuardDefinition,
  GuardGuestOptions,
  GuardOptions,
  GuardPasskeys,
  GuardPasskeysDefinition,
  GuardPasswordBroker,
  GuardSettings,
  GuardTwoFactor,
  GuardTwoFactorDefinition,
  GuardTwoFactorOptions,
} from './define-guard.ts';
export type { GuardRouteLimit } from './route-limits.ts';
export { credentialWriter } from './credential-writer.ts';
export type { CredentialWriter } from './credential-writer.ts';
export type { AttemptError, SignInOptions } from './auth.ts';
export { AuthConfig, rememberCookieName } from './config.ts';
export { NO_STORE, NoStoreWhenSignedIn } from './caching.ts';
export {
  EmailChanged,
  EverySessionEnded,
  SignInFailed,
  SignInLockedOut,
  SignedIn,
  SignedOut,
  PasswordChanged,
  PasswordReset,
  RecoveryCodesGenerated,
  RecoveryCodeUsed,
  RememberTokenReused,
  PasskeyCloneSuspected,
  PasskeyRegistered,
  PasskeyRemoved,
  PasskeySignInFailed,
  Registered,
  TwoFactorChallengeFailed,
  TwoFactorDisabled,
  TwoFactorEnabled,
} from './events.ts';
export type {
  SignInVia,
  EverySessionEndedInput,
  EverySessionEndedPayload,
  SignedInInput,
  SignedInPayload,
  PasskeyCloneSuspectedPayload,
  PasskeyRegisteredPayload,
  PasskeyRemovedInput,
  PasskeyRemovedPayload,
  PasskeySignInFailedInput,
  PasskeySignInFailedPayload,
  RecoveryCodeUsedPayload,
  RecoveryCodesGeneratedPayload,
  RegisteredPayload,
  RememberTokenReusedInput,
  RememberTokenReusedPayload,
  TwoFactorChallengeFailedInput,
  TwoFactorChallengeFailedPayload,
  TwoFactorDisabledPayload,
  TwoFactorEnabledPayload,
} from './events.ts';
export { EmailChange } from './email-change.ts';
export type {
  ApplyEmail,
  ConfirmEmailChangeError,
  EmailChangeHandlers,
  EmailChangeRequested,
  PendingEmailChange,
  RequestEmailChangeError,
} from './email-change.ts';
export { DatabaseEmailChanges, EMAIL_CHANGES_TABLE, EmailChangeStore } from './email-changes.ts';
export type { DeviceCookie } from './sign-in-throttle.ts';
export { DatabasePasswordResetTokens, PASSWORD_RESET_TABLE, PasswordBroker, PasswordResetTokenStore } from './password-reset.ts';
export { abilities, authenticate, confirmedPassword, guest } from './middleware.ts';
export type { AuthenticateOptions, ConfirmedPasswordOptions } from './middleware.ts';
export { combineFactors, TwoFactorState } from './two-factor/state.ts';
export type { SecondFactor } from './two-factor/state.ts';
export { TwoFactorStore } from './two-factor/store.ts';
export { allow, AuthorizationError, can, deny, denyAsNotFound, Gate, PolicyResponse } from './gate.ts';
export type {
  Abilities,
  AbilityOf,
  PolicyClass,
  PolicyResult,
  ProjectableAbility,
  Projection,
  ResourcelessAbility,
  ResourceOf,
  ResourcesOf,
  WithAbilities,
} from './gate.ts';
export type { PolicyUser } from './policy-guard.ts';
export { describeDevice } from './device.ts';
export type { DeviceDescription } from './device.ts';
export { clearPasswordCheck, takePasswordCheck } from './password-throttle.ts';
export type { PasswordCheckError, PasswordCheckScope, PasswordThrottled } from './password-throttle.ts';
export { DatabaseSignIns, SIGN_INS_TABLE, SignInStore } from './sign-ins.ts';
export type { RememberedDevice, RememberTokenError, SignIn, SignInRecord, SignInWindow } from './sign-ins.ts';
export { password } from './rules.ts';
export { EmailVerification, verified } from './verification.ts';
export type { VerifiableUser, VerificationLinkOptions, VerifiedOptions } from './verification.ts';
export type { PasswordRuleOptions } from './rules.ts';
export { AccessTokenStore, DatabaseAccessTokens, parseAccessToken, tokenCan } from './tokens.ts';
export type { AccessToken, AccessTokenId, AccessTokenOptions, GuardAccessToken, GuardAccessTokens, WithToken } from './tokens.ts';
export { UserProvider } from './user.ts';
export type { AuthTypes, AuthTypesNotDeclared, AuthUser, AuthUserId, Authenticated, Credentials, IdOf, UserOf } from './user.ts';
export { HashError, Hasher, MAX_PASSWORD_BYTES, PasswordHasher } from './hashing.ts';
export type { Argon2Options, HashDriver, HasherOptions, PasswordHash, ScryptOptions } from './hashing.ts';

/** A password sign-in without a rate limiter is a free guessing oracle: with a `UserProvider` bound or a package guard registered, the cache package has to be registered. */
function requireRateLimiter(container: Container): void {
  if (!authenticationIsSetUp(container) && !hasPackageGuards(container)) return;
  if (!container.has(RateLimiter))
    throw new Error(
      withCode(
        'A7',
        "Signing in needs @marmeon/cache in the app: marmeon add cache (or add CacheServiceProvider to the app's providers).",
      ),
    );
}

const whole = (fallback: number, [min, max]: readonly [number, number]) => env.integer().min(min).max(max).default(fallback);

export const HashConfig = defineConfig('hash', {
  env: env({
    /** `argon2id` (default, OWASP's first choice) or `scrypt` (where Node lacks argon2). Hashes of both are verified either way. */
    HASH_DRIVER: env.in(['argon2id', 'scrypt']).default(DEFAULT_HASHER_OPTIONS.driver),
    /** argon2id: KiB of memory per hash (OWASP: 19456). Tests set it low in `.env.test`. */
    HASH_ARGON_MEMORY_KB: whole(DEFAULT_HASHER_OPTIONS.argon2.memory, HASH_LIMITS.argon2.memory),
    HASH_ARGON_TIME: whole(DEFAULT_HASHER_OPTIONS.argon2.time, HASH_LIMITS.argon2.time),
    HASH_ARGON_PARALLELISM: whole(DEFAULT_HASHER_OPTIONS.argon2.parallelism, HASH_LIMITS.argon2.parallelism),
    /** scrypt: log2 of N (OWASP: 17). */
    HASH_SCRYPT_COST: whole(DEFAULT_HASHER_OPTIONS.scrypt.cost, HASH_LIMITS.scrypt.cost),
    HASH_SCRYPT_BLOCK_SIZE: whole(DEFAULT_HASHER_OPTIONS.scrypt.blockSize, HASH_LIMITS.scrypt.blockSize),
    HASH_SCRYPT_PARALLELISM: whole(DEFAULT_HASHER_OPTIONS.scrypt.parallelism, HASH_LIMITS.scrypt.parallelism),
  }).renamed('HASH_ARGON_MEMORY', 'HASH_ARGON_MEMORY_KB'),
  resolve: (e) => ({
    driver: e.HASH_DRIVER,
    argon2: { memory: e.HASH_ARGON_MEMORY_KB, time: e.HASH_ARGON_TIME, parallelism: e.HASH_ARGON_PARALLELISM },
    scrypt: { cost: e.HASH_SCRYPT_COST, blockSize: e.HASH_SCRYPT_BLOCK_SIZE, parallelism: e.HASH_SCRYPT_PARALLELISM },
  }),
});
export type HashConfig = ConfigOf<typeof HashConfig>;

/**
 * Registers the `Hasher` (`HASH_DRIVER`), `Auth` (per request) and the sign-in store, and adds
 * `NoStoreWhenSignedIn` to the `web` group. Found by `marmeon discover`.
 */
export class AuthServiceProvider implements ServiceProvider {
  static config = [HashConfig, AuthConfig];
  /** `guard-slots` for `marmeon check`: a guard slot with listeners that is unbound or bound to a guard no provider registered. See docs/check.md#the-app-checks. */
  static checks: readonly AppCheckClass[] = [GuardSlotsCheck];
  static commands: readonly CommandClass[] = [
    MakeAuthCommand,
    MakeSignInsTableCommand,
    PruneTokensCommand,
    EndAllSessionsCommand,
    EndSessionsCommand,
    ResetTwoFactorCommand,
  ];

  /** The migrations for the sign-ins table, which `marmeon publish` and the `make:*-table` command copy into the app. */
  static migrations = { from: new URL('../stubs/migrations', import.meta.url), module: 'system' } satisfies ProviderMigrations;

  register(container: Container): void {
    // Made by whichever provider comes first: a package may register a guard before this provider has run.
    guardRegistry(container);
    // The slots a package binds to a guard, and what their middleware is built with: a slot nobody bound still answers with error A8.
    slotBindings(container);
    // Built now, not on first use: a Node without argon2 stops the boot with the fix, not the first login.
    container.instance(Hasher, new PasswordHasher(container.make(HashConfig)));
    container.singleton(SessionFingerprints, (c) => new SessionFingerprints(c.make(EncryptionConfig)));
    container.singleton(
      SignInThrottle,
      (c) =>
        new SignInThrottle(
          c.make(RateLimiter),
          c.make(EncryptionConfig),
          c.make(AuthConfig),
          c.make(SessionConfig),
          c.make(Clock),
          c.make(Logger),
        ),
    );
    // One per service, built for the container that makes the service (a request's scope, or the root for a singleton and a command).
    container.bind(GuardContext, (c) => new AppGuardContext(c, container));
    // Built for the container that makes an operator command, so the command's guard is resolved in its scope, as everything else it is given.
    container.bind(OperatorGuards, (c) => new OperatorGuards(c, container));
    container.scoped(Auth);
    // What the route's middleware says about whose users it serves: read by the other guards' middleware and by the gate.
    bindRequestGuard(container);
    bindIntendedKey(container);
    // The router is registered by now (this package depends on `@marmeon/http`): `marmeon check` registers the app and never boots it.
    if (container.has(Router)) stampRoutes(container.make(Router), (Class) => container.make(Class as never));
    // Opt-in like TwoFactorState: nothing binds an EmailChangeStore here, so making it without one fails with K1.
    container.scoped(EmailChange);
    // A live stream (`@marmeon/live`) asks it whether its sign-in still stands, when it opens and when its browser reconnects.
    container.scoped(LiveAudience, (c) => new SignInAudience(c.make(GuardContext), c.make(Session)));
    // Policies are built in the request's scope: they may depend on anything a controller can.
    container.scoped(Gate, (scope) => new Gate(scope.make(Auth), (Class) => scope.make(Class)));
    // On the app's `sign_ins` table (its migration comes with make:auth, or `marmeon make:sign-ins-table`): a row per signed-in browser,
    // and the remember-me token that keeps it so. Bind your own store (a class that extends SignInStore) to replace it.
    container.singleton(SignInStore, DatabaseSignIns);
    // Nobody has a second factor until the app binds a source: container.bind(TwoFactorState, TwoFactorStore). Removing that binding turns two-factor off for every account.
    container.singleton(TwoFactorState, NoTwoFactorState);
    // Nor does anybody have a passkey as a second factor, until the app registers PasskeyServiceProvider (the passkeys subpath).
    container.singleton(SecondFactorPasskeys, NoSecondFactorPasskeys);
    container.singleton(TwoFactorStore);
    container.singleton(PasswordResetTokenStore, DatabasePasswordResetTokens);
    container.singleton(AccessTokenStore, DatabaseAccessTokens);
    // A new password (a change, a reset): the token store and the connections only when it revokes the API tokens.
    container.singleton(NewPassword, (c) => new NewPassword(c.make(GuardContext)));
    // `bind`, not `singleton`: the UserProvider it holds is bound per use as well.
    container.bind(AccountSessions, (c) => new AccountSessions(c.make(GuardContext)));
    // Until the app binds its own (its auth module does — `marmeon make:auth` writes one), the first use explains.
    container.bind(UserProvider, () => {
      throw new UserProviderNotBound(
        'Authentication needs to know where users come from: bind a UserProvider in a provider of your auth module — ' +
          'container.bind(UserProvider, UserRepository) — and declare the user type: ' +
          "declare module '@marmeon/auth' { interface AuthTypes { user: User } }. `marmeon make:auth` sets this up.",
      );
    });
  }

  async boot(app: Application): Promise<void> {
    // No re-authentication is claimed from here on: only what providers claimed while registering can open a confirmation window.
    sealReauthentication(app.container);
    sealPasswordResetHooks(app.container);
    sealAccountForgottenHooks(app.container);
    // Again: the router may be bound only after this provider registered.
    stampRoutes(app.container.make(Router), (Class) => app.container.make(Class as never));
    // After every provider has booted, the start asks: a listener of a slot nobody bound would stay silent, and no route says so.
    app.container.make(Router).checkStart(() =>
      guardSlotProblems(app.container).map((message) => ({
        message,
        code: 'A8' as const,
        docs: 'docs/errors.md#server-error-codes',
      })),
    );
    // Nothing a signed-in user saw stays in the browser's HTTP cache (Back after signing out).
    app.container.make(Router).middleware.append('web', NoStoreWhenSignedIn, MiddlewarePriority.preventCaching);
    // Private registration turned off where it counts: said once, at boot — like the log mailer.
    const config = app.container.make(AuthConfig);

    // The remember-me cookie's value signs in: never shown or recorded, whatever its name.
    if (app.container.has(Redactor) && app.container.has(SessionConfig)) {
      app.container.make(Redactor).addKeys(rememberCookieName(config, app.container.make(SessionConfig)));
    }

    // Protected: every `NODE_ENV` but `development` and `test`.
    if (environment.isProtected() && !config.privateRegistration) {
      const logger = app.container.make(Logger);

      guardedWarn(logger, PRIVATE_REGISTRATION_OFF_WARNING, { privateRegistration: false });
    }

    // /up/ready is red until the tables of the stores in use have every column the stores need.
    await requireAuthTables(app.container);
    requireSignInFinder(app.container);
    // The guards of packages: their settings, sign-in finders, tables and remember-me cookies.
    guardRegistry(app.container).markBooted();
    await bootGuards(app.container);
    // A slot a package bound to a guard that no provider registered.
    bootGuardSlots(app.container);
    requireRateLimiter(app.container);
    // The limits of the auth routes (`throttle('auth.login')` …); an app's limiter of the same name replaces one. Without @marmeon/cache no route throttles.
    if (app.container.has(RateLimiter)) {
      const limiter = app.container.make(RateLimiter);

      defineAuthRouteLimits(limiter);
      for (const guard of guardRegistry(app.container).all()) defineGuardRouteLimits(limiter, guard.name);
    }
  }
}
