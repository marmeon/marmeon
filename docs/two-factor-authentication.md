# Two-Factor Authentication

## Introduction

A password alone is one thing an attacker has to learn. Two-factor authentication adds a second: a six-digit code from an
authenticator app on the user's phone, which changes every 30 seconds. `@marmeon/auth` brings the check, the setup, one-time
recovery codes and the sign-in step in between. A [passkey](passkeys.md) can be the second factor too. The [starter kit](#in-the-starter-kit) brings the pages: the code step of the sign-in and a settings page. The example app in `apps/web-app` shows them grown further.

Two-factor authentication is optional per user, and the framework never forces it. An account that set up an authenticator app
needs the code after its password. An account that did not signs in as before. Nothing here switches itself on for the whole
app: you bind a source of factors once ([Setting up](#setting-up)), and each user decides for their own account.

What it adds to a sign-in:

- **One entry, no way around it.** `auth.attempt()` and `auth.signIn()` are the only ways to sign a user in by password or by code,
  and both stop at an account with a second factor. The user is signed in only after the code.
- **Codes work once.** A code that was accepted, and every older one, is refused afterwards, also when two requests send it at the
  same moment.
- **Guessing is slow.** Five tries a minute, twenty an hour and fifty a day for each account, counted before the code is looked at.
- **The key is encrypted.** The authenticator's secret is stored with the [app key](encryption.md) and bound to its account.

## Setting up

The package keeps the state in two tables, which your app owns: `two_factor_authentications` (one row per user: the encrypted
secret, when it was confirmed, the last accepted step) and `two_factor_recovery_codes` (a hash and a `used_at` per code). The
`user_id` references your users table. Add both, and tell the framework where to look for factors, in a provider of your auth
module:

```ts title="modules/auth/migrations/2026_10_13_120000_create_two_factor_authentications_table.ts"
import { defineMigration } from '@marmeon/database';

export default defineMigration({
  up: (schema) =>
    schema.create('two_factor_authentications', (table) => {
      table.id();
      table.foreignId('user_id').constrained().cascadeOnDelete().unique();
      table.text('secret').secret(); // encrypted
      table.timestamp('confirmed_at').nullable(); // null: set up, not confirmed yet
      table.bigInteger('last_used_step').nullable();
      table.timestamps();
    }),
  down: (schema) => schema.drop('two_factor_authentications'),
});
```

```ts title="modules/auth/migrations/2026_10_13_120100_create_two_factor_recovery_codes_table.ts"
import { defineMigration } from '@marmeon/database';

export default defineMigration({
  up: (schema) =>
    schema.create('two_factor_recovery_codes', (table) => {
      table.id();
      table.foreignId('user_id').constrained().cascadeOnDelete();
      table.string('code_hash', 64).secret(); // only the hash of a code
      table.timestamp('used_at').nullable();
      table.timestamps();
      table.unique(['user_id', 'code_hash']);
    }),
  down: (schema) => schema.drop('two_factor_recovery_codes'),
});
```

```ts title="modules/auth/AuthServiceProvider.ts"
import { combineFactors, TwoFactorState, TwoFactorStore } from '@marmeon/auth';
import type { Container, ServiceProvider } from '@marmeon/core';

export class AuthServiceProvider implements ServiceProvider {
  register(container: Container): void {
    container.bind(TwoFactorState, (c) => combineFactors(c.make(TwoFactorStore)));
  }
}
```

On MySQL the store refuses with [D6](errors.md#server-error-codes) a table that is not InnoDB, and an authenticator table
without a unique index on `id` and on `user_id`, and a recovery-codes table without one on `id` ([MySQL](authentication.md#mysql)).

`TwoFactorState` answers which factors an account has (`factors()`), since when (`enabledSince()`, the earliest confirmation) and removes them all (`removeAll()`). `TwoFactorState` is an abstract class: a source of your own extends it and implements all three, see [your own stores](authentication.md#your-own-stores). Without a binding it says "none" and asks nothing, so an app that does
not bind it behaves exactly as before. Removing the binding later switches two-factor authentication off for every account: users
who set it up sign in with the password alone. `combineFactors()` joins several sources into one: the authenticator app is `TwoFactorStore`,
and [passkeys](passkeys.md) add `PasskeyStore` (`combineFactors(c.make(TwoFactorStore), c.make(PasskeyStore))`). Recovery codes belong to the
account, whichever factor made them.

The authenticator app shows the app's name next to the code. It comes from `APP_NAME`, which every app already sets; `begin()`
throws a clear error when it is missing.

Handle the new case in the controller that signs in. When the password is right and the account has a second factor,
`attempt()` returns an `err` of kind `two-factor-required`, nobody is signed in, and the session waits for the code:

```ts title="modules/auth/controllers/LoginController.ts"
const signedIn = await this.#auth.attempt(email, password, { remember });
if (!signedIn.ok) {
  if (signedIn.error.kind === 'two-factor-required') return this.redirect().route('auth.two-factor.challenge');
  throw new ValidationError({ email: [this.#translator.get('auth.login.failed')] }, { email });
}
```

An app that does not handle the case still never signs anybody in without the code; at worst its login page says that the
sign-in failed. `auth.signIn(user)` has the same fork: it returns `'signed-in'` or `'two-factor-required'`, and also then the account
is not signed in. Pages of the app need nothing else: `ctx.user`, `authenticate()` and the shared props see a guest until the code
was accepted.

The settings page of a user calls `TwoFactor` from `@marmeon/auth/two-factor`:

```ts title="modules/auth/controllers/BeginTwoFactorController.ts"
import { TwoFactor } from '@marmeon/auth/two-factor';

const setup = await this.#twoFactor.begin(); // { secret, uri, qr }
```

`begin()` needs a signed-in user with a recent confirmation (password or passkey) within 15 minutes by default (the [`confirmedPassword()`](authentication.md#sudo-mode)
middleware) and returns a new key: `secret` to type in, `uri` for the `otpauth://` link and `qr`, the QR code as `{ size, path }`.
Render it as an SVG with a quiet zone of white around the modules, because scanners need one and a dark theme would take it away:

```tsx
<svg viewBox={`-2 -2 ${qr.size + 4} ${qr.size + 4}`} width="192" height="192" role="img" aria-label="QR code">
  <rect x="-2" y="-2" width={qr.size + 4} height={qr.size + 4} fill="#fff" />
  <path d={qr.path} fill="#000" />
</svg>
```

The page needs neither `innerHTML` nor a `style` attribute. The key is not in force yet. `setup()` returns the same key again for a reloaded page, and `begin()` replaces an
unconfirmed key.

`begin()` throws when no source of factors is bound (`TwoFactorState` is still the default that knows none), and for an account
without a password: turning the factor on asks for it, and signs the other devices out with a new session key.
It throws too when the session ends while the setup is stored: another device changed the password or signed the others out, a reset ran, `AccountSessions.end()` ran, or the account was deleted. Nothing is kept. `regenerateRecoveryCodes()` throws then as well. If the session ended before its write, nothing changes. If it ended after the commit, the new codes are taken out again and the old ones, replaced by that commit, are gone: the account has no recovery codes until its owner makes new ones. A check after the commit that fails with an error takes out what was stored in the same way, and you get that error. When taking it out fails as well, it can stay; you still get the error of the check, and an error is logged with the account's id. Both throw [inside a transaction of yours](authentication.md#inside-a-transaction-of-your-own).

The user types the first code the app shows and the account's password into one form: `confirm(code, password)`. It returns a
[`Result`](errors.md#results): `ok` with `recoveryCodes`, or an `err` of kind `not-started`, `invalid-password`, `invalid-code` or
`throttled`. A wrong password with the right code changes nothing and does not use the code up. Only a right pair turns the factor
on, and then:

- **The other devices are signed out.** Their sessions end and so do their [remember-me](authentication.md#remember-me) tokens:
  every session of the account has then proven a second factor. This session stays and gets the new fingerprint, the way
  [`updateSessionKey()`](authentication.md#signing-out-other-devices-without-a-password) does it (a new session key), without a second password check. The signing out
  runs twice, before the factor is switched on and again right after, so that a sign-in racing the activation does not survive it.
  Say so on the page before the user submits.
- **API tokens are not revoked.** They are integrations of your app, such as scripts and CI, and revoking them is your decision.
- **Recovery codes** are made when this is the account's first factor (see [Recovery codes](#recovery-codes)).
- **This session** counts as having proven the factor.

A remember-me token made before the factor was confirmed is refused, also one that another device made in the moment between
signing out and switching the factor on: `TwoFactorState.enabledSince()` says since when the account has a factor, and an older
token never proved one (a token made in the same millisecond counts as older). The token and cookie of the device that turned it on go
too, as after a password change: its next sign-in makes a new one after the code. A password sign-in that reads "no factor" just before
the commit and finishes after it is taken back: the factors are read again once the session exists, and a factor that has appeared
then ends that sign-in, its remember-me token included.

## The sign-in

After the password, `GET /two-factor-challenge` asks for the code, and `POST` sends it to `TwoFactor.challenge()`. The same method takes a passkey's
response, `challenge({ passkey })`, which is explained on the [passkeys](passkeys.md#as-a-second-factor) page:

```ts title="modules/auth/controllers/TwoFactorChallengeController.ts"
const done = await this.#twoFactor.challenge(recoveryCode !== '' ? { recoveryCode } : { code });
if (done.ok) return this.redirect().intended().route('user-profile.me');
```

`challenge()` returns the signed-in user or an `err`:

| `kind` | Meaning |
| --- | --- |
| `no-challenge` | No sign-in waits for a code. Show the login page. |
| `expired` | The wait ended: more than five minutes, or a changed password or session key, or a deleted account. The password has to be typed again. |
| `invalid-code` | The code is wrong, was used before or belongs to a factor that is off. `attemptsLeft` says how many wrong tries remain. |
| `throttled` | Too many tries for this account. `retryAfterSeconds` is the wait. |

The fifth wrong code answers `invalid-code` with `attemptsLeft: 0` and drops the waiting sign-in at the same time; the next call
answers `no-challenge`. So send the user back to the login page at `attemptsLeft: 0`, as the example app does with a hint. The
checks run in this order: the waiting sign-in and its account, the throttle, the code. A sign-in that ended is refused before
any code is used up. On success the user is signed in with a new session id, the `SignedIn` event is dispatched, and the
[remember-me](authentication.md#remember-me) cookie is made if the user asked for it at the login: before the code, nothing is
remembered.

The limits are constants of the package, not settings: a six-digit code is guessable in hours without them, and loosening them is a
code review rather than a deploy switch. Route the `POST` with `.block()`, so that two codes of one session cannot run at once. A right code clears only the minute counter, so that the hour and day counters keep what
guessing used up. Challenge and `confirm()` share the counters, which are per account. A password reset gives no fresh attempts: whoever took over
the mailbox could otherwise ask for one and start over. Recovery codes have a counter of their own, ten a minute and nothing more,
because 80 bits cannot be guessed: it only limits load.

The counters live in the [cache](cache.md). With `CACHE_DRIVER=memory` every process counts for itself, so several processes
multiply each limit; use the Redis or database driver wherever more than one process serves requests.

A code is accepted for the 30-second step it was made in and one step on either side, which covers a small clock difference.
Keep the server's clock right with NTP. The step of an accepted code is stored, and any code of the same or an older step is
refused afterwards.

## Recovery codes

When the first factor is confirmed, the account gets ten recovery codes, shown as `XXXX-XXXX-XXXX-XXXX`. Each works once instead of
a code from the app, for a user whose phone is gone. They are shown in the response that made them and never again. Answer with a
[layer](dialogs.md#back-forward-and-closing) over the settings page that replies to the `POST`, as the example app does for its
API tokens: the codes then never sit in the session, they are gone from the tab's memory when the layer closes, and Forward
asks the URL with a `GET` that must not show them. Do not redirect with them in a flash message. The database keeps only their hashes.

`challenge({ recoveryCode })` accepts a code typed in lower case or with spaces. A spent code is refused. Marking a code as spent and counting the ones left is one
transaction, so when a failed count makes the call throw, the code still works. Inside a transaction of yours, let that error
roll it back: if you catch it and commit, the code can be spent. `status()` returns
`recoveryCodesLeft`, and the example app asks for new ones when three or fewer remain. `regenerateRecoveryCodes(password)` makes ten new
codes in place of all the old ones, spent or not; it needs a recent confirmation (password or passkey, `confirmedPassword()`) within 15 minutes by default, like `begin()`, and the password typed now, since a passkey alone can confirm sudo mode and must not void the owner's codes. An empty password counts as none and uses up no try. It returns a `Result`: `invalid-password` and `throttled` (counted per sign-in and account, [see](authentication.md#sudo-mode)) change nothing. It throws when the session ends while the codes are stored (see `begin()` above). When two requests make new codes at once, only the codes of one of them stay valid. It throws [inside a transaction of yours](authentication.md#inside-a-transaction-of-your-own).

Recovery codes belong to the account, not to the authenticator app: they stay when another factor is added and go with the last
one. They work even when the secret of the authenticator can no longer be decrypted.

## Changing the factors

On an account that already has a factor, the password is not enough to change its factors. `begin()`, `setup()`,
`regenerateRecoveryCodes()` and `disable()` of `TwoFactor`, and `registrationOptions()`, `register()`, `remove()` and `release()` of
[`Passkeys`](passkeys.md#managing-passkeys) throw unless this session proved a second factor within the last 15 minutes (error [A13](errors.md#server-error-codes), naming the route)
([how long](authentication.md#how-long-a-sign-in-lasts); not a setting). Without it, a stolen session whose factor was proven more than 15 minutes ago and a phished password would
be enough to add a factor of the thief's own, or to take the owner's away and set up a "first" one. The same holds for the routes that change the e-mail address (a reset link goes to the new one) and create API tokens: guard them too, and for an action of your own that weighs as much, call `twoFactor.requireRecentProof('exportData')` — it throws under the same conditions as the methods above, with the name in the message, and lets an account without a factor through. The starter kit's `UpdateEmailController` asks `EmailChange`, which repeats the check itself ([changing the address](authentication.md#changing-the-address)), so a route added to it by hand cannot skip it.
An account without a factor
needs only the password for its first one, and finishing a setup with `confirm()` needs no new proof: the code shows the key that a
guarded `begin()` made. `confirm()` also records the proof only for the first factor, since a further factor says nothing about the one
that is already there.

`confirm()` also checks the session against the account in the transaction that stores the factor. When the session ended meanwhile
(another device changed the password, `AccountSessions.end()` or an operator's reset ran), it stores nothing and returns
`{ kind: 'signed-out' }`; send the user to the sign-in. When the account got a new session key before the password was checked (a new password, `AccountSessions.end()`), you get `invalid-password` instead. It checks again after the commit (when the session ended by then, it takes out
what it stored and returns `{ kind: 'signed-out' }`), and reads the account's factors: when either fails with an error, it takes out what it
stored and you get that error. When taking it out fails as well, it can stay; you still get the error
of the check, and an error is logged with the account's id. Recovery codes left that way were never shown, so the owner makes new ones.
Both checks need a transaction of their own, so `confirm()` throws
[inside a transaction of yours](authentication.md#inside-a-transaction-of-your-own). `Passkeys.register()` does the same.

Put `confirmedSecondFactor({ verify })` from `@marmeon/auth/two-factor` beside `confirmedPassword()` on the routes that call these
methods, so that a stale session is sent to the page that asks for the factor again instead of seeing an error
(a `GET` comes back afterwards, a form's request ends on the fallback of your verify controller,
or on the form's page with [`returnToReferer: true`](authentication.md#back-to-a-forms-page)):

```ts
const factors = sudo.middleware(confirmedSecondFactor({ verify: 'auth.two-factor.verify', returnToReferer: true }));
factors.post('/settings/two-factor/disable', DisableTwoFactorController).name('auth.two-factor.disable');
```

`twoFactor()`, `confirmedSecondFactor()` and `requireRecentProof()` accept a proof dated up to 60 seconds ahead of the server's clock, so servers whose clocks differ a little agree ([sudo mode](authentication.md#sudo-mode)); anything further ahead counts as not proven.

JSON clients get `403 {"error":"two_factor_unverified"}`. Their refused write drops a page remembered earlier and [remembers none](authentication.md#a-json-clients-write). Unlike `twoFactor()`, it lets an account without a factor through, so the
setup page stays reachable. An app with its own routes for these methods has to put them behind it; without it the methods throw.

## Turning it off

`disable(password)` (see [Changing the factors](#changing-the-factors) for the proof it needs) checks the password typed now, under the
throttle of [`auth.checkPassword()`](authentication.md#how-password-checks-are-counted), and answers a `Result`: `err` with `invalid-password` or `throttled`
for a password that was not accepted, with nothing changed. With the right one it
removes the authenticator, and the recovery codes with the last factor, and answers `ok`. A `Result` is an object even for a wrong password: test `.ok`, never its truthiness.


```ts title="modules/auth/controllers/DisableTwoFactorController.ts"
const disabled = await this.#twoFactor.disable(ctx.body.password);
if (!disabled.ok) throw new ValidationError({ password: [passwordCheckMessage(this.#translator, disabled.error)] });
```

## What it protects against, and what not

It protects against a stolen or guessed password, and a password from another site's leak. It does not protect against a user who
types the code into a copy of your login page that forwards it at once, against someone who already holds a signed-in session or
controls the user's device, or against whoever has the server's `APP_KEY`. A [remember-me](authentication.md#remember-me) cookie
signs in without the code, so it counts as a proven factor only for `maxAge`, counted from the sign-in that made it (24 hours by default). Codes by e-mail or SMS are not offered on purpose.

Someone who knows the password or holds a signed-in session can use up the code attempts for a day; recovery codes stay open, so the owner is not locked out. A
password reset does not clear the counters.
Turning the factor on signs out every other device, so a session that was open before is gone (see [Setting up](#setting-up)).

## Requiring it

Two-factor authentication is a choice of each user. When an area of your app should open only for people who have it, put
`twoFactor()` from `@marmeon/auth/two-factor` behind `authenticate()`:

```ts title="modules/auth/routes.ts"
import { authenticate } from '@marmeon/auth';
import { twoFactor } from '@marmeon/auth/two-factor';
import { everyone } from '@marmeon/http';

const protectedArea = Route.middleware(authenticate())
  .middleware(twoFactor({ setup: 'auth.two-factor', verify: 'auth.two-factor.verify', maxAge: { minutes: 15 } }))
  .authorize(everyone); // the user's own settings
protectedArea.get('/settings/sensitive', ShowSensitiveController);
```

The framework provides this middleware and never installs it: not for a group, not in the starter kit, not through a setting. Where
it runs is your decision, route by route. It refuses by default; each of these is a different answer:

| Who | Browser | JSON client |
| --- | --- | --- |
| Nobody is signed in (also a sign-in that waits for its code, or an API token) | Redirect to the login page | `401` |
| Signed in, the account has no factor | Redirect to `setup`: the page where a factor is turned on | `403` `{ "error": "two_factor_required" }` |
| Signed in, the account has a factor, this session has not proven it, or not within `maxAge` (24 hours by default) | Redirect to `verify` | `403` `{ "error": "two_factor_unverified" }` |
| The session proved its factor | The request goes on | The request goes on |

A `GET` that is sent away comes back to its page (`redirect().intended()`) after `verify`. After `setup` it does so only if
the controller that finishes the setup calls `redirect().intended()`; the starter's `ConfirmTwoFactorController` does not.
Without `returnToReferer`, a signed-in user's form is not remembered: it ends on the fallback of the controller that finishes the step,
and on the way to `setup` or `verify` it drops a page remembered earlier, as in [sudo mode](authentication.md#back-to-a-forms-page). With
`returnToReferer: true` it comes back to [the page it was sent from](authentication.md#back-to-a-forms-page), after `setup` under
the same condition as a `GET`. A JSON client's refused write of a signed-in user drops a page remembered earlier too, and
[remembers none](authentication.md#a-json-clients-write), with the option as well. A `setup` page behind `confirmedPassword()` is remembered itself when it asks for the password, and
it replaces the page remembered before. A guest's form changes nothing unless the middleware that turns it away has the option,
so the sign-in still follows a page remembered earlier. A session proves its factor by
passing the code step of the sign-in, by turning the factor on, or by `stepUp()` below; a remember-me sign-in of an account with
a factor counts as proven at the time its cookie was made (after a code, and kept when the cookie rotates), so an old cookie
(older than `maxAge`, 24 hours by default) sends the session to `verify` too. That holds when `AUTH_SESSION_MAX_HOURS` ends a
sign-in and the cookie signs the user in anew: the new session inherits the cookie's proof time, not the time of the new
sign-in. A session that was open before the factor was added has not proven it, so it is sent to `verify`. The proof stays for 24 hours, or for the `maxAge` you give, longer or shorter, a [`Duration`](time.md#spans-of-time)
(`{ minutes: 15 }`; a number is seconds); then the user is asked again. There
is no setting for "never". [How long a sign-in lasts](authentication.md#how-long-a-sign-in-lasts) lists it with the other lifetimes. Typing the password again ([sudo mode](authentication.md#sudo-mode)) is a different thing and proves nothing
about the second factor.

The `verify` page asks for a code and calls `TwoFactor.stepUp()`, which takes the same input and uses the same throttle, events and
errors as `challenge()`:

```ts title="modules/auth/controllers/TwoFactorVerifyController.ts"
const done = await this.#twoFactor.stepUp(recoveryCode !== '' ? { recoveryCode } : { code });
if (done.ok) return this.redirect().intended().route('auth.sensitive');
```

`stepUp()` changes nothing about the sign-in: a wrong code does not end the session (`attemptsLeft` counts down the minute's tries),
`no-challenge` means the account has no factor to prove, and a right code marks the session as proven under a new session id. It
needs a signed-in user. Route the `POST` with `.block()`, as for the challenge.

An account with a [passkey](passkeys.md#as-a-step-up) proves it the same way: `stepUp({ passkey })` takes the browser's response to the
options of `passkeys.stepUpOptions()`. It uses the generous counter of the recovery codes (ten a minute), not the budget of the code
attempts, and a wrong response fires `TwoFactorChallengeFailed` with `during: 'step-up'` and ends no session (a challenge that timed out or was sent twice is refused without the event, so a mail on it never cries wolf). Without it, an account whose only factor is a passkey
would get through `twoFactor()` only with a recovery code. Give the route of the options a limit of its own.

The middleware reads the session, so it belongs in the `web` group. The stateless `api` group has no session: behind `authenticate('api')`
an API token never counts as a proven second factor, and `twoFactor()` there answers `401`. Tokens are their own credentials; see
[What it protects against](#what-it-protects-against-and-what-not). On a route with both a session and `authenticate('api')`,
the session's factor counts only for the token's user. A request that the middleware would let through fails with error
[A9](errors.md#server-error-codes) when the session is not signed in as that user, and one that it turns away gets its usual
answer (see [Authenticating requests](api-tokens.md#authenticating-requests)).

## In the starter kit

The routes that begin or confirm an authenticator setup sit behind `verified()` in every registration mode: an account whose address nobody
confirmed gets the notice page (403 for JSON) and keeps no factor. See [security](security.md#open-registration).

The [starter kit](starter-kit.md) brings the pages, so a new app has two-factor authentication without writing any. `make:auth`
adds a migration for both tables (`foreignId('user_id').constrained().cascadeOnDelete()`, as the kit's other tables), the
binding `combineFactors(TwoFactorStore, PasskeyStore)` in `AuthServiceProvider.ts` (the [passkeys](passkeys.md#in-the-starter-kit) are the kit's second source), the controllers and routes, and these pages, in both
languages:

| Page | What it does |
| --- | --- |
| `auth/TwoFactorChallenge` | The code step of the sign-in. The recovery code is a second form on the same page, so it also works without JavaScript. |
| `auth/TwoFactor` | In the settings: the status, the QR code and the key, the form that confirms with a code and the password, new recovery codes, turning it off. |
| `auth/RecoveryCodes` | A layer over the settings page, the answer of confirming and of making new codes. The codes are in no page after that. Done is a link to the settings page, so the layer can be left without JavaScript; with JavaScript it closes the layer. |
| `auth/TwoFactorVerify` | Asks a signed-in session for a code again, for `twoFactor()`. A wrong code ends nothing. |

The QR code is drawn on white, also in the dark mode, because some apps do not scan it otherwise.

The kit puts the settings pages and routes that change factors (the two-factor page, setup, new recovery codes, turning it off, and every
passkey route but renaming) and, for the same reason, changing the e-mail address and creating an API token behind `confirmedSecondFactor()` after sudo mode: a session that has not proven a factor within 15
minutes lands on `auth/TwoFactorVerify` first. Confirming a setup is left out. After the password and after the factor, a form comes back to its page
([`returnToReferer`](authentication.md#back-to-a-forms-page)), and the user sends it again; the passkeys page sends JSON and gets
[the refusal as JSON](authentication.md#a-json-clients-write) instead. It then changes nothing and shows a button that reloads the
page, which leads to the missing step and back. The kit does not install `twoFactor()`, but it has the routes it needs. To require the factor on a route, add the middleware
to it in `modules/auth/routes.ts`, on a registrar that already says who may call it, such as `confirmedAddress`:

```ts
confirmedAddress.middleware(twoFactor({ setup: 'auth.two-factor', verify: 'auth.two-factor.verify' })).get('/reports', ShowReportsController);
```

with `import { twoFactor } from '@marmeon/auth/two-factor';`. After a proven code the verify page sends the user back to the page
that asked, or to the dashboard.

The kit's listeners send the owner a mail on `TwoFactorEnabled`, `TwoFactorDisabled`, `RecoveryCodeUsed` and, for
`during: 'sign-in'`, on `TwoFactorChallengeFailed`, the last at most once an hour for each account. `marmeon auth:reset-two-factor <identifier> --force` (from `@marmeon/auth`) is the
[operator reset](#operator-reset) as a command: it ends every session and remember-me cookie of the account, calls `removeAll()` and dispatches `TwoFactorDisabled` with `via: 'operator'`.

## Events

| Event | When | Fields |
| --- | --- | --- |
| `TwoFactorEnabled` | `confirm()` turned a factor on | `user`, `factor` |
| `TwoFactorDisabled` | `disable()`, the operator's reset, or the password reset of an account with an unconfirmed address | `user`, `via` (`user`, `operator` or `reset`) |
| `RecoveryCodesGenerated` | The first factor, or `regenerateRecoveryCodes()` | `user` |
| `RecoveryCodeUsed` | A recovery code signed in or stepped up | `user`, `remaining` |
| `TwoFactorChallengeFailed` | A wrong factor (code, recovery code or passkey) after a right password (`during: 'sign-in'`), or a wrong code or passkey from a signed-in session at `stepUp()` (`during: 'step-up'`), or a wrong passkey at `passkeys.confirm()` (`during: 'confirm'`) | `user`, `at`, `ip`, `userAgent`, `during` |

All of them can be [queued](events.md#queued-listeners); a queued listener gets `userId` and the other fields as JSON. Send the
owner a mail on `TwoFactorChallengeFailed` ("someone knew your password" for `during: 'sign-in'`, "a code was guessed in your session" for `'step-up'`, "a wrong passkey in your session" for `'confirm'`; the starter kit mails only `'sign-in'`, its `NotifyAboutFailedTwoFactor` ignores the others), on `TwoFactorDisabled` and on `RecoveryCodeUsed`.

## Testing

A test that acts as a user with `actingAs()` skips two-factor authentication on purpose: the session counts as having proven the
factor when the account has one, so a page behind `twoFactor()` opens for it, and an account without a factor is still sent to set
one up. To test the code step, sign in for real and compute the code the authenticator would show with `twoFactorCode()`:

```ts title="modules/auth/two-factor.test.ts"
import { cookieNames, twoFactorCode } from '@marmeon/auth/testing';

const { session } = cookieNames(app); // `__Host-…` when APP_URL is https

const setup = (await app.withCookie(session, cookie).navigating().get('/settings/two-factor')).page()!.props.setup;
await app.withCookie(session, cookie).post('/settings/two-factor/confirm', { form: { code: twoFactorCode(setup.secret), password: 'password' } });
```

`twoFactorCode(secret, at?)` takes the key `begin()` returned. A code works once, so a second sign-in in the same test needs a code of
the next step: `twoFactorCode(secret, new Date(Date.now() + 30_000))`.

## For a guard of a package

A [guard of a package](authentication.md#guards-of-a-package) gets an authenticator app, recovery codes, the challenge after the
password and the two middleware by passing the `TwoFactor` class as `twoFactor`. Nothing else turns it on: a guard without the option has no
factors, and nobody of it is asked for one.

```ts title="office/src/guard.ts"
import { defineGuard, type GuardTwoFactor } from '@marmeon/auth';
import { TwoFactor } from '@marmeon/auth/two-factor';
import { OfficeUsers } from './OfficeUsers.ts';
import type { OfficeUser } from './OfficeUser.ts';

export const OfficeGuard = defineGuard('office', {
  users: OfficeUsers,
  tablePrefix: 'office_',
  twoFactor: TwoFactor,
  settings: { twoFactorIssuer: 'Back Office' },
});

export type OfficeTwoFactor = GuardTwoFactor<OfficeUser>;
export const OfficeTwoFactor = OfficeGuard.TwoFactor;
```

A controller of the package takes `twoFactor: OfficeTwoFactor` and calls the methods of [`TwoFactor`](#the-sign-in) on it, with the
guard's user in the result of `challenge()`. The guard's `Auth` answers `two-factor-required` for a user who has a factor, and
`OfficeTwoFactor.challenge()` finishes that sign-in.

The package ships the migration of two tables with the guard's prefix, in the shape of the app's tables
[above](#setting-up): `office_two_factor_authentications` and `office_two_factor_recovery_codes`. `user_id` is the type of the guard's user id, constrained to the package's users table with `cascadeOnDelete()`. The
readiness check waits for both with every column, as it does for the guard's other tables.

Everything is apart from the app's factors, and from the factors of another guard:

| What | For the guard |
|---|---|
| Tables | `<prefix>two_factor_authentications` and `<prefix>two_factor_recovery_codes`. |
| Proof of a factor in the session | A key of the guard's own: a challenge of the guard opens no route of the app, and the app's opens none of the guard's. |
| Waiting sign-in | The guard's own: the app's `TwoFactor.challenge()` finds nothing to finish. |
| Attempt counters | One counter per window (minute, hour, day, recovery codes) for each guard: wrong codes of the guard's user 1 do not use the attempts of the app's user 1. |
| Encrypted secret and recovery code hashes | Bound to the guard as well as to the account: a row copied between the guard's table and the app's table, or another guard's, does not decrypt and matches no code. The app's own secrets and codes are read as before. |
| Events | The guard's own classes (`OfficeGuard.events.TwoFactorEnabled`, `OfficeGuard.events.RecoveryCodeUsed`, …), never the app's: a listener of the app would mail the app's user with the same id. See [events of a guard](authentication.md#events-of-a-guard). |

The middleware `OfficeGuard.twoFactor({ setup, verify, maxAge?, returnToReferer? })` and `OfficeGuard.confirmedSecondFactor({ verify, returnToReferer? })` act like
[`twoFactor()` and `confirmedSecondFactor()`](#requiring-it), with the guard's proof. They need the guard's own `authenticate()` before them, which
sends a browser request without a user to the guard's login page, never the app's, and answers a JSON request without one with 401.
They take no `loginRoute`, because the redirect is `authenticate()`'s.
If a middleware between `authenticate()` and these middleware signs the user out, the request is not redirected. A JSON request gets 401, and a browser gets the [error page](errors.md#your-own-error-page) for 401.
On a route of another guard, or one without the guard's `authenticate()`, they fail with error [A9](errors.md#server-error-codes), as the app's middleware does on
a route of the guard.
A token of the guard proves no factor, and a route that lists these middleware together with the guard's `authenticateToken()` stops
the start, see [Authenticating a request with a token](authentication.md#authenticating-a-request-with-a-token).

```ts title="office/src/routes.ts"
import { defineRoutes } from '@marmeon/http';
import { Dashboard } from './controllers/Dashboard.ts';
import { OfficeGuard } from './guard.ts';

export default defineRoutes((Route) => {
  Route.middleware(OfficeGuard.authenticate({ loginRoute: 'office.login' }))
    .middleware(OfficeGuard.twoFactor({ setup: 'office.two-factor.setup', verify: 'office.two-factor.verify' }))
    .get('/office', Dashboard);
});
```

An authenticator app lists an account under the name it is given. The issuer is `APP_NAME` unless the guard sets `twoFactorIssuer`; a back office and
the app that carries it show up as two entries of the same name and the same address unless they have different issuers, so set one.
The setting takes 1 to 64 characters; another value stops the start with error [A8](errors.md#server-error-codes).

A guard defined with `passkeys` as well takes a [passkey as a second factor](passkeys.md#for-a-guard-of-a-package) next to the authenticator. `auth:reset-two-factor --guard=<name>` resets the guard's factors (see [operator reset](#operator-reset)).

## Operator reset

A user who lost both the phone and the recovery codes has to be let in by an operator, who must be sure it is the owner.
`@marmeon/auth` brings the command:

```sh
marmeon auth:reset-two-factor ada@example.com --force
```

The argument is the identifier as your sign-in form normalizes it (usually the lower-case e-mail); the account is found by `UserProvider.findForSignIn()`
of the app.
For a [guard of a package](#for-a-guard-of-a-package), name it with `--guard=<name>`. The guard's own provider finds the account, and the authenticator, the
passkeys and the recovery codes of the guard are removed together. The app's stay as they were, even when the same address has an account there.
A name no guard has is refused with exit code 1 and the list of guards. For a guard the command dispatches the guard's own `TwoFactorDisabled` (`OfficeGuard.events.TwoFactorDisabled`), never the app's, since a listener of the app would act on the app's user of the same id.
See [operator commands for a guard](authentication.md#operator-commands-for-a-guard-of-a-package).
Without `--force` the command exits with 1 and changes nothing. It removes whatever the bound [`TwoFactorState`](authentication.md#your-own-stores) holds
(the authenticator, every passkey, every recovery code) through `removeAll(userId)`, which dispatches nothing; the command dispatches `TwoFactorDisabled` with
`via: 'operator'` itself for the app's users, so that listeners (the mail to the owner, an audit log) hear of it.

It ends the sessions of the account first, with [`AccountSessions.end()`](authentication.md#ending-every-session-of-a-user): an account without a
factor lets a signed-in session enrol one, so a session on the lost device, or an attacker's, would own the account. When the sessions
cannot be ended (the account is gone) the factors stay and the command exits with 1. It also exits with 1 when a factor was enrolled while it ran (run it again).
The password alone signs in afterwards: if a compromise is suspected, have the owner reset the password as well.

## Key rotation

The secret is encrypted with `APP_KEY`. After you rotate the key, list the old one in `APP_PREVIOUS_KEYS` (see
[encryption](encryption.md)); a secret that was encrypted with an earlier key still works, and every accepted code stores it
again with the current key. A secret still under a removed key cannot be read: the sign-in answers `invalid-code`, and a warning names the
user (never the secret). Recovery codes do not depend on `APP_KEY`. Remove the old key only once the secrets are encrypted again, as
[the rotation steps](encryption.md#rotating-the-key) say.
