// Type guarantees of `defineGuard()` — checked by `tsc` (typecheck), never run.
import type { Result, Token } from '@marmeon/core';
import type { MiddlewareClass } from '@marmeon/router';
import { expectTypeOf } from 'vitest';
import type { AccountSessions } from './account-sessions.ts';
import type { Auth, AttemptError } from './auth.ts';
import {
  defineGuard,
  type EffectiveGuardSettings,
  type GuardSettings,
  type GuardAccessTokensDefinition,
  type GuardAccountSessions,
  type GuardAuth,
  type GuardDefinition,
  type GuardOptions,
  type GuardPasskeys,
  type GuardPasskeysDefinition,
  type GuardPasswordBroker,
  type GuardTwoFactor,
  type GuardTwoFactorDefinition,
} from './define-guard.ts';
import { can } from './gate.ts';
import { authenticate, confirmedPassword } from './middleware.ts';
import { confirmedSecondFactor, twoFactor } from './two-factor/index.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import type { AccessToken, GuardAccessToken, GuardAccessTokens } from './tokens.ts';
import type { PasswordBroker } from './password-reset.ts';
import { Passkeys, type PasskeyError } from './passkeys/passkeys.ts';
import type { ChallengeError } from './two-factor/two-factor.ts';
import { TwoFactor } from './two-factor/two-factor.ts';
import type { AuthUser, Credentials, UserProvider } from './user.ts';

interface OfficeUser {
  readonly id: string;
  readonly name: string;
}

declare class OfficeUsers implements UserProvider<OfficeUser> {
  findById(id: string): Promise<Credentials<OfficeUser> | undefined>;
  findForSignIn(identifier: string): Promise<Credentials<OfficeUser> | undefined>;
  updatePasswordHash(
    id: string,
    hash: never,
    options?: { readonly expected?: never; readonly sessionKey?: string; readonly expectedSessionKey?: string | null },
  ): Promise<boolean>;
  updateSessionKey(id: string, key: string, expected: string | null | undefined): Promise<boolean>;
  updateEverySessionKey(key: string): Promise<{ readonly accounts: number; readonly sampleId: string | undefined }>;
}

const OfficeGuard = defineGuard('office', { users: OfficeUsers, tablePrefix: 'office_' });

export async function guardTypes(
  auth: GuardAuth<OfficeUser>,
  accounts: GuardAccountSessions<OfficeUser>,
  broker: GuardPasswordBroker<OfficeUser>,
) {
  expectTypeOf(OfficeGuard).toEqualTypeOf<GuardDefinition<OfficeUser>>();
  expectTypeOf(OfficeGuard.Auth).toEqualTypeOf<Token<GuardAuth<OfficeUser>>>();
  expectTypeOf(OfficeGuard.AccountSessions).toEqualTypeOf<Token<GuardAccountSessions<OfficeUser>>>();
  expectTypeOf(OfficeGuard.PasswordBroker).toEqualTypeOf<Token<GuardPasswordBroker<OfficeUser>>>();
  expectTypeOf(OfficeGuard.Settings).toEqualTypeOf<Token<EffectiveGuardSettings>>();

  const attempted = await auth.attempt('ada@example.com', 'secret');

  expectTypeOf(attempted).toEqualTypeOf<Result<OfficeUser, AttemptError>>();
  expectTypeOf(await auth.user()).toEqualTypeOf<OfficeUser | undefined>();
  expectTypeOf(await auth.id()).toEqualTypeOf<string | undefined>();
  await auth.signIn({ id: 'a', name: 'Ada' });
  // @ts-expect-error the app's user is not a user of the guard
  await auth.signIn({ id: 1, name: 'Ada', email: 'ada@example.com' } satisfies AuthUser);

  await accounts.end('a');
  // @ts-expect-error the id of the guard's users is a string
  await accounts.end(1);

  await accounts.forget({ id: 'a', email: 'ada@example.com' });
  await accounts.forget({ id: 'a', email: null });
  // @ts-expect-error the id of the guard's users is a string
  await accounts.forget({ id: 1, email: null });
  // @ts-expect-error the address is part of the call: null says the account had none
  await accounts.forget({ id: 'a' });
  // @ts-expect-error undefined is not null
  await accounts.forget({ id: 'a', email: undefined });

  const token = await broker.createToken('ada@example.com');

  if (token.ok) expectTypeOf(token.value.user).toEqualTypeOf<OfficeUser>();
  const trusted = await broker.createTokenForTrustedCaller('ada@example.com');

  if (trusted.ok) expectTypeOf(trusted.value.user).toEqualTypeOf<OfficeUser>();
  else expectTypeOf(trusted.error).toEqualTypeOf<{ readonly kind: 'not-found' } | { readonly kind: 'throttled' }>();
  const reset = await broker.reset('ada@example.com', 'token', 'password');

  if (reset.ok) expectTypeOf(reset.value).toEqualTypeOf<OfficeUser>();
}

