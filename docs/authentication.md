# Authentication

## Introduction

Authentication answers one question for every request: who is this? `@marmeon/auth` holds the mechanics: the session guard
`Auth`, "remember me", the middleware that protects routes and the events of signing in and out. The pages people see, such as the
login form and the registration, belong to your app. The [starter kit](starter-kit.md) writes them for you as the `auth` module.

A route that only signed-in users may reach puts `authenticate()` in front of its controller. The controller then finds the user
in `ctx.user`:

```ts title="modules/notes/routes.ts"
import { authenticate, verified } from '@marmeon/auth';
import { defineRoutes } from '@marmeon/http';
import { ListNotesController } from './controllers/ListNotesController.ts';

export default defineRoutes((Route) => {
  Route.middleware(authenticate()).middleware(verified()).get('/notes', ListNotesController).name('notes.index');
});
```

```ts title="modules/notes/controllers/ListNotesController.ts"
import type { Authenticated } from '@marmeon/auth';
import { Controller, type HttpContext } from '@marmeon/http';
import { NoteRepository } from '../NoteRepository.ts';

export class ListNotesController extends Controller {
  readonly #notes: NoteRepository;

  constructor(notes: NoteRepository) {
    super();
    this.#notes = notes;
  }

  async handle(ctx: HttpContext<Authenticated>) {
    return this.view('notes/Index', { notes: await this.#notes.forUser(ctx.user.id) });
  }
}
```

