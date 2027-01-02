# Password Reset

## Introduction

A user who forgot their password asks for a link, gets it by mail, and chooses a new password with it. `PasswordBroker` of
`@marmeon/auth` makes the link's token and checks it; the [starter kit](starter-kit.md) brings the pages, the mail and the
controllers. The form that asks for a link does the same whether the address has an account or not:

```ts title="modules/auth/controllers/SendPasswordResetLinkController.ts"
import { Controller, defineRequest, type ContextOf } from '@marmeon/http';
import { Translator } from '@marmeon/i18n';
import { Queue } from '@marmeon/queue';
import { rules as r } from '@marmeon/validation';
import { SendPasswordResetLinkJob } from '../jobs/SendPasswordResetLinkJob.ts';

export const SendPasswordResetLinkRequest = defineRequest({
  schema: r.object({ email: r.string().trim().lowercase().required().max(255).email() }),
});

export class SendPasswordResetLinkController extends Controller {
  static request = SendPasswordResetLinkRequest;

  readonly #queue: Queue;
  readonly #translator: Translator;

  constructor(queue: Queue, translator: Translator) {
    super();
    this.#queue = queue;
    this.#translator = translator;
  }

  async handle(ctx: ContextOf<typeof SendPasswordResetLinkRequest>) {
    await this.#queue.dispatch(SendPasswordResetLinkJob, { email: ctx.body.email, locale: this.#translator.locale });
    return this.back('/forgot-password').flash('toast', { kind: 'success', message: this.#translator.get('auth.forgot.sent') });
  }
}
```

The request only queues a job. A known and an unknown address get the same answer in the same time, so the form tells a stranger
nothing about who has an account.

## Asking for a link

The job looks the account up, makes the token and queues the mail:

```ts title="modules/auth/jobs/SendPasswordResetLinkJob.ts"
import { AuthConfig, PasswordBroker } from '@marmeon/auth';
import { Translators } from '@marmeon/i18n';
import { Mailer } from '@marmeon/mail';
import type { JobPayload } from '@marmeon/queue';
import { Router } from '@marmeon/router';
import { rules as r } from '@marmeon/validation';
import { AppConfig } from '../../../config/app.ts';
import { ResetPasswordMail } from '../mail/ResetPasswordMail.ts';

export class SendPasswordResetLinkJob {
  static readonly job = 'auth.send-password-reset-link';
  static readonly schema = r.object({ email: r.string(), locale: r.string() });
  static readonly encrypted = true;
  /** Runs on the `mail` queue unless a dispatch names another. */
  static readonly queue = 'mail';

  readonly #broker: PasswordBroker;
  readonly #mailer: Mailer;
  readonly #translators: Translators;
  readonly #router: Router;
  readonly #app: AppConfig;
  readonly #auth: AuthConfig;

  constructor(broker: PasswordBroker, mailer: Mailer, translators: Translators, router: Router, app: AppConfig, auth: AuthConfig) {
    this.#broker = broker;
    this.#mailer = mailer;
    this.#translators = translators;
    this.#router = router;
    this.#app = app;
    this.#auth = auth;
  }

  async handle(payload: JobPayload<typeof SendPasswordResetLinkJob>): Promise<void> {
    const created = await this.#broker.createToken(payload.email);
    if (!created.ok) return;
    const reset = created.value;
    const url = new URL(this.#router.url('auth.password.reset', {}, { token: reset.token, email: payload.email }), this.#app.url);
    const t = this.#translators.for(reset.user.locale ?? payload.locale);
    await this.#mailer.queue(new ResetPasswordMail(reset.user, url.href, this.#auth.resetMinutes, t), { queue: 'mail' });
  }
}
```