export async function theAppsServicesAreUnchanged(auth: Auth, accounts: AccountSessions, broker: PasswordBroker) {
  expectTypeOf(await auth.user()).toEqualTypeOf<AuthUser | undefined>();
  expectTypeOf(accounts.end).parameter(0).toEqualTypeOf<AuthUser extends { readonly id: infer Id } ? Id : never>();
  expectTypeOf(await broker.reset('a', 'b', 'c')).toEqualTypeOf<Awaited<ReturnType<PasswordBroker['reset']>>>();
  expectTypeOf(await broker.createToken('a')).toEqualTypeOf<
    Result<{ user: AuthUser; token: string }, { readonly kind: 'unavailable' }>
  >();
  // @ts-expect-error createToken takes no options: the telling answer has its own method
  await broker.createToken('a', { trusted: true });
}

// @ts-expect-error `users` is a class, not an instance
defineGuard('office', { users: new OfficeUsers(), tablePrefix: 'office_' });
// @ts-expect-error the table prefix is required
defineGuard('office', { users: OfficeUsers });
// @ts-expect-error a setting that does not exist
defineGuard('office', { users: OfficeUsers, tablePrefix: 'office_', settings: { rememberDay: 1 } });

export function guardMiddlewareTypes() {
  authenticate({ returnToReferer: true });
  // @ts-expect-error the option is a boolean
  authenticate({ returnToReferer: 'yes' });
  OfficeGuard.authenticate({ loginRoute: 'office.login', returnToReferer: true });
  // @ts-expect-error the option is a boolean
  OfficeGuard.authenticate({ loginRoute: 'office.login', returnToReferer: 'yes' });
  confirmedPassword({ returnToReferer: true });
  // @ts-expect-error the option is a boolean
  confirmedPassword({ returnToReferer: 'yes' });
  twoFactor({ setup: 'a', verify: 'b', returnToReferer: true });
  // @ts-expect-error the option is a boolean
  twoFactor({ setup: 'a', verify: 'b', returnToReferer: 'yes' });
  confirmedSecondFactor({ verify: 'b', returnToReferer: true });
  // @ts-expect-error the option is a boolean
  confirmedSecondFactor({ verify: 'b', returnToReferer: 'yes' });
  expectTypeOf(OfficeGuard.authenticate({ loginRoute: 'office.login' })).toEqualTypeOf<
    MiddlewareClass<{}, { readonly user: OfficeUser }>
  >();
  expectTypeOf(OfficeGuard.confirmedPassword({ confirmRoute: 'office.confirm' })).toEqualTypeOf<
    MiddlewareClass<{ readonly user: OfficeUser }, {}>
  >();
  expectTypeOf(OfficeGuard.guest({ homeRoute: 'office.home' })).toEqualTypeOf<MiddlewareClass<{}, {}>>();
  expectTypeOf(OfficeGuard.throttle('login')).toEqualTypeOf<MiddlewareClass<{}, {}>>();

  // @ts-expect-error the app's login page is the app's: the guard names its own
  OfficeGuard.authenticate();
  // @ts-expect-error the app's confirmation page is the app's
  OfficeGuard.confirmedPassword({});
  OfficeGuard.confirmedPassword({ confirmRoute: 'office.confirm', returnToReferer: true });
  // @ts-expect-error the option is a boolean
  OfficeGuard.confirmedPassword({ confirmRoute: 'office.confirm', returnToReferer: 'yes' });
  // @ts-expect-error afterAuthorize is true or false
  OfficeGuard.confirmedPassword({ confirmRoute: 'office.confirm', afterAuthorize: 'yes' });
  OfficeGuard.confirmedPassword({ confirmRoute: 'office.confirm', afterAuthorize: true });
  // @ts-expect-error the guest's home is required too
  OfficeGuard.guest({});
  // @ts-expect-error only the limits of the auth routes
  OfficeGuard.throttle('invoices');
  // @ts-expect-error a guard has no e-mail verification
  OfficeGuard.throttle('verification');
  // @ts-expect-error nor a change of address
  OfficeGuard.throttle('email-change');
  // @ts-expect-error the limiter's full name is not the guard's name for it
  OfficeGuard.throttle('auth.login');
}