`verified()` lets in only accounts whose address is confirmed. Put it on every route of your own that signed-in users reach: the
[email verification](verification.md#requiring-a-confirmed-address) page explains why.

## What the package decides

The starter kit's controllers are thin. Every decision that matters for security sits in a service of `@marmeon/auth`, so an app with
controllers of its own gets it too, and an update of the package brings a fix to both. A service is a class from the container;
only the stores and the `UserProvider` are contracts you may implement ([what your app implements](#what-your-app-implements)).

| Service or command | What it decides | Section |
| --- | --- | --- |
| `Auth.attempt()` | The limits of a password sign-in before the password is read: per client and identifier, per account and day, and the device cookie that keeps the owner in. | [Limits on password sign-ins](#limits-on-password-sign-ins) |
| `Auth.checkPassword()` | A signed-in user's password check, counted before it is made, with a limit per day; it starts sudo mode. | [How password checks are counted](#how-password-checks-are-counted) |
| `EmailVerification`, `verified()` | The signed link that confirms an address, and the middleware that lets in only confirmed accounts. | [Email verification](verification.md) |
| `PasswordBroker`, `Auth.updatePassword()` | The single-use reset link, the same answer for every address, and the end of the other sessions. | [Password reset](passwords.md), [changing the password](#changing-the-password) |
| `EmailChange` | A change of address with a fresh factor, a throttled password and a single-use link, the same answer for a free and a taken address. Your app writes the address. | [Changing the address](#changing-the-address) |
| `TwoFactor`, `Passkeys` | The factors, their codes and challenges, the password every change asks for, and the sessions that end when a passkey is removed or looks copied. | [Two-factor authentication](two-factor-authentication.md) (`@marmeon/auth/two-factor`), [passkeys](passkeys.md) (`@marmeon/auth/passkeys`) |
| `AccountSessions` | Ending the sessions of one account or of every account. | [Ending every session of a user](#ending-every-session-of-a-user) |
| `auth:end-sessions`, `auth:end-all-sessions`, `auth:reset-two-factor`, `auth:prune-tokens` | The operator's commands. | [Ending every session of a user](#ending-every-session-of-a-user), [of every account](#ending-every-session-of-every-account), [operator reset](two-factor-authentication.md#operator-reset) |
| `auth.*` limiters | The rate limits of the auth routes; an app's limiter of the same name replaces one. | [The limits of the auth routes](#the-limits-of-the-auth-routes) |

The package needs `@marmeon/cache` for the limits: `Auth` stops at boot without it. The stores of sign-ins, reset tokens and API
tokens come with a database default, and `TwoFactorState` defaults to none. Only `EmailChange` is opt-in: without a bound
`EmailChangeStore` it fails with K1 when it is built. The `AUTH_*` settings are in the [configuration](#configuration) table.

What stays with the app is what depends on its data: the `users` table and its `UserProvider`, the controllers and their fields,
the views, the mails and the routes. The registration is the app's too, since its answers depend on its fields, and so is
`auth:prune-unverified`, which deletes accounts. The [starter kit](starter-kit.md) page lists what it wires for you.

## The user type and where users come from

The package does not know your users. Your app tells it twice: which type a user has, and where to find one.

The type is declared once, and `ctx.user`, `auth.user()` and the test helpers take it from there:

```ts title="modules/auth/users.ts"
import type { Row } from '@marmeon/database';

export type User = Row<'users'>;

declare module '@marmeon/auth' {
  interface AuthTypes {
    user: User;
  }
}
```

`Row<'users'>` leaves out the password hash, because the migration marks the column as secret. A user needs an `id`, a string or
a number. Without the declaration, `ctx.user` has the type `AuthTypesNotDeclared`, and every use of it names the declaration it
is missing.

Users come from a `UserProvider`. The starter kit's `UserRepository` is one, and its provider binds it with
`container.bind(UserProvider, (c) => c.make(UserRepository))`:

```ts title="modules/auth/UserRepository.ts"
import { credentialWriter, type Credentials, type PasswordHash, type UserProvider } from '@marmeon/auth';
import { Repository, secret } from '@marmeon/database';
import type { User } from './users.ts';

export class UserRepository extends Repository<'users'> implements UserProvider<User> {
  static table = 'users' as const;

  findById(id: number): Promise<Credentials<User> | undefined> {
    return this.#credentials(this.query().where('id', '=', id));
  }

  findForSignIn(email: string): Promise<Credentials<User> | undefined> {
    return this.#credentials(this.query().where('email', '=', email));
  }

  // Compare-and-set in one statement, with the optional session key: the statements live in the package, see below.
  updatePasswordHash(id: number, hash: PasswordHash, options?: { expected?: PasswordHash; sessionKey?: string; expectedSessionKey?: string | null }): Promise<boolean> {
    return credentialWriter(this.db).updatePasswordHash(id, hash, options);
  }

  // updateSessionKey() and updateEverySessionKey() delegate the same way, see below.

  async #credentials(query: ReturnType<UserRepository['query']>): Promise<Credentials<User> | undefined> {
    const row = await query.selectAll().select((eb) => [secret(eb, 'password'), secret(eb, 'session_key')]).executeTakeFirst();
    if (!row) return undefined;
    const { password, session_key, ...user } = row;
    return { user, passwordHash: password as PasswordHash, sessionKey: session_key };
  }
}
```

The example leaves out `updateSessionKey()` and `updateEverySessionKey()`, which a provider needs as well, see
[signing out other devices without a password](#signing-out-other-devices-without-a-password) and
[for your own user provider](#for-your-own-user-provider). The starter kit's `UserRepository` has all of them, and a provider of
your own that leaves one out does not compile.

`Credentials` is `{ user, passwordHash, sessionKey }`: the hash travels next to the user, never inside it, so it cannot reach a page by
accident. A user who cannot sign in with a password has `passwordHash: null`. The `sessionKey` is a value of
the account that ends its other sessions when it changes, as [signing out without a password](#signing-out-other-devices-without-a-password)
explains; it is `null` for an account that has none yet. The first sign-in or the first reset link writes one with `updateSessionKey(id, key, null)`. A session, a remember-me token, a waiting second factor, a reset link or a device cookie never fits an account without a key. So a session of a deleted account never opens a new account with the same id. A provider that does not store the key `updateSessionKey()` wrote, or does not hand it back from `findById()`, fails that sign-in or `createToken()` with error A5. Both `findById()` and `findForSignIn()` must return it: a `findForSignIn()` that
leaves out a key `findById()` returns makes `attempt()` throw, and a bad sign-in is not what it reports. `findForSignIn()` gets what the person typed after
the request's schema normalized it; the starter kit's schema trims the address and makes it lower case. Compare it exactly (binary,
case-sensitive) with the stored, normalized address: a database collation that treats `é` and `e`, or trailing spaces, as equal finds
an account for a spelling that has a counter of its own, and so lets anyone test which spellings an account answers to. Until a provider is
bound, the first use of `UserProvider` throws an error that says how to bind one.

`updatePasswordHash(id, hash, { expected, sessionKey })` returns whether it wrote, and is a compare-and-set when `expected` is given: it
writes only where the stored hash still equals `expected`, in one statement. With `sessionKey` the same statement stores that session key.
`attempt()` rehashes over the hash it verified, so a password reset that lands in between is never turned back to the old password:
the rehash makes the sign-in an `invalid-credentials` (a new attempt checks the new password). A rehash passes no `sessionKey`: it
changes the hash and nothing a session is bound to, so no sign-in ends. A reset or a new password passes no `expected`, writes
regardless, and **always passes a new `sessionKey`**: the key is what ends the other sessions, and `findById()` has to hand it back at once.
The framework reads it back after the write and refuses a provider that ignored it with error A5 (see [error
codes](errors.md#server-error-codes)). The answer must be a boolean: a provider that returns nothing is refused with the same error at
the first write, since it could turn a reset back without anyone noticing.

A new password of the signed-in user (`updatePassword()`) also passes `expectedSessionKey`, the key its session was checked against, and so does a reset, with the key its link was sealed against. With `sessionKey`, write only where the stored key equals it, in the **same** statement
(`session_key IS NULL` for `null`, else `session_key = ?`), and return `false` otherwise: an `AccountSessions.end()` that landed after the
session was checked has replaced the key, and a password change must not write over it, or the session `end()` just ended would come
back. A `false` there is no contract break: `updatePassword()` signs this session out and throws, and a reset ends with `invalid-token` and its link used up. That holds for a reset when the account is gone or its key is not the one the link was sealed against; a `false` over an unchanged key stays error A5 (inside a transaction of yours on MySQL every `false` of a reset ends it with `invalid-token`: [MySQL](#mysql)). **A provider must evaluate
`expectedSessionKey`.** One that ignores it still passes the read-back, and the framework cannot tell, so the protection is silently gone: test it in
your app (a write over a stale `expectedSessionKey` must return `false` and leave the row alone). `updateSessionKey(id, key, null)` compares
with `IS NULL` for the same reason.

The new password and the read-back run in one database transaction (`NewPassword` always opens one), so an error A5, or a lost
`expectedSessionKey`, rolls the hash and the revocation of API tokens back, where your provider writes through the same connection (the
starter kit's does). A provider that writes elsewhere keeps what it wrote: after an A5 the new hash may be stored without the key, and
no session ended. Fix the provider, then end the sessions with `AccountSessions.end()`.

Give every account a key when you create it (32 random bytes, `base64url`, as `auth.updateSessionKey()` draws them). The contract
still allows `null`: an account with `null` gets a key at its next sign-in. The starter kit's `register()`, factory and seeder give
one, and its upgrade migration fills the `NULL` keys of existing accounts with random values (an account that had none is signed out once, since its fingerprint changes).

## Protecting routes

The package brings these middleware for the routes of the `web` group:

| Middleware | Lets through | Everyone else |
| --- | --- | --- |
| `authenticate()` | A signed-in user, as `ctx.user`. | A browser goes to the login page, a JSON client gets 401. |
| `guest(home)` or `guest({ homeRoute })` | Guests. For the login and registration pages. | A redirect to the path `home`, `/` by default, or to the named route `homeRoute` (no path parameters). |
| `verified()` | A user whose `email_verified_at` is set. After `authenticate()`. | A browser goes to the notice, `auth.verification.notice`. A JSON client gets 403. |
| `confirmedPassword()` | A user who confirmed within 15 minutes by default (typed the password, proved a passkey, or [confirmed with a linked provider](oauth.md#confirming-with-a-provider)) ([how long](#how-long-a-sign-in-lasts)). After `authenticate()`. | A browser goes to `auth.password.confirm`, a JSON client gets 423. With `{ afterAuthorize: true }`, only after the route's checks ([below](#sudo-mode-after-the-checks)). |
| `confirmedSecondFactor({ verify, returnToReferer? })` | A user whose account has no second factor, or whose session proved one within 15 minutes by default ([how long](#how-long-a-sign-in-lasts)). After `confirmedPassword()`, on routes that change factors, the e-mail address or API tokens. | A browser goes to `verify`, a JSON client gets 403. See [changing the factors](two-factor-authentication.md#changing-the-factors). |
| `twoFactor({ setup, verify, maxAge?, returnToReferer? })` | A user whose session proved a second factor. After `authenticate()`; never installed by the framework. | A browser goes to `setup` or `verify`, a JSON client gets 403. See [requiring it](two-factor-authentication.md#requiring-it). |

`authenticate('api')` checks an API token instead of the session. The [API tokens](api-tokens.md) page covers it, and the
[middleware](middleware.md#middleware-of-the-framework) page lists the middleware of every package.

Where one of the package's middleware redirects a browser, it answers a `GET` or `HEAD` with 302 and any other method with 303, like
[a controller's redirect](responses.md#redirects). So the browser follows a form's `PUT`, `PATCH` or `DELETE` with a `GET`
and does not send its fields again. A visit's write (a form, `<Link method>`, `router.visit()`) gets the address with a `204`
instead and asks for that page itself: see [the headers of the protocol](navigation.md#the-headers-of-the-protocol).

A guest whom `authenticate()` turns away goes to the route named `auth.login`, or the one `authenticate({ loginRoute })` names.
For a `GET` visit, the page they wanted is kept in the session, and `this.redirect().intended()` after the sign-in brings them
back there. Each guard keeps its own page. `intended()` follows the page of the guard that completed a sign-in, a password confirmation or a second factor in this request (a restore from the remember-me cookie does not count); if none did,
the page of the guard whose `authenticate()` or `guest()` stands on the route, and on a route with neither, the app's. A request
in which two guards completed one follows none. Give the sign-in routes of a [package's guard](#guards-of-a-package) the guard's `guest()`, as the
back office does. A prefetch, a guest's form that `authenticate()` turns away and a request that only reads are not
remembered, and they leave the page kept before them in place. For the form, `returnToReferer: true`
[changes that](#a-guests-form). A download is a poor page to come back to:
[a download behind sudo mode](#a-download-behind-sudo-mode) shows the page to put in front of it. A client that expects JSON gets
`401 {"message":"Unauthenticated."}` instead of the redirect.

#### Sending a guest from an open page to sign in and back

A page anyone may open, such as an invitation, has no `authenticate()` in front of it, so it remembers nothing. Give it a thin
`GET` route behind `authenticate()` and link "Sign in" to that route. A guest who follows the link is turned away, the middleware
keeps the route's path, and `intended()` brings the guest back to it after the sign-in. A signed-in user passes straight through.

The kept path is written to the session, where whoever reads the session store sees it, so it must never hold a secret. An invitation link has its
token in the path: the thin route must not. Let the token route trade the token for the invitation's id in the session, and point
"Sign in" at a route whose path has none ([a form behind a token](security.md#a-form-behind-a-token-in-code) shows the trade):

```ts title="modules/invitations/routes.ts"
import { authenticate } from '@marmeon/auth';
import { defineRoutes } from '@marmeon/http';
import { ContinueInvitationController } from './controllers/ContinueInvitationController.ts';

export default defineRoutes((Route) => {
  // /invitations/:invitation (the token), /invitation and its post are in "a form behind a token".
  Route.middleware(authenticate()).get('/invitation/continue', ContinueInvitationController).name('invitations.continue');
});
```

```ts title="modules/invitations/controllers/ContinueInvitationController.ts"
import { Controller } from '@marmeon/http';

export class ContinueInvitationController extends Controller {
  handle() {
    return this.redirect().route('invitations.show');
  }
}
```

The "Sign in" link on the invitation page, `/invitation`, points at `/invitation/continue`. After the sign-in, `LoginController` ends with
`this.redirect().intended().route(HOME)` and the guest lands on the continue route, which sends the now signed-in user back to
the invitation (`HOME` is the route name in the starter kit's `modules/auth/home.ts`). A sign-in keeps the session's data, so the
invitation's id is still there. Accept it with a form that posts: the continue route is a `GET`, which a browser may prefetch, so it
changes nothing.

Do not carry the target in a `?next=` parameter. Anyone can send a link with a `next` that leads to another site, and the sign-in
would follow it; the path kept in the session was written by `authenticate()` itself, and `intended()` follows only a path of this
site.

Every route name these middleware take, `loginRoute`, `noticeRoute` and `confirmRoute`, is checked against your routes when you
compile. The defaults are the names of the starter kit's routes.

### The signed-in user

Behind `authenticate()`, `ctx.user` is the user. Elsewhere, and in classes that get no context, inject `Auth`:

| Method | Returns |
| --- | --- |
| `user()` | The signed-in user, or `undefined`. |
| `check()` | Whether someone is signed in. |
| `id()` | The user's id, or `undefined`. |
| `viaRemember()` | Whether the session was signed in by the remember-me cookie rather than a password. |

`Auth` belongs to the request, like the session. It looks the user up once per request: from the session, or else from the
remember-me cookie. The lookup also checks that the user's password has not changed since the session signed in, as the section
on [ending every session of a user](#ending-every-session-of-a-user) explains.

## Signing in

`attempt()` checks a password and signs the user in, and it limits itself (see [Limits](#limits-on-password-sign-ins)). The
starter kit's `LoginController` only maps its answers:

```ts title="modules/auth/controllers/LoginController.ts"
import { Auth } from '@marmeon/auth';
import { Controller, defineRequest, ValidationError, type ContextOf } from '@marmeon/http';
import { Translator } from '@marmeon/i18n';
import { rules as r } from '@marmeon/validation';
import { HOME } from '../home.ts';

export const LoginRequest = defineRequest({
  schema: r.object({
    email: r.string().trim().lowercase().required().max(255).email(),
    password: r.string().required().max(4096),
    remember: r.boolean().default(false),
  }),
});

export class LoginController extends Controller {
  static request = LoginRequest;

  readonly #auth: Auth;
  readonly #translator: Translator;

  constructor(auth: Auth, translator: Translator) {
    super();
    this.#auth = auth;
    this.#translator = translator;
  }

  async handle(ctx: ContextOf<typeof LoginRequest>) {
    const { email, password, remember } = ctx.body;
    const signedIn = await this.#auth.attempt(email, password, { remember });
    if (signedIn.ok) return this.redirect().intended().route(HOME);
    switch (signedIn.error.kind) {
      // The password was right, but the account has a second factor: nobody is signed in yet, the code comes next.
      case 'two-factor-required':
        return this.redirect().route('auth.two-factor.challenge');
      case 'throttled': {
        const message = signedIn.error.account ? this.#translator.get('auth.login.locked') : this.#translator.get('auth.login.throttled', { seconds: signedIn.error.retryAfterSeconds });
        throw new ValidationError({ email: [message] }, { email });
      }
      case 'invalid-credentials':
        throw new ValidationError({ email: [this.#translator.get('auth.login.failed')] }, { email });
    }
  }
}
```

`attempt(identifier, password, { remember })` returns a [`Result`](errors.md#results): `ok` with the user, or an `err` of kind
`invalid-credentials`, `two-factor-required` or `throttled`. An unknown address, a wrong password and an account without a password all give
`invalid-credentials`, the same answer in the same time: for an unknown address, the hasher spends as long on a check that always
fails. A failed attempt also waits until it has taken as long as a check over the slowest hash parameters this process has
verified, so accounts with an older hash (after a change of driver or costs) are not told apart either, see
[hashing](hashing.md#making-and-checking-hashes). Neither the answer nor its duration tells a stranger which addresses have an
account.

`two-factor-required` comes only after a correct password, for an account that set up a [second
factor](two-factor-authentication.md). Nobody is signed in then: no `SignedIn` event, no remember-me cookie, `auth.user()` is
`undefined`. The session keeps the right password for five minutes, `auth.pendingSecondFactor()` names the factors it waits for,
and the error carries them as `factors`. Redirect to the page that asks for the code. An app that ignores the case still signs
nobody in. Without a source of factors bound (see [Setting up](two-factor-authentication.md#setting-up)) the case never happens. When the stored hash was made with other costs than the
configured ones, `attempt()` hashes the password again and stores the new hash; no session of the account ends by it (see [changing the
password](#changing-the-password)). It also notes the time, so the password counts as
just confirmed for [sudo mode](#sudo-mode).

### Limits on password sign-ins

`attempt()` counts every password sign-in before it reads the account or checks the password, in one atomic step, so guesses sent
at once cannot all slip past a limit. An app with its own login controller has them without writing any of it.

| Limit | Default | Setting | Answer |
| --- | --- | --- | --- |
| One identifier from one client (an IPv6 address counts as its /64) | 5 a minute | `AUTH_LOGIN_ATTEMPTS_PER_MINUTE` (1 to 60) | `throttled` with `retryAfterSeconds` |
| One account, from all clients together | 100 a day | `AUTH_ACCOUNT_SIGN_INS_PER_DAY` (10 to 100000) | `throttled` with `account: true` |
| One device cookie of the account's owner, instead of the line above | 10 an hour | fixed | after that the cookie counts as none |

A held-up attempt checks no password, the right one included, and does no hashing. Past the account's ceiling waiting does not
help: the way back in is a [password reset](passwords.md) or a [passkey](passkeys.md). For an identifier without an account the
answer, the lookup and the count are the same as for one with an account, so the limit tells nothing about which addresses exist.
A password sign-in of the owner, a sign-in by passkey or second factor, a sign-in by `signIn()` or a provider account, and a
password reset start the account's count over; a
right password clears the minute of that client. A sign-in through the remember-me cookie does not: a stolen cookie must not
reset the budget of guesses. Refusals of the ceiling wait as long as a wrong password does. The spellings of an address that differ in case or surrounding spaces share their
counts.

The counts live in the [cache](cache.md) under keys that hold no address: the identifier is an HMAC under a key derived from
`APP_KEY` (an account that exists is counted by its id), so a dump of the cache is no list of addresses that were tried. They are
short-lived, so changing `APP_KEY` only starts them over. `Auth` needs `@marmeon/cache` for this: the boot stops without it.

Anyone who knows only an address can use up the account's ceiling and so keep its owner from signing in with the password. The
**device cookie** is the answer, after the OWASP pattern of device cookies: a browser that signs in with the password, or completes a
password reset, gets a signed, long-lived cookie (`marmeon_device`, with the `__Host-` prefix over HTTPS; `HttpOnly`, `SameSite`
and `Secure` as the session's cookies). It holds the account's id, a random nonce and the date, signed with an HMAC under a key
derived from `APP_KEY` and bound to the account's session key, so a new password, `AccountSessions.end()` and `endEveryone()` make
every earlier cookie worthless. A cookie is issued only for an account that has a session key (the first sign-in or the first reset
link writes one), and no cookie counts for an account without one. The browser that
changed the password gets a new cookie from `auth.deviceCookie()`, and so does one that finishes a second factor after a typed password. `AUTH_DEVICE_COOKIE_DAYS` sets how long it lasts (default 90, `0` turns it off). With a valid cookie for
exactly the account found, an attempt does not count against the shared ceiling but against the cookie's own limit of ten an hour; past
it, the cookie counts as none until the hour is over. The limit per client always applies. A cookie that does not fit (none, forged,
expired, of another account, from before a new key) and an unknown account take the same path, and the answer does not tell which it
was. Set the cookie from your own login and reset controllers: `auth.deviceCookie()` after a successful `attempt()` and
`broker.deviceCookie(user)` after a successful `reset()` give the name, value and options (`ctx.cookies.set(device.name, device.value,
device.options)`); the starter kit's controllers do.

The cookie is for the session key of this browser's sign-in, also for the new one after `auth.updatePassword()` or
`auth.updateSessionKey()`. After a reset, it is for the key that the reset stored. Sometimes another request replaces the key while
yours runs. Then `auth.deviceCookie()` gives you no cookie or one that no longer counts, and `broker.deviceCookie(user)` gives
`undefined`.
Pass the user object that `reset()` answered. A cookie for a user that you loaded yourself is not tied to the reset: the broker signs
for the key that the account has at that moment. If your provider hands out the same user object for two resets, you get `undefined`
for it.

A stolen cookie gives its thief ten guesses an hour on that one account, no more than the thief of a session has.

Each refused attempt of the first kind dispatches a [`SignInLockedOut`](#events) with `scope: 'client'`; the account's ceiling dispatches
one with `scope: 'account'`, once per window. The starter kit's `QueueLockoutMail` listens for the second and queues the mail to
the owner. The route's own limit per client (`auth.login`, 30 a minute whatever the identifier) stays middleware; it counts apart from the
limits inside `attempt()`, so a failed sign-in is one attempt for each of them and none counts twice against the same limit.

A password reset, a new password or [an ending of every session](#ending-every-session-of-a-user) that lands while the password is
still being checked ends that sign-in too: `attempt()` answers `invalid-credentials`, like for a wrong password, and a new attempt
checks the new state.

The limit is counted before the password is checked, in one atomic step: guesses sent at the same moment cannot all slip under
it. Five failed attempts a minute for one address from one client lock it for the rest of the minute; a client is its IPv4
address or its IPv6 /64 ([`clientKey()`](rate-limiting.md#keys-and-the-clients-address)). The starter kit also puts an `auth.login`
limit on `POST /login`: 30 requests a minute from one client, whichever addresses they name. It counts every request, successful
sign-ins and validation failures included, so a CGNAT, a school or an office behind one address shares the 30 a minute. The number is
that of [the limits of the auth routes](#the-limits-of-the-auth-routes). The
[rate limiting](rate-limiting.md#defining-limiters) page covers limiters.

The starter kit's login page says, when the account's ceiling is reached: "Too many failed sign-ins for this account. Reset your
password or sign in with a passkey." Its `QueueLockoutMail` queues `SendLockoutMailJob` on the `SignInLockedOut` of that moment, and the job
mails the owner only when an account exists, so the mail is no oracle either.

A count is one cache entry per address tried, for addresses with and without an account, kept for a day (its key is an HMAC, so it
cannot be cut down). A public deployment keeps the counts in the `database` or `redis` cache store, not in `file`, and `cache:prune`
scheduled (see [cache](cache.md)), so a flood of made-up addresses does not pile up.

`signIn(user)` signs a user in without a password, for example right after a registration. It returns `'signed-in'`, or
`'two-factor-required'` for an account with a second factor: that account is not signed in, exactly as with `attempt()`. A
registration signs in a new account, which has no second factor, so its result needs no handling there. Both methods do the same
to the session:

- **A new session.** The session gets a new id and a new CSRF token, and keeps its data. An id handed out before the sign-in signs
  nobody in: this stops session fixation.
- **A fingerprint, not the key.** The session keeps an HMAC-SHA256 of the account's id and session key, under a key derived from
  `APP_KEY`, never the session key itself. Whoever reads the database cannot compute one, so a stolen copy of the table is no way into
  a session store. The password hash is not part of it, so a rehash at sign-in ends no session. Two accounts never share one. An
  account without a key matches none. Its first sign-in or first reset link writes the key. **Rotating `APP_KEY`:** move the old key to `APP_PREVIOUS_KEYS`, and the fingerprints made under it stay valid; without
  it, every session and every remember-me token of every account ends once.
- **A fresh page.** The browser loads the next page in full, so no page kept in its memory from before the sign-in comes back. A
  sign-in by the remember-me cookie continues the same person's session and skips this.

### The limits of the auth routes

`@marmeon/auth` defines a rate limiter for every route of the starter kit's auth module, when its provider boots and `@marmeon/cache`
is there. Every request that changes something and that a guest can send carries `throttle()` with one of them, and so do four routes
for signed-in users (the passkey options, the verification mail and the change of address). They
come on top of the limits inside `attempt()`, `TwoFactor` and `Passkeys`, which count failures per account: these limit the requests,
before a session lock, a hash or a signature check costs anything.

| Limiter | Route | Limit |
| --- | --- | --- |
| `auth.login` | `POST /login` | 30 a minute per client |
| `auth.register` | `POST /register` | 10 a minute per client |
| `auth.password-reset-link` | `POST /forgot-password` | 5 a minute per client |
| `auth.password-reset` | `POST /reset-password` | 10 a minute per client |
| `auth.two-factor-challenge` | `POST /two-factor-challenge` | 10 a minute per client |
| `auth.passkey-sign-in-options` | `POST /passkeys/sign-in/options` | 30 a minute per client |
| `auth.passkey-sign-in` | `POST /passkeys/sign-in` | 10 a minute per client |
| `auth.passkey-challenge-options` | `POST /two-factor-challenge/passkey/options` | 10 a minute per client |
| `auth.passkey-challenge` | `POST /two-factor-challenge/passkey` | 10 a minute per client |
| `auth.passkey-confirm-options` | `POST /confirm-password/passkey/options` | 10 a minute per user |
| `auth.passkey-step-up-options` | `POST /settings/two-factor/verify/passkey/options` | 10 a minute per user |
| `auth.verification` | `POST /email/verification-notification` | 3 a minute and 10 a day per user |
| `auth.email-change` | `PUT /settings/email` | 6 a minute per user |

A client is its IPv4 address or its IPv6 /64 ([`clientKey()`](rate-limiting.md#keys-and-the-clients-address)); a limit never keys on
what the form sends. To change one, define a limiter of the same name in a provider's `boot()` of your own; yours replaces the default,
whichever boots first:

```ts
app.container.make(RateLimiter).for('auth.login', (ctx) => Limit.perMinute(60).by(clientKey(ctx.ip)));
```

The kit's controller also sends at most five verification mails an hour to one address. A route you add that changes something for guests needs
its own `throttle()`; nothing adds one for you. Replacing `auth.login` removes the protection against one client that tries many addresses, which
the limits inside `attempt()` do not give; keep a limit per client in your replacement.

## Signing out

`signOut()` signs the user out on this device. The session's data, its id and its CSRF token are all replaced, and the remember-me
token of this device is deleted:

```ts title="modules/auth/controllers/LogoutController.ts"
import { Auth } from '@marmeon/auth';
import { Controller } from '@marmeon/http';
import { Session } from '@marmeon/session';

export class LogoutController extends Controller {
  readonly #auth: Auth;
  readonly #session: Session;

  constructor(auth: Auth, session: Session) {
    super();
    this.#auth = auth;
    this.#session = session;
  }

  async handle() {
    const locale = this.#session.get('locale');
    await this.#auth.signOut();
    if (locale) this.#session.put('locale', locale);
    return this.redirect().route('auth.login');
  }
}
```

The language the visitor chose outlives the session it was stored in, because the controller puts it into the new one.

A sign-out whose session cannot be saved answers with the error (on a client-side visit or action, the `409` that reloads the page) and still expires the session and remember-me cookies (see [When saving a sign-in or sign-out fails](session.md#when-saving-a-sign-in-or-sign-out-fails)).

The sign-in store can fail during a sign-out while the session store works. The user is signed out on this device all the same: the session is replaced, the remember-me cookie expires and `SignedOut` is dispatched.

- If the store cannot delete the remember-me token, `signOut()` then throws that error.
- If it cannot delete the [sign-in row](#sign-ins) (and the token was removed), `signOut()` returns and logs the error.

Either way the row, and the token it may hold, can stay. A copy of the remember-me cookie taken before the sign-out would then still sign in. So the session of this browser notes the row before deleting it, and keeps the note until the delete has committed. The next request of the browser that looks up the user (`auth.user()`, `authenticate()`, `guest()`) and may write its session deletes a noted row once the store works again. A sign-out or a sign-in over another sign-in whose transaction rolls back keeps the note the same way. The retry itself waits for the end of the request's transaction, so a rollback cannot bring back a row it deleted.

Until the row is deleted, a copy of the cookie still signs in. The row is not deleted at all in these cases, and a token on it then lasts until it expires (at most `AUTH_REMEMBER_DAYS` days):

- The browser does not come back before its session expires (`SESSION_LIFETIME_MINUTES`).
- Its only requests are read-only ones, such as an island, a live stream or an upload.
- The session store fails as well, or the app empties the session itself.
- A transaction around the session's middleware rolls back a delete of the row that ran before the request's first lookup, and the sign-in store then fails as well.
- More than 8 rows of one guard are waiting in one session. The oldest is dropped, and the error log says so.

The response also tells the browser to forget the site's storage with `Clear-Site-Data: "storage"`, and
the next page loads in full. A sign-out from the client side answers `409` with `x-marmeon-location` and `x-marmeon-reload: history`:
that is the full reload, not an error. The browser still logs that `409` in the console, as it does every `409`; see [navigation](navigation.md#a-new-version-of-the-app). The other tabs of the same browser follow by themselves. The
[client features](client-features.md#the-browsers-storage-on-sign-out) page explains both, and how to keep the storage.

## How long a sign-in lasts

Every lifetime of a sign-in is listed here. The list of [sign-ins](#sign-ins) leaves out a sign-in whose lifetime is over.

| What | Default | What it ends | Assurance |
| --- | --- | --- | --- |
| The session cookie | Until the browser closes | The cookie in the browser, which has no `Max-Age`; the session on the server lives by the two rows below. | A browser that restores its session keeps it. |
| `SESSION_LIFETIME_MINUTES` | 120 minutes | A session that makes no request: the time since the last one. | `SESSION_LIFETIME_MINUTES=60` (at most an hour idle) is recommended for an app that needs AAL2 (ASVS 7.3.1). |
| `AUTH_SESSION_MAX_HOURS` | 24 hours | A sign-in, however active the user is. A valid remember-me cookie signs in again. | 24 hours is the limit NIST SP 800-63B-4 sets at AAL2. |
| `AUTH_REMEMBER_DAYS` | 30 days (0 to 30) | The [remember-me](#remember-me) cookie, counted from the sign-in that made it. | AAL1: a convenience, not a proof. |
| `twoFactor()` `maxAge` | 24 hours | The proof of a [second factor](two-factor-authentication.md#requiring-it); then the user is asked for it again. | AAL2 holds only on routes behind `twoFactor()`. |
| A change of factors | 15 minutes, no setting | The proof that [changing the factors](two-factor-authentication.md#changing-the-factors), the e-mail address or an API token asks for. | A factor proven within this time. |
| `AUTH_PASSWORD_TIMEOUT_SECONDS` | 15 minutes | The confirmation of [sudo mode](#sudo-mode): a password, a passkey or [a linked provider](oauth.md#confirming-with-a-provider). | A password, a passkey or a provider; only a passkey also counts as a second factor. |

`SESSION_LIFETIME_MINUTES` is renewed by every request, so on its own an active session would never end. `AUTH_SESSION_MAX_HOURS` (1 to 720)
is the longest a sign-in lasts, however active the user is: a session signed in by password or passkey ends that many hours
after the sign-in, and the user types the password again. It matches the absolute lifetime of ASVS 7.3.2.
Sessions guests use are not affected.

A user who ticked "Keep me signed in" is not asked: when the limit is reached, a remember-me cookie that is still valid signs
the user in again in the same request, with a new limit. The session starts afresh, with new data, no old input and a new CSRF
token. A session restored this way never outlives its token, so the whole stay is bound by `AUTH_REMEMBER_DAYS`. That sign-in is
AAL1, not a re-authentication at AAL2: AAL2 holds on routes behind [`twoFactor()`](two-factor-authentication.md#requiring-it),
which asks for a fresh proof; a remember-me sign-in carries the time its token's second factor was proven, so such an area asks
again once that is older than its `maxAge`, whatever the new limit says. Confirming the password, a second factor or a new password does not move the limit.

A session that was open when the app was updated has no sign-in time: its limit starts with its next request, so an update signs
nobody out. A time the session holds that cannot be read, or that lies more than a minute in the future (servers whose clocks
differ), ends the sign-in. Once the limit is reached, requests that only read (islands) cannot sign in again: they see a guest
until the page's own request does.

## Remember me

Remember me is a convenience each user chooses, and the starter kit's checkbox is not ticked. It signs in without the password
and without a second factor of its own, so it counts as the lowest assurance level (AAL1), not as a proof.

`attempt(email, password, { remember: true })` keeps the user signed in on this device after the session has expired. It is the way
to stay signed in after a browser restart: the session cookie ends when the browser closes. The browser
gets a cookie, `marmeon_remember`, that is encrypted, `HttpOnly`, and `Secure` and `SameSite` like the session cookie. When cookies are `Secure` both cookies carry the `__Host-` prefix, which makes a browser refuse them unless they are `Secure`, have `Path=/` and no `Domain`. `rememberCookieName(authConfig, sessionConfig)` returns the name; only that name is read, never the bare one beside it. It is valid for
`AUTH_REMEMBER_DAYS` days from the sign-in (30 at most) and using it never extends it.

If the session store fails while a sign-in with `remember: true` is saved, the request answers with the error (a `409` reload on a client-side visit or action) and the browser gets no remember-me cookie. The sign-in's row and token are ended ([what else ends rows](#what-else-ends-rows)). A sign-in by the cookie itself still sets its rotated cookie, because after the grace period of the old validator it is the only one that works. See [When saving a sign-in or sign-out fails](session.md#when-saving-a-sign-in-or-sign-out-fails).

`AUTH_REMEMBER_DAYS=0` turns remember me off: `remember: true` still signs in, without a token or cookie, and the starter kit
hides the checkbox. No cookie signs in any more, and a cookie that is presented has its token deleted. The bound also holds for
tokens issued under a higher value: a token older than `AUTH_REMEMBER_DAYS` days is refused and deleted, even if its row says it
lasts longer. `marmeon auth:prune-tokens` (the starter kit schedules it daily) takes the token off every sign-in whose token expired
or is older than `AUTH_REMEMBER_DAYS` days, all of them with `0`, so raising the value again does not bring old tokens back. A value
above 30 stops the boot.

The cookie is consulted when the session has no user, and when the session's [sign-in has reached its limit](#how-long-a-sign-in-lasts). It holds a selector and a secret validator, and the token hangs on the row of its [sign-in](#sign-ins): the
`sign_ins` table keeps one row per browser, with the validator only as its SHA-256 hash, so a leaked table signs nobody in. The selector is a
`secret()` column as well, since whoever knows it can end the sign-in. A remember-me sign-in continues the row of its token, so one browser is one entry. Every app that has a `UserProvider`
has sign-ins and with them the remember-me token; the starter kit's migration creates the table, and `marmeon make:sign-ins-table` writes it for an app
that handles authentication itself (see [the columns](#sign-ins)).

A token is bound to the account state the sign-in verified: it stores the same fingerprint a session keeps (an HMAC of the
account's id and session key under a key derived from `APP_KEY`, never the key itself), and a cookie signs in only while the account still has that
fingerprint. A reset, a new password, a new session key or an ending of the account's sessions therefore refuses every token made
before it, even one a sign-in wrote a moment after the account changed. A refused token is deleted and the request is a guest, like
an invalid one. A token without a fingerprint is refused. The device that stays signed in when
`updateSessionKey()` changes the account keeps its token. A rehash during `attempt()` (new `HASH_*` costs,
say) changes the password hash and nothing the fingerprint is made of: no session and no remember-me cookie of the user's other
devices ends by it. A token made before the fingerprint left out the hash is refused once, like a token without a fingerprint.

- **Every use rotates the validator.** The cookie gets a new value, and the old one stops working. That cookie is set even if the session store then fails to save the sign-in: it is the only one that still works. A second tab that sends the old
  value within 10 seconds of the rotation still passes.
- **A copied cookie ends every remember-me token and every session of the user.** An old validator that comes back later, even after
  the owner's browser has rotated several times since, means two browsers hold the same cookie, and the one that used it first already has a session. All of the user's sign-ins are
  deleted, their tokens with them, every session ends at its next request (see [ending every session of a user](#ending-every-session-of-a-user)), and
  the app logs a warning with the address and the browser of the request that presented the old cookie, and dispatches
  [`RememberTokenReused`](#events) so the app can tell the owner. The request that presented the old cookie is a guest. If the `UserProvider` cannot store a session
  key, ending the sessions fails: that is logged as an error, the event says `sessionsEnded: false`, and only the tokens are gone.
  A false alarm, such as a lost response after a rotation or a browser that restores an old cookie, signs the user out on every
  device.
- **A sign-in without "remember me" drops the cookie the browser already carried.** One token per device: the sign-in ends the sign-in of
  the cookie it finds, and the cookie goes with it. The list does not show a browser as kept signed in by a cookie that no longer
  works. This ends the row of another user too, on a shared browser: the cookie is replaced either way.
- **Requests that only read never use it.** An island cannot sign in: rotating the token there would hand the new value to no
  one. The next page request signs in.

The token is part of the sign-in store: to keep it somewhere else than the `sign_ins` table, bind your own [`SignInStore`](#your-own-stores), which
holds both. `issueToken(userId, id, { until, fingerprint })` hangs a token on a sign-in and returns the cookie value; it must
persist the fingerprint and hand it back from `consume()` (kept over every rotation), and a store that drops it makes every cookie useless.
`rebind(userId, cookie, fingerprint)` replaces it for the device that stays signed in; it checks the validator of the cookie like `consume()` does (the current one, or the previous one inside the grace window) and answers a `Result`: `err({ kind: 'stolen', userId, reused })` for a stale validator, after deleting the user's sign-ins, and `invalid` for an unknown row. `updateSessionKey()` then end every session of the account, as at a copied cookie, and keep no token. `consume()` returns the device: `userId`, the `signIn` the token hangs on, the rotated `cookie`, `expiresAt`, `createdAt` and the `fingerprint`. `createdAt` is when the token was made, kept over every rotation. A token made before the account's [second factor](two-factor-authentication.md#setting-up) was confirmed is refused by it. `createdAt` also sets the `AUTH_REMEMBER_DAYS` bound, and a missing or invalid one refuses every remember-me sign-in. `prune(window, rememberMaxAgeDays)` must take the token off the sign-ins whose token expired or was made that many days ago or earlier (every token with `0`) and delete the rows the list does not show. When an old validator comes back, `consume()` returns `err({ kind: 'stolen', userId, reused })` and must have deleted the user's sign-ins; deleting them and deciding which request reports are one atomic step (one `DELETE … RETURNING`, say), so that a failed statement deletes nothing and the next replay reports the theft again. The window that remains is a process that dies, or an `AccountSessions.end()` that fails (it is logged), between the deletion and ending the sessions: the sign-ins are gone, the sessions of the thief are not, until they expire. `reused: true` means the presented validator was the one just replaced by a rotation; it is information only. An older validator, or one that was never issued, presented with a known selector is a copy as well (the selector is random), and every `stolen` dispatches `RememberTokenReused`. Of parallel requests that present the old validator, only the one that removed the token reports `stolen`; the others get `invalid`. `remembered(cookie)` says whether the sign-in of a cookie still holds its token and must see an `end()` at once (no cache, no lagging replica): a sign-in by a remember-me cookie asks it right before it starts. `forgetToken(cookie)` ends the sign-in of a cookie, token and row.

## Sudo mode

Some pages ask for a confirmation again even though the user is signed in, such as the page with the API tokens.
`confirmedPassword()` lets a user through who confirmed: typed the password, [confirmed with a linked provider](oauth.md#confirming-with-a-provider), or proved a [passkey](passkeys.md#confirming-sudo-mode) with user
verification, within the last `AUTH_PASSWORD_TIMEOUT_SECONDS`, 15 minutes by default:

```ts title="modules/auth/routes.ts"
import { authenticate, confirmedPassword } from '@marmeon/auth';
import { defineRoutes, everyone } from '@marmeon/http';
import { ConfirmPasswordController } from './controllers/ConfirmPasswordController.ts';
import { ShowAccessTokensController } from './controllers/ShowAccessTokensController.ts';
import { ShowConfirmPasswordController } from './controllers/ShowConfirmPasswordController.ts';
import { ConfirmedAddress } from './middleware/ConfirmedAddress.ts';

export default defineRoutes((Route) => {
  const confirmedAddress = Route.middleware(authenticate()).middleware(ConfirmedAddress).authorize(everyone); // the user's own account
  confirmedAddress.get('/confirm-password', ShowConfirmPasswordController).name('auth.password.confirm');
  confirmedAddress.post('/confirm-password', ConfirmPasswordController).name('auth.password.confirm.store');
  confirmedAddress.middleware(confirmedPassword()).get('/settings/tokens', ShowAccessTokensController).name('auth.tokens');
});
```

`ConfirmedAddress` is the starter kit's middleware: `verified()` while the registration is private. A page that creates API tokens
needs a confirmed address as well as the password, because a token outlives a password reset unless
`AUTH_REVOKE_TOKENS_ON_PASSWORD_CHANGE=true` or the address is not confirmed: an account registered with somebody else's address must never reach it. With open registration, use `verified()` there, as the
[API tokens](api-tokens.md#creating-tokens) page explains.

The password alone does not change the factors of an account that has [a second factor](two-factor-authentication.md#changing-the-factors): that needs a factor proven within 15 minutes as well ([how long](#how-long-a-sign-in-lasts)).

Everyone else goes to `auth.password.confirm`, and after the confirmation back to the page they asked for. A form's
request has no such page: it ends on the fallback of your confirmation controller, or on [the form's page](#back-to-a-forms-page).
A JSON client gets
`423 {"message":"Password confirmation required."}`. Its refused write also drops a page remembered earlier ([why](#a-json-clients-write)). `confirmedPassword({ confirmRoute, maxAge, returnToReferer, afterAuthorize })` names another page,
another time, a [`Duration`](time.md#spans-of-time) (`{ minutes: 5 }`; a number is seconds), [the page of a form](#back-to-a-forms-page) as the way
back, or asks only [after the route's checks](#sudo-mode-after-the-checks). The resolved `AuthConfig` carries the
variables as `passwordTimeoutSeconds`, `resetMinutes`, `resetThrottleSeconds` and `emailChangeThrottleSeconds`; the unit is in the name.

In your own code, `auth.passwordRecentlyConfirmed(within?)` answers the same question for the current session: `true` when a password, a passkey or a [linked provider](oauth.md#confirming-with-a-provider) confirmed inside the sign-in and within `within`, a [`Duration`](time.md#spans-of-time) (default `AUTH_PASSWORD_TIMEOUT_SECONDS`). A session with no usable confirmation time is `false`, never `true`. Behind `authenticate('api')` it still answers for the session, which may belong to another user than the token does (see [Authenticating requests](api-tokens.md#authenticating-requests)).

A method that needs a recent confirmation (`updatePassword()`, `endSignIn()`) throws error [A13](errors.md#server-error-codes) on a route without `confirmedPassword()`, and its message names the route and the middleware it misses.

The confirmation page posts the password to `auth.checkPassword(password)`, which checks it and notes the time. A right password also
gives the session a new id (its data stays, and so do the counts of the password checks): a session id that leaked before the
confirmation does not reach the window it opens. A client that sends cookies back, as a browser does, follows on its own; a test
that holds a session cookie in a variable takes the new one from the response (`response.cookie(...)`). What an app notices: live
streams that other tabs of the browser hold end until the tab navigates, and a request that still carries the old cookie (a double
submit, a parallel `fetch`) is a guest. It answers a
`Result`: `ok`, or `invalid-password`, or `throttled` ([below](#how-password-checks-are-counted)). For a user without a password it takes as long and answers
`invalid-password`. It also answers `invalid-password`, even for the right password, when the account got a new session key while the request ran, or is gone ([why](#how-password-checks-are-counted)). A user with a passkey can confirm with it instead:
[`passkeys.confirm()`](passkeys.md#confirming-sudo-mode) notes the time the same way, and a [passwordless sign-in](passkeys.md#passwordless-sign-in)
counts as a fresh confirmation, since the passkey was proven just now. `attempt()` notes the time as well (for an account with a
second factor, dated when the password was typed, not when the factor was proven); `signIn()` does not, since nobody proved anything, and it forgets a
confirmation noted before: the new sign-in starts outside sudo mode, even over the session of the same account, and proving a
second factor afterwards does not change that. A confirmation counts only inside the sign-in it was given for.

A linked provider can confirm in place of the password: see [confirming with a provider](oauth.md#confirming-with-a-provider).

A confirmation is enough to reach a page, but not for every action. What lets whoever holds the session stay in the account after the
owner has recovered it asks for the **current password in the same form**, whatever confirmed sudo mode, such as: changing the e-mail
address, creating an API token, registering, releasing or removing a passkey, turning two-factor authentication on or off
(`TwoFactor.confirm(code, password)`, `disable(password)`, which answers a `Result` like `checkPassword()`; `confirm()` checks the password before the code, so only whoever knows it spends the code budget), making new recovery codes (`regenerateRecoveryCodes(password)`) and changing the password. A passkey alone can confirm sudo mode, so without that second question a hijacked session could add a way in that
survives the owner's recovery.

Every `confirmedPassword()` route is reachable with a passkey alone, the reading ones too (a data export) and those that end or rename something else (ending another sign-in, renaming a passkey). Whatever creates a way into the account asks for the password in its form, as above; add that question to your own routes of the same kind.

A confirmation or a proven second factor dated up to a minute ahead of this server's clock still counts, so that a cluster whose clocks differ by a little does not send a user back to the confirmation page. Anything further ahead does not count, and the window is counted from the time the confirmation carries, so one dated ahead lasts at most a minute longer than the window above; a confirmation dated in the past is never valid for longer.

An account with neither a password nor a passkey, such as one created by a sign-in link or by an OAuth provider your app wrote, has
no way to confirm sudo mode yet: `confirmedPassword()` never lets it through.

### Sudo mode after the checks

`confirmedPassword()` is middleware, and the router runs middleware before the bindings and before `authorize`. A user who may not
open the page is sent to the confirmation page first, types the password, and gets the 403 (or the 404 of a record they may not see)
only after that. Your own "rights first" middleware cannot fix this: it runs before the bindings, so a policy that decides on a record
has to load the record itself.

`afterAuthorize: true` moves the question behind the decisions. The middleware keeps its place and its checks, but its refusal (the 423,
or the redirect to the confirmation page) is held until the bindings, the registrar's checks and the request's `authorize` let the request
through:

```ts title="modules/notes/routes.ts"
import { authenticate, can, confirmedPassword } from '@marmeon/auth';
import { defineRoutes } from '@marmeon/http';
import { ExportNoteController } from './controllers/ExportNoteController.ts';
import { NotePolicy } from './policies/NotePolicy.ts';
import { NoteRepository } from './NoteRepository.ts';

export default defineRoutes((Route) => {
  Route.middleware(authenticate())
    .middleware(confirmedPassword({ afterAuthorize: true }))
    .bind('note', NoteRepository)
    .authorize(can(NotePolicy, 'export', 'note'))
    .get('/notes/:note/export', ExportNoteController)
    .name('notes.export');
});
```

Whoever may export the note and has not confirmed goes to the confirmation page, and back to the export afterwards. Whoever may not gets the
403, and a note that does not exist (or that the policy hides with `denyAsNotFound()`) gets the 404, with no confirmation page in between.
The page the user asked for is remembered, and a form or a JSON client's write drops an earlier one, only when the missing
confirmation is the answer. A request that the checks refuse changes nothing in the session. Once the checks pass, a JSON client
(423), a prefetch and a `HEAD` request are answered as without the option. The question is still asked before the
[hooks](routing.md#after-the-checks), any interceptor, a live validation and the handler, and none of them runs for a user who has not
confirmed.

Mind what this shows and what it leaves:

- A session that has not confirmed the password learns the route's decision: a 403 (with the reason a policy's `deny('…')` gives) or a 404 where the default shows the
  confirmation page for every page. Use the option where the existence of the page is no secret from a signed-in user; leave it off where it is,
  and keep `deny()` reasons free of record details on such routes.
- Every middleware declared after `confirmedPassword()` (`throttle()`, `verified()`, your own) runs for the unconfirmed request too, and its
  answer wins. Nothing that needs the confirmation belongs in a middleware.
- A check inside the handler (a table's `authorize`, a `Gate` call in `handle`) still comes after the confirmation.
- Without a sign-in, and on a request that no route's pipeline carries (one answered by the global middleware alone), the option asks at once, as
  without it: a guest's bindings and checks never run ahead of the answer.

`twoFactor()` has no such option: before the second factor the sign-in is not complete, and the route's decision should not reach
whoever holds only the password. `verified()` has none because an address that is not confirmed may be somebody else's, and
`confirmedSecondFactor()` guards the account's own routes, which decide with `everyone`, so there is no right to wait for.

### A download behind sudo mode

The way back after the confirmation leads to the page the user asked for. If that is a [download](responses.md#downloads), a
response with `Content-Disposition: attachment`, the browser saves the file and stays on the confirmation page with its empty
field: to the user, nothing happened. The same goes for a guest whom `authenticate()` sends to sign in from a download link.

Put a page in front of the download. Link to a `GET` page behind `confirmedPassword()` instead, and let that page offer the
file with a link to the download route. The confirmation brings the user back to the page, and the click that follows falls
inside the window that just opened. Keep `confirmedPassword()` on the download route as well: the page in front protects
nothing on its own.

If the window runs out while the page is open, the click leads to the confirmation again. After it, the browser again stays on
the confirmation page.

### Back to a form's page

The way back after the confirmation normally leads to a page the user asked for with `GET`. A form that sends `POST` behind
`confirmedPassword()`, such as the button that ends another sign-in, has no such page: the confirmation goes to the fallback of
your confirmation controller, and the user has to find the form again. A page remembered from an earlier `GET` that the user left
unconfirmed is dropped: a link on another site can open such a page, and it must not decide where the confirmation of your form
ends. Only a page remembered before the form is dropped. A page that is sent to the confirmation after the form, whether the user
or a link on another site opens it, is remembered as usual and decides where the confirmation ends, also with `returnToReferer`.

Set `returnToReferer: true`, and a form's request without a recent confirmation remembers the page of this site it was sent from, the
`Referer`, as the page to come back to:

```ts title="modules/auth/routes.ts"
import { authenticate, confirmedPassword } from '@marmeon/auth';
import { defineRoutes, everyone } from '@marmeon/http';
import { EndSignInController } from './controllers/EndSignInController.ts';
import { ShowSignInsController } from './controllers/ShowSignInsController.ts';

export default defineRoutes((Route) => {
  const signedIn = Route.middleware(authenticate()).authorize(everyone);

  signedIn.get('/settings/sign-ins', ShowSignInsController).name('auth.sign-ins');
  signedIn
    .middleware(confirmedPassword({ returnToReferer: true }))
    .post('/settings/sign-ins/:signIn/end', EndSignInController)
    .name('auth.sign-ins.destroy');
});
```

The user lands on the sign-ins page again and presses the button once more: the action itself is not repeated for them. A page that
sends its form by itself on load must not post to such a route: after the step it loads again and sends the form, which now
passes. The option works for every guard of [a package](#guards-of-a-package) too (`OfficeGuard.confirmedPassword({ confirmRoute, returnToReferer })`,
and the guard's `authenticate()`, `twoFactor()` and `confirmedSecondFactor()`).

The starter kit sets the option on its route for a new e-mail address and on the groups `sudo` and `factors` of
`modules/auth/routes.ts`, so a form whose route you add to a group comes back too, unless it sends [JSON](#a-json-clients-write).

`authenticate()`, `confirmedSecondFactor()` and `twoFactor()` take the option too:

| Middleware | After which step | Never the way back |
| --- | --- | --- |
| `confirmedPassword({ returnToReferer: true })` | The confirmation. | The page of `confirmRoute`. |
| `confirmedSecondFactor({ verify, returnToReferer: true })` | The proof of the factor. | The page of `verify`. |
| `twoFactor({ setup, verify, returnToReferer: true })` | The proof, or the setup if [your controller follows it](two-factor-authentication.md#requiring-it). | The page it redirects to: `setup` or `verify`, not both. |
| `authenticate({ returnToReferer: true })` | The sign-in. | The page of `loginRoute`. |

Where the second-factor middleware itself turns away a guest, that page is the login page.

Each middleware of a route reads its own option, and the one that turns the form away decides. A form behind two of them can be
turned away twice: the user sends it once more after each step.

- It applies to `POST`, `PUT`, `PATCH` and `DELETE` from a browser. A `GET` still comes back to its own address. A `HEAD`
  request remembers nothing and leaves a page remembered earlier in place. A JSON client still gets the 401, 403 or 423, and the
  option changes nothing for it ([a JSON client's write](#a-json-clients-write)). A `fetch()` of your own without
  `Accept: application/json` counts as a form.
- A page counts as this site when its `Referer` is an `http` or `https` address with the same scheme, host and port as the request, its
  path and query together are at most 2048 characters (a longer one counts as no page, so the fallback applies), and, where the browser sends
  `Sec-Fetch-Site`, that header says `same-origin`. A page whose query holds a raw backslash counts as no page either. Behind a proxy, set `SERVER_TRUSTED_PROXIES` so that the app sees the public
  address ([trusted proxies](deployment.md#trusted-proxies)); otherwise the origins differ and the fallback applies.
- A form sent from the page that answers it (the third column, whatever its query) counts as no page, so the user does not
  come back to the step they just finished.
- Without such a `Referer`, the step ends on the fallback, and a page remembered earlier is dropped.
- The user comes back with a `GET`. A page that exists only as the answer to a `POST` has no such address, so they would see a 404:
  redirect after the `POST` instead of rendering the page there.
- The `Referrer-Policy` of your pages decides what the browser sends. The default, `strict-origin-when-cross-origin`, sends the
  page. `no-referrer` sends nothing, so the fallback applies. `origin` and `strict-origin` send only the site, so the user comes
  back to `/`.
- The path and query of the page stay in the session, as a visited page's do. A page with a secret in its address must not hold such a
  form; see [sending a guest from an open page](#sending-a-guest-from-an-open-page-to-sign-in-and-back) for the same rule.

#### A JSON client's write

An action or a `fetch()` with `Accept: application/json` is not redirected. It gets the 423 or 403, and your page decides what
follows, such as a link to the confirmation page. When `confirmedPassword()`, `twoFactor()` or `confirmedSecondFactor()` refuses
such a `POST`, `PUT`, `PATCH` or `DELETE` of a signed-in user, a page remembered earlier is dropped, as for a form. The step that
follows ends on the fallback of your controller.

- The write itself remembers no page, also with `returnToReferer: true`. A page can send it without a click, and such a request
  must not decide where a confirmation ends.
- To bring the user back to the page they are on, put that page behind the same middleware and reload it after the 423 or 403. The
  reload is a visit, so it is remembered.
- A refused write in the background, such as an autosave in another tab, drops the page the user is about to confirm for. The
  confirmation then ends on the fallback.
- A guest's write, a `GET` or `HEAD` of such a client, a [live validation and an upload](session.md#requests-that-only-read) leave
  the page in place.
- A link to the confirmation page still follows a page remembered earlier, unless one of these three middleware refused a write
  before it. A 423 of a busy [`block()`](session.md#requests-that-must-not-overlap) route or of your own code drops nothing.
- To lead a user from your page to the confirmation and back, send a form to a route behind
  [`confirmedPassword({ returnToReferer: true })`](#back-to-a-forms-page) whose controller answers `back()`.

#### A guest's form

A session can end while a form is open, and a page anyone may open can hold a form that needs an account. `authenticate()` sends
such a form to the login page, and without the option the sign-in ends on your home page, or on a page kept earlier.
`authenticate({ returnToReferer: true })` remembers the page the form was sent from:

```ts title="modules/support/routes.ts"
import { authenticate, verified } from '@marmeon/auth';
import { defineRoutes, everyone } from '@marmeon/http';
import { SendSupportMessageController } from './controllers/SendSupportMessageController.ts';
import { ShowContactController } from './controllers/ShowContactController.ts';

export default defineRoutes((Route) => {
  Route.authorize(everyone).get('/help/contact', ShowContactController).name('support.contact');
  Route.middleware(authenticate({ returnToReferer: true }))
    .middleware(verified())
    .authorize(everyone)
    .post('/help/contact', SendSupportMessageController)
    .name('support.contact.send');
});
```

Give the form's route its own `authenticate()`, outside a group that already has one: two of them on one route stop the start
([listed twice](middleware.md#listed-twice)).

- The request is gone: after the sign-in the user fills in the form and sends it again.
- The form decides, so a page kept from an earlier visit is dropped, also when the browser names no page.
- Whoever signs in next lands on that page. Leave the option off the route that signs out: somebody who presses "Sign out" after
  the session ended would hand their page to the next person at that computer.
- The page's address goes into the session of a guest, also for a page that `authenticate()` never sees. Do not use the option for
  a form on a page with a secret in its address
  ([the same rule](#sending-a-guest-from-an-open-page-to-sign-in-and-back)).
- A user who registers instead ends where your registration controller sends them, as after a visit.

### How password checks are counted

`checkPassword()` counts every check of a signed-in user's password, before it is made, and a held-up check is answered without hashing the password. The checks are counted for each sign-in (five a minute and twenty an hour, a right password clears the minute) and, for a sign-in that did not begin
with a typed password, also for the account (twenty an hour across all such sign-ins). The starter kit's confirmation, password change, "sign out other
devices", e-mail change and new API token call it, and `TwoFactor` and `Passkeys` call it for their own password checks. A stolen session must not become a way to guess the password, and a passkey-only session
that uses up the account's count must not lock out the owner, who typed the password to sign in: the account's hourly count never applies to a sign-in made by `attempt()`.
On top of both, one generous cap holds for every sign-in of the account, typed or not: 100 checks a day. Stolen sessions cannot add up their own limits past it, whatever `AUTH_SESSION_MAX_HOURS` allows. It too answers `throttled` with `account: true`.
A completed [password reset](passwords.md#resetting-the-password) starts both counts of the account over, the hourly and the daily one: the guesses were at the old password, and every session of the account ended. So choose a new password, not the old one again. The reset does not start the counts of second-factor codes over.

A request that was already running when the reset completed cannot check the new password. `checkPassword()` compares the account's session key
with the one this request checked its session against. When the key has changed, or the account is gone, it answers `invalid-password`, counts
nothing and hashes nothing. It compares once more after a right password, so a reset that lands while the password is hashed leaves no
confirmation. This remains:

- A check that had passed the first comparison when the reset was committed can still count into the new day. It is a guess at the old
  password.
- A request whose password was accepted before the reset can
  [finish as the signed-in user](session.md#signing-out-while-requests-run).
- A check [inside a transaction of yours](#inside-a-transaction-of-your-own) may not see the reset.
- `takePasswordCheck()` for a secret of your own has no session to compare, so a request from before the reset still counts into the
  account's hour and day.

The same answer comes when another request of the same browser wrote a new session key while this one ran: it changed the password, signed out
the other devices, turned an authenticator on, registered a passkey as the account's first second factor or removed a passkey. That session
stays signed in, and the next try works, with the new password after a change.

When the account's count is what holds a check up, `checkPassword()` answers `throttled` with `account: true`, and the starter kit then says how long to wait, that you can sign out and reset your password instead, and that signing in with the password may be enough, since it passes the hourly count. An empty password is `invalid-password` and counts nothing, since there is nothing to guess.

No method of `Auth` checks a password without counting. `checkPassword()` answers a `Result`, which is an object even for a wrong password: test `.ok`, never its truthiness. `auth.passwordCheckScope()` says whose checks these are (the sign-in's own random key, which a new session id within the sign-in keeps, and whether it began with a typed
password); for a secret of your own that a signed-in user types, `takePasswordCheck(limiter, scope, userId)` counts one and returns the seconds to wait, and `clearPasswordCheck()` clears the minute after a right one. Such a secret also has a daily cap of its own, 100 checks per account, which a password reset leaves in place: a reset does not change your secret. `takePasswordCheck()` and `clearPasswordCheck()` use the counters of the guard whose `passwordCheckScope()` gave the scope, so take the scope and the user's id from the same guard. A copy made with spread (`{ ...scope, typed: false }`) or `Object.assign()` keeps its guard. Every other scope counts as the app guard's: one you build yourself, also from the `session` and `typed` of another, a `structuredClone()`, or one read back from JSON. Use such a scope only for users of the app guard.

The counts live in the app's `RateLimiter`, so signing in needs `@marmeon/cache` with its provider registered. An app that has a `UserProvider` and no limiter stops at boot with error A7.

## Changing the password

`updatePassword(password)` stores a new hash for the signed-in user, together with a new session key. The key is what ends sessions:
the hash is not part of the fingerprint a session keeps, so this session is bound to the new key and stays signed in. Every other session ends at its
next request, every other sign-in of the user is deleted and this device's remember-me token is taken off, and `PasswordChanged` is dispatched. With
`AUTH_REVOKE_TOKENS_ON_PASSWORD_CHANGE=true`, every API token of the user is revoked as well, in the same transaction as the new
hash, and the log says how many. A new password also deletes the account's password-reset link, so a link mailed before it cannot set another one.

`updatePassword()` does not check the current password itself, but it throws without a recent confirmation (a password, a passkey or a provider)
(`passwordRecentlyConfirmed()`, as `endSignIn()` does): a stolen session cookie behind a route with only `authenticate()` cannot
take the account over by choosing a password. The controller checks the current password first, as the starter kit's does, with
`checkPassword()`, which is that confirmation; a route behind [`confirmedPassword()`](#sudo-mode) has it already, as long as the confirmation is within `AUTH_PASSWORD_TIMEOUT_SECONDS` (`updatePassword()` checks that window, not a longer `maxAge` of the middleware):

```ts title="modules/auth/controllers/UpdatePasswordController.ts"
import { Auth, password, type Authenticated } from '@marmeon/auth';
import { Controller, defineRequest, ValidationError, type ContextOf } from '@marmeon/http';
import { Translator } from '@marmeon/i18n';
import { rules as r } from '@marmeon/validation';
import { passwordCheckMessage } from '../password-errors.ts';

export const UpdatePasswordRequest = defineRequest({
  schema: r.object({ current_password: r.string().required().max(4096), password: password(), password_confirmation: r.string() }).confirmed('password'),
});

export class UpdatePasswordController extends Controller {
  static request = UpdatePasswordRequest;

  readonly #auth: Auth;
  readonly #translator: Translator;

  constructor(auth: Auth, translator: Translator) {
    super();
    this.#auth = auth;
    this.#translator = translator;
  }

  async handle(ctx: ContextOf<typeof UpdatePasswordRequest> & Authenticated) {
    const checked = await this.#auth.checkPassword(ctx.body.current_password);
    if (!checked.ok) throw new ValidationError({ current_password: [passwordCheckMessage(this.#translator, checked.error)] });
    await this.#auth.updatePassword(ctx.body.password);
    return this.back('/settings/security').flash('toast', { kind: 'success', message: this.#translator.get('auth.security.password_changed') });
  }
}
```

`passwordCheckMessage()` in `modules/auth/password-errors.ts` turns the error into the text of the field: the wrong password, or the wait. When the account's cap holds the check up, the text also names signing out and
resetting the password. The handler's `& Authenticated` types the context: `ctx.user` is there because the route sits behind `authenticate()`.
The [hashing](hashing.md#the-password-rule) page explains the `password()` rule.

To sign out every other device with the password, without changing the password or its hash, check it and then call
[`updateSessionKey()`](#signing-out-other-devices-without-a-password), as the starter kit's controller does:

```ts
const checked = await this.#auth.checkPassword(ctx.body.password);
if (!checked.ok) throw new ValidationError({ password: [passwordCheckMessage(this.#translator, checked.error)] });
await this.#auth.updateSessionKey();
```

The other sessions end at their next request, and the remember-me tokens of the other devices are deleted.

The starter kit runs both routes with `.block()`: one such request per session at a time. Two at once could leave the session
with the fingerprint of the other request's key, and sign it out. The [session](session.md#requests-that-must-not-overlap) page
explains `block()`.

### Signing out other devices without a password

An account that signs in by a link or through another provider has no password to check. `updateSessionKey()` signs out its other
devices all the same: it draws a new random session key, stores it with `updateSessionKey(id, key, expected)` of your `UserProvider`, and
gives this session the new fingerprint. The other sessions end at their next request with every session driver, and the
remember-me tokens of the other devices are deleted. It works for accounts with a password too.

`updateSessionKey()` asks for no recent confirmation, because the app may have confirmed the user its own way (a link, OAuth). Where
the account has a password, call it after `checkPassword()` or behind `confirmedPassword()`; behind `authenticate()` alone, a stolen
session cookie could sign its owner out everywhere else.

The key is a column of the account. Mark it secret, so that `Row<'users'>` and every query that selects all columns leave it out:

```ts title="modules/auth/migrations/2026_10_10_120000_add_session_key_to_users_table.ts"
import { defineMigration } from '@marmeon/database';

export default defineMigration({
  up: (schema) => schema.alter('users', (table) => table.string('session_key', 64).nullable().secret()),
  down: (schema) => schema.alter('users', (table) => table.dropColumn('session_key')),
});
```

Your provider stores the key and hands it back as `sessionKey` from `findById()` and `findForSignIn()`. Read a secret column
with `secret()`, as the starter kit's `UserRepository` reads the password hash: a select list that names it without `secret()` is refused. Its parts that signing in needs, with the
session key added:

```ts title="modules/auth/UserRepository.ts"
import { credentialWriter, type Credentials, type PasswordHash, type UserProvider } from '@marmeon/auth';
import { Repository, secret } from '@marmeon/database';
import type { User } from './users.ts';

export class UserRepository extends Repository<'users'> implements UserProvider<User> {
  static table = 'users' as const;

  findById(id: number): Promise<Credentials<User> | undefined> {
    return this.#credentials(this.query().where('id', '=', id));
  }

  findForSignIn(email: string): Promise<Credentials<User> | undefined> {
    return this.#credentials(this.query().where('email', '=', email));
  }

  updatePasswordHash(id: number, hash: PasswordHash, options?: { expected?: PasswordHash; sessionKey?: string; expectedSessionKey?: string | null }): Promise<boolean> {
    return credentialWriter(this.db).updatePasswordHash(id, hash, options);
  }

  updateSessionKey(id: number, key: string, expected: string | null | undefined): Promise<boolean> {
    return credentialWriter(this.db).updateSessionKey(id, key, expected);
  }

  async #credentials(query: ReturnType<UserRepository['query']>): Promise<Credentials<User> | undefined> {
    const row = await query.selectAll().select((eb) => [secret(eb, 'password'), secret(eb, 'session_key')]).executeTakeFirst();
    if (!row) return undefined;
    const { password, session_key, ...user } = row;
    return { user, passwordHash: password as PasswordHash, sessionKey: session_key };
  }
}
```

`User` is `Row<'users'>` in the starter kit's `users.ts`: the secret columns are not part of it.

`updateSessionKey(id, key, expected)` must answer `true` when `key` equals the stored key and `expected` matches it: setting up a second
factor calls it with the same key twice to lock the account's row until the factor is stored. A provider that skips writes that change
nothing, or counts only rows whose value changed, must still return `true` there; otherwise `confirm()` and `register()` throw an error that names this rule.

`updateSessionKey()` checks nothing itself: confirm the user your own way first, such as with a fresh link. A provider has to
implement `updateSessionKey()`; one that lacks it at run time (JavaScript, a cast) makes the call throw error A5 that names the method.
It throws as well when `findById()` does not hand the new key back, or when `updateSessionKey()` of the provider does not answer with
a boolean. It never leaves the other devices signed in while it seems to have worked.

The write is a compare-and-set because a request can run while the sessions of the account are being ended
(`AccountSessions.end()`, or another device calling this). Such a request must not bind its session to the key it did not check.
`updateSessionKey()` returns `true` when it replaced the key, and `false` when another request had replaced it first: this session
was ended meanwhile and is signed out now. `AccountSessions.end()` passes `undefined` as `expected`: it writes regardless of the stored key, so
no request can keep it from ending the sessions. Use `undefined` for nothing else. The same holds for `updatePassword()`: it anchors the
session to what the request verified, so a session that was ended meanwhile ends at its next request.

```ts title="modules/auth/controllers/SignOutOtherDevicesController.ts"
import { Auth, type Authenticated } from '@marmeon/auth';
import { Controller, type HttpContext } from '@marmeon/http';

export class SignOutOtherDevicesController extends Controller {
  readonly #auth: Auth;

  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle(_ctx: HttpContext<Authenticated>) {
    await this.#auth.updateSessionKey(); // false: this session was ended meanwhile, and the next request is a guest's
    return this.back('/settings/security');
  }
}
```

Run such a route with `.block()` as well. For an account with a password, ask for it first with `checkPassword()`, as
[above](#changing-the-password). An account without a session key gets one at its sign-in, so a signed-in session always has one.

### API tokens

A new password revokes the user's API tokens only with `AUTH_REVOKE_TOKENS_ON_PASSWORD_CHANGE=true` (a reset also when the address is
not confirmed, see [resetting the password](passwords.md#resetting-the-password)), and "sign out other devices" never does. Otherwise a token stays valid until it expires or is revoked on the tokens page. The
[API tokens](api-tokens.md#revoking-every-token-with-a-new-password) page explains when to turn it on.

## Accounts without a password

The starter kit's `users.password` may hold `NULL`, and `UserRepository.register()` takes `password: null`. Such an account has no password to
check: `Credentials.passwordHash` is `null`. `auth.attempt()` answers as it does for a wrong password or an unknown address, whatever is typed:
the same failure, the same padded time and `SignInFailed`. Only a sign-in your app adds can open the account. A passkey or an authenticator app
needs a password first (see [passkeys](passkeys.md)). Every check of the password fails for such an account until it has one:
`confirmedPassword()`, [changing the password](#changing-the-password), the API tokens page and the rest. The [reset link](passwords.md#resetting-the-password)
sets the first password. It is mailed and used up as for any account, and the hash is written through `updatePasswordHash()`.

A new app has the migration `make_users_password_optional`. An app made before it takes the file from the installed package,
`node_modules/@marmeon/auth/stubs/react/modules/auth/migrations/0001_01_01_000008_make_users_password_optional.ts`, into the `migrations` folder of the
module that owns `users`, under a name with the date of the day (`2026_11_18_120000_make_users_password_optional.ts`), then runs `marmeon migrate` and `marmeon db:types`.
Rename it before you run `marmeon migrate`: `marmeon make:auth --force` writes the file under its own name when the app has no migration of that name, and `migrate` refuses it as soon as
later migrations have changed `users`. Once it has a dated name, `make:auth` keeps it and leaves it alone.

SQLite changes no column in place, so the migration adds a nullable `password_optional` column, copies the hashes, drops `password` and renames the new
column. The column stays `.secret()`: select-all results and `Row<'users'>` never hold the hash, and `secret(eb, 'password')` reads it as `string | null`.
The migration cannot be undone, and `down()` says so by doing nothing: a rollback leaves the column nullable.

## Changing the address

`EmailChange` decides what is a matter of security when a signed-in user asks for a new address, and leaves the writing of the address
and the mail to your app, which owns the `users` table. It is opt-in: bind a store first,
`container.singleton(EmailChangeStore, DatabaseEmailChanges)`, or building `EmailChange` fails with K1. Ask for it in a controller:
```ts
const result = await this.#emailChange.request(ctx.body.email, ctx.body.current_password, {
  // Private registration (the default): put the link in the mail. Called inside the transaction that stores the change.
  deliver: async ({ userId, email, token }) => {
    await this.#queue.dispatch(SendEmailChangeMailJob, { user: userId, email, token });
  },
  // `AUTH_PRIVATE_REGISTRATION=false`: write the address at once, unconfirmed.
  apply: (userId, email, verifiedAt) => this.#users.applyEmailChange(userId, email, verifiedAt),
});
if (!result.ok) {
  // `invalid-password` and `throttled` as for `checkPassword()`, or `duplicate` (only without private registration)
}
```
`apply` answers `ok(user)`, or `err({ kind: 'duplicate' })` when another account has the address and `err({ kind: 'missing' })` when the
account is gone. The link opens a route that calls `confirm(linkUserId, token, apply)` with the account named in the URL and the token;
`verifiedAt` is then the time of the click.

What `EmailChange` decides, so that your controllers do not have to:

- **A fresh factor.** `request()` throws on an account that has a second factor unless this session proved one within fifteen
  minutes. Put the route behind `confirmedSecondFactor()`; the check is repeated in the service, so a route added by hand cannot skip it.
- **The password, throttled.** `request()` checks the password with `checkPassword()`, so a wrong one is counted like every other
  [password check](#how-password-checks-are-counted) and the `err` is its (`invalid-password`, `throttled`). A passkey alone can confirm
  sudo mode, and a hijacked session must not take the account over by changing the address and then resetting the password. When the account got
  a new session key before the password was checked (a new password, `AccountSessions.end()`), you get `invalid-password` as well.
- **The same answer for every address.** With private registration, `request()` stores the change and calls `deliver` in one transaction,
  whether the address is free or belongs to another account, and never asks. If `deliver` throws, nothing is stored. Your mail job
  decides what the owner of a taken address is sent.
- **One link a minute.** A right password clears the password throttle, so a loop of valid requests would otherwise mail any address from
  your domain. After a request that sent a link, the account waits `AUTH_EMAIL_CHANGE_THROTTLE_SECONDS` (60 seconds by default, `0` turns it off);
  a request inside the pause gets the same answer, `{ pending: true }`, and sends and stores nothing. A user who typed a wrong address
  asks again after the pause. A request that stored and sent nothing (the mail could not be handed over, the session had ended) gives the pause
  back. Without private registration there is no pause: the address is written at once, and your app throttles the confirmation mail it sends
  for it (`throttle()` on the route, or a limiter of your own).
- **One link, used once.** The token is stored only as a SHA-256 hash, expires after `AUTH_EMAIL_CHANGE_MINUTES` (60 by default, 5 to
  1440), and a request for another address replaces the older one. `confirm()` claims it and calls `apply` in one transaction, so a write that fails
  leaves the link usable. If another account took the address meanwhile the answer is `taken` and the link is spent all the same.
- **Only for the account it names.** `confirm()` answers `wrong-account` when another user is signed in, and keeps the link for the right
  one. The store also keeps the session key the request was checked against, so a link ends when the sessions of the account are ended or
  its password changes (see [the stores](#your-own-stores)). A change asked under no key never applies: an account without a key has none to bind it to, and a signed-in session always has one.
- **Without private registration** `request()` writes at once with `verifiedAt` `null`, `duplicate` is the `err`, and `confirm()` answers
  `not-found`: there are no links. The write happens only while the session still fits the account; otherwise the session ends and
  `request()` throws.
- **The token is a secret.** The job that mails the link carries it in its payload, and `jobs` is a table: make the job
  `static readonly encrypted = true` (see [queues](queues.md#secrets-in-payloads)), and keep the token out of logs.
- **Your own transaction.** `confirm()` runs in a transaction of its own. Called inside one of yours, a `taken` answer rolls the spent link
  back with it, so the link works again; return the `err` after your transaction has committed.
  `request()` throws inside one of yours, on every driver: see [inside a transaction of your own](#inside-a-transaction-of-your-own).
- **The claim's isolation level.** `EmailChange.request()`, `TwoFactor.begin()`, `TwoFactor.confirm()`, `TwoFactor.regenerateRecoveryCodes()`, `Passkeys.register()` and [`SocialAccounts.link()`](oauth.md#linking-and-unlinking) claim the account in a transaction of their own. On Postgres and MySQL it runs at `READ COMMITTED`, whatever the server's default level (SQLite has one writer and no levels). The email-change handlers (`apply` and `deliver`) run inside it, so a uniqueness they depend on needs a unique index, not a stricter isolation level. All of them throw inside a transaction of yours: see [inside a transaction of your own](#inside-a-transaction-of-your-own).

The old address should be told. `EmailChanged` (`userId`, `previousEmail`, `email`) is dispatched once the address is written, by
`confirm()` and by `request()` without private registration; a listener sends the note:
```ts
export class NotifyAboutNewAddress {
  readonly #mailer: Mailer;

  constructor(mailer: Mailer) {
    this.#mailer = mailer;
  }

  async handle(event: EmailChanged): Promise<void> {
    if (event.previousEmail !== null) await this.#mailer.queue(new EmailChangedMail(event.previousEmail, event.email), { queue: 'mail' });
  }
}
```
The module registers it with `listeners: [listen(EmailChanged, NotifyAboutNewAddress)]`.

`cancel()` drops the signed-in user's own pending change, and `waiting()` tells the address that waits and its expiry (or `undefined`), for
a page that shows it. `EmailChange` is built per request, because it needs the session, so a queue worker cannot use it: the mail job asks
the `EmailChangeStore` instead, `store.pending(userId, email, token)`, which answers the expiry while the change is still that one and
`undefined` once it was replaced, used or dropped, so that a link is not sent for a change that no longer stands. A request for the
address that already waits leaves the change and its link as they are: `deliver` is not called and the answer is the same. `confirm()` answers one of `not-found`, `wrong-account`, `invalid` (unknown, used, expired, replaced or
`apply` answered `missing`) and `taken`. The route that opens the link needs a signed-in user and throws without one.

## Ending every session of a user

A session signs in with a fingerprint of the account, its id and session key, and every request compares it with
the account as it is now. When the session key changes anywhere, every other session stops matching and ends at its next request:
a new password and a reset write a new key with the hash, so they end the sessions too, and a rehash of the password at sign-in
does not. A password hash written without a key ends nothing. When the user is deleted, the lookup
finds nobody, and the session ends the same way. A request that only reads, such as an island, treats such a session as a guest
and leaves the ending to the next page request. The account's open live streams close at once and their browsers are checked when they connect again ([real-time updates](realtime.md#following-a-channel)).

> [!WARNING]
> A password hash you write yourself ends no session. An admin tool, a script or a test that sets `password` directly leaves every
> sign-in of the account alive. Write a new session key with the hash (`updatePasswordHash(id, hash, { sessionKey })`, as
> `updatePassword()` and the password reset do), or call `AccountSessions.end()` after it. Raising the `HASH_*` costs signs nobody out;
> to end every sign-in, run `marmeon auth:end-all-sessions --force`.

`AccountSessions` of `@marmeon/auth` ends every session of an account, and every remember-me cookie, API token and reset link with them. Use it after an
incident, from a command, a job or an admin controller. Put the route behind `authenticate()` and decide who may call it with `authorize(can(…))`, such as with a policy of your own:

```ts title="modules/admin/routes.ts"
Route.middleware(authenticate()).authorize(can(AdminPolicy, 'endSessions')).post('/admin/users/:id/end-sessions', EndSessionsController);
```

```ts title="modules/admin/EndSessionsController.ts"
import { AccountSessions, type Authenticated } from '@marmeon/auth';
import { abort, Controller, type HttpContext } from '@marmeon/http';

export class EndSessionsController extends Controller {
  readonly #accounts: AccountSessions;

  constructor(accounts: AccountSessions) {
    super();
    this.#accounts = accounts;
  }

  async handle(ctx: HttpContext<Authenticated, { id: string }>) {
    const id = Number(ctx.params.id);
    if (!Number.isSafeInteger(id)) abort(404);
    const ended = await this.#accounts.end(id);
    if (!ended.ok) abort(404);
    return { removed: ended.value.removed };
  }
}
```

`end(id)` answers `missing` for an id that is no account (and for one that is not a valid id, such as `NaN` or an empty
string), and writes nothing then. Otherwise it goes in four steps, in this order:

1. It ends every sign-in of the account, remember-me tokens with them, so no cookie signs in again, and a remember-me sign-in that is running
   finds its token gone.
2. It stores a new session key with `updateSessionKey()` of your `UserProvider`. The fingerprint of every session changes, so each
   one ends at its next request, with every driver.
3. It deletes the sessions a store can find at once (only `database`, by its `user_id` column) and returns how many: `removed`.
4. It revokes the account's API tokens and returns how many: `accessTokens`; then it deletes the account's password-reset link and its pending change of address. The reset store
   does not say whether a link existed, so the result has no count for it.

| After `end(id)` | |
| --- | --- |
| Ended | sessions, sign-ins, remember-me tokens, API tokens (not with `{ accessTokens: false }` or `--keep-api-tokens`), the reset link, a pending change of address |
| Kept | second factors, passkeys |

A token that must outlive the call, such as an integration that keeps running after a sign-out, stays with `end(id, { accessTokens: false })`.
The framework passes that itself where it ends sessions on a suspicion (a remember-me cookie used twice, a passkey that looks copied) and
in `auth:reset-two-factor`, since a suspicion is no proof and an owner's integrations would stop for it. The second argument is an object; `end(id, false)` throws.

The session key is what ends the sessions, so your `UserProvider` must store one: a provider without `updateSessionKey()` does not
compile, and at run time `end()` throws error A5 before it changes anything, and names what to add. It also throws when `findById()` does not hand the new key back; the
sign-ins are gone by then. The starter kit's accounts have a `session_key` column. A request that is running while `end()` replaces the key cannot bind its session to the new state, so it is signed out as well; Inside a database transaction `end()` throws: each step commits on its own, and a rollback would bring the deleted tokens back.

A custom `SignInStore` needs `remembered(cookie)`, which says whether the token of a cookie is still stored and must see an `endAll()` at once (no cache, no lagging replica), or a session survives `end()`; a sign-in by a
remember-me cookie asks it right before it starts. A store without `endAll()` (JavaScript, a cast) makes `end()` throw error A6 before it changes anything.

`@marmeon/auth` brings this as a command, `marmeon auth:end-sessions <identifier> --force` (the identifier as your sign-in form normalizes it; the account is found by `UserProvider.findForSignIn()`), for an operator who has no admin page.
It prints how many stored sessions it deleted at once (the others end at their next request), how many API tokens it revoked and that it deleted the reset link,
and what it kept (second factors and passkeys, and the API tokens with `--keep-api-tokens`). It requires `--force` in every environment,
exits with 1 for an unknown identifier, and shows an error of the call instead of hiding it. The password still signs in, so change it first when it may be known.

`end()` needs the account's row. For an account you delete, the starter kit's `AccountDeletion` calls
[`AccountSessions.forget()`](#after-an-account-is-deleted) in the transaction that deletes the row:

```ts title="modules/auth/AccountDeletion.ts"
import { AccountSessions } from '@marmeon/auth';
import { Connections } from '@marmeon/database';
import type { User } from './users.ts';
import { UserRepository } from './UserRepository.ts';

export class AccountDeletion {
  readonly #connections: Connections;
  readonly #users: UserRepository;
  readonly #sessions: AccountSessions;

  constructor(connections: Connections, users: UserRepository, sessions: AccountSessions) {
    this.#connections = connections;
    this.#users = users;
    this.#sessions = sessions;
  }

  async delete(ids: readonly number[]): Promise<User[]> {
    return this.#connections.transaction(async () => {
      const accounts = await this.#users.lockAccounts(ids);
      await this.#lockCascades(accounts.map((user) => user.id));
      const deleted = await this.#users.deleteAccounts(ids);
      for (const user of deleted) {
        const forgotten = await this.#sessions.forget(user);
        // The provider still reads the account, so nothing of it was cleared: throwing rolls the deletion back.
        if (!forgotten.ok) throw new Error(`Account ${user.id} was not deleted: the UserProvider still finds it after the delete.`);
      }
      return deleted;
    });
  }

  // On Postgres the delete's cascade locks in storage order, the stores in id order: lock in id order first (see "Postgres").
  async #lockCascades(ids: readonly number[]): Promise<void> {
    if (ids.length === 0 || this.#connections.options().driver !== 'pgsql') return;
    const db = this.#connections.get();
    await db.selectFrom('sign_ins').select('id').where('user_id', 'in', ids).orderBy('id').forUpdate().execute();
    await db.selectFrom('passkeys').select('id').where('user_id', 'in', ids).orderBy('id').forUpdate().execute();
  }
}
```

The starter kit's own version also asks the other modules before it deletes (`AccountDeleting`: a listener calls `refuse(reason)`
to keep the account, asked one account at a time after the accounts before it in the same call are deleted) and dispatches `AccountDeleted` for them inside the transaction. Use it for every deletion of an account, such
as a "delete my account" page: `const { deleted, refused } = await accounts.delete([user.id])`. When `refused` has the account, show
its `reasons` to the user and tell them nothing was deleted. See [verification](verification.md#unconfirmed-accounts). On Postgres it also
[locks the account's sign-ins and passkeys in id order](#postgres).

`UserSessions` of `@marmeon/session` is the low-level variant, which `end()` and `forget()` call for the stored sessions. It does not
touch remember-me cookies, which sign the user in again, so use `AccountSessions`. `UserSessions.canEnd()` tells whether the store can find a user's sessions. `UserSessions.end(id)` returns how many sessions it ended. Only the `database` driver can find a user's sessions, by the `user_id` column of its
table, and removes them. The other drivers cannot tell whose a session is, so `UserSessions.end()` returns `0` there: for a deleted account
that does no harm, since its sessions end at their next request. For a user who still exists, a new fingerprint ends the other
sessions with every driver: a new password or `updateSessionKey()`. `UserSessions.end(id)` ends every session of a user at once, the current one included, and only with the `database` driver.

### After an account is deleted

`end()` needs the account's row: it finds the id there, and it writes a new session key into it. When you delete a row yourself,
`AccountSessions.forget({ id, email })` ends what is left. The row is gone, so you hand it the id and the address you read before
you deleted it; the deleted user object fits (`forget(user)`). Call it inside the transaction that deletes the row, right after the delete.
The starter kit's `AccountDeletion` above already calls it for the accounts of the app's guard, so the example is for a module that deletes
accounts of its own, such as the staff of a guard of a package, without the kit. `StaffRepository` stands for your own code that deletes the row.
On Postgres, `StaffRepository.delete()` locks the row and takes [these locks](#postgres) itself before it deletes:

```ts title="src/StaffRemoval.ts"
import { err, ok } from '@marmeon/core';
import { Connections } from '@marmeon/database';
import { OfficeAccountSessions } from './guard.ts';
import { StaffRepository } from './StaffRepository.ts';

export class StaffRemoval {
  static readonly inject = [Connections, StaffRepository, OfficeAccountSessions] as const;

  readonly #connections: Connections;
  readonly #staff: StaffRepository;
  readonly #accounts: OfficeAccountSessions;

  constructor(connections: Connections, staff: StaffRepository, accounts: OfficeAccountSessions) {
    this.#connections = connections;
    this.#staff = staff;
    this.#accounts = accounts;
  }

  async remove(id: string) {
    return this.#connections.transaction(async () => {
      // Your own delete: it returns the row it deleted, or undefined when there was none.
      const deleted = await this.#staff.delete(id);
      if (!deleted) return ok();
      const forgotten = await this.#accounts.forget(deleted);
      // `forget()` answers `exists` when the id still reads as an account; returning an error rolls the deletion back.
      return forgotten.ok ? ok() : err({ kind: 'still-there' as const });
    });
  }
}
```

The row and the rest then commit or roll back together. `forget()` ends, at once and in your transaction:

| After `forget({ id, email })` | |
| --- | --- |
| Ended in your transaction | the sign-ins and remember-me tokens of the id, its API tokens (always, there is no owner left to keep them for), the reset links of the address in both forms (as you pass it, and trimmed and in lower case), a pending change of address, its second factors (the authenticator app and the recovery codes), its passkeys and, with `@marmeon/oauth`, its linked provider accounts |
| Ended after the commit | the stored sessions of the id (the `database` driver), the account's open live streams, and the counters keyed by its id: sign-ins, password checks, second-factor codes and passkey confirmations |
| Kept by `forget()` | nothing the guard's own tables hold. Rows of your own tables that hang on the id are yours to delete in the same transaction |

The starter kit's tables cascade from `users`, so the rows of the factors, passkeys, API tokens, sign-ins and linked provider accounts go with the account there; `forget()` is the call for a table without that foreign key (an app with string ids, say), where they would stay and be found again by a new account with the same id.

Pass `email: null` for an account that had no address. Leaving `email` out is an error, since a reset link of the address would stay.
`forget()` throws a `TypeError` for an argument that is not an id and an address, and error A6 before it writes anything when a store lacks a method it
needs (`TwoFactorState.removeAll()` and, for a passkey store your own `TwoFactorState` does not list, `PasskeyStore.removeAll()` included).

The removal of the linked provider accounts runs in your transaction too: when it throws (error A10 for an id in another form than the table stores it, say), the error reaches the caller of `forget()`, and inside a transaction it rolls the delete back. Inside a transaction, each hook runs again after the commit for a link a request wrote meanwhile; a failure of that run is logged. A link that a new account with the same id makes in the moment between the commit and that second run is removed too: that can only take access away, and linking again works.

It answers `exists`, with nothing written, while `UserProvider.findById()` still finds the id: a wrong id, a delete that rolled back, or a provider that reads on another connection than your transaction.
Use `end()` for an account that stays. A provider must read what the transaction wrote, as `findById()` already must, or `forget()` answers `exists` for an account you deleted.

A failure of the session store is logged and not thrown, inside a transaction and outside one: the account is gone, and each of its sessions ends at its next request.
Outside a transaction, after the delete committed, everything runs at once, and a failing sign-in, token or link store throws and leaves the later steps for a second call: `forget()` is safe to repeat. Inside a transaction, the sessions
store, the live streams and the counters keyed by the id (sign-ins, password checks, second-factor codes, passkey confirmations) follow the commit, and nothing of that runs after a rollback. After the commit `forget()` also deletes the sign-ins, API tokens,
reset links and pending change of address that a request stored since, which narrows the following window and does not close it: a request that read the account before the
delete committed can still store a reset link after that. That link is bound to the deleted account's id and session key, so it opens no account made under the address after the link was made, even one with the same id ([the link](passwords.md#the-link)); the one window is a delete and a new account with the same id while the request that makes the link runs, and the mail goes to that address anyway. It holds the address's resend lock (`AUTH_RESET_THROTTLE_SECONDS`,
60 seconds by default) and stays in the table until `marmeon auth:prune-tokens` deletes it once `AUTH_RESET_MINUTES` have passed, or a new link replaces it.
Delete the links of an address in the transaction that invites the same address again, so a new invitation is not throttled by it.
Inside a transaction of your own, make a new link for the same address only after the commit: `forget()` deletes the links of the address once more then.

A guard of your own has no stored sessions to end, so its sessions end at their next request, when the lookup finds nobody. A session or remember-me token of a deleted account does not open an account created later under the same id either, because each account gets its own session key at its first sign-in.

### When an id is used again

An id that the database generated for a stored account (`id()`, `uuidId()`) is not given out a second time unless you reset the counter, so normally
you have nothing to do there.

An id your code writes itself can come back: a user name, or a number that an import sets. It is best never to reuse one. Keep the foreign key
with `cascadeOnDelete()` on every table of the stores that has a `user_id`.

Rows stay when an account is deleted without `forget()` and no cascade removes them. That happens when the table has no such key, or when foreign
keys are off (the default of the `sqlite3` shell, `foreign_key_checks = 0` on MySQL). A new account with the id then gets the rows. The old
passkeys, API tokens and provider accounts open it, and the old second factor stops its sign-in. The framework does not detect this.

To give such an id out again, call `forget()` in the transaction that creates the account, before the insert:

```ts
return this.#connections.transaction(async () => {
  // `name` is in the one spelling you store. No address: `email` is unproven here, and its reset links may belong to somebody else.
  const forgotten = await this.#accounts.forget({ id: name, email: null });
  if (!forgotten.ok) return err({ kind: 'taken' as const });
  // Your own insert. A refused one throws or returns an err, so that the transaction rolls back.
  return this.#users.create({ id: name, email });
});
```

- **`exists` means that the id is taken.** Nothing is removed then.
- **Compare ids exactly.** `forget()` removes the rows whose `user_id` the database calls equal to the id you pass. `users.id` and every `user_id` must
  therefore compare byte for byte, as in the tables of Marmeon's migrations. `findById()` must compare exactly too, because it also gets ids from
  stored rows: if it treats `Bob` and `bob` as the same account, the rows of `Bob` stay and open the new account `bob`.
- **Store one spelling.** Bring what people type into one form, such as lower case, before `forget()`, the insert and the lookup of the sign-in. Ids
  that were ever stored in another spelling need converting first, in `users.id` and every `user_id`. If you cannot, never give them out again.
- **Stay inside the transaction.** Your provider may hide a living account from `findById()`, such as a suspended one. `forget()` then removes its
  factors and tokens, and the insert fails on the taken id. The rollback brings back what `forget()` removed from the stores that write in your
  transaction.
- **Sign the user in after the commit.** The commit runs a second pass of `forget()`, which removes the sign-ins, API tokens, pending change of
  address and provider links that the transaction stored. Create the first token after the commit too.
- **Not in `SocialUserProvider.create()`.** It runs in the transaction that stores the link, and the second pass would remove that link. Do not
  give chosen ids out again there.

You know a generated id only after the insert, so the call cannot help there. If you empty `users` with foreign keys off, or reset its
counter, empty the tables of the stores too.

`forget()` does not clear your own tables, nor the inbox of `@marmeon/notifications` ([notifications](notifications.md)).

## Ending every session of every account

After a leak, such as a copy of the database, a leaked `APP_KEY`, a compromised admin account or cookies stolen in bulk, every
sign-in that exists must end at once. An operator runs one command, and every app has it:

```sh
marmeon auth:end-all-sessions --force
```

From code, such as a job or an admin controller, `AccountSessions.endEveryone()` does the same. Guard the route as you would
[`end()`](#ending-every-session-of-a-user):

```ts
const ended = await this.#accounts.endEveryone(); // { accounts, resetTokens, accessTokens, signIns }
```

It also revokes every API token of the app and deletes every password-reset token, since a thief who held a session may have created either.
`--keep-api-tokens` and `--keep-reset-tokens` (`accessTokens: false`, `resetTokens: false`) leave them, and the output names what was
kept. The old `--api-tokens` and `--reset-tokens` are refused with a hint, and nothing is ended. It acts on the app only: the tokens of a [guard of a package](#api-tokens-of-a-guard)
survive it. The "Not touched" line of its output names each guard defined with `accessTokens: true` (`the API tokens of the guard 'office' (revoke them in code with make(<the guard>.AccessTokens).revokeEveryone())`),
and after a leak you revoke them with `await app.make(OfficeGuard.AccessTokens).revokeEveryone()`. A guard without the option is not named for tokens.

The command takes no arguments (a mistyped `auth:end-sessions <identifier>` is refused, not widened), prints the environment it runs
in, and logs the operator and the host. `--force` is required in every environment, since it cannot be undone.

| | Ended |
| --- | --- |
| Sessions of every driver, on every instance | At their next request. No restart or deploy is needed. |
| Pending second-factor steps, password and second-factor confirmations | With the session they live in. |
| Sign-ins and their remember-me tokens | All deleted. |
| Password-reset tokens | All deleted, unless `--keep-reset-tokens` (`resetTokens: false`). |
| API tokens | All revoked, unless `--keep-api-tokens` (`accessTokens: false`). |
| Open live streams | Closed at once, in every process; each browser that connects again is checked and, signed out, is told to stop. A guest's stream stays. See [real-time updates](realtime.md#following-a-channel). |

Passwords stay, so change them where a hash may have leaked. Reset links are stored as hashes, but a link that was mailed before
the leak would work until it expires, which is why the command deletes them. After a leaked `APP_KEY` the command is the first step, not the
whole answer: the leaked key can also forge cookies, signed URLs and live and upload tokens. Set a new `APP_KEY` and leave the leaked
one out of `APP_PREVIOUS_KEYS` (the procedure of [rotating the key](encryption.md#rotating-the-key) without its first step). That stops
the forgeries, but it signs everybody out, and it makes two-factor secrets (reset them with `auth:reset-two-factor`), queued encrypted jobs and
sealed session data unreadable. Encrypted columns that were already copied stay exposed.

The command does not touch what a thief with a live session may have added, and its output says so:

| | After the command |
| --- | --- |
| Passkeys | Not touched. Check `PasskeyRegistered` events since the leak. |
| Second factors (TOTP, recovery codes) | Not touched. Check `TwoFactorEnabled` and `RecoveryCodesGenerated`, and run `auth:reset-two-factor` for a suspect account. |
| Passwords, e-mail addresses, pending e-mail changes | Not touched. Check for address changes since the leak, and change passwords where a hash may have leaked. |
| Accounts of another user provider | Not ended: `AccountSessions` covers the accounts of the bound `UserProvider` only. End those yourself. |

### How it works

The fingerprint of a session includes the account's session key, and every request compares it with `findById()`. The call writes
one fresh random key into every account with a single `UPDATE`, so every session stops matching at its next request, whatever
its driver. The fingerprint includes the account's id, so two accounts never share one though the key is the same. The
statement locks the rows of the user table until it finishes, which is acceptable for an emergency.

The order is fixed: the sign-ins first, remember-me tokens with them, so that no cookie signs in again once a later step fails; then the keys; then
the sign-ins once more, for one that a running sign-in made in between, then the reset tokens and the API tokens, unless kept. The key is written to every row, so a second factor
that is being stored at that moment is refused. The call throws, naming the remedy and before anything is deleted, when the
`UserProvider` or a store it will use lacks its method, and inside a database transaction.

A step that fails stops the call. The thrown error's message names the step, what was already done, and whether the keys are
rotated: if they are, every session is ended and only the clean-up remains. The message also quotes the cause, which may hold a
secret, so it stays raw. The command prints it with exit code 1, masked with the app's `Redactor` and with control characters
escaped. The log line names the step and what was done, and carries the cause as the `error` field, which the redactor masks. When
you call `endEveryone()` yourself, mask the message before you show it, for example with `redactor.text(error.message)` (see
[keeping secrets out of the log](logging.md#keeping-secrets-out-of-the-log)). Run it
again: each step deletes or overwrites everything, so a second run is safe and finishes the rest. If the keys were written but the read-back
could not confirm them, the message says "fix the UserProvider, then run it again": a plain rerun fails the same way, so fix `findById()` first.

After the write, `AccountSessions` reads one account back with `findById()` and throws unless its `sessionKey` is the new key.
`findById()` must therefore return the `session_key` column as `sessionKey` straight from the database, with no cache and no lagging
replica. A cache would fail the read-back; a cache or replica that only some lookups hit slips past it and leaves those sessions live.

A `UserProvider` of your own writes `updateEverySessionKey()` too, and a store of your own the methods that delete every row:
[what your app implements](#what-your-app-implements) says how.

`AccountSessions` covers the accounts of the bound `UserProvider`; accounts in another table with their own provider are not ended.

`auth:prune-tokens` deletes only what expired; it ends no valid sign-in.

## Sign-ins

Every app with a `UserProvider` keeps one row per browser a user is signed in on, so the user can see them and sign out of one. The remember-me
token of a browser hangs on the same row. The default store, `DatabaseSignIns`, is bound by the auth package, on the `sign_ins` table: the
starter kit's migrations create it, and an app that handles authentication itself writes the migration and runs it:

```sh
pnpm marmeon make:sign-ins-table
pnpm marmeon migrate
```

`make:sign-ins-table` is `marmeon publish @marmeon/auth`: it writes into the `system` module, or the module `--module` names, and
nothing when your app has the migration already (the starter kit keeps it in its `auth` module). It ends with exit code 0 then.

`/up/ready` is red until the table has every column below, and the selector and validators carry the `secret()` mark.

A row is the authority over its sign-in. The session carries only the row's random id (128 bits), and every request checks that the row
is still there, with every session driver: a session whose row is gone ends at its next request, and so does its remember-me cookie,
which hangs on the same row. That is the end of a single session ASVS 7.5.2 asks an app to offer.

| Column | What it holds |
| --- | --- |
| `id` | 22 characters of base64url, the only thing the session stores. |
| `user_id` | The account; the rows go with it (`cascadeOnDelete()`). |
| `user_agent` | The browser's `User-Agent`, cleaned of control characters and cut to 255 characters. |
| `remember_selector` | The selector of the browser's [remember-me](#remember-me) token, unique, or `null` (a `secret()` column: whoever knows it can end the sign-in). |
| `remember_until` | When the token ends, or `null`. |
| `remember_validator_hash`, `remember_previous_validator_hash` | The SHA-256 of the cookie's validator, and of the one a rotation replaced (accepted for 10 seconds, for a second tab), or `null`; `secret()` columns. |
| `remember_rotated_at`, `remember_created_at` | When the validator was last rotated and when the token was made (kept over rotations), or `null`. |
| `remember_fingerprint` | The fingerprint of the account state the token was issued under, or `null`. |
| `signed_in_at` | The sign-in, or the sign-in by remember-me cookie that continued the row. |
| `last_seen_at` | The last request, exact to 5 minutes: it is written at most that often, so most requests write nothing. |

No IP address is stored. A list of places needs a lookup of the address, and a table of addresses is personal data that nothing else in
the framework needs. An app that keeps an audit log takes the address from the [`SignedIn` event](#events), which carries `ip` and
`userAgent`. `SignedIn` is dispatched after the route, once the session is saved and outside any transaction, so the entry is written
right after the sign-in. For an entry that belongs to a change in the database, see [an audit trail](events.md#an-audit-trail).

### Listing and ending sign-ins

`auth.signIns()` returns the browsers of the signed-in user: the current one first, marked `current`, then the others by last request.
Each entry has `id`, `current`, `remembered`, `signedInAt`, `lastSeenAt`, `createdAt`, `userAgent` and `device`. `device` is what
`describeDevice()` makes of the `User-Agent`: `{ browser, system }`, each `undefined` when it is not a known one, so the page words it
in its own language. It is a guess and a client can write what it likes in the header.

The list leaves out a sign-in whose session is over: one that has been idle longer than `SESSION_LIFETIME_MINUTES` or began longer ago than
`AUTH_SESSION_MAX_HOURS`, unless a valid remember-me cookie keeps it (`remembered`). Those rows stay in the table until
[pruned](#pruning-sign-ins).

`auth.endSignIn(id)` signs the user out of one of them. It returns a `Result`: `missing` for an id that is unknown, malformed or
another user's (the same answer for all three), and `current` for the browser that asks, which signs out with `signOut()`. The route
must be behind [`confirmedPassword()`](#sudo-mode): without a recent confirmation (a password, a passkey or a provider) `endSignIn()` throws (error A13), because a stolen session
cookie must not be able to sign its owner out everywhere else. An account with neither a password nor a passkey cannot end a
sign-in yet.

```ts title="modules/auth/controllers/EndSignInController.ts"
import { Auth, type Authenticated } from '@marmeon/auth';
import { Controller, type HttpContext } from '@marmeon/http';

export class EndSignInController extends Controller {
  readonly #auth: Auth;

  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle(ctx: HttpContext<Authenticated, { signIn: string }>) {
    // `missing` (unknown, malformed or another user's) and `current` (this browser: `signOut()` is its way out) end nothing;
    // the page lists what is left either way.
    await this.#auth.endSignIn(ctx.params.signIn);
    return this.back('/settings/security');
  }
}
```

```ts title="modules/auth/routes.ts"
Route.middleware(authenticate()).authorize(everyone).middleware(confirmedPassword()).post('/settings/sign-ins/:signIn/end', EndSignInController).name('auth.sign-ins.destroy');
```

A page shows `await auth.signIns()` with a button per entry that is not `current`.

### What else ends rows

Rows are deleted wherever a device is signed out or a sign-in does not stand, so the list does not keep a browser that has
been signed out already or never got in:

- `signOut()` ends the row of this browser, and a sign-in over another sign-in ends the row it replaces. When the sign-in store fails at that, or the request's transaction rolls back, the browser's session keeps the row, and a later request ends it ([signing out](#signing-out)).
- A new password with `updatePassword()` (which needs a recent confirmation) and `updateSessionKey()` end the rows of every other device, tokens with them, and keep the
  current one (a new password takes its token off, since the user typed the password again). The rows go before the new key or hash is stored, in the same transaction for a password: if a store
  cannot end them, nothing is changed and the call throws, because a token that survives would sign the other device in again.
- A password reset ends every row of the user, since it has no session of its own to keep.
- Each of these also closes the account's open live streams, after the commit of the request's transaction.
- [`AccountSessions.end()`](#ending-every-session-of-a-user) ends every row of the user.
- A sign-in whose session cannot be saved, or whose new session the route throws away before it is saved, ends its own row, its token with it, so the list does not keep a browser that did not get in. So does a sign-in whose saved session no longer holds it when the request ends, for example because the route emptied the session with `flush()` or `invalidate()` after the sign-in, or another guard signed out after it: empty a session before `signIn()`, not after it. `regenerate()` keeps the sign-in. When the sign-in store fails at that, unless its own guard ended the row and tries again (see the first bullet), the error is logged, the row stays listed until it ages out, or for a remember-me row until its token expires (at most `AUTH_REMEMBER_DAYS` days), and the response sets no remember-me cookie for it. Then `auth:prune-tokens` deletes the row. A sign-in by the remember-me cookie keeps its row.
- A copied remember-me cookie ends every row of the user, as it ends all their sessions. A token refused for its age (`AUTH_REMEMBER_DAYS`) or for predating the second factor takes its row with it. A token past its end is only taken off its row, which stays while its session lives; a row ended from the list takes its token with it.

`UserSessions.end()` alone does not touch the rows.

### Pruning sign-ins

A row of a browser that never came back stays in the table. `marmeon auth:prune-tokens` deletes exactly the rows the list does not
show, for every user, and takes expired tokens off their rows; its output counts the rows. It uses `SESSION_LIFETIME_MINUTES`
and `AUTH_SESSION_MAX_HOURS`, so it is the one command to schedule.

### Testing

`actingAs()` writes the session again with every request, so it cannot stand for a browser that stays signed in. A test signs in
twice with the real form and sends each session cookie back, ends one row through the `SignInStore`, and checks that browser's next
request. `cookieNames(app)` returns `{ session, remember }`, the names of the two cookies, with the `__Host-` prefix when the app's cookies are `Secure`:

```ts title="modules/auth/sign-ins.test.ts"
import { SignInStore } from '@marmeon/auth';
import { cookieNames } from '@marmeon/auth/testing';
import { createTestApp } from '@marmeon/testing';
import { expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '#modules/auth';

it('signs the other browser out', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const ada = await app.factory(UserFactory).create();
  const { session } = cookieNames(app); // `__Host-…` when APP_URL is https
  const signIn = async () => {
    const login = await app.post('/login', { form: { email: ada.email, password: 'password' } });
    return app.withCookie(session, login.cookie(session)!);
  };
  const laptop = await signIn();
  const phone = await signIn();
  await laptop.get('/dashboard').assertOk();
  await phone.get('/dashboard').assertOk();

  const window = { idleSeconds: 7200, maxSeconds: 86_400 };
  const rows = await app.make(SignInStore).list(ada.id, window);
  expect(rows).toHaveLength(2);
  await app.make(SignInStore).end(ada.id, rows[0]!.id);

  // The browser whose row is gone is a guest at its next request; the other one is not.
  const signedOut = (await Promise.all([laptop.get('/dashboard'), phone.get('/dashboard')])).filter((response) => response.status === 302);
  expect(signedOut).toHaveLength(1);
});
```

To test the controller itself, confirm the password in the test first (the session needs a recent confirmation: a password, a passkey or a provider); `POST /confirm-password`
does that in the starter kit.

## When to use a second guard

A second guard is a second set of people. It has a table of users, sign-ins, a sudo window, limits and events of its own, and an id that means nobody of the app ([guards of a package](#guards-of-a-package)). Define one when:

- **The people differ, and so do their trust and their lifecycle.** The editors of a website and the customers of its portal, or the staff of a back office and the customers of a shop: nobody is both, they are invited and removed by different people, and one group must never be mistaken for the other.
- **The security rules differ.** The editors need a second factor, may not sign up on their own, have no public password reset or have shorter sessions, and the customers' rules stay as they are.
- **The package has to work without the app's users.** A package that ships its own back office cannot ask an app for a table of users it may not have.

Do not define one for the same people in two roles. A person who is a customer and an editor is one account of the app with roles, decided by [policies](authorization.md#policies-of-a-guard) on `ctx.user`; a second guard would make that person two accounts with two passwords and two sets of sign-ins.

A package can offer both ways and let the app choose at boot: its own guard for apps that have no such users, and the app's users for apps that do ([using the app's users instead](#using-the-apps-users-instead)). The back office of the web app shows this case, a website with a customer portal: the customers are the app's users, and the editors are the back office's own ([a package with users of its own](package-users.md#introduction)).

## Guards of a package

A package whose users are not the app's users, such as a back office with its own staff table, defines a guard of its own. The
guard signs its users in and out, asks for the password again before a sensitive action, lists and ends their sign-ins, sends
password reset links and ends every session of one of them. It reads its own table of users and keeps its own sign-in rows,
so an account of the app with the same id is a different person to it.

```ts title="office/src/guard.ts"
import { defineGuard, type GuardAccountSessions, type GuardAuth, type GuardPasswordBroker } from '@marmeon/auth';
import { OfficeUsers } from './OfficeUsers.ts';
import type { OfficeUser } from './OfficeUser.ts';

export const OfficeGuard = defineGuard('office', {
  users: OfficeUsers,
  tablePrefix: 'office_',
  settings: { sessionMaxHours: 8, rememberDays: 0 },
});

// A type alias and a constant of the same name: a controller takes `auth: OfficeAuth`, and the container finds the guard's service.
export type OfficeAuth = GuardAuth<OfficeUser>;
export const OfficeAuth = OfficeGuard.Auth;
export type OfficeAccountSessions = GuardAccountSessions<OfficeUser>;
export const OfficeAccountSessions = OfficeGuard.AccountSessions;
export type OfficePasswordBroker = GuardPasswordBroker<OfficeUser>;
export const OfficePasswordBroker = OfficeGuard.PasswordBroker;
```

The package registers the guard in the `register()` of its service provider with `OfficeGuard.register(container)`. The order of
the providers does not matter. Register the guard there and nowhere later: a guard registered after the auth provider has booted (for
instance in a later provider's `boot()`) would miss the boot checks of its settings, tables, sign-in finder, remember-me cookie and
route limits, so it is error [A8](errors.md#server-error-codes). `users` is a class that implements [`UserProvider`](#the-user-type-and-where-users-come-from) on a
table of the package's own; the container builds it, so it may take the connection or the hasher as constructor parameters. A
controller of the package takes the guard's services and calls these methods on them, as it does on `Auth`, `AccountSessions` and
`PasswordBroker`: `attempt()`, `signIn()`, `signOut()`, `user()`, `checkPassword()`, `signIns()`, `endSignIn()`, `updatePassword()`,
`createToken()`, `reset()` and `end()`. The types name the guard's user instead of the app's. The guard's broker also has `createTokenForTrustedCaller()`, for a trusted caller only (a command, never a request path): see [from a trusted caller](passwords.md#from-a-trusted-caller).

The guard's name is lower case letters, digits and single hyphens, starts with a letter and has at most 32 characters. `web`,
`api`, `app`, `auth` and `marmeon` are taken. The table prefix has lower case letters, digits and underscores, starts with a letter
and ends with an underscore. A guard that should have an authenticator app and recovery codes takes `twoFactor: TwoFactor` (from `@marmeon/auth/two-factor`), and `settings.twoFactorIssuer`
sets the name an authenticator app shows for it; [two-factor authentication](two-factor-authentication.md#for-a-guard-of-a-package) has the tables and the middleware.
A guard that should have personal access tokens takes `accessTokens: true` ([API tokens of a guard](#api-tokens-of-a-guard)).
A name or prefix that is invalid, a name or prefix that two guards share, a `users` that is not a
class, or an `accessTokens` that is neither `true` nor `false` stops the start with error [A8](errors.md#server-error-codes).

### What is separate and what is shared

Everything that holds an identity or a count carries the guard's name, so the same id in two tables never reads, resets or ends
the other's session, cookie or counter. The app guard keeps the names it always had.

| What | App guard | Guard `office` |
|---|---|---|
| Session keys | `_auth_id`, `_auth_password`, … | `_auth:office:id`, `_auth:office:password`, … |
| Fingerprint of a session and a remember-me token | derived for the app | derived for `office` |
| Remember-me and device cookie | `marmeon_remember`, `marmeon_device` | `marmeon_remember.office`, `marmeon_device.office.device` (with `__Host-` over HTTPS) |
| Counts of password sign-ins and checks | `AUTH_LOGIN_ATTEMPTS_PER_MINUTE` … on the account's id | the same limits, counted under the guard's name |
| Live streams of an account | the scope of the id | the scope of the guard and the id |
| The page to come back to (`redirect().intended()`) | `_intended_url` | `_auth:office:intended` |
| Tables | `sign_ins`, `password_reset_tokens` | `office_sign_ins`, `office_password_reset_tokens` |
| API tokens (with `accessTokens: true`) | `personal_access_tokens`, hashed under `marmeon-access-token:v2:` | `office_personal_access_tokens`, hashed under a domain of `office`: a token of one never finds a row of the other |
| Events | the `auth.*` events | the guard's own classes, `OfficeGuard.events.SignedIn` and the rest (the queueable ones named `office.auth.*`): a listener of the app never hears a sign-in of the guard |

What stays shared is the browser's session cookie, the CSRF token, the `Hasher` and `APP_KEY`. The sign-in rows that a sign-out could not delete ([signing out](#signing-out)) wait under one session key for every guard as well: each entry names its guard, and only that guard ends it. A guard also reads the
`AUTH_*` limits the app set, and `settings` overrides them for the guard alone, each within the limits of the variable it replaces:
`rememberDays` (0 to 30), `sessionMaxHours` (1 to 720), `passwordTimeoutSeconds`, `loginAttemptsPerMinute` (1 to 60),
`accountSignInsPerDay` (10 to 100000), `deviceCookieDays` (0 to 365), `resetMinutes` (1 to 1440) and `resetThrottleSeconds`. Give
`settings` a function when a value comes from the configuration: it receives the container and runs when the guard is first used
and at boot. A setting outside its limits, or one that does not exist, stops the start with A8. [Reading a guard's
settings](#reading-a-guards-settings) shows how a package reads the values the guard ends up with.

### Reading a guard's settings

The guard's `Settings` token gives the settings the guard ends up with: its own over the app's `AUTH_*` values, as the guard's
services use them. A package reads them from there instead of from `AuthConfig`, which holds the app's values. Add a type alias and
a constant beside the guard's other services:

```ts title="office/src/guard.ts"
import { defineGuard, type EffectiveGuardSettings } from '@marmeon/auth';
import { OfficeUsers } from './OfficeUsers.ts';

export const OfficeGuard = defineGuard('office', {
  users: OfficeUsers,
  tablePrefix: 'office_',
  settings: { resetMinutes: 15 },
});

export type OfficeSettings = EffectiveGuardSettings;
export const OfficeSettings = OfficeGuard.Settings;
```

A class of the package takes it in its constructor, for instance to word how long a reset link works:

```ts title="office/src/OfficeResetNotice.ts"
import { OfficeSettings } from './guard.ts';

export class OfficeResetNotice {
  static readonly inject = [OfficeSettings] as const;

  readonly #settings: OfficeSettings;

  constructor(settings: OfficeSettings) {
    this.#settings = settings;
  }

  text(link: string): string {
    return `Reset your password within ${this.#settings.resetMinutes} minutes: ${link}`;
  }
}
```

It has the nine settings a guard may set, each with a value: `rememberDays`, `sessionMaxHours` (in hours, as `settings` takes
it), `passwordTimeoutSeconds`, `loginAttemptsPerMinute`, `accountSignInsPerDay`, `deviceCookieDays`, `resetMinutes`,
`resetThrottleSeconds` and `twoFactorIssuer`. The issuer is the guard's own, else `APP_NAME`, and `undefined` when neither is set or the one that is set is blank.
Nothing else of the app's configuration is in it.

It is a frozen copy: assigning to it throws, and it cannot change what the guard enforces. Read it from `boot()` on, in a request, a job
or a command, and not while a provider registers: an early read fixes the guard's settings before a later binding or an override
can change them. Before `OfficeGuard.register(container)` the container has no binding for it and refuses with error [K1](errors.md#server-error-codes). A `settings` function that returns a value outside its limits is error
[A8](errors.md#server-error-codes) when the token is resolved, as it is at boot: the token never falls back to the app's value.

A package that runs in two modes reads these settings from its guard slot: see [using the app's users instead](#using-the-apps-users-instead).

### Signing out

`signOut()` of any guard ends the browser's session, so the browser is signed out of every guard. So does every other end of a guard's sign-in that the guard notices: an ended sign-in row, `AccountSessions.end()`, a new password, a passkey that looks copied, `sessionMaxHours` running out. The user of another guard in that browser is signed out with it; the same user in another browser is not. The remember-me cookie and the sign-in rows a guard could not delete are the
exceptions: the guard's own `signOut()` deletes the cookie, and no other guard's does; the rows stay in the new session until their own guard's `Auth` ends them. Someone who chose "Keep me signed in" for the
back office is signed in there again after signing out of the app, until they sign out of the back office itself.
When one route signs the user in to the back office and then signs them out of the app, the back-office sign-in ends too, its remember-me token with it. A sign-in through the remember-me cookie keeps its row.

### Events of a guard

The guard's services dispatch events of classes the guard owns, `OfficeGuard.events.<Name>`, one for each event of the [events table](#events) that a guard raises:
`SignedIn`, `SignedOut`, `SignInFailed`, `SignInLockedOut`, `PasswordChanged`, `PasswordReset`, `RememberTokenReused`, the five two-factor events
and the four passkey events. `Registered` and `EmailChanged` are not among them, since your own code raises the first and a guard has no change of address, and neither is
`EverySessionEnded`, since no guard ends every session of every account. The classes have the fields and getters of the app's, and the type of an instance says which of the two it is: a listener
written for the app's `SignedIn` does not compile for `OfficeGuard.events.SignedIn`. The queueable ones are named after the guard (`office.auth.signed-in`, `back-office.auth.signed-in`) and
their payload carries `guard`, the guard's name, next to the fields of the app's. A package that offers [a slot](#events-of-a-guard-slot) lets you hear the guard's events and the app's through one class.

The app registers a listener of a guard's event in a module, the way it registers any listener, with the guard's class in place of the app's:

```ts title="modules/office-mail/index.ts"
import { defineModule, listen } from '@marmeon/core';
import { OfficeGuard } from '@acme/marmeon-office';
import { MailOfficeSignIn } from './listeners/MailOfficeSignIn.ts';

export default defineModule({ name: 'office-mail', listeners: [listen(OfficeGuard.events.SignedIn, MailOfficeSignIn)] });
```

A queued listener (`static queue`) is registered the same way, and only this way: a package's provider has no `listeners` static, and a listener it adds to the `EventRegistry` in `boot()` can be missed by the queue, depending on the order of the providers.
The package exports `OfficeGuard` for the app to import, as above, and says in its own documentation which events an app may listen to.

The classes do not extend the app's, and an event of the guard is never an instance of one of them. A listener of `SignedIn` hears the app's sign-ins and none of the guard's.
A listener of `OfficeGuard.events.SignedIn` hears the guard's and none of the app's. The same id in the guard's table and the app's is two accounts, so a listener of the app that mailed the
user of that id would mail the wrong person.

To react to the sign-ins of both, register a listener for each class. The listener gets the event or, when it is queued, the payload, and the class or the payload's `guard` tells which guard it came from.
A queued listener of a guard's event is a class of its own that reads the guard's stores (`OfficeGuard.PasswordBroker` and the like, never the app's `UserProvider`), because the `userId` it gets belongs to the guard's table.
The types keep the two apart: a queued listener written for the app's payload does not compile on the guard's class, and the other way round.

Locking an account, ending the sessions of a copied passkey and the sign-in limits work in the guard's services whether anything listens or not, and the other tabs' live streams are closed when a new
password is set even if a listener of `PasswordChanged` throws.

### The tables

The package ships the migrations for its tables like any package table (see [package development](package-tables.md#tables)),
and the app takes them over with `marmeon publish`. A guard needs two tables, and a third with `accessTokens: true`. Their names are the prefix and the name below,
and `/up/ready` is red until each has every column, naming the migration that is missing.

| Table | Columns |
|---|---|
| `office_sign_ins` | `id`, `user_id`, `user_agent`, `remember_selector`, `remember_until`, `remember_validator_hash`, `remember_previous_validator_hash`, `remember_rotated_at`, `remember_created_at`, `remember_fingerprint`, `signed_in_at`, `last_seen_at`, `created_at`, `updated_at` |
| `office_password_reset_tokens` | `email`, `token_hash`, `created_at` |
| `office_personal_access_tokens` (only with `accessTokens: true`) | `id`, `user_id`, `name`, `token_hash`, `abilities`, `last_used_at`, `expires_at`, `created_at`, `updated_at` |

The selector, both validators and the token hash are `secret()` columns, as in the app's tables (see [the tables of the
stores](#the-tables-of-the-stores)). The columns are those of `sign_ins`, `password_reset_tokens` and `personal_access_tokens`, which the starter kit's
migrations create. Constrain `user_id` of every table of the guard that has one to the package's users table with `cascadeOnDelete()`, so a deleted user takes the rows along ([when an id is used again](#when-an-id-is-used-again)). Copy a migration into the package's stubs under the guard's table names and never change it afterwards. On MySQL the same checks apply to a guard's tables as to the app's ([MySQL](#mysql)): each must be InnoDB, and `office_password_reset_tokens` needs a unique index on `email` and `office_personal_access_tokens` one on `token_hash`.

### API tokens of a guard

A guard defined with `accessTokens: true` has personal access tokens for its own users, on a table of its own:

```ts title="office/src/guard.ts"
import { defineGuard, type GuardAccessTokens } from '@marmeon/auth';
import { OfficeUsers } from './OfficeUsers.ts';
import type { OfficeUser } from './OfficeUser.ts';

export const OfficeGuard = defineGuard('office', { users: OfficeUsers, tablePrefix: 'office_', accessTokens: true });

// A type alias and a constant of the same name: a controller takes `tokens: OfficeAccessTokens`, and the container finds the guard's store.
export type OfficeAccessTokens = GuardAccessTokens<OfficeUser>;
export const OfficeAccessTokens = OfficeGuard.AccessTokens;
```

`OfficeGuard.AccessTokens` is the guard's token store. It has the methods of the app's [`AccessTokenStore`](api-tokens.md) that a
package needs (`create()`, `find()`, `list()`, `revoke()`, `revokeAll()` and `revokeEveryone()`), with the guard's user id type: `create()` takes the id of an
`office` user, and a token it returns carries `guard: 'office'`. The tokens live in `office_personal_access_tokens`, never in the app's
`personal_access_tokens`, and their secrets are hashed under a domain of the guard. A token of the guard therefore never finds a user of the app or of
another guard, even though the same number is an id in both tables, and a row copied into the wrong table matches nothing. The plain text has the app's format and prefix. The guard's tokens can open an [MCP endpoint](mcp-endpoints.md#example-a-package) of the package, and no other tokens can.

The guard's services revoke the guard's tokens, and the app's tokens never: `AccountSessions.end()` of the guard revokes them (`{ accessTokens: false }` keeps them), and
a new password of the guard's user revokes them when `AUTH_REVOKE_TOKENS_ON_PASSWORD_CHANGE=true` (a reset also when the address is not confirmed), the same setting that governs the app. `auth:end-sessions --guard=office` and `auth:prune-tokens` act on them too ([operator commands](#operator-commands-for-a-guard-of-a-package)). A guard defined without the option has no
store (resolving `OfficeGuard.AccessTokens` fails with error [K1](errors.md#server-error-codes) and no table is required), and its services touch no tokens.

A controller of the package creates a token with the guard's store. It takes the store by the alias and the constant of one name, as it takes `Auth` (`OfficeAuth`):

```ts title="office/src/controllers/CreateToken.ts"
import { Controller, type HttpContext } from '@marmeon/http';
import { OfficeAccessTokens } from '../guard.ts';
import type { OfficeUser } from '../OfficeUser.ts';

export class CreateToken extends Controller {
  readonly #tokens: OfficeAccessTokens;
  constructor(tokens: OfficeAccessTokens) {
    super();
    this.#tokens = tokens;
  }

  async handle(ctx: HttpContext<{ readonly user: OfficeUser }>) {
    const { plainText } = await this.#tokens.create(ctx.user.id, 'CI', { abilities: ['notes:read'], expiresIn: { days: 90 } });

    return { token: plainText }; // shown once
  }
}
```

> [!WARNING]
> A token is as good as a session. Put the routes of the package that create tokens behind `OfficeGuard.authenticate()` and `OfficeGuard.confirmedPassword()`, so that a stolen session cannot mint a token without the password. [API tokens](api-tokens.md#creating-tokens) explains why.

#### Authenticating a request with a token

`OfficeGuard.authenticateToken()` is the guard's counterpart of [`authenticate('api')`](api-tokens.md). It reads `Authorization: Bearer <token>` and looks the token up in
the guard's table. Then it looks the user up among the guard's own users and adds `ctx.user` (the guard's user) and `ctx.token`. It notes the use (`lastUsedAt`) in the guard's table.

Everything else is a 401 with `WWW-Authenticate: Bearer`, and the route's handler does not run. That covers a missing or malformed header, a token with a wrong checksum, an expired or revoked token and a token whose user the guard no longer has.
It covers a token of the app or of another guard as well, because the guard's table does not hold it. The same holds the other way round: a token of the guard is a 401 behind the app's `authenticate('api')`.
`AUTH_TOKEN_PREFIX` and `AUTH_REVOKE_TOKENS_ON_PASSWORD_CHANGE` apply to the guard's tokens as to the app's.

Load the routes into the `api` group, which has no session and no CSRF check, because a token request is authenticated by its header alone:

```ts title="office/src/OfficeServiceProvider.ts"
import type { Container, ServiceProvider } from '@marmeon/core';
import { defineRoutes, everyone, Router } from '@marmeon/http';
import { CreateNote } from './controllers/CreateNote.ts';
import { ListNotes } from './controllers/ListNotes.ts';
import { OfficeGuard } from './guard.ts';

export class OfficeServiceProvider implements ServiceProvider {
  register(container: Container): void {
    OfficeGuard.register(container);
    container.make(Router).load(
      { group: 'api', prefix: '/office' },
      defineRoutes((Route) => {
        const byToken = Route.authorize(everyone).middleware(OfficeGuard.authenticateToken());

        byToken.get('/notes', ListNotes).name('office.api.notes.index');
        byToken.middleware(OfficeGuard.abilities('notes:write')).post('/notes', CreateNote).name('office.api.notes.store');
      }),
    );
  }
}
```

`OfficeGuard.abilities('notes:write')` needs the token to grant every named ability (`*` grants everything) and answers 403 otherwise. It throws a `TypeError` for no name or an empty one.
Put it behind the `authenticateToken()` of the same guard. A route where the token is the app's (behind `authenticate('api')`) or another guard's, or where no token middleware ran, fails with error [A9](errors.md#server-error-codes) at run time, never with a pass.
The app's `abilities()` fails the same way behind a guard's token.
The types catch a guard's `abilities()` behind the app's `authenticate('api')`. They miss it behind another guard's `authenticateToken()` when both guards' user ids have the same type (two guards with `string` ids, say), and they miss the app's `abilities()` behind a guard's token when the user id types match. A9 at run time stops the request in both cases.

`ctx.token` has `id`, `userId` (the guard's id type), `guard` (the guard's name), `name`, `abilities`, `lastUsedAt`, `expiresAt` and `createdAt`; `tokenCan(ctx.token, 'notes:read')` asks it in code. The `id` is unique within the guard's table only: the same number can be a token of the app or of another guard, so keep a token's `guard` next to its `id` wherever you refer to it.

A token proves neither a password nor a second factor, and the route has no session to read them from. So the guard's `confirmedPassword()`, `twoFactor()` and `confirmedSecondFactor()` on a route with its `authenticateToken()` stop the start with error A9.
Another middleware can call any of them inside its `handle()`, where the route's list does not show it. After `authenticateToken()`, the guard's `confirmedPassword()`, `twoFactor()` and `confirmedSecondFactor()` then always fail with A9 at run time. When they run before it, they judge the session, and the token middleware fails with A9 when the token belongs to another user.
The app's `confirmedPassword()`, `twoFactor()`, `confirmedSecondFactor()` and `verified()` fail at run time as well, as on any route of a package guard.
A route behind both `authenticate('api')` and `authenticateToken()`, or behind the guard's `authenticate()` and `authenticateToken()`, stops the start too.

The guard's [policies](authorization.md#policies-of-a-guard) judge the token's user. `can(NotePolicy, 'update', …)` behind `authenticateToken()` asks the policy about `ctx.user`, even
when the request also carries the session of another user of the guard. A policy of the app on that route answers no.
A policy of the guard that a middleware asks before `authenticateToken()` in the route's list answers no as well, because the request does not act for anyone yet.
When another middleware calls `authenticateToken()` inside its `handle()`, the route's list does not show it. A policy of the guard that was asked before then judged the session's user, and the token middleware fails with A9 instead of letting the request act as another user.
Put the middleware that asks policies after the token middleware.

### Protecting the routes

The guard has its own middleware for the routes of the package. Each takes the named route of the guard's own page, because the
app's defaults (`auth.login`, `auth.password.confirm`) are pages of the app:

```ts title="office/src/routes.ts"
import { defineRoutes, everyone } from '@marmeon/http';
import { Login } from './controllers/Login.ts';
import { RemoveStaff } from './controllers/RemoveStaff.ts';
import { ShowHome } from './controllers/ShowHome.ts';
import { ShowLogin } from './controllers/ShowLogin.ts';
import { OfficeGuard } from './guard.ts';

export default defineRoutes((Route) => {
  Route.authorize(everyone).get('/office/login', ShowLogin).name('office.login');
  Route.authorize(everyone)
    .middleware(OfficeGuard.guest({ homeRoute: 'office.home' }))
    .middleware(OfficeGuard.throttle('login'))
    .post('/office/login', Login);

  const staff = Route.middleware(OfficeGuard.authenticate({ loginRoute: 'office.login' }));
  staff.get('/office', ShowHome).name('office.home');
  staff.middleware(OfficeGuard.confirmedPassword({ confirmRoute: 'office.confirm' })).delete('/office/staff/:staff', RemoveStaff);
});
```

- `OfficeGuard.authenticate({ loginRoute, returnToReferer })` lets only the guard's signed-in users pass, like [`authenticate()`](#protecting-routes) does for
  the app's: guests get 401 (JSON clients) or are sent to the login page and brought back afterwards. `ctx.user` is the guard's user. Someone
  who is signed in to the app only is a guest here.
- `OfficeGuard.guest({ homeRoute })` is for the login page: the guard's signed-in users are sent home, the app's are guests.
- `OfficeGuard.confirmedPassword({ confirmRoute, maxAge, returnToReferer, afterAuthorize })` asks the guard's users for their password again, with the guard's own window
  (`passwordTimeoutSeconds`); [`afterAuthorize`](#sudo-mode-after-the-checks) asks only after the route's checks. A confirmation of the app opens nothing here, and the guard's opens nothing in the app.
- `OfficeGuard.authenticateToken()` is `authenticate()` for [the guard's API tokens](#authenticating-a-request-with-a-token), and `OfficeGuard.abilities(…)` checks what the token may do.
- `OfficeGuard.throttle(name)` is `throttle()` of the limit of an auth route, counted for the guard alone: the names are those of
  [the limits of the auth routes](#the-limits-of-the-auth-routes) without `auth.` (`'login'`, `'password-reset-link'`, …), and
  `OfficeGuard.throttle('login')` uses the limiter `auth.office.login`. The guard's limiters are defined at boot with the same limits as
  the app's; define one of that name yourself to replace it. Because the limiter's name is part of every counter's key, user 1 of the guard
  and user 1 of the app never share a count.

The middleware that names a guard sets whose route this is: `authenticate()` for `web`, `authenticate('api')` for `api`,
`OfficeGuard.authenticate()` and `OfficeGuard.authenticateToken()` for `office`. The app's `confirmedPassword()`, `twoFactor()`, `confirmedSecondFactor()` and `verified()` stamp `web` when nothing has stamped yet, so a guard's `authenticate()` after them fails too. Every middleware that acts for a guard checks it. A route that mixes two
guards fails with error [A9](errors.md#server-error-codes) (a 500 whose log line says what clashes or is missing), and so do some combinations of a session and a token. A session and a token of two users are
no error on their own ([a token's user under another name](authorization.md#a-tokens-user-under-another-name)). The cases at run time:

- the app's `confirmedPassword()`, `twoFactor()`, `confirmedSecondFactor()` and `verified()` on a route of a package guard (`verified()` also refuses a user of a package guard when an app built it by hand);
- the guard's `confirmedPassword()`, `twoFactor()` or `confirmedSecondFactor()` on a route of the app, or on one where its own `authenticate()` has not run before it;
- the guard's `abilities()` behind the app's `authenticate('api')` or the `authenticateToken()` of another guard, and the app's `abilities()` behind a guard's `authenticateToken()`;
- the guard's `confirmedPassword()`, `twoFactor()` or `confirmedSecondFactor()` called from another middleware after its own `authenticateToken()` (on a route that lists both, or lists a guard slot bound to the guard, the start refuses it), and one that let the session through before `authenticateToken()`, when the token belongs to another user;
- the app's `confirmedPassword()`, `twoFactor()`, `confirmedSecondFactor()` or `verified()` next to `authenticate('api')`, in either order, when it would let the request through but the user it judged is not the token's ([authenticating requests](api-tokens.md#authenticating-requests));
- `confirmedPassword()`, the app's or the guard's, when it let the request through and its sign-in or confirmation is ended before the token is read;
- the app's `authenticate('api')` that another middleware calls after a policy of the app judged the session of another user than the token's, and a guard's `authenticateToken()` called that way after a policy of the guard judged the session's user ([policies and API tokens](authorization.md#policies-and-api-tokens));
- the app's `authenticate()` or `authenticate('api')`, or a guard's `authenticate()`, `authenticateToken()` or `guest()`, that another middleware calls after a policy of another guard decided on the request;
- the app's `confirmedPassword()`, `twoFactor()`, `confirmedSecondFactor()` or `verified()` after a policy of a package guard decided on a public route.

The guard of a route is known before its first middleware runs, global middleware included: the router reads it from the route's whole
list (global, group, route), where `authenticate()`, `authenticate('api')`, `OfficeGuard.authenticate()`, `OfficeGuard.authenticateToken()` and `OfficeGuard.guest()` name it.
The app's `guest()` and the middleware that only needs a guard (`confirmedPassword()`, `twoFactor()`, `verified()`) name none. A route whose list
names two guards that cannot share it (`OfficeGuard.guest()` and the app's `authenticate()`, say; two `authenticate()` add `user` twice and stop the start as well) stops the start with A9 (`marmeon check` reports it too); the app's session and token guard
may share one. So the sudo window or the second factor of an app user can never open a route of the back office, and the other way round.
A route has one guard: put the routes of a package guard in a group of their own.

A policy of the app on a route of a package guard answers no, never yes. A global middleware that takes the no and goes on (`allows()`,
a projection) therefore leaves the login page of a package working; one that awaits `authorize()` ends the request with a 403 before the
login controller runs. Neither is what you want:
[put it on the app's routes](authorization.md#middleware-that-asks-a-policy). A package decides its own routes with policies of its guard, `can(PagePolicy, 'edit', …)`, see
[policies of a guard](authorization.md#policies-of-a-guard).

> [!NOTE]
> The check sees middleware and the gate, nothing else. A controller of the package that takes the app's `Auth`, `EmailVerification` or
> `EmailChange` acts for the app's user, and nothing can tell that from a controller that means to. Take the guard's services there.

### Whose route a request is on

`auth.ownsRoute()` tells whether the route of the request belongs to the users of that `Auth`. Ask it where something is only for one
guard's users, such as the shared props of the app:

| Route | The app's `Auth` | A package guard's `Auth` |
|---|---|---|
| `authenticate()`, `guest()` or `authenticate('api')` of the app | `true` | `false` |
| `OfficeGuard.authenticate()`, `OfficeGuard.authenticateToken()` or `OfficeGuard.guest()` | `false` | `true` for `OfficeGuard.Auth`, `false` for any other |
| No middleware names a guard (a public page) | `true` | `false` |

A guard slot's `Auth` answers like the `Auth` of the guard the slot is bound to.

The answer rests on [the guard the router finds in the route's list](#protecting-the-routes), known before the first middleware runs. A
guard's middleware that another middleware calls inside its own `handle()` names its guard only when it runs, so until then the answer is the
route list's: name the guard's middleware in the route's list, and ask again in a lazy shared prop, which runs at render, after every
middleware, as the starter's `ShareAuthProps` does. A `once()` prop is not one of them: the browser keeps it as delivered, so share nothing there that must not reach the users of another guard:

```ts
handle(_ctx: HttpContext, next: Next<{}>) {
  // Users of a package's guard see nothing of the app's.
  if (!this.#auth.ownsRoute()) return next();
  this.#shared.share('auth', async () => {
    const user = this.#auth.ownsRoute() ? await this.#auth.user() : undefined;
    return { user: user ? { name: user.name } : null };
  });
  return next();
}
```

A page of a package that carries none of its guard's middleware has no guard, so the app's `Auth` calls it the app's. Put the guard's
`guest()` or `authenticate()` on every page of the package. A page that serves guests and signed-in users alike can carry neither, and a
route judged only by a policy of the package has no guard either: the app counts both as its own. `ownsRoute()` cannot tell such a page from the app's, so the app keeps its own check for its path where it must not share its props, and the page's controller takes the guard's `Auth`.

### Using the app's users instead

A package can run in two modes. In the first it serves users of its own: a page editor that ships its staff table and defines a guard
for it, made like `OfficeGuard` above (the `EditorGuard` below is that, with an `EditorUser` and an `EditorConfig` of the package's own).
In the second it serves the app's users, for an app that already has people who may edit pages. The package writes its policies,
controllers and routes once and lets the app choose the mode at boot, with a guard slot:

```ts title="editor/src/slot.ts"
import { defineGuardSlot } from '@marmeon/auth';
import type { EditorUser } from './EditorUser.ts';

export const EditorSlot = defineGuardSlot<EditorUser>('editor');
```

`EditorUser` is the least the package needs of a user, such as `{ id: number; name: string }`. The slot's name names no session key,
cookie or table, and two packages may use the same name, but it is also the `slot` of a queued payload and a part of the names of the slot's queued events
(`slot.editor.auth.signed-in`): two slots of one name collide when both have a queued listener of the same event ([events of a guard slot](#events-of-a-guard-slot)). The package binds the slot once, in the `register()`
or `boot()` of its service provider, to a guard of its own or to `'web'`, the app's users. The container is the app's, never a
request's scope:

```ts title="editor/src/EditorServiceProvider.ts"
import type { Container, ServiceProvider } from '@marmeon/core';
import { EditorConfig } from './config.ts';
import { EditorGuard } from './guard.ts';
import { EditorSlot } from './slot.ts';

export class EditorServiceProvider implements ServiceProvider {
  static config = [EditorConfig];

  register(container: Container): void {
    EditorGuard.register(container);
    EditorSlot.bind(container, container.make(EditorConfig).ownUsers ? EditorGuard : 'web');
  }
}
```

Everything else names the slot and follows the binding:

- A policy names the slot with `static guard = EditorSlot` and judges the bound mode's users: the editors' table in the first mode,
  the signed-in app user (or the API token's user on a route behind `authenticate('api')`) in the second. Asked by a middleware before `authenticate('api')` in the
  route's list, it answers no. Its abilities take an `EditorUser`.
  [Policies of a guard](authorization.md#policies-of-a-guard) has the two rules that say which policy may decide on which route.
- A controller takes `EditorSlot.Auth`: the guard's `Auth` in the first mode, the app's `Auth` in the second, typed with `EditorUser`.
- `EditorSlot.Settings` is [the guard's `Settings`](#reading-a-guards-settings) in the first mode. In the second it holds the app's `AUTH_*`
  values in the same nine-key shape, with `APP_NAME` as `twoFactorIssuer`. It is a frozen copy in both.
- `EditorSlot.authenticate()`, `guest()` and `confirmedPassword()` hand each request to the middleware of the bound guard, with the same
  options as the guard's own. `authenticate()` and `guest()` name the route's guard before the first middleware runs: the guard's name in
  the first mode, `web` in the second. A middleware of another guard on such a route is error [A9](errors.md#server-error-codes) at the start.
- The routes you name stay required options, because the package knows the names of its routes: `loginRoute`, `homeRoute`,
  `confirmRoute`, and `setup` and `verify` for the two-factor middleware. In the second mode they name the app's pages, or pages of the
  package in front of the app's sign-in.

```ts title="editor/src/routes.ts"
import { can } from '@marmeon/auth';
import { defineRoutes } from '@marmeon/http';
import { UpdatePage } from './controllers/UpdatePage.ts';
import { PagePolicy } from './policies/PagePolicy.ts';
import { PageRepository } from './PageRepository.ts';
import { EditorSlot } from './slot.ts';

export default defineRoutes((Route) => {
  const editors = Route.middleware(EditorSlot.authenticate({ loginRoute: 'editor.login' }));
  editors.bind('page', PageRepository).authorize(can(PagePolicy, 'edit', 'page')).put('/pages/:page', UpdatePage);
});
```

```ts title="editor/src/policies/PagePolicy.ts"
import type { EditorUser } from '../EditorUser.ts';
import type { Page } from '../Page.ts';
import { EditorSlot } from '../slot.ts';

export class PagePolicy {
  static readonly guard = EditorSlot;

  edit(user: EditorUser, page: Page) {
    return page.editorId === user.id;
  }
}
```

A class takes the slot's settings in its constructor, as with `OfficeSettings` above, and never asks which mode it runs in. Add a type alias and a
constant beside the slot:

```ts title="editor/src/slot.ts"
import { defineGuardSlot, type EffectiveGuardSettings } from '@marmeon/auth';
import type { EditorUser } from './EditorUser.ts';

export const EditorSlot = defineGuardSlot<EditorUser>('editor');

export type EditorSettings = EffectiveGuardSettings;
export const EditorSettings = EditorSlot.Settings;
```

Unlike `EditorSlot.Auth`, the settings need no request, so a singleton, a job or a command reads them too. Read them from `boot()` on. A package
that binds its slot in its own `boot()` reads them after that.

A package that wants two-factor authentication defines its slot with `defineGuardSlot<EditorUser>('editor', { twoFactor: true })`. Only that
slot has `twoFactor()` and `confirmedSecondFactor()`, and it can be bound to `'web'` or to a guard defined with `twoFactor` only: the
types refuse another guard, and `bind()` throws error A8 for one that slips through.

Keep the slot's user type small. `bind()` checks at compile time that a guard's users have everything `EditorUser` has, but it cannot check
`'web'`: the app's user may lack a field the package reads. Put rights the app decides, such as roles, behind a service the app binds, and
let the package ask that service for the id of the `EditorUser`.

The two modes are two sets of accounts with their own ids. An installation that has data does not switch from one mode to the other, and
package code never hands a row of its own table to `EditorSlot.Auth.signIn()`: in the second mode that signs the id in as an app user.
Own login pages belong to the first mode only; a package in the second mode sends people to the app's sign-in.

The modes differ in one place. In the first, `EditorSlot.confirmedPassword()` needs the guard's `authenticate()` before it and refuses
with error A9 otherwise. In the second it is the app's `confirmedPassword()`, whose prerequisites stand without `authenticate()` on purpose.
Used before `authenticate()`, it finds no sign-in time to count from, so the request fails with 423 or a redirect, and with `afterAuthorize` it does so at once, ahead of the bindings and checks.

A slot forwards `authenticate()`, `guest()` and `confirmedPassword()` (with its `afterAuthorize` option), and with `twoFactor: true` also `twoFactor()` and
`confirmedSecondFactor()`, and no other middleware. Its services are `Auth` and `Settings`, and nothing else. `returnToReferer` (on `authenticate()`, `confirmedPassword()`, `twoFactor()` and
`confirmedSecondFactor()`) and `afterAuthorize` refuse a value that is no boolean at the call. `throttle()`, `PasswordBroker` and `AccountSessions` stay with the guard: a package that
runs in both modes takes them from the guard in the first mode and from the app in the second.

A slot nobody bound has no default. The gate, `EditorSlot.Auth`, `EditorSlot.Settings` and the slot's middleware all refuse it with error
[A8](errors.md#server-error-codes), and so does a slot bound to a guard that no provider registered: the boot stops on a binding made by the time the auth provider boots. A provider may bind later, in its own `boot()`, but it registers the guard in its `register()`: a guard registered after the auth provider has booted is error A8 too. A late binding to a guard nobody registered is not refused at that point: `EditorSlot.Auth`, `EditorSlot.Settings` and the gate check the guard each time they are used (A8), and the start does for routes that use the slot's middleware. A route that uses a slot
nobody bound stops the start with A8, and the start runs after every provider has booted. `EditorSlot.Settings` never answers with the app's values or the defaults for a slot like that.
[`marmeon check`](check.md#the-app-checks) registers the app without booting it, so it cannot know a slot a provider binds in `boot()`: it leaves
out a slot that is not bound yet, or bound to a guard nobody has registered yet, and still reports everything else in the route's list. The start also asks the bound
guard for each slot middleware on a route, so options it refuses are error A8 at the start and never a 500 per request. A slot that no route uses and
nothing resolves is noticed at its first use only, except a slot that has listeners: the start refuses it with A8, as `marmeon check` reports it ([events of a guard slot](#events-of-a-guard-slot)).

### Events of a guard slot

A slot has the events of a guard too: `EditorSlot.events.<Name>`, one class for each event [a guard raises](#events-of-a-guard). They follow the binding, so you list one listener
for both modes, in the app's module, as for a guard. The package exports `EditorSlot` for you to import, and says in its own documentation which events you may listen to:

```ts title="modules/editor-audit/index.ts"
import { defineModule, listen } from '@marmeon/core';
import { EditorSlot } from '@acme/marmeon-editor';
import { RecordEditorSignIn } from './listeners/RecordEditorSignIn.ts';

export default defineModule({ name: 'editor-audit', listeners: [listen(EditorSlot.events.SignedIn, RecordEditorSignIn)] });
```

The classes exist as soon as the package defines the slot, so a module can list them whatever the order of the providers, and a queued listener is registered the usual way. The queued ones are named
after the slot, `slot.editor.auth.signed-in`, and the slot's name is the `slot` of their payload. What the slot hears is read when an event is dispatched, from the binding the package made by then.
The target's own event comes first (the app's `SignedIn`, or `OfficeGuard.events.SignedIn`), then the slot's, once for each slot bound to that target, in the order the slots were bound. The slot's event
is extra and never replaces the target's, and a listener of the target that throws stops the dispatch before the slot's event, as for any event.

A slot nobody bound gets no event and never falls back to the app's users, so a listener of its events would stay silent. A slot with listeners must always be bound, to `'web'` or to a guard some provider registered: a listener is not tied to a route, so the start asks for it after every provider has booted and refuses it with [A8](errors.md#server-error-codes), naming the slot and the listeners. [`marmeon check`](check.md#the-app-checks) reports the same finding.

The event carries `guard`, the mode it happened in: `'web'` for the app's users, otherwise the bound guard's name. A queued listener gets `guard` and `slot` in its payload next to the fields
of the app's. The two modes are two sets of accounts, so record `(guard, userId)` together and never `userId` alone: the same id in the guard's table and the app's is two accounts. A queued listener reads the users of
the mode its payload's `guard` names. The payload keeps the `guard` it was queued with, so a job that was queued before the installation switched modes still names its old mode (an installation that has data
does not switch, see [using the app's users instead](#using-the-apps-users-instead)). The types keep the app's, a guard's and a slot's classes apart: a listener written for one of them does not compile on
another's, and that holds for queued listeners too. They do not tell two slots apart, nor two guards whose users have the same shape; the classes differ at run time.

When the slot is bound to `'web'`, its events cover every app user, customers included: a sign-in carries the address and the browser. Listing a slot listener is your choice, so when you want editors only, filter what it does through the
package's access service (the one that tells whether an id is an editor). A slot nobody bound dispatches nothing, and never falls back to the app's users. Two slots of one name that both have a queued listener of
the same event share its queue name, which stops the start with error [Q4](errors.md#server-error-codes).

A slot has the guard's set: `SignedIn`, `SignedOut`, `SignInFailed`, `SignInLockedOut`, `PasswordChanged`, `PasswordReset`, `RememberTokenReused`, the five two-factor events
and the four passkey events. The constructor of a slot's class takes the mode first (`new EditorSlot.events.SignedOut('web', user)`), which is for tests, and throws a `TypeError` for a mode that is neither `'web'` nor a guard's name.

### Operator commands for a guard of a package

`auth:end-sessions` and `auth:reset-two-factor` act on the app's users, unless `--guard` names a guard:

```sh
marmeon auth:end-sessions ada@example.com --guard=office --force
marmeon auth:reset-two-factor ada@example.com --guard=office --force
```

With `--guard=office` the guard's `UserProvider` finds the account, and everything happens in the guard's tables. The account of the app with the
same address stays as it was. `--guard=web` is the app's own guard, the same as no option. The commands take one identifier and one `--guard`: a
second argument (a guard's name typed without `--guard=`) or a second `--guard` is refused. A name that no registered guard has, in any other spelling
or case, is refused with exit code 1 and the list of names, and nothing is changed. No command falls back to the app.

The commands find the guards when they run, so an app whose only users belong to a guard needs no `UserProvider` of its own for them.
`auth:end-sessions --guard=office` revokes the guard's API tokens when the guard is defined with `accessTokens: true` (`--keep-api-tokens` keeps them, and the output says so),
and never touches the app's. A guard without the option has none, and the output says nothing of tokens.
`auth:reset-two-factor --guard=office` removes the authenticator, the passkeys and the recovery codes of the guard together, and dispatches the guard's own
`TwoFactorDisabled` (`OfficeGuard.events.TwoFactorDisabled`, `via: 'operator'`), never the app's: a listener of the app would act on the app's user of the same id.

`auth:prune-tokens` takes the guards along. Without the option it prunes the app and then every guard, each with its own tables, and prints a line for
each guard. A guard's reset links and sign-ins are judged by the guard's settings, except for the idle time, which is the session's and shared with the
app. For a guard defined with `accessTokens: true` the line counts the guard's expired API tokens too (`--hours` applies as for the app's), on the guard's own table. An app whose only users belong to package guards, so that it has no `UserProvider` of its own, is skipped, and the output says so. `--guard=web` prunes the app alone and `--guard=office` the guard alone.

`auth:end-all-sessions` is the app's command. `--guard=web` is accepted, and a package guard is refused, since a guard has no `endEveryone()` yet.

### Testing as a guard of a package

`actingAs()` takes the guard in its `guard` option and signs the user in to that guard alone:

```ts
const app = await createTestApp(application, { database: 'refresh' });
// `ada` is a user of the guard, found in the guard's own table.
await app.actingAs(ada, { guard: OfficeGuard }).get('/office').assertOk();
await app.actingAs(ada, { guard: OfficeGuard }).get('/account').assertRedirect('/login');
```

The session holds the guard's keys and nothing of the app's, so the routes of the app see nobody, and an app user with the same id does not
open the guard's routes. Without `guard`, `actingAs()` signs in the app's user, and a user of the guard needs the option. The user must exist in
the guard's own table, or the request fails. A guard that no provider registered, and a value that is not a guard, fail the request too.
The user's type has to be the guard's user type, which the compiler checks. A later session `actingAs()` on a view replaces the earlier session sign-in, so one view
signs in to one guard; a token (`{ guard: 'api' }` or `token`) stays beside it.

A guard defined with `twoFactor` counts an account that has a factor in the guard's tables as having proven it, as the app's `actingAs()` does. An account without a factor has no
proof: `confirmedSecondFactor()` lets it through and `twoFactor()` sends it to set one up. `twoFactorAt` and `confirmedAt` date what the session proved, in the app's time, so that a test can
reach the middleware that asks for them. `confirmedAt` is when the password was last confirmed, which `confirmedPassword()` and the methods that
start a factor read, and the sign-in is dated with it. A `confirmedAt` older than the session's lifetime, or more than a minute later than now, opens no window. Both take a `Date`:

```ts
const now = new Date(app.clock.now());
const stale = new Date(now.getTime() - 3_600_000);
await app.actingAs(ada, { guard: OfficeGuard, confirmedAt: now }).get('/office/security').assertOk();
await app.actingAs(ada, { guard: OfficeGuard, twoFactorAt: stale }).get('/office/factors').assertRedirect('/office/verify');
```

A guard slot works the same way: `actingAs(user, { guard: EditorSlot })` signs in as a user of the guard the package bound the slot to, or of the
app when it bound `'web'`. A slot nobody bound fails the request, and `cookieNames()`, with error [A8](errors.md#server-error-codes).

A guard defined with `accessTokens: true` takes `token` instead of a session: `actingAs(user, { guard, token })` sends a real token of the guard, made by
the guard's own store, in the `Authorization` header. `abilities` lists what it grants and defaults to `['*']`.

```ts
// Routes of the app under test: `/office/api/me` needs no ability, `/office/api/write` needs `office:write`.
const byToken = Route.authorize(everyone).middleware(OfficeGuard.authenticateToken());

byToken.get('/office/api/me', Me);
byToken.middleware(OfficeGuard.abilities('office:write')).post('/office/api/write', Write);
```

```ts
const acting = app.actingAs(ada, { guard: OfficeGuard, token: { abilities: ['office:read'] } });
await acting.get('/office/api/me').assertOk();
await acting.post('/office/api/write').assertForbidden();
await app.actingAs(ada, { guard: OfficeGuard, token: {} }).post('/office/api/write').assertOk();
```

Only that guard's `authenticateToken()` takes the token. The app's token routes (behind `authenticate('api')`) and another guard's answer 401, and the session routes of the guard
see nobody. A guard defined without `accessTokens: true`, a slot and a guard that no provider registered fail the request. `token` needs `guard`, takes
no `twoFactorAt` or `confirmedAt`, and a later `actingAs()` with a token replaces the earlier one.

A guard has its own session keys, so the app's `assertAuthenticated()` and `assertGuest()` read the app's sign-in only: after a guard's sign-out,
`assertGuest()` without options passes whether or not the guard's user is still signed in. Name the guard in the assertion:

```ts
await app.actingAs(ada, { guard: OfficeGuard }).post('/office/logout').assertGuest({ guard: OfficeGuard });
await app.actingAs(ada, { guard: OfficeGuard }).get('/office').assertAuthenticated(ada, { guard: OfficeGuard });
```

A slot works there too, and a `guard` that is `undefined` throws instead of asking about the app.

`authenticatedSession(container, user, guard)` and `cookieNames(app, guard)` from `@marmeon/auth/testing` take the guard the same way. `cookieNames()`
names the guard's remember-me cookie; the session cookie is the one every guard shares.

### What a package guard does not have

A guard has API tokens only when it is defined with `accessTokens: true` ([API tokens of a guard](#api-tokens-of-a-guard)): without the option there is no store, no token middleware and no table. It has no change of address and no e-mail confirmation, and its streams are not part of the live package's
audience. Two-factor authentication is there when the guard is defined with `twoFactor` ([for a guard of a package](two-factor-authentication.md#for-a-guard-of-a-package)); passkeys are there when it is defined with `passkeys` as well ([for a guard of a package](passkeys.md#for-a-guard-of-a-package)). A service that ends a guard's sessions
(`end()`) never touches the app's `sessions` rows, tokens or links: it ends the guard's own sign-ins, replaces the account's
session key and announces the account's end, which closes none of the guard's streams, since they are not part of the audience. Ending the sessions of every account of a guard
(`endEveryone()`) is not available yet: the guard's `AccountSessions` has no such method, and calling it anyway throws.

Two things stay with you. The framework cannot see whether the `UserProvider` of a package reads a table of its own, so a
provider that reads the app's table gives up every guarantee above. And it does not compare the stores of your own with the guard's
table names.

> [!WARNING]
> The app's `Auth`, `EmailVerification` and `EmailChange` still act for the app's users when a controller of the package asks for them.
> A controller of the package takes the guard's services and nothing else.

## What your app implements

Most apps implement one contract: the `UserProvider`, which the starter kit's `UserRepository` already is. The rest ship with
the package and keep their rows in the database. Each of them is a contract you can bind your own implementation under, for rows in
another place:

| Contract | Kind | Required members | Default | If a member is missing |
| --- | --- | --- | --- | --- |
| `UserProvider` (`@marmeon/auth`) | Interface | `findById`, `findForSignIn`, `updatePasswordHash`, `updateSessionKey`, `updateEverySessionKey` (both finders return `Credentials` with `sessionKey`) | None: the app binds one. The starter kit's `UserRepository` delegates the last three to `credentialWriter()`. | Does not compile. In JavaScript or through a cast, a missing `updateSessionKey` or `updateEverySessionKey` is error A5 when needed; any other member is a plain `TypeError`. |
| `Hasher` (`@marmeon/auth`) | Interface | `make`, `verify`, `needsRehash`, `dummyVerify`, `failureFloorMs` | `PasswordHasher` (Argon2id by default), bound by the package. | Does not compile. In JavaScript, error A6 at the first sign-in without `failureFloorMs`, or when it answers anything but a finite number of milliseconds, 0 or more. |
| `SignInStore` (`@marmeon/auth`) | Abstract class | `create`, `seen`, `list`, `end`, `endAll`, `endEveryone`, `prune`, `issueToken`, `dropToken`, `consume`, `remembered`, `forgetToken`, `rebind` | `DatabaseSignIns` on `sign_ins`, once the app has a `UserProvider`. | Does not compile. In JavaScript, error A6 for `endAll`, `dropToken` or `endEveryone`, before anything is ended. |
| `PasswordResetTokenStore` (`@marmeon/auth`) | Abstract class | `create`, `consume`, `forget`, `prune`, `forgetEveryone` | `DatabasePasswordResetTokens` on `password_reset_tokens`. | Does not compile. In JavaScript, error A6 for `forgetEveryone`. |
| `AccessTokenStore` (`@marmeon/auth`) | Abstract class | `create`, `find`, `touch`, `list`, `revoke`, `revokeAll`, `prune`, `revokeEveryone` | `DatabaseAccessTokens` on `personal_access_tokens`. | Does not compile. In JavaScript, error A6 for `revokeEveryone`. |
| `EmailChangeStore` (`@marmeon/auth`) | Abstract class | `create`, `pending`, `waiting`, `claim`, `forget`, `prune`, `forgetEveryone` | None: the app binds one, `container.singleton(EmailChangeStore, DatabaseEmailChanges)` for the default on `email_changes`. | Does not compile. In JavaScript, error A6 for `forget` and `forgetEveryone`, before anything is written or ended. |
| `TwoFactorState` (`@marmeon/auth`) | Abstract class | `factors`, `enabledSince`, `removeAll` | `NoTwoFactorState`: nobody has a second factor. The starter kit binds `TwoFactorStore` (on `two_factor_authentications` with `two_factor_recovery_codes`) and the passkeys. | Does not compile. In JavaScript, error A6 when `combineFactors()` is called, before a password reset spends its token, or before `AccountSessions.forget()` writes anything. |
| `SessionStore` (`@marmeon/session`) | Abstract class | `read`, `write`, `destroy`, `gc` (`destroyUser` is optional) | The store of `SESSION_DRIVER`: `file`, `database`, `redis` or `memory`. | Does not compile. |

The A5 and A6 errors are listed under [error codes](errors.md#server-error-codes). `TwoFactorStore` and `PasskeyStore` are
implementations, not contracts: you bind them, you do not extend them. Their write methods are not API: change a user's factors through `TwoFactor` and `Passkeys`, which check the password, end the other sessions and dispatch the events. The drivers of cache, queue and storage are interfaces of
their own packages.

Whether a member is required or optional follows from one question, [whether it is security-relevant](#security-relevant-members):
a member that is never has a default.

### For your own user provider

A `UserProvider` implements every method of the table. `findById()` and `findForSignIn()` both return the `sessionKey`, and
`updatePasswordHash()` answers with a boolean. A provider that still has the old name `findForLogin()` stops the app at its start with an A5 error that names `findForSignIn()`; the signature is the same. The other three decide whether a session survives, so the package writes them for
you: `credentialWriter(db, { table })` returns them for a table with the columns `id`, `password`, `session_key` and `updated_at`
(`table` defaults to `'users'` and must be a plain lower-case name, or it throws a `TypeError`). It takes the `this.db` of either
[`Repository`](query-builder.md#in-a-repository). The table is not checked against a module's boundary. Delegate to it, as the starter kit's `UserRepository` does. The kit
keeps the default table; a repository of your own passes its table, which `Repository.table` gives (it is public):

```ts
import { credentialWriter } from '@marmeon/auth';

updatePasswordHash(id: number, hash: PasswordHash, options?: { expected?: PasswordHash; sessionKey?: string; expectedSessionKey?: string | null }) {
  return credentialWriter(this.db, { table: this.table }).updatePasswordHash(id, hash, options);
}
updateSessionKey(id: number, key: string, expected: string | null | undefined) {
  return credentialWriter(this.db, { table: this.table }).updateSessionKey(id, key, expected);
}
updateEverySessionKey(key: string) {
  return credentialWriter(this.db, { table: this.table }).updateEverySessionKey(key);
}
```

A `UserProvider` of a [guard of a package](#guards-of-a-package) has its own user type. Name it and pass the package's table: `credentialWriter<OfficeUser>(this.db, { table: this.table })`. The ids it takes and the `sampleId` it returns are then that user's ids. Naming the user type without a table does not compile.

Pass the repository's own connection (`this.db`): it follows an enclosing transaction, which keeps a new password, its session key and
the revoked tokens in one unit. A fix to the statements reaches you with an update of `@marmeon/auth`; the copy in your repository does
not. Write them yourself only when the columns differ; `updateEverySessionKey()` for comparison:

```ts
async updateEverySessionKey(key: string): Promise<{ accounts: number; sampleId: number | undefined }> {
  const result = await this.db.updateTable('users').set({ session_key: key }).executeTakeFirst(); // one UPDATE, no WHERE
  const accounts = Number(result.numUpdatedRows);
  const sample = accounts > 0 ? await this.db.selectFrom('users').select('id').where(sql<boolean>`session_key = ${key}`).limit(1).executeTakeFirst() : undefined;
  return { accounts, sampleId: sample?.id };
}
```

It is one statement and has no `WHERE`: no tenant or soft-delete scope, since a sample cannot reveal an account the statement
skipped. Return how many rows it wrote (a whole number, 0 or more) and the id of one account it wrote (`sampleId`, which an empty table cannot give). The
framework refuses a count that is not a whole number, but it cannot tell a true `0` from a statement that wrote nothing. Do not
touch `updated_at`: no account changed.

At run time the framework checks only what it can: that `updatePasswordHash()` and `updateSessionKey()` answer with a boolean, that
`findById()` hands a new key back, and that `updateEverySessionKey()` counts and names an account. It cannot tell a provider that
ignores `expected` or `expectedSessionKey` and answers `true` from a correct one. Those compare-and-sets are yours when you write the
statements: test them in your app (a write over a stale `expected` or `expectedSessionKey` must return `false` and leave the row
alone).

### Your own stores

The stores in the table are abstract classes. The class is the contract and the key you bind it under:
`container.singleton(AccessTokenStore, YourTokens)` and a constructor that asks for an `AccessTokenStore` work as with any other key.
Building the abstract class itself, which is what an unbound key amounts to, fails with K1 and the line
`AccessTokenStore is abstract: bind a store with container.singleton(AccessTokenStore, YourStore)`.
A store of your own extends the class, calls `super()` and implements every abstract method:
```ts
import { AccessTokenStore } from '@marmeon/auth';

export class RedisAccessTokens extends AccessTokenStore {
  readonly #redis: Redis;

  constructor(redis: Redis) {
    super();
    this.#redis = redis;
  }

  async revokeEveryone(): Promise<number> {
    // …
  }

  // create, find, touch, list, revoke, revokeAll and prune as well
}
```

A class that only `implements` the contract, and an object literal, do not compile: the class carries a private mark that only a
subclass has. That is deliberate. A member added after 1.0 comes with a default in the class, so a store that extends it keeps working;
a structural copy would break at the first call of the new member.

Extend the classes of the framework only where they are abstract. The stores it ships (`DatabaseSignIns`, `DatabaseAccessTokens`,
`DatabasePasswordResetTokens`, `DatabaseEmailChanges`, `TwoFactorStore`, `PasskeyStore` and the session stores) are implementations, and an override of one of
their methods can break the guarantee of another: a store of your own extends the base class, never a `Database…` store.

The ids these stores take are `AuthUserId`, the type of `id` in your [`AuthTypes`](#the-user-type-and-where-users-come-from) user: a
number if your users have a number, a string for UUIDs.

The call that [ends every session of every account](#ending-every-session-of-every-account) needs `SignInStore.endEveryone()`,
and `PasswordResetTokenStore.forgetEveryone()` and `AccessTokenStore.revokeEveryone()` unless you pass `--keep-reset-tokens` or
`--keep-api-tokens`. Each deletes every row in one statement and returns how many. The call refuses with error A6 before it changes
anything when a store lacks its method.

`EmailChangeStore` is opt-in: the package binds none, and an app without a change of address needs nothing. Once one is bound, a new
password (a change or a reset), `AccountSessions.end()` and `AccountSessions.endEveryone()` drop the pending changes of the account (of
every account), so that a link a thief asked for does not outlive them; they need `forget()` and `forgetEveryone()` for it and refuse with
error A6 when the store lacks one. `create()` takes the session key the asking session was checked against and stores the change only while that key is still the account's,
in one statement (on MySQL, one transaction), so a request that runs next to a new password cannot leave a change behind; it answers `undefined` when the key has
changed. The key is kept in the row, and `claim()` uses the change only while the account still holds it, so a link ends when the key is replaced by anything, such as signing out the other devices. A change asked under `null` is stored only for an account that has no key, and never applies: a store of your own does the same. `DatabaseEmailChanges` depends on the `id` and `session_key` columns of the `users` table: it reads the key there when it stores a change and again when it uses one up, and a change of an account that is gone cannot be used. For another table pass `{ usersTable }` (a plain lower-case name), which needs a factory binding: `container.singleton(EmailChangeStore, (c) => new DatabaseEmailChanges(c.make(Connections), c.make(Clock), { usersTable: 'accounts' }))`. `claim()` uses a change up in one statement (on MySQL, one transaction) and answers `undefined` for a token that is malformed,
unknown, used, expired or another account's. `marmeon auth:prune-tokens` also deletes the expired changes.

A `SessionStore` follows the same rules; see [a store of your own](session.md#a-store-of-your-own).

### Security-relevant members

Every member that is security-relevant is `abstract` and never gets a default, not after 1.0 either. A member counts as
security-relevant if at least one of these holds:

1. **It ends or checks a proof.** It ends, revokes, deletes or checks a proof (a session, a sign-in, a remember-me, reset or API token, a
   factor, a recovery code, a passkey) or decides whether one is still valid (`consume`, `find`, `factors`, `destroy`).
2. **It handles a secret or a binding.** It writes, reads or compares secret material, or the state a fingerprint or a proof is built
   from (a hash, a validator, a fingerprint, a session key, the count of failed attempts).
3. **A guarantee rests on its atomicity.** A caller bases a security property on its being atomic, a compare-and-set or read-after-write.
4. **A default that does nothing would fail open.** A default that does nothing or answers the empty value (`0`, `[]`, `undefined`,
   `true`, `false`) would make the app accept what it refuses otherwise, keep alive what it ends otherwise, skip a limit or a factor, or
   hide a way in from the account's owner that the owner could otherwise see and end. So `SignInStore.list` is security-relevant: a
   `[]` would hide every browser the owner is signed in on.

When in doubt, a member is security-relevant. What is none of these is display metadata (a device name, "last seen"), statistics,
tidying up rows that are no longer valid and could not become valid again through any setting, and hints for performance.
`SessionStore.destroyUser` is the one optional member today: a session it would leave standing ends at its next request anyway,
because the guard finds no user or a changed fingerprint.

A security-relevant member arrives after 1.0 only as a [security hardening](releases.md#what-is-public-api) (which may break in a
minor version and has its own entry in `UPGRADING.md`) or in a major version. Any other new member arrives as a method with a default.
`UserProvider` and `Hasher` are interfaces; a security-relevant member is added to them the same way, and any other member is
optional, with the behaviour when it is missing documented.

## The tables of the stores

The default stores keep their rows in `sign_ins` (with the remember-me tokens), `password_reset_tokens`, `personal_access_tokens`,
`two_factor_authentications` with `two_factor_recovery_codes` and `passkeys`, and `email_changes` once the app binds the `DatabaseEmailChanges`
(one row per account that asked for a new address and has not confirmed it, the link's token only as a `secret()` SHA-256 hash; `users`
never holds an address its owner has not confirmed, so no other module reads one). `SIGN_INS_TABLE`, `PASSWORD_RESET_TABLE` and `EMAIL_CHANGES_TABLE` of `@marmeon/auth` name three of them, for a query or a test of your own. The starter kit's migrations create them. `users` is your
app's own table. Column marks stay with the tables: the hashes, the validators and the authenticator's secret are `secret()`
columns, so `selectAll()` and relations never return them.

`/up/ready` is red until every table of a store the app uses has the columns the store needs, and says which command to
run. A table counts as used when its store is the database one: the sign-ins, the reset links and
the API tokens once the app has a `UserProvider`, the change-of-address links when the app binds `DatabaseEmailChanges`, the second factor when `TwoFactorState` is
or contains the `TwoFactorStore`, and the passkeys with the `PasskeyServiceProvider`. A store of your own keeps its own table, and
readiness waits for none of ours: an app that wants no reset links or no API tokens binds a store of its own for them
(`container.singleton(AccessTokenStore, MyTokens)`), because with a `UserProvider` the default stores count as used. Readiness is also red
while a column that holds a secret (`token_hash`, `validator_hash`, `secret`, `code_hash`) is left without its `secret()` mark by the migrations.

From 0.3 there is no automatic way to the tables of the starter kit and to `sign_ins`; see the [upgrade guide](../UPGRADING.md).

### Inside a transaction of your own

`EmailChange.request()`, `TwoFactor.begin()`, `TwoFactor.confirm()`, `TwoFactor.regenerateRecoveryCodes()`, `Passkeys.register()` and
[`SocialAccounts.link()`](oauth.md#linking-and-unlinking) store something for the signed-in account. On every driver, they throw inside
`connections.transaction()` or a repository's `transaction()`, on any connection. They throw before they check a password, count an attempt
or take a challenge. Their check that the session still stands holds only in a transaction of their own. Inside yours it could read an
older snapshot, and the second check, which all of them but `EmailChange.request()` make after the commit, would run before your commit: a
session that ends in between would keep what was stored.

Call them before your transaction or after it, or from [`afterCommit()`](transactions.md#after-the-commit). `afterCommit()` does not hand
back what its callback returns, so handle the `Result`, and show or keep the recovery codes, inside the callback. A listener that runs
during the dispatch is in the transaction of the code that dispatches, so the same holds for it. `EmailChange.confirm()` takes no claim
and joins your transaction. `TwoFactor.challenge()` and `TwoFactor.stepUp()` take no claim either and are not refused; [MySQL](#mysql) says
what a recovery code locks there. `Passkeys.signIn()` and `Passkeys.confirm()` write the stored session, and so do `TwoFactor.challenge()` and
`TwoFactor.stepUp()` with a passkey. With `SESSION_DRIVER=database` on the SQLite file that your transaction holds, they throw
([the database driver](session.md#the-database-driver)). Everywhere else the write goes through, and a rollback does not bring the
challenge back. The exception is a transaction that has changed or locked the row of this session in `sessions`: the call then waits for
your transaction, and your transaction for the call. A transaction that you begin with Kysely's `db.transaction()` or `db.startTransaction()` is not
seen, also not through a repository bound to it with `using(trx)`, and the call does not join it; on SQLite the call then
[waits forever](transactions.md#transactions-you-control-yourself). In a test,
`database: 'refresh'` does not count as a transaction of yours ([how the database is reset](database-testing.md#how-the-database-is-reset)).

[`SocialAccounts.signIn()`](oauth.md#signing-users-in) takes no claim and throws in the same places for another reason: its check that the
account still exists and has the address holds only after a commit of its own. Call it before your transaction or after it, too.
[`SocialAccounts.confirm()`](oauth.md#opening-the-confirmation-window) joins your transaction.

`checkPassword()` works inside your transaction, but at `REPEATABLE READ`, MySQL's default, or `SERIALIZABLE` it may read a snapshot from before
a password reset. It then checks the old password, never the new one, and accepts a right old one. Call it before your transaction.
`TwoFactor.disable()`, `Passkeys.remove()` and `Passkeys.release()` check the password with it and do not refuse a transaction: at those
isolation levels, call them outside one.

### MySQL

Select MySQL with `DB_DRIVER=mysql` ([MySQL](database.md#mysql)); this is how the stores work on it. MariaDB is not supported ([D28](errors.md#server-error-codes)). Every store of this page runs on it, with the same guarantees as on Postgres: a link, a code or a sign-in is used once, however many requests present it, and a session that ended stores nothing.

- MySQL has no `RETURNING`. Ending the sign-ins of an account after a copied remember-me cookie locks the account's rows, then deletes exactly those, in one transaction: of several requests that replay the cookie, the one that deleted the row the cookie belongs to reports the theft. A new API token is read back by the hash of its secret, which is unique, in the transaction that stored it.
- Ending the sign-ins of an account, all of them or all but one, goes through `endAll()` or the revocation after a copied cookie. A new password, `AccountSessions.end()`, `AccountSessions.forget()` and signing out other devices call `endAll()`; inside your transaction, `forget()` joins it. It locks the account's rows through the index on `user_id`, then deletes them one by one by primary key, in one transaction; a sign-in that stays is locked, not deleted. One `DELETE … WHERE user_id = ?` can scan the whole table when the account owns most of its rows. At `REPEATABLE READ` or `SERIALIZABLE` it then holds rows of other accounts until the transaction ends; at `READ COMMITTED` InnoDB releases the rows that do not match. Your transactions on MySQL run at `REPEATABLE READ` unless you chose another level. Inside a `REPEATABLE READ` or `SERIALIZABLE` transaction of yours, the gaps next to the account's entries in that index stay locked until your transaction ends.
- Revoking every API token of an account (`revokeAll()`) works the same way as ending its sign-ins, through the index on `user_id` that the foreign key of the kit's migration gives the table. A table without an index on `user_id` is scanned whole, and at `REPEATABLE READ` or `SERIALIZABLE` it then holds rows of other accounts until the transaction ends. `revokeAll()` runs again after a deadlock only where it opens its own transaction (`AccountSessions.end()`, or a call outside any transaction); inside a new password's transaction or one of yours the deadlock error goes to the caller.
- Deleting the recovery codes of an account (new codes, removing the last factor) works the same way as ending its sign-ins: it locks them through the unique index on `(user_id, code_hash)` in that index's order and deletes them one by one by id. That holds with the unique index of the kit's migration; a table without an index that starts with `user_id` is scanned whole, and at `REPEATABLE READ` or `SERIALIZABLE` it then holds rows of other accounts until the transaction ends. Without such an index, calls that store new codes for different accounts also wait for each other, and one can end in a deadlock error. Inside a `REPEATABLE READ` or `SERIALIZABLE` transaction of yours, the gaps next to the account's entries in that index stay locked until your transaction ends. The deletes run again after a deadlock where the store opens its own transaction, that is when you call it outside any transaction, and in the claims of `TwoFactor.begin()`, `TwoFactor.confirm()`, `TwoFactor.regenerateRecoveryCodes()` and `Passkeys.register()`, which run again as a whole. In a new password's transaction and in a transaction of yours the deadlock error goes to the caller. After it stores new codes, the store looks once more for codes of the account that are not among them, and deletes them. So when two requests store new codes for one account at once, only the codes of one of them stay.
- Spending a recovery code (`challenge()` and `stepUp()` with `recoveryCode`) locks the account's codes through the same index, in the same order, then marks the code and counts the ones left, in one transaction. Outside a transaction of yours, a deadlock runs the spend again, up to three times in all; a lock wait that times out, or a count that fails for another reason, leaves the code unspent. Inside a transaction of yours the account's codes stay locked until it ends, also after a wrong code, and a lock wait that times out or a deadlock ends your transaction. If the count fails there for another reason, let the error roll your transaction back: when you catch it and commit, the code is spent. The notes of the bullet above on a table without the index and on gaps apply here too.
- A change of address locks the account's row of `email_changes` first (`SELECT … FOR UPDATE`), then inserts the change, or updates the row it found. The check of the session key is part of the statement that writes, so a key that has changed writes nothing and the call answers `undefined`. Two requests of an account that has no change yet both insert, and the second one runs again after the first has committed. The store reads the change back by the account and the hash of the token it just made, and never decides on the number of rows a statement reports.
- Reads that decide after a lock are locking reads. A transaction that read before it called a store keeps its snapshot, and a plain read would miss a passkey or an authenticator added since. The stores and services that open a transaction of their own (the claims below, a new password, and the stores' own writes) run it at `READ COMMITTED`, so that a check of the account reads what is committed now. Inside a transaction of yours the claims refuse to run, and the others join it at its isolation level, `REPEATABLE READ` by default on MySQL: a new password's re-read of the factors that are left can then see your transaction's older snapshot. For a claim, the compare-and-set on the account's session key decides. The stores' own transactions also run again, up to three times in all, when InnoDB picks them as a deadlock victim. The claims of `TwoFactor.begin()`, `TwoFactor.confirm()`, `TwoFactor.regenerateRecoveryCodes()`, `Passkeys.register()` and `SocialAccounts.link()` run again the same way, because they write nothing but the database (your `UserProvider`, and for `link()` your `SocialUserProvider`, is asked again); the claim of `EmailChange.request()` does not run again, because its handlers (`apply` and `deliver`) are your code and run once, and the deadlock error reaches you. The sign-in of a social account runs once for the same reason ([OAuth](oauth.md#mysql)). A deadlock in a transaction of your own is not retried; it goes to the caller. A new password and a request for a new address of the same account take the account's two rows in opposite order, so the two at once can end in a deadlock that neither side retries (on Postgres too): the reset link is then spent, and the owner asks for a new one.
- `EmailChange.request()`, `TwoFactor.begin()`, `TwoFactor.confirm()`, `TwoFactor.regenerateRecoveryCodes()`, `Passkeys.register()` and [`SocialAccounts.link()`](oauth.md#linking-and-unlinking) store something for the signed-in account under a claim, and refuse to run inside a transaction of yours on every driver ([inside a transaction of your own](#inside-a-transaction-of-your-own)). On MySQL their check would also read your transaction's snapshot at `REPEATABLE READ`.
- A remember-me cookie's checks (`consume()`, `rebind()`, `remembered()` and `forgetToken()`) lock the sign-in's row by its primary key. `endAll()` takes a row's entry in the `user_id` index first and the row second. A delete that takes the row first and the index entry only when it deletes can therefore deadlock with `endAll()` at any isolation level: a transaction of yours that holds a sign-in's row and then deletes it with `end()` or `forgetToken()`, and `prune()` and `endEveryone()`, which scan the table in primary-key order. Inside a `SERIALIZABLE` transaction of yours the lookup of a cookie also share-locks the cookie's index record. InnoDB rolls one side back; when that is a transaction of yours, the whole transaction is rolled back. `endAll()` and the revocation after a copied cookie run again when no transaction is open around them, which is always the case in `AccountSessions.end()`. Inside a transaction they join, yours or the one a new password opens, they do not, and the deadlock error reaches the caller.
- The calls that remove with single statements take a row first and its entry in the `user_id` index second, the opposite order to `endAll()` and `revokeAll()`: `end()`, `forgetToken()`, `prune()` and `endEveryone()` of the sign-ins, and `revoke()`, `prune()` and `revokeEveryone()` of the API tokens. The two orders can deadlock over one row, and InnoDB rolls one side back. When no transaction is open, the rolled-back statement runs again, up to three times in all; after that the call throws the deadlock error. The two statements of the sign-ins' `prune()` run again each on their own. The sign-ins' `prune()` can also deadlock with a call that changes a remember-me token (`issueToken()`, `dropToken()`, and `consume()` when it removes an expired one), which takes the row first and the cookie's index record second: these updates run again the same way. The answer is that of the run that succeeded: `end()` and `revoke()` return `false` when the other side has deleted the row. Inside a transaction, yours or the one a new password opens, nothing runs again: the whole transaction is rolled back, and the deadlock error reaches the caller.
- A reset (`PasswordBroker.reset()`) inside a transaction of yours runs at your isolation level, `REPEATABLE READ` by default, and its re-read after a refused write sees your snapshot. It cannot tell a key that changed meanwhile from a provider that refuses for another reason, so every refused write of a reset there ends with `invalid-token` and the link used up; error A5 for a provider that filters its UPDATE shows only outside your transaction.
- Inside a transaction of yours, the request's sign-in row stays locked until the transaction ends, so parallel requests of one browser that resolve the user inside transactions wait for each other.
- A text key (an address, a credential id) must be a string: MySQL compares a number with text as a number, and `'05'` would match `5`. The stores throw a `TypeError` for anything else.
- On first use, each database store of the sign-ins, the password resets, the API tokens, the changes of address, the second factor and the passkeys checks its table and refuses with [D6](errors.md#server-error-codes), before the first statement that writes or decides, one that is missing, is not InnoDB or lacks the unique index the store relies on: `id` for the rows the stores of the sign-ins, the API tokens, the second factor (the authenticator and the recovery codes) and the passkeys update or delete by it (a primary key counts), `email` for reset links, `token_hash` for API tokens, `user_id` for changes of address, `user_id` on the authenticator table of the second factor, and `credential_id_hash` for passkeys (the whole `credential_id` on a table without that column). The password-reset and change-of-address tables have no `id` to check, and the passkey store judges the two-factor tables only when they exist (it needs them for `remove()` alone). Calls that only remove what is stored (`forget()`, `forgetEveryone()`, `prune()`, `revoke()`, `revokeAll()`, `revokeEveryone()`, `end()`, `endAll()`, `endEveryone()`, `dropToken()` and `forgetToken()`) are not gated, so a refused table never keeps a password change, an account deletion or a sign-out from ending what is stored. The removal statements of the factor stores are not gated either, but the framework's reset (`auth:reset-two-factor`), `TwoFactor.disable()` and the password reset of an account whose address is not confirmed read the factors first and stop with D6 on a refused factor table, as a sign-in does. Without InnoDB's transactions and row locks, a link or a token that is used once could be used twice; without the unique index, two requests could leave two rows where there is one. The message gives the statement that fixes the table. A table that has passed stays accepted until the process restarts, and a refusal is checked again on the next call. Nothing else is judged: column types, collation, foreign keys and other indexes stay yours, and `/up/ready` checks the columns.
- The kit's passkeys migration of a new app is unique by `credential_id_hash`, the SHA-256 of the credential id, and migrates on MySQL. The older `create_passkeys_table`, with a unique `credential_id` of 1400 characters (longer than the 3072 bytes an index may span), is refused there with error D18; [Passkeys](passkeys.md#the-credential-id-hash) says how to replace it. A table you made yourself needs `credential_id_hash` on MySQL, because no unique index spans the full credential id there. On SQLite and Postgres a table without the column is used as it is and needs a unique index on `credential_id`.

### Postgres

Every statement that locks several sign-ins locks them in id order: ending an account's sign-ins, `prune()` and `SignInStore.endEveryone()`. Those statements queue behind each other instead of deadlocking, unless a transaction of yours already holds one of the rows, such as the request's own sign-in after it was touched.

The foreign keys that delete an account's rows lock them in the order of their own plan. The starter kit's `AccountDeletion` therefore locks the sign-ins and passkeys of all its accounts in id order first, so it queues too. `AccountDeletion` in [the example](#ending-every-session-of-a-user) shows `#lockCascades()`. If your app's class has no such method, copy it and call it right after `lockAccounts()`, before the first account is deleted: `await this.#lockCascades(candidates.map((user) => user.id));`.

If your app has the table `social_accounts` ([OAuth](oauth.md)), lock it in `#lockCascades()` too, by `user_id` and then `provider`:

```ts
await db.selectFrom('social_accounts').select('id').where('user_id', 'in', ids).orderBy('user_id').orderBy('provider').forUpdate().execute();
```

A module that deletes accounts of a guard of its own does the same with its own table names. Lock the accounts' rows first, so that no new sign-in slips in. Leave out the passkeys statement when there is no such table.

What can still deadlock with a deletion:

- A new password, by a change or a reset, on MySQL too: it takes the sign-ins first and the account's row in `users` second. On Postgres this also holds for an account that a listener refuses to delete, because the call holds its sign-ins until it commits.
- The confirmation of a new address: it takes the row in `email_changes` first and the account's row second.
- New recovery codes that are taken out again, because the session ended while they were stored: they are locked in another order.
- A transaction of yours that holds a row the deletion takes later, such as an API token or a row that a listener of `AccountDeleting` locks, and then needs the account's row, a sign-in or a passkey. The same goes for one that holds a sign-in and then needs the account's row.
- When one call deletes several accounts, `auth:prune-tokens` and `auth:end-all-sessions`: they take the API tokens, the reset links and the changes of address in storage order, and `auth:end-all-sessions` the rows in `users` too. With an index of your own on `user_id` of the API tokens, this can happen with one account as well.

One side fails with the deadlock error, and its transaction rolls back whole. A reset that loses has used up its link, so the owner asks for a new one. `auth:prune-tokens`, `auth:prune-unverified` and `auth:end-all-sessions` are safe to run again.

Storing new recovery codes takes `pg_advisory_xact_lock` in its two-key form, with the first key 1380142934 (`RCOV` in ASCII), and holds it until the transaction ends. `TwoFactor.confirm()`, `TwoFactor.regenerateRecoveryCodes()` and `Passkeys.register()` store the codes in a transaction of their own at `READ COMMITTED`, so the call that waited for the lock sees the codes of the other one and replaces them. Outside a transaction of yours, `challenge()` and `stepUp()` with a recovery code take the same lock, so two codes of one account spent at once are counted one after the other. Inside yours they take no such lock and lock only the row of the code they spend, so the number left can be too high when another transaction spends a code of the account at the same time.

## Signed-in pages are never cached

While someone is signed in, every answer of the `web` group goes out with `Cache-Control: no-store, private`: pages, their JSON
for client-side visits, redirects and error pages. Without it, the browser would keep them in its cache, and Back after signing out
would show them again without asking the server. The middleware, `NoStoreWhenSignedIn`, asks the session and never loads the user.
Every app with `@marmeon/auth` has it.

A route that sets its own `Cache-Control` keeps it, but never as `public`: the answer of a session is sent as `private`. An example is a route with `cacheControl('private, max-age=60')`. Then its answer may
stay in the browser after a sign-out: set your own header only on answers that hold nothing of the user. An app that does keep such answers signs out with `history.clear({ siteData: ['cache', 'storage'] })` after `signOut()`, which asks the browser to drop its cache too; the [client features](client-features.md#the-browsers-storage-on-sign-out) page has the cost.

## Events

`@marmeon/auth` dispatches these events through the app's event dispatcher. A [guard of a package](#events-of-a-guard) dispatches classes of its own instead, so `listen(SignedIn, …)` does not hear its sign-ins.

| Event | When | Fields |
| --- | --- | --- |
| `SignedIn` | `attempt()` (after the second factor if the account has one), `signIn()`, a sign-in by the remember-me cookie or with a passkey alone | `user`, `remember`, `at`, `via` (`attempt`, `app`, `remember` or `passkey`), `ip`, `userAgent` |
| `SignedOut` | `signOut()` | `user` |
| `SignInFailed` | `attempt()` with an unknown identifier or a wrong password | `identifier`, and `user` when the identifier is known |
| `SignInLockedOut` | `attempt()` turns an attempt away (`scope: 'client'`), or an account takes no more password sign-ins for the day (`scope: 'account'`, once per window) | `identifier`, `ip`, `scope` |
| `Registered` | Your registration, after it created the account | `user` |
| `PasswordChanged` | `updatePassword()` | `user`, `revokedTokens` (the API tokens the new password revoked, `0` unless `AUTH_REVOKE_TOKENS_ON_PASSWORD_CHANGE=true`) |
| `EmailChanged` | `EmailChange.confirm()`, and `EmailChange.request()` without private registration, once the address is written | `userId`, `previousEmail` (`null` if the user had none), `email` |
| `PasswordReset` | A reset with a link from the mail | `user`, `revokedTokens` (as for `PasswordChanged`, and every token of an account whose address is not confirmed) |
| `EverySessionEnded` | `AccountSessions.endEveryone()`, `auth:end-all-sessions` | `at`, `accounts`, `resetTokens`, `accessTokens`, `signIns` (the counts), see [ending every session of every account](#ending-every-session-of-every-account) |
| `RememberTokenReused` | A [remember-me cookie](#remember-me) that a rotation had replaced came back, however many rotations ago, or a known cookie came with a validator that was never issued: it was copied | `user`, `at`, `ip`, `userAgent`, `sessionsEnded` |
| `TwoFactorEnabled`, `TwoFactorDisabled`, `RecoveryCodesGenerated`, `RecoveryCodeUsed`, `TwoFactorChallengeFailed` | The second factor of an account changes or is used | See [two-factor authentication](two-factor-authentication.md#events) |
| `PasskeyRegistered`, `PasskeyRemoved`, `PasskeyCloneSuspected`, `PasskeySignInFailed` | A passkey is added or removed, is suspected of being copied, or fails a passwordless sign-in | See [passkeys](passkeys.md#events) |

`SignedIn` and `SignedOut` are dispatched after the route, once the session is saved, before the answer goes out. A listener of
`SignedIn` hears a sign-in only when the request's session is written. A sign-in and a sign-out in the same request are heard as
both, in that order, when the session is written. A new session that keeps nothing after the sign-out is not written, and only the
sign-out is heard. When the route empties the session after the sign-in, with `flush()`, `invalidate()` or another guard's
sign-out, the sign-in is still heard while its row ends, and no `SignedOut` of its guard follows. A listener of `SignedOut` hears a sign-out once the store has destroyed the signed-in session, also when writing
the new session then fails. When the store fails before that, the request answers
with the error and the event is not dispatched ([when saving a sign-in or sign-out fails](session.md#when-saving-a-sign-in-or-sign-out-fails)).
The session is saved by then, so a listener cannot change its data: no `put()`, `forget()` or flash, no sign-out, no sign-in and no
new session key. Such a change throws, in every environment, and the request answers with that error. Refuse a sign-in in the route,
or let `findForSignIn()` and `findById()` of your `UserProvider` return `undefined` for an account that may not sign in, and flash in
the route.
A listener that throws makes the request answer with its error, and the sign-in or sign-out stands; when the route or the store fails
as well, the request answers with that error and the listener's error is logged. The other events are dispatched where the table
says, not after the route.

`SignInFailed` carries what was typed as the identifier, never the password. Use it for an audit log, and never show it to the client:
it tells whether the address has an account. The `ip` and `userAgent` of `SignedIn` are the request's, the address resolved through
`SERVER_TRUSTED_PROXIES` like `ctx.ip`, unless the call to `attempt()` or `signIn()` passed others. Outside a request they are `null`.
`RememberTokenReused` is dispatched once for each copied cookie, after the user's sign-ins were deleted and their sessions ended (or could not be, see `sessionsEnded`), and only for an account that still exists. Its `ip` and `userAgent` belong to the request that presented the old or never-issued value: whoever holds the copy, possibly the thief, or, more rarely, the owner's browser that missed the response carrying a renewal (a cancelled load, a dropped connection), so a mail should say so. A cookie that is no longer the current or just-replaced one cannot come from a browser that kept up with the rotations, so the owner is told for every old copy. `ip` is `null` when it is not an address, `userAgent` has its control characters removed and is cut to 512 characters, and `sessionsEnded` is `false` when the `UserProvider` could not end the sessions (the tokens are gone either way). The event never carries the cookie or a token. The `userAgent` is text the client chose: show a parsed browser and system (`describeDevice()`) in a mail, not the raw header. A queued listener gets `{ userId, at, ip, userAgent, sessionsEnded }`, with `at` as an ISO 8601 string. The starter kit mails the owner.
`SignedIn` and `TwoFactorChallengeFailed` take the user, an object of the details, and the time last (`new SignedIn(user, { remember: true, via: 'attempt' }, at)`, `new TwoFactorChallengeFailed(user, { during: 'step-up' }, at)`); the time may be left out, and so may every detail.
A queueable event's payload has a name — `RememberTokenReusedPayload`, `SignedInPayload` and so on, each the same as `EventPayload<typeof …>` of its class.

`Registered` is dispatched by your app's code, the starter kit's controllers, not by the package; `SignInLockedOut` comes from `attempt()`.

The route `auth.login`, the URL `/login`, the limiters named `auth.login` and the `auth.login.*` translation keys keep their names: they name the page, not the event. A queued listener of `SignedIn` is stored under the event name `auth.signed-in`; a job that an earlier release queued under `auth.login` is held and, after six hours, fails with that name in its message (see `marmeon queue:failed`), so empty the queue with `marmeon queue:work --stop-when-empty` on the old release before deploying.

A listener reacts to a sign-in without the auth module knowing about it:

```ts title="modules/user-profile/listeners/RecordLastLogin.ts"
import type { SignedIn } from '@marmeon/auth';
import { LoginActivityRepository } from '../LoginActivityRepository.ts';

export class RecordLastLogin {
  readonly #activity: LoginActivityRepository;

  constructor(activity: LoginActivityRepository) {
    this.#activity = activity;
  }

  async handle(event: SignedIn): Promise<void> {
    await this.#activity.record(event.user.id, event.at);
  }
}
```

The module registers it with `listeners: [listen(SignedIn, RecordLastLogin)]`. `SignedIn` can also be queued, like 12 more of the events above (the [events](events.md#the-frameworks-events) page marks them). A queued
listener of `SignedIn` gets `{ userId, remember, via, at, ip, userAgent }`, with `at` as an ISO 8601 string, and one of `Registered`
gets `{ userId }`. It reads the account as it is when it runs. The [events](events.md#queued-listeners) page explains queued
listeners.

## Configuration

| Variable | Default | Effect |
| --- | --- | --- |
| `AUTH_SESSION_MAX_HOURS` | `24` | The longest a sign-in lasts in hours, however active: 1 to 720. A valid remember-me cookie signs in again. See [how long a sign-in lasts](#how-long-a-sign-in-lasts). |
| `AUTH_REMEMBER_DAYS` | `30` | Days the remember-me cookie keeps a user signed in, from the sign-in: 0 to 30. `0` turns remember me off: no cookie signs in. |
| `AUTH_REMEMBER_COOKIE` | `marmeon_remember` | The name of the remember-me cookie: letters, digits, `_` and `-`. Over HTTPS it gets the `__Host-` prefix. |
| `AUTH_LOGIN_ATTEMPTS_PER_MINUTE` | `5` | Password sign-ins a minute for one identifier from one client: 1 to 60. See [limits](#limits-on-password-sign-ins). |
| `AUTH_ACCOUNT_SIGN_INS_PER_DAY` | `100` | Password sign-ins a day for one account, from all clients: 10 to 100000. |
| `AUTH_DEVICE_COOKIE_DAYS` | `90` | Days the device cookie lasts that a password sign-in or a completed reset hands the browser: 0 to 365, `0` turns it off. |
| `AUTH_PASSWORD_TIMEOUT_SECONDS` | `900` | Seconds a confirmation (a typed password, a proven passkey or a provider) counts for `confirmedPassword()`: 1 or more. |
| `AUTH_RESET_MINUTES` | `60` | Minutes a password reset link works: 1 to 1440. See [password reset](passwords.md#configuration). |
| `AUTH_RESET_THROTTLE_SECONDS` | `60` | Seconds before another reset link goes to the same address: 0 or more, `0` turns the pause off. |
| `AUTH_EMAIL_CHANGE_MINUTES` | `60` | Minutes the link of a change of address works: 5 to 1440. See [changing the address](#changing-the-address). |
| `AUTH_EMAIL_CHANGE_THROTTLE_SECONDS` | `60` | Seconds an account waits after a request for a new address that sent a link: 0 or more, `0` turns the pause off. See [changing the address](#changing-the-address). |
| `AUTH_TOKEN_PREFIX` | `marmeon_` | The prefix of API tokens. See [API tokens](api-tokens.md#the-token-format). |
| `AUTH_PRIVATE_REGISTRATION` | `true` | The private registration of the starter kit. See [starter kit](starter-kit.md#private-registration). |
| `AUTH_UNVERIFIED_DAYS` | `7` | Days before `auth:prune-unverified` deletes an account without a confirmed address: 0 to 99999, `0` keeps them. See [email verification](verification.md#unconfirmed-accounts). |
| `APP_NAME` | none | The app's name shown by authenticator apps next to the code. Two-factor setup needs it. See [two-factor authentication](two-factor-authentication.md#setting-up). |
| `AUTH_PASSKEY_RP_ID` | host of `APP_URL` | The RP ID of [passkeys](passkeys.md#requirements): a parent domain of every allowed origin. Checked when passkeys are first used. |
| `AUTH_PASSKEY_ORIGINS` | origin of `APP_URL` | The origins [passkeys](passkeys.md#requirements) are accepted from, comma-separated and exact: `https:`, or `http://localhost`. |
| `AUTH_REVOKE_TOKENS_ON_PASSWORD_CHANGE` | `false` | `true`: a new password, set by the user or by a reset, revokes every API token of the user. A boolean (`true`, `false`, `1`, `0`); anything else stops the start. See [API tokens](api-tokens.md#revoking-every-token-with-a-new-password). |

Each number names its range. A value outside it stops the start. The `HASH_*` variables are on the [hashing](hashing.md#configuration) page.

## Testing

A test acts as a signed-in user with `actingAs()`, which leaves a session as a real sign-in does:

```ts title="modules/notes/notes.test.ts"
import { createTestApp } from '@marmeon/testing';
import { it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '#modules/auth';

it('shows the notes to signed-in users only', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const ada = await app.factory(UserFactory).create();
  await app.actingAs(ada).get('/notes').assertOk();
  await app.get('/notes').assertRedirect('/login');
});
```

`UserFactory` makes users with a confirmed address. A new app's `.env.test` sets `SESSION_DRIVER=memory`, so the sessions of `actingAs()` live in the test process. The [HTTP tests](http-tests.md#sessions-and-signing-in) page shows the assertions for sessions,
sign-in and sign-out.