A guard of a package reads its own `resetMinutes` from its `Settings` token instead: see [reading a guard's settings](authentication.md#reading-a-guards-settings). A package behind a guard slot takes the slot's `Settings` ([using the app's users instead](authentication.md#using-the-apps-users-instead)).

`createToken(email)` returns a [`Result`](errors.md#results): `ok` with the user and a new token, or an `err` of kind `unavailable`
for an address without an account and while the last token for that address is younger than `AUTH_RESET_THROTTLE_SECONDS`, 60 seconds by
default. So one address gets at most one mail a minute, however often someone asks. It is one kind on purpose: a kind such as
`unknown-email` would invite an answer that says "no account". A trusted caller that has to tell the two apart has [its own method](#from-a-trusted-caller).

- **The token's first part,** `<value>`, is 256 random bits ([the link](#the-link) explains the rest). The `password_reset_tokens` table keeps only its SHA-256 hash, one row per address: a new
  token replaces the older one, and with it the older link.
- **The job's payload is encrypted,** because it holds an address. The mail is queued once more on its own, so a failing mail
  server retries the mail with this token instead of asking the broker for a second one.
- **The link comes from `APP_URL`,** never from a request's `Host` header, so nobody can make the mail point to another site.

The starter kit also limits the form to five requests a minute per client with `throttle('auth.password-reset-link')`, and the form that sets the new password to ten with `throttle('auth.password-reset')`.

### From a trusted caller

An operator who mails someone a link wants to hear "no account has this address" or "wait a minute", and a public form must never say
either. `createTokenForTrustedCaller(email)` makes the same sealed token as `createToken()`, takes the address in the same form (trimmed, lower
case) and answers `ok` with the user and the token, or an `err` of kind `not-found` for an address without an account, or `throttled`
while the last token for that address is younger than `AUTH_RESET_THROTTLE_SECONDS`. Both methods share one throttle, so a link from
either blocks the other. The error carries the kind only; you know the window, because it is your setting.

```ts title="modules/auth/commands/SendPasswordResetLinkCommand.ts"
import { AuthConfig, PasswordBroker } from '@marmeon/auth';
import { Translators } from '@marmeon/i18n';
import { Mailer } from '@marmeon/mail';
import { Router } from '@marmeon/router';
import type { CommandInput } from 'marmeon';
import { AppConfig } from '../../../config/app.ts';
import { ResetPasswordMail } from '../mail/ResetPasswordMail.ts';

/**
 * `marmeon auth:send-reset-link <email>`: an operator mails someone a link to set a new password. A console is a trusted
 * caller, which is why it may say "no account" or "wait" (`PasswordBroker.createTokenForTrustedCaller()`); a request
 * never may (`SendPasswordResetLinkJob` keeps one answer). The command prints neither the token nor the link.
 */
export class SendPasswordResetLinkCommand {
  static command = 'auth:send-reset-link';
  static description = 'Mail an account a link to set a new password';
  static usage = '<email>';

  readonly #broker: PasswordBroker;
  readonly #mailer: Mailer;
  readonly #translators: Translators;
  readonly #router: Router;
  readonly #app: AppConfig;
  readonly #auth: AuthConfig;

  constructor(
    broker: PasswordBroker,
    mailer: Mailer,
    translators: Translators,
    router: Router,
    app: AppConfig,
    auth: AuthConfig,
  ) {
    this.#broker = broker;
    this.#mailer = mailer;
    this.#translators = translators;
    this.#router = router;
    this.#app = app;
    this.#auth = auth;
  }

  async handle({ args, output }: CommandInput): Promise<number> {
    if (args.length !== 1 || args[0]!.trim() === '') {
      output.error(`Usage: marmeon auth:send-reset-link ${SendPasswordResetLinkCommand.usage}`);

      return 1;
    }

    const email = args[0]!.trim().toLowerCase();
    const issued = await this.#broker.createTokenForTrustedCaller(email);

    if (!issued.ok) {
      output.error(
        issued.error.kind === 'not-found'
          ? `No account has the address ${email}.`
          : `A link went out to ${email} less than ${this.#auth.resetThrottleSeconds} seconds ago (AUTH_RESET_THROTTLE_SECONDS). Try again then.`,
      );

      return 1;
    }

    const { user, token } = issued.value;
    const url = new URL(this.#router.url('auth.password.reset', {}, { token, email }), this.#app.url);
    // The recipient's language; `for()` falls back to the app's default for an account without one.
    const t = this.#translators.for(user.locale);

    await this.#mailer.queue(new ResetPasswordMail(user, url.href, this.#auth.resetMinutes, t), { queue: 'mail' });
    output.success(`Sent a reset link to ${email}.`);

    return 0;
  }
}
```

`make:auth` does not generate this command; `apps/web-app` ships it. To use it, copy the file into your auth module and add it to the
module's `commands` list next to `PruneUnverifiedCommand` (see [Writing commands](console.md#writing-commands)).

**Never let its answer reach a public form or an API anyone can call: it tells whether an address has an account.** This is a help, not a
guard: nothing stops a controller from calling the method, so its name and this page are the defence. For "forgot password" use `createToken()`.

## The link

The token is two parts joined by a dot, `<value>.<seal>`. The default store's value is 256 random bits (43 characters), so its link is 87 characters long; a store of your own may make a value of another form. The default store keeps only
the SHA-256 of the value. The seal is an HMAC-SHA256 of the value, the account's id and its session key, under a key derived from `APP_KEY`
(`APP_PREVIOUS_KEYS` are accepted too). `reset()` sets a password only when the seal fits the account that holds the address when the
link is used. A link therefore opens the account it was made for, not whichever account holds the address later: if that account is
deleted and the address is registered again, the old link answers `invalid-token` and is used up. A link also stops working once the
account's session key changes, whatever changed it: a new password, `AccountSessions.end()` or `auth.updateSessionKey()`. This holds even while the new password is being hashed, with a provider that evaluates `expectedSessionKey` (the starter kit's does): the write holds only over the key the link was sealed against, and a key that moved meanwhile answers `invalid-token` and uses the link up. A link
without a seal, as mailed before you upgraded, is refused: the user asks for a new one. Code of yours that checks a token's length or
alphabet must accept the dot. `createToken()` and `createTokenForTrustedCaller()` throw when `findForSignIn()` returns a `sessionKey` that is neither a
string nor `null`.

An account without a session key (`null`, as a seeded or imported user may have) gets one when its first link is made: the framework
writes it with `updateSessionKey(id, key, null)`, which only writes over `null`, so a request never replaces a key. A link therefore
never opens an account created under the same address after the link was made, even one with the same id. Only a delete and a new account
with the same id while the request that makes the link is running can still bind it, and the mail goes to that address anyway. A link of an
account that has no key, for example one made before you upgraded, answers `invalid-token`: the user asks for a new one. A provider that
does not store the key makes `createToken()` and `createTokenForTrustedCaller()` throw error A5.

The link carries the token in its query. `ShowResetPasswordController` takes it out at once: it stores the address and the token
in a cookie, and sends the browser to the same page without them:

```ts title="modules/auth/controllers/ShowResetPasswordController.ts"
import { Controller, type HttpContext } from '@marmeon/http';
import { Router } from '@marmeon/router';
import { RESET_COOKIE, resetFromCookie } from '../reset-cookie.ts';

export class ShowResetPasswordController extends Controller {
  readonly #router: Router;

  constructor(router: Router) {
    super();
    this.#router = router;
  }

  handle(ctx: HttpContext) {
    const token = ctx.query.get('token');
    const email = ctx.query.get('email');
    if (token && email) {
      ctx.cookies.set(RESET_COOKIE, JSON.stringify({ email: email.trim().toLowerCase(), token }), {
        path: this.#router.url('auth.password.reset'),
        httpOnly: true,
        sameSite: 'lax',
        maxAge: 60 * 60,
      });
      return this.redirect().route('auth.password.reset');
    }
    const reset = resetFromCookie(ctx.cookies.get(RESET_COOKIE));
    return this.view('auth/ResetPassword', { email: reset?.email ?? null });
  }
}
```

The cookie is encrypted like every cookie of the `web` group, `HttpOnly`, and sent only to the reset page's path. So the token stays
out of the browser's history, out of the page's props and out of the `Referer` of anything the page loads. The request log writes
paths only, so it never sees the query either.

## Resetting the password

The form posts the new password, and `reset(email, token, password)` sets it:

```ts title="modules/auth/controllers/ResetPasswordController.ts"
import { password, PasswordBroker } from '@marmeon/auth';
import { Controller, defineRequest, ValidationError, type ContextOf } from '@marmeon/http';
import { Router } from '@marmeon/router';
import { rules as r } from '@marmeon/validation';
import { RESET_COOKIE, resetFromCookie } from '../reset-cookie.ts';

export const ResetPasswordRequest = defineRequest({
  schema: r.object({ password: password(), password_confirmation: r.string() }).confirmed('password'),
});

export class ResetPasswordController extends Controller {
  static request = ResetPasswordRequest;

  readonly #broker: PasswordBroker;
  readonly #router: Router;

  constructor(broker: PasswordBroker, router: Router) {
    super();
    this.#broker = broker;
    this.#router = router;
  }

  async handle(ctx: ContextOf<typeof ResetPasswordRequest>) {
    const reset = resetFromCookie(ctx.cookies.get(RESET_COOKIE));
    if (!reset || !(await this.#broker.reset(reset.email, reset.token, ctx.body.password)).ok) {
      throw new ValidationError({ password: ['This reset link is invalid or has expired.'] });
    }
    ctx.cookies.delete(RESET_COOKIE, { path: this.#router.url('auth.password.reset') });
    return this.redirect().route('auth.login');
  }
}
```

`reset()` returns a `Result`: `ok` with the user, or an `err` of the one kind `invalid-token` for every failure alike: an unknown address, a wrong token, one used before, one
older than `AUTH_RESET_MINUTES`, 60 minutes by default, or a link not sealed to this account (malformed or without a seal, or made for an account that is gone, has a new session key since or has none now). A token works once. Two requests with the same token cannot both succeed:
the token is deleted with a condition on its hash, and only one delete finds it.

A successful reset:

- stores a new hash together with a new session key, so every session of the user ends at its next request (the provider's `updatePasswordHash()` answers whether it wrote and has to store the key, which `findById()` hands back; a provider that answers with something else, or ignores the key, is refused with error A5),
- ends every sign-in of the user, remember-me tokens with them,
- once the new password is committed, starts the account's counts of password sign-ins and [password checks](authentication.md#how-password-checks-are-counted) over,
- with `AUTH_REVOKE_TOKENS_ON_PASSWORD_CHANGE=true`, revokes every API token of the user, in the same transaction as the new hash,
- when the address of the user was never confirmed (`email_verified_at` and `first_verified_at` are both `null`), also removes every
  passkey, the authenticator and the recovery codes, and revokes every API token whatever that setting says, in the same transaction.
  The reset proves the mailbox, but whoever registered the address first may have attached a way in of their own. The provider accounts
  linked with `@marmeon/oauth` go like the API tokens, in the same transaction, whenever `email_verified_at` is `null` or missing; each
  removal is logged with the user's ID and the number of accounts, never an address ([Linking and unlinking](oauth.md#linking-and-unlinking)). An account that was
  confirmed once keeps its factors even when a change of address cleared `email_verified_at` since: a mistyped new address must not
  let its holder wipe the owner's factors. Its API tokens are revoked all the same, whatever the setting says: the confirmation may
  have been of an earlier address, whose holder created the tokens and then changed the address to one that is not theirs (with open
  registration a new address is written at once). A user without a `first_verified_at` property is judged by `email_verified_at`
  alone, which then also covers an address changed and not yet confirmed. The factors are read again afterwards; one that is still
  there is logged as an error. It then dispatches `PasskeyRemoved` (`via: 'reset'`) and `TwoFactorDisabled`
  (`via: 'reset'`) for what went. A user without an `email_verified_at` property loses nothing, and with a `TwoFactorState` bound the
  app logs a warning once that the rule is off: the `UserProvider` has to load that column (and `first_verified_at`) for the rule to apply. The removal calls `removeAll(userId)` of the `TwoFactorState` binding, which every source
  implements: `TwoFactorStore`, `PasskeyStore` and `combineFactors()` do, and a source of your own must (it extends `TwoFactorState`, which requires it). `reset()` throws before it spends the
  token when the bound source has no `removeAll()` (JavaScript, a cast), so the link stays usable once you fixed it,
- dispatches `PasswordReset`, with `revokedTokens`, the number of API tokens it revoked.

It does not sign the user in: the starter kit sends them to the login page. The `password()` rule is explained on the
[hashing](hashing.md#the-password-rule) page.

A reset is often the answer to a stolen password, and whoever had the password may have created an API token with it. By default the
tokens stay valid after a reset. Set `AUTH_REVOKE_TOKENS_ON_PASSWORD_CHANGE=true` to end them with the reset, as the
[API tokens](api-tokens.md#revoking-every-token-with-a-new-password) page explains.

## Old tokens

A token that is never used stays in the table until it is replaced or pruned. `marmeon auth:prune-tokens` deletes the reset
tokens older than `AUTH_RESET_MINUTES`, together with expired remember-me and API tokens, and the starter kit runs it every night.
The [API tokens](api-tokens.md#pruning-tokens) page describes the command.

## A store of your own

A new password calls `forget()` of the store for the account, in the transaction of the new hash, so a store of your own that fails fails the password change.

The broker keeps its tokens in a `PasswordResetTokenStore`, by default the `password_reset_tokens` table. To keep them elsewhere,
bind your own in a provider. It extends the abstract class (see [your own stores](authentication.md#your-own-stores)) and implements
every method. The store sees the first part of the token (the value) only and keeps its own format: `reset()` splits a link at its last dot and hands the first part to `consume()` unchanged, so a value that is hex, a UUID or `selector.verifier` works (the seal has no dot, so the split is unambiguous):

```ts
abstract class PasswordResetTokenStore {
  abstract create(email: string, throttleSeconds: number): Promise<Result<string, { kind: 'throttled' }>>;
  abstract consume(email: string, token: string, maxAgeSeconds: number): Promise<Result<void, { kind: 'invalid-token' }>>;
  abstract forget(email: string): Promise<void>;
  abstract prune(maxAgeSeconds: number): Promise<number>;
  abstract forgetEveryone(): Promise<number>;
}
```

`create()` returns an `err` of kind `throttled` while the last token of the address is younger than `throttleSeconds`. `consume()`
returns `ok` only for the current, fresh token of the address, and uses it up in the same step; every other case is one `err` of
kind `invalid-token`. Compare the token before its age, so a wrong token writes nothing and the answer does not show that an
address has a link, and do the same work (hash and compare) whether the address has a row or not. A store that deletes an expired token before it answers must return `commitAnyway(err(…))`, so the deletion
survives a [transaction that returns the err](transactions.md#returning-an-err). Store a hash of the token, never the token.
The store keys a link by the address `createToken(email)` was given, so pass it trimmed and in lower case, as the starter kit's `SendPasswordResetLinkRequest` does: ending a user's sessions and a new password call `forget()` with that form. `forgetEveryone()` deletes every token in one statement and returns how many: [ending every session of every account](authentication.md#ending-every-session-of-every-account) calls it.

The default store rejects with a `TypeError` when `throttleSeconds` or `maxAgeSeconds` does not convert to a number, such as
`NaN`; `null` counts as 0. A store of your own should refuse `NaN` too. No age is younger or older than `NaN`, so no request is
throttled and no token expires.

A `password_reset_tokens` table of your own needs what the starter kit's migration gives it: `email` as its primary key, so an
address never has two rows, and `token_hash` as a 64-character `secret()` column. On MySQL the store refuses a table that is not InnoDB or has no unique index on `email` with [D6](errors.md#server-error-codes) ([MySQL](authentication.md#mysql)).

## Configuration

| Variable | Default | Effect |
| --- | --- | --- |
| `AUTH_RESET_MINUTES` | `60` | Minutes a reset link works (`AuthConfig.resetMinutes`): 1 to 1440 (a day). A larger value stops the start. |
| `AUTH_RESET_THROTTLE_SECONDS` | `60` | Seconds before another link goes to the same address. `0` sends one for every request. |
| `AUTH_REVOKE_TOKENS_ON_PASSWORD_CHANGE` | `false` | `true`: a reset, and every other new password, revokes every API token of the user. |

## Testing

A test reads the queued job instead of a real inbox. The [fakes](fakes.md) page shows how to fake the queue and the mailer, and the
[HTTP tests](http-tests.md) page how to post a form.