const TwoFactorGuard = defineGuard('office', { users: OfficeUsers, tablePrefix: 'office_', twoFactor: TwoFactor });

export async function twoFactorTypes(factor: GuardTwoFactor<OfficeUser>) {
  expectTypeOf(TwoFactorGuard).toEqualTypeOf<GuardDefinition<OfficeUser> & GuardTwoFactorDefinition<OfficeUser>>();
  expectTypeOf(TwoFactorGuard.TwoFactor).toEqualTypeOf<Token<GuardTwoFactor<OfficeUser>>>();
  const challenged = await factor.challenge({ code: '123456' });

  expectTypeOf(challenged).toEqualTypeOf<Result<OfficeUser, ChallengeError>>();
  expectTypeOf(TwoFactorGuard.twoFactor({ setup: 'a', verify: 'b' })).toEqualTypeOf<
    MiddlewareClass<{ readonly user: OfficeUser }, {}>
  >();
  // @ts-expect-error the guard's login page is `authenticate()`'s to send to
  TwoFactorGuard.twoFactor({ setup: 'a', verify: 'b', loginRoute: 'c' });
  // @ts-expect-error the guard's login page is `authenticate()`'s to send to
  TwoFactorGuard.confirmedSecondFactor({ verify: 'b', loginRoute: 'c' });
  TwoFactorGuard.twoFactor({ setup: 'a', verify: 'b', returnToReferer: true });
  // @ts-expect-error the option is a boolean
  TwoFactorGuard.twoFactor({ setup: 'a', verify: 'b', returnToReferer: 'yes' });
  TwoFactorGuard.confirmedSecondFactor({ verify: 'b', returnToReferer: true });
  // @ts-expect-error the option is a boolean
  TwoFactorGuard.confirmedSecondFactor({ verify: 'b', returnToReferer: 'yes' });
}

export function aGuardWithoutTwoFactorHasNone() {
  // @ts-expect-error the guard was defined without `twoFactor`
  OfficeGuard.TwoFactor;
  // @ts-expect-error the guard was defined without `twoFactor`
  OfficeGuard.twoFactor({ setup: 'a', verify: 'b' });
  // @ts-expect-error only the TwoFactor class is one
  defineGuard('depot', { users: OfficeUsers, tablePrefix: 'depot_', twoFactor: class Other {} });
}

export function theOptionsPromiseWhatTheyDeliver() {
  // @ts-expect-error a guard typed as having two-factor authentication must be given the class
  const missing: GuardOptions<OfficeUser, typeof TwoFactor> = { users: OfficeUsers, tablePrefix: 'office_' };
  const promised = defineGuard('office', missing);

  promised.twoFactor;

  const given: GuardOptions<OfficeUser, typeof TwoFactor> = { users: OfficeUsers, tablePrefix: 'office_', twoFactor: TwoFactor };

  expectTypeOf(defineGuard('office', given).TwoFactor).toEqualTypeOf<Token<GuardTwoFactor<OfficeUser>>>();

  // The second generic stays optional: `GuardOptions<U>` has no `twoFactor`, or an undefined one.
  const plain: GuardOptions<OfficeUser> = { users: OfficeUsers, tablePrefix: 'office_' };
  const undefinedOption: GuardOptions<OfficeUser> = { users: OfficeUsers, tablePrefix: 'office_', twoFactor: undefined };

  expectTypeOf(defineGuard('office', plain)).toEqualTypeOf<GuardDefinition<OfficeUser>>();
  expectTypeOf(defineGuard('office', undefinedOption)).toEqualTypeOf<GuardDefinition<OfficeUser>>();
  // @ts-expect-error without the option the guard has no TwoFactor
  defineGuard('office', plain).TwoFactor;
  // @ts-expect-error GuardOptions<U> takes no TwoFactor class
  const wrong: GuardOptions<OfficeUser> = { users: OfficeUsers, tablePrefix: 'office_', twoFactor: TwoFactor };

  return wrong;
}

export function aMaybeOptionPromisesNothing(maybe: typeof TwoFactor | undefined) {
  // @ts-expect-error a value that may be undefined cannot promise the TwoFactor services
  defineGuard('office', { users: OfficeUsers, tablePrefix: 'office_', twoFactor: maybe });
  // @ts-expect-error naming the class as the second generic still needs the option
  defineGuard<OfficeUser, typeof TwoFactor>('office', { users: OfficeUsers, tablePrefix: 'office_' });
}

const PasskeysGuard = defineGuard('office', {
  users: OfficeUsers,
  tablePrefix: 'office_',
  twoFactor: TwoFactor,
  passkeys: Passkeys,
});

export async function passkeysTypes(passkeys: GuardPasskeys<OfficeUser, Passkeys>) {
  expectTypeOf(PasskeysGuard).toEqualTypeOf<
    GuardDefinition<OfficeUser> & GuardTwoFactorDefinition<OfficeUser> & GuardPasskeysDefinition<OfficeUser, Passkeys>
  >();
  expectTypeOf(PasskeysGuard.Passkeys).toEqualTypeOf<Token<GuardPasskeys<OfficeUser, Passkeys>>>();
  const signedIn = await passkeys.signIn({} as never);

  expectTypeOf(signedIn).toEqualTypeOf<Result<OfficeUser, PasskeyError>>();
  // What does not name a user is the app's service as it is.
  expectTypeOf(passkeys.list).toEqualTypeOf<Passkeys['list']>();
}

export function aGuardWithoutPasskeysHasNone() {
  // @ts-expect-error the guard was defined without `passkeys`
  TwoFactorGuard.Passkeys;
  // The type only asks for a class with a `signIn`; the brand of the Passkeys class is checked when `defineGuard()` runs (error A8).
  // @ts-expect-error a class without `signIn` is not the Passkeys class
  defineGuard('depot', { users: OfficeUsers, tablePrefix: 'depot_', twoFactor: TwoFactor, passkeys: class Other {} });
  // @ts-expect-error nor is the TwoFactor class, which has no `signIn`
  defineGuard('depot', { users: OfficeUsers, tablePrefix: 'depot_', twoFactor: TwoFactor, passkeys: TwoFactor });
}

export function thePasskeysOptionPromisesWhatItDelivers(maybe: typeof Passkeys | undefined) {
  // @ts-expect-error passkeys without twoFactor does not compile: a passkey is a second factor
  defineGuard('office', { users: OfficeUsers, tablePrefix: 'office_', passkeys: Passkeys });
  const noFactor: GuardOptions<OfficeUser, undefined, typeof Passkeys> = {
    users: OfficeUsers,
    tablePrefix: 'office_',
    // @ts-expect-error nor does the option type, with no TwoFactor class to go with it
    passkeys: Passkeys,
  };

  void noFactor;
  // @ts-expect-error a guard typed as having passkeys must be given the class
  const missing: GuardOptions<OfficeUser, typeof TwoFactor, typeof Passkeys> = {
    users: OfficeUsers,
    tablePrefix: 'office_',
    twoFactor: TwoFactor,
  };

  defineGuard('office', missing).Passkeys;

  const given: GuardOptions<OfficeUser, typeof TwoFactor, typeof Passkeys> = {
    users: OfficeUsers,
    tablePrefix: 'office_',
    twoFactor: TwoFactor,
    passkeys: Passkeys,
  };

  expectTypeOf(defineGuard('office', given).Passkeys).toEqualTypeOf<Token<GuardPasskeys<OfficeUser, Passkeys>>>();

  // The third generic stays optional: `GuardOptions<U, TF>` has no `passkeys`, or an undefined one.
  const plain: GuardOptions<OfficeUser, typeof TwoFactor> = {
    users: OfficeUsers,
    tablePrefix: 'office_',
    twoFactor: TwoFactor,
    passkeys: undefined,
  };

  // @ts-expect-error without the option the guard has no Passkeys
  defineGuard('office', plain).Passkeys;
  const wrong: GuardOptions<OfficeUser, typeof TwoFactor> = {
    users: OfficeUsers,
    tablePrefix: 'office_',
    twoFactor: TwoFactor,
    // @ts-expect-error GuardOptions<U, TF> takes no Passkeys class
    passkeys: Passkeys,
  };

  // @ts-expect-error a value that may be undefined cannot promise the Passkeys services
  defineGuard('office', { users: OfficeUsers, tablePrefix: 'office_', twoFactor: TwoFactor, passkeys: maybe });
  // @ts-expect-error naming the class as the third generic still needs the option
  defineGuard<OfficeUser, typeof TwoFactor, typeof Passkeys>('office', {
    users: OfficeUsers,
    tablePrefix: 'office_',
    twoFactor: TwoFactor,
  });

  return wrong;
}

export function effectiveSettingsTypes(settings: EffectiveGuardSettings) {
  expectTypeOf<EffectiveGuardSettings['resetMinutes']>().toEqualTypeOf<number>();
  expectTypeOf<EffectiveGuardSettings['twoFactorIssuer']>().toEqualTypeOf<string | undefined>();
  // A new guard setting without its effective value fails here.
  expectTypeOf<keyof EffectiveGuardSettings>().toEqualTypeOf<keyof GuardSettings>();
  // @ts-expect-error the settings are read-only
  settings.resetMinutes = 5;
  // @ts-expect-error a setting of the app, not of the guard
  void settings.tokenPrefix;
  // @ts-expect-error a setting of the app, not of the guard
  void settings.rememberCookie;
}

const TokenGuard = defineGuard('office', { users: OfficeUsers, tablePrefix: 'office_', accessTokens: true });
const someBoolean = Math.random() > 0.5;
const MaybeTokenGuard = defineGuard('office', { users: OfficeUsers, tablePrefix: 'office_', accessTokens: someBoolean });
const NoTokenGuard = defineGuard('office', { users: OfficeUsers, tablePrefix: 'office_', accessTokens: false });

export async function accessTokensTypes(tokens: GuardAccessTokens<OfficeUser>, token: GuardAccessToken<OfficeUser>) {
  expectTypeOf(TokenGuard).toEqualTypeOf<GuardDefinition<OfficeUser> & GuardAccessTokensDefinition<OfficeUser>>();
  expectTypeOf(TokenGuard.AccessTokens).toEqualTypeOf<Token<GuardAccessTokens<OfficeUser>>>();
  // @ts-expect-error a guard without `accessTokens: true` has no token store
  void OfficeGuard.AccessTokens;
  // @ts-expect-error `accessTokens: false` has none either
  void NoTokenGuard.AccessTokens;
  // @ts-expect-error a boolean that may be false promises no store: the type claims less, never more
  void MaybeTokenGuard.AccessTokens;
  // @ts-expect-error a guard without `accessTokens: true` has no token middleware
  void OfficeGuard.authenticateToken;
  // @ts-expect-error `accessTokens: false` has none either
  void NoTokenGuard.authenticateToken;
  // @ts-expect-error a boolean that may be false promises no token middleware
  void MaybeTokenGuard.authenticateToken;
  // @ts-expect-error a guard without `accessTokens: true` has no token abilities
  void OfficeGuard.abilities;

  const created = await tokens.create('a', 'ci', { abilities: ['*'], expiresIn: null });

  expectTypeOf(created.token).toEqualTypeOf<GuardAccessToken<OfficeUser>>();
  expectTypeOf(token.userId).toEqualTypeOf<string>();
  expectTypeOf(token.guard).toEqualTypeOf<string>();
  expectTypeOf(await tokens.find('x')).toEqualTypeOf<GuardAccessToken<OfficeUser> | undefined>();
  expectTypeOf(await tokens.list('a')).toEqualTypeOf<GuardAccessToken<OfficeUser>[]>();
  // @ts-expect-error the id of the guard's users is a string
  await tokens.create(1, 'ci', { abilities: ['*'], expiresIn: null });
  // @ts-expect-error the id of the guard's users is a string
  await tokens.list(1);
  // @ts-expect-error the id of the guard's users is a string
  await tokens.revoke(1, 1);
  // @ts-expect-error the id of the guard's users is a string
  await tokens.revokeAll(1);
  // @ts-expect-error the guard's store has no touch: the guard's authenticateToken() notes a use
  void tokens.touch;
  // @ts-expect-error nor prune: `auth:prune-tokens` prunes the guard's store
  void tokens.prune;

  // A token of the guard is an access token with the guard's id type, so `tokenCan()` takes it.
  const asToken: Omit<AccessToken, 'userId'> = token;

  void asToken;
  // @ts-expect-error a token without its guard is not a token of a guard
  const unguarded: GuardAccessToken<OfficeUser> = {
    id: 1,
    userId: 'a',
    name: 'n',
    abilities: [],
    lastUsedAt: null,
    expiresAt: null,
    createdAt: '',
  };

  void unguarded;
}

// @ts-expect-error naming `true` as the fourth generic still needs the option
defineGuard<OfficeUser, undefined, undefined, true>('office', { users: OfficeUsers, tablePrefix: 'office_' });

class TokenPolicy {
  static readonly guard = TokenGuard;
  create(user: OfficeUser) {
    return user.name !== '';
  }
}

export function tokenMiddlewareTypes() {
  openRoutes((Route) => {
    const byToken = Route.middleware(TokenGuard.authenticateToken());

    byToken.get('/me', (ctx) => {
      expectTypeOf(ctx.user).toEqualTypeOf<OfficeUser>();
      expectTypeOf(ctx.token).toEqualTypeOf<GuardAccessToken<OfficeUser>>();
      expectTypeOf(ctx.token.userId).toEqualTypeOf<string>();
      expectTypeOf(ctx.token.guard).toEqualTypeOf<string>();

      return 'me';
    });
    byToken.middleware(TokenGuard.abilities('notes:read')).get('/notes', () => 'notes');
    byToken.authorize(can(TokenPolicy, 'create'));
    // @ts-expect-error the guard's abilities() needs its token middleware before it
    Route.middleware(TokenGuard.abilities('notes:read')).get('/notes', () => 'notes');
    const byApp = Route.middleware(authenticate('api'));

    // @ts-expect-error the app's token middleware adds an AccessToken of the app: the guard's abilities() wants the guard's
    byApp.middleware(TokenGuard.abilities('notes:read'));
  });
}
