# Session

## Introduction

HTTP requests know nothing of each other. A session keeps data for one visitor from one request to the next: who signed in, the
errors of the last form, the language they chose. The `StartSession` middleware of the `web` group loads it before the route
runs and saves it after the response is ready. A controller injects the request's `Session`:

```ts title="modules/notes/controllers/ShowNoteController.ts"
import type { Authenticated } from '@marmeon/auth';
import type { Row } from '@marmeon/database';
import { Controller, type HttpContext } from '@marmeon/http';
import { Session } from '@marmeon/session';

declare module '@marmeon/session' {
  interface SessionData {
    /** The notes this visitor opened last, newest first. */
    recentNotes: number[];
  }
}

export class ShowNoteController extends Controller {
  readonly #session: Session;

  constructor(session: Session) {
    super();
    this.#session = session;
  }

  handle(ctx: HttpContext<Authenticated, { note: Row<'notes'> }>) {
    const { note } = ctx.params;
    const recent = this.#session.get('recentNotes') ?? [];
    this.#session.put('recentNotes', [note.id, ...recent.filter((id) => id !== note.id)].slice(0, 5));
    return this.view('notes/Show', { note, recent });
  }
}
```

`interface SessionData` declares the keys and their types, so `put('recentNotes', 'x')` is a compile error. The session is scoped
to the request: every class that injects it during the request gets the same one, and no other request ever does. The routes of
the `api` group have no session.

## Using the session

### Reading and writing

| Method | What it does |
| --- | --- |
| `get(key)` | The value, or `undefined`. |
| `put(key, value)` | Stores a value. |
| `pull(key)` | Returns the value and removes it, except in a [request that only reads](#requests-that-only-read). |
| `has(key)` | Whether the key holds a value. |
| `forget(...keys)` | Removes keys. |
| `all()` | Everything, without the framework's own keys, which start with `_`. |
| `flush()` | Removes everything, the CSRF token included. |

Values are stored as JSON, so they must survive `JSON.stringify()`: a `Date` comes back as a string. A key that `SessionData` does
not declare holds `unknown`.

### Flash data

Flash data lives for the current and the next request, then it is gone:

```ts
this.#session.flashData('importedCount', 12);
```

`keep(...keys)` keeps flash data for one more request, and `reflash()` keeps all of it. A redirect flashes data with
`.with(key, value)`, and the next request reads it with `get()`. A message to show the user once, such as "Note saved.", is a
flash message: `.flash(key, data)` on a redirect, a page or JSON. The [responses](responses.md#flash-data-and-flash-messages) page
explains both.

A failed form flashes its errors and its input. The session's `ShareErrorsFromSession` middleware then shares the errors as the
`errors` prop with every page of the `web` group, `{}` when there are none, so a form shows them next to its fields. `old(key)`
returns the flashed input. The failed form, `redirect().withInput(input)` and `session.flashInput(input)` all leave out every
field whose name looks like a secret (a password, a token, a card number, a one-time code, an API key; the same names that keep
them out of [remembered input](forms.md#remembering-input)), the `_token`, a top-level `_back` and `_form` and every file, also inside nested objects and lists,
and every field whose name your app added with `redact.keys` (or a package with `addKeys()`), matched exactly at any depth
or as a step of a name with brackets, ignoring case. So a password never reaches the session store through flashed input. A field named `__proto__` is left out at any
depth, whatever way the input is flashed, and `old(key)` reads own keys only: `old('constructor')` is `undefined` unless the form sent one.
On a route whose group has no `StartSession`, such as the `api` group, `old()` returns `{}` and `old(key)` returns `undefined`.
Flashing input there still throws.
A failed form keeps at most 64 KiB of input (as JSON) in the session, and the same for its errors, in each of the two places it
keeps them (the plain flash data and the record below, so up to four times that in all): it refills forms, it does not keep documents. Input over the cap is not flashed at all, and a single string that alone cannot fit is left out, so a form shows its
default, never a cut-off value. Errors over the cap shrink to the first message of every field, then to the first fields in order.

A form that is sent back keeps what it was sent back with in one record: its errors, its input and, for a form whose controller
answers `conflict(current)`, a conflict `{ message, current }`. The record is built from what the request flashed for `errors` and
the input, whichever way it did (`withErrors()`, `with('errors', …)`, `session.flashData('errors', …)`, `session.flashInput()`);
a single text for a field counts as a list of one. The session keeps the records in a key of their own, `_sent_back`, apart from the flash
messages. No page shows a record as a message, and a process of the release before, which knows only the messages, leaves that
key alone. A record never takes a toast's slot: the newest record of each document and submit, ten at most in one session, so one tab's record does not erase another's, and
beyond ten the oldest is dropped. A record that no page takes within five minutes is dropped, wherever it waits, so a follow-up
that never comes does not keep errors and input in the session. It is bound to the document of the request that flashed it, and,
when the client sent a submit id (`x-marmeon-submit`, which `useForm` and `<Form>` send with every submit), to that submit: only the
page request that carries the same id takes it, so a poll, a partial reload, a prefetch or another tab does not. If that request is
answered with the [new-version 409](navigation.md#a-new-version-of-the-app), the browser loads the document anew without the id, and
the binding is released: the full load takes it. A form without JavaScript sends no id, and the next page the document is shown
takes it. A later submit of the same document that is not the one a record waits for ends it. A prefetch of the document is told
that something waits, as for messages, whether the record is bound to a submit or not.
`ShareErrorsFromSession` takes the record once for the page the user is shown and shares its errors as the `errors` prop, its
input as the `_old` prop and its conflict as the `_conflict` prop (both `null` on every other page, so a partial reload
overwrites an old value instead of keeping it); `old()` reads the input of the same record. `_old` is `{ action, form, input }`: the
record binds its input to the submit that was refused, its method and path (`PUT /notes/1`), and to the form's name (`form`, `null`
without one), and only the [`<Form>` of that submit and name refills from it](forms.md#without-javascript). Input that is not a record's, flashed by the page's own
request or plain flash data, is `null` in `_old` and returns from `old()` alone, and so is a record that a process of the release before this one queued, which names no submit. Errors or input that the page's own request flashed (`flashData('errors', …)`,
`flashInput()`) win over the record. A part of the record that has the wrong shape is dropped, and errors that are no record of
texts are left out of it. A page's own prop called `_conflict` or `_old` is dropped too. Over 64 KiB as JSON, a conflict's `current` is left
out and `{ message }` stays (a message over the cap is cut), so return the version and the fields that differ, not the whole
document. The five minutes are counted on the server's clock, so the servers of one app need synchronised clocks. Two things you may meet:
a follow-up that comes later than five minutes shows no errors, and during a rolling deploy from 1.1.0 a process of that release
that answers the follow-up shows the plain copy, as 1.1.0 always did. See
[forms](forms.md#conflicts).

The record also keeps the name of the form it came from: the `_form` field of the request that was refused, 1 to 128 UTF-16 units without NUL, CR, LF or an unpaired surrogate, else
none. The name comes only from a body the request already read: a controller that sends errors back without reading its body names
no form, and every form shows them. `ShareErrorsFromSession` shares it as the `_form` prop, which is `null` when none names one, or when the errors or input shown
come from the page's own flash or from a plain copy. A process of the release before ignores the name and shows the errors in every
form. [`<Form formName>`](forms.md#several-forms-on-one-page) sends the name and skips the errors of another form. The name only tells a page which form the errors belong to. It is no access check. A page's own prop called `_form` is dropped, like `_conflict`, so a page's own prop can neither fake nor hide the name.

The errors and the input are also kept as plain flash data, which any next request ages: a prefetch, a poll or another tab takes it
before the form's own page does. When a record mirrors that copy, the session marks it, and neither `errors` nor `old()` ever show
a marked copy, whatever request asks and however long the record waits: only the record shows them, on the page of its submit.
Flash data that no record mirrors, such as the errors your controller flashed with `flashData('errors', …)` and answers with a
plain response, shows as before. Read errors and input through the `errors` and `_old` props and `old()`, not through `session.get('errors')`.

### Signing in and out

Signing in calls `regenerate()`: the session gets a new id and a new CSRF token, and keeps its data. Signing out calls
`invalidate()`, which also drops all data. The old id is destroyed when the request saves the session, so a stolen id from before
the sign-in signs nobody in. The authentication package calls both for you. Call `regenerate()` yourself whenever a session's
privileges change in another way.

## When a session is kept

A request without a session cookie starts a new session. It is saved, and its cookie sent, only once something is written into it:
data, flash data, the errors of a failed form, a sign-in. A guest's page keeps no session, and neither do health checks, bots,
prefetches or JSON endpoints that never touch it. So a visitor who only reads leaves nothing behind: no file, no row, no cookie.
Their forms still pass the CSRF check by the browser's word, which the [CSRF protection](csrf.md#how-a-request-is-checked) page
explains.

The cookie is sent when the session is new, its id changed, or the browser's copy was sealed with a key listed in `APP_PREVIOUS_KEYS` (with the framework's encrypter; a custom `Encrypter` without that report keeps the old key, so removing a retired key signs nobody out); `XSRF-TOKEN` when the browser does not hold its current value. A response that carries either is never stored by a shared cache (see [headers](responses.md#headers)). A changed cookie setting (`SESSION_SAME_SITE`, `SESSION_SECURE_COOKIE`) reaches a browser that already holds the cookie only when its session gets a new id, for example at its next sign-in.

A session that came from its store is always written back. To keep a new session with nothing in it, call `persist()`. A guest's
page with an upload field does so in its controller, since an upload belongs to a session. `token()` keeps it as well, since the
token it hands out must still be valid when it comes back.

## Configuration

| Variable | Default | Effect |
| --- | --- | --- |
| `SESSION_DRIVER` | `file` | Where sessions live: `file`, `database`, `redis` or `memory`. |
| `SESSION_CONNECTION` | `default` | The database or Redis connection of the `database` and `redis` drivers. |
| `SESSION_LIFETIME_MINUTES` | `120` | Minutes without a request until the session expires on the server. The cookie itself has no expiry. |
| `SESSION_COOKIE` | `marmeon_session` | The name of the session cookie. Over HTTPS the browser sees it with the [`__Host-` prefix](#the-__host--prefix). |
| `SESSION_FILES` | `storage/framework/sessions` | Where the `file` driver keeps sessions, relative to the app. |
| `SESSION_SECURE_COOKIE` | follows `APP_URL` | A boolean (`true`, `false`, `1`, `0`, any case) decides `Secure` yourself; anything else stops the start. Unset or empty, every cookie gets it when `APP_URL` starts with `https://`. |
| `SESSION_SAME_SITE` | `lax` | The `SameSite` attribute of the session cookie: `lax`, `strict` or `none`. With `strict`, [social login](oauth.md#samesite) cannot work. |
| `SESSION_ENCRYPT` | `false` | `true` encrypts the session data in its store with `APP_KEY`. A boolean (`true`, `false`, `1`, `0`); anything else stops the start. |
| `SESSION_LOTTERY` | `2/100` | The chance that a request also deletes expired sessions, after its response. `0/1` turns it off. |

### Secure cookies

`SESSION_SECURE_COOKIE` covers every cookie of a request, not only the session's: the `XSRF-TOKEN`, the remember-me token and any
cookie your code sets without saying otherwise. An app served as `https://` therefore sends no cookie over plain HTTP. Behind a
proxy that terminates TLS, nothing else is needed, since the decision comes from `APP_URL` and not from the request.

The session cookie itself is encrypted like every cookie of the `web` group, `HttpOnly`, so no script can read it, and sent with
the `SameSite` of `SESSION_SAME_SITE`. It has no `Max-Age` or `Expires`: the browser drops it when it closes (see
[expiry](#expiry-and-clean-up)). `SameSite=None` requires `Secure`: with `SESSION_SAME_SITE=none` and cookies without
`Secure`, every response that sets the session cookie throws.

### The `__Host-` prefix

When cookies are `Secure`, the session cookie is called `__Host-marmeon_session` (`SESSION_COOKIE` with the prefix). A browser accepts
a `__Host-` cookie only if it is `Secure`, has `Path=/` and no `Domain` attribute, so a page on a neighbouring subdomain cannot set
a session cookie for the whole domain and plant its own session on a visitor. The framework sets the cookie that way and refuses to
set any `__Host-` name without `Secure`, with a `Domain` or with another path. Over plain HTTP, in development, the cookie goes by
its bare name: a browser would refuse the prefix there.

Only the name `sessionCookieName(config)` returns is ever read. When cookies are `Secure`, a cookie under the bare name is ignored, even
if the prefixed one is missing. `SESSION_COOKIE` itself must not start with `__Host-` or `__Secure-`: the app does not start. Tests that set the cookie by hand name it
through `sessionCookieName()` as well:

```ts
import { SessionConfig, sessionCookieName } from '@marmeon/session';

const name = sessionCookieName(app.container.make(SessionConfig));
```

Outside development and tests, an app whose cookies go without `Secure` says so once at start-up:

```text
Cookies are sent without Secure: APP_URL is not https:// — the session cookie travels in plain text. Serve the app over HTTPS and set APP_URL=https://…
```

## Drivers

| Driver | Where the data lives | Use it for |
| --- | --- | --- |
| `file` | One file per session, in `SESSION_FILES`. | Apps with sign-in on one server. |
| `database` | A row of the `sessions` table. | Apps with sign-in, several processes or servers. |
| `redis` | A key in Redis, which expires by itself. | Apps with sign-in that run Redis anyway. |
| `memory` | The process. Gone when it stops. | Tests. |

The `database` driver needs `@marmeon/database`, and the `redis` driver `@marmeon/redis`. A driver whose package is missing stops
the app at start-up with the command that installs it.

The `file` driver lets one process write a session at a time, across the processes of one machine. A process that stands still
inside its write (a blocked event loop, a frozen virtual machine) for more than two seconds, while another process waits for the
same session, loses its turn: the other takes over, and the first one compares the version again instead of overwriting what the
other wrote. A sign-out waits for a write of the same session that is running. A call that does not get the session's turn within
10 seconds, `destroy` included, fails with "stayed busy"; the clean-up gives up after 1 second. A sign-out also fails when the disk
has no room left for the guard's folders, and the session stays valid until it does. The driver needs a file system with hard links.

### The `database` driver

The table belongs to your app, and a command writes its migration:

```sh
pnpm marmeon make:session-table
pnpm marmeon migrate
```

The migration goes into the `system` module, or the module that `--module=<name>` names. It creates the table on the connection
`SESSION_CONNECTION` names. A migration of your own for the table asks `sessionTableConnection(container)` from `@marmeon/session`
for it: that is `SESSION_CONNECTION` with this driver and `default` with any other. The command is `marmeon publish @marmeon/session`: when your app has the migration already, it writes
nothing and ends with exit code 0 ([the framework's tables](migrations.md#the-frameworks-tables)).

The store writes through a connection of its own, never inside your app's transactions, so a session written while a transaction
is open survives its rollback. On Postgres it opens a small pool of its own. On SQLite, give the sessions a file of their own: the
app's own file has a single connection, and a session written inside a transaction there fails with an error that says so.

Select MySQL with `DB_DRIVER=mysql` ([MySQL](database.md#mysql)); MariaDB is not supported. The `sessions` table must be exactly what the migration of
`marmeon make:session-table` creates, so that ending the sessions of one user never ends those of another whose id differs in case. On
first use the store compares it and refuses a table that differs with error [D6](errors.md#server-error-codes), which names the first
difference and the statement that fixes it (a trigger is only visible to a role with the `TRIGGER` privilege on the table, see
[MySQL](database.md#the-catalog-of-mysql)). A new session is a plain insert, and a duplicate id answers
with a conflict. A write over a stored session compares its version, as on the other databases.

### Expiry and clean-up

The session cookie and the `XSRF-TOKEN` cookie are browser-session cookies: they carry no `Max-Age`, so the browser drops them
when it closes, and a guest's session data, such as a chosen language, goes with them. A browser that restores its tabs on start
may keep them; then the server's lifetimes below decide. A user who wants to stay signed in across a restart ticks "Keep me
signed in" ([remember me](authentication.md#remember-me)).

A session expires `SESSION_LIFETIME_MINUTES` minutes after its last request, whatever the cookie says (`SessionConfig.lifetimeMinutes`). A sign-in also ends `AUTH_SESSION_MAX_HOURS` hours after it began, however active the user is; [how long a sign-in lasts](authentication.md#how-long-a-sign-in-lasts) lists every lifetime, and [sign-ins](authentication.md#sign-ins) lists the browsers a user is signed in on, with any session driver. Expired sessions of the `file` and `database` drivers are
deleted after the response of 2 in 100 requests, as `SESSION_LOTTERY` says. The `redis` driver needs no clean-up. A session file the process cannot inspect or delete ends the clean-up with an error, after the other expired files are deleted; `session:prune` reports the error.
The `file` driver deletes an expired session under the session's turn, so a request that is still writing it cannot bring it
back. A session that stays busy for 1 second is an error of the run in the same way.

On a busy app, run the clean-up on a schedule instead. When the app's scheduler runs `session:prune`, requests stop drawing the
lottery by themselves:

```ts title="modules/system/schedule.ts"
import { defineSchedule } from '@marmeon/scheduler';

export const schedule = defineSchedule((s) => {
  s.command('session:prune').everyFifteenMinutes();
});
```

The module lists it as `schedule` in its definition. The [task scheduling](scheduling.md) page explains schedules.

## How sessions are stored

**Hashed keys.** The cookie carries the session's id, 240 random bits, encrypted like every cookie. The store sees only the id's
SHA-256 hash. Whoever reads the store, from a leaked backup or a shared Redis, gets keys that sign nobody in.

**Encryption.** With `SESSION_ENCRYPT=true`, the data in the store is encrypted with `APP_KEY` and bound to its key, so data
copied into another session's place does not open there. Keys in `APP_PREVIOUS_KEYS` still decrypt older data. It is off by
default: with hashed keys, the data alone signs nobody in. Turn it on when the store is shared, or backed up where the data should
not be read. Turning it on or off signs everybody out once.

**Your own format.** The store keeps what a `SessionCodec` returns. The default codec writes the JSON as it is, and
`SESSION_ENCRYPT=true` swaps in the encrypting one. An app that needs another format binds its own `SessionCodec` in a service
provider: `seal(json, key)` turns a session's JSON into what the store keeps, and `open(data, key)` turns it back, or returns
`undefined` for a payload it cannot read. Bind the key into the payload, as the encrypting codec does, so data copied into another
session's place does not open. A session that signed a user in holds the user's id under `SESSION_USER_KEY` (`_auth_id`), both
from `@marmeon/session`: the stores index sessions by it, which is how a user's other devices are listed and ended.

**Concurrent requests.** A browser often has several requests of one session in flight, a page and its deferred props. Each write
compares the version the request read. When another request wrote the session in between, the store reads it again and applies
this request's changes key by key: what this request changed wins, everything else stays. Flash messages are merged by their ids,
so none is lost and none comes back. A request that loses 64 races in a row saves nothing and logs a warning that names the
route. So does one that is still losing after 10 seconds. A request that finds another request has rewritten the session in a form it cannot read (a newer format during a rollout, for one) also saves nothing and logs the warning. It leaves the stored session as it is. On a route without `block()` the request answers as usual. A
`block()` request answers 500 when it gives up (after 64 lost rounds, or after 2 seconds, where the request holds the lock of its session until it has saved and a flood must not keep the lock that long). It answers 500 too when it finds the session rewritten like that. The error it reports names the route. The
answer is that of any failed save (see [when saving a sign-in or sign-out fails](#when-saving-a-sign-in-or-sign-out-fails)). Only
the saving of the session is lost: what the route did otherwise, in the database for one, stays.

What this does not do is add up. Two requests that read a counter and write it back plus one both write the same number. A route
that reads the session, decides and writes it back needs `block()`.

## What a session stores

A session is one JSON object. Next to your keys it holds the framework's own, whose names start with `_` (`_token`, `_flash`,
`_flash_messages`, `_sent_back` and `_auth_*` for a sign-in), and `_v`: the number of the format the object was written in, currently `1`. It is taken off when
the session is read, so `session.all()` does not list it. A `put('_v', …)` is replaced by the real mark when the session is written,
and the next request does not see it.

A session is read by its format, never guessed (the same rule holds for [every stored format](releases.md#stored-and-wire-formats)):

- **A newer format** is a session that a newer version of your app wrote while a rollout is under way. This version cannot know
  what its keys mean (one may restrict what the session may do), so it treats the request as one without a session cookie: a
  guest, and its CSRF token counts for nothing: a POST that only the token would let through gets a 419. What this request writes
  is not kept, so flash messages and form errors after a redirect do not appear, and no session cookie is sent. The newer session
  stays exactly as it is, until a request on this version signs in or out: that ends it, so a copy of its cookie does not outlive
  either, and the sign-in starts a new session under a new id.
- **No `_v`, or one that is not a whole number above zero** is a session of an older release or a broken record. It is dropped like
  a session that does not decrypt: a new session starts, and the old record expires with its lifetime (`session:prune`).

A restriction that a release adds belongs where the older format checks it as well: in the account's fingerprint or the sign-in
row, not only in a session key. An older node ignores a key it does not know. If the restriction can only be a session key, the
release that sets it must also delete the remember-me token of that device; otherwise remember-me signs the user in on an older
node without the restriction.

## Requests that must not overlap

`.block()` on a route runs its requests one at a time per session. `StartSession` takes a lock on the session before it reads it
and frees it after saving it:

```ts title="modules/notes/routes.ts"
import { authenticate } from '@marmeon/auth';
import { defineRoutes, everyone } from '@marmeon/http';
import { CheckoutController } from './controllers/CheckoutController.ts';
import { WizardStepController } from './controllers/WizardStepController.ts';

export default defineRoutes((Route) => {
  const signedIn = Route.middleware(authenticate()).authorize(everyone); // the user's own cart
  signedIn.post('/notes/checkout', CheckoutController).name('notes.checkout').block();
  signedIn.post('/notes/wizard', WizardStepController).name('notes.wizard').block({ lock: 5, wait: { seconds: 2 } });
});
```

`block({ lock, wait })` waits at most `wait` for the lock, by default as long as `lock`. A request that waits longer answers 423 with `Retry-After`. A request without a session cookie locks nothing.
The lock needs the cache's atomic locks: without `@marmeon/cache`, the route fails with an error that says so. The starter kit
blocks the password change, "sign out other devices" and the sign-in and step-up requests that check a code or a passkey, among others.

A running request keeps its lock and renews it every third of `lock`. `lock`, 10 seconds by default, only sets how long the lock of a request that crashed, or whose process stopped, stays.

When freeing the lock after the request fails with an error, the answer stays as it is (not a 500), and the log gets a warning. The same happens when the cache does not answer within 2 seconds: the answer goes out then, and the log gets the same warning. The lock may stay until it expires. A blocked request of this session that comes meanwhile gets it once it has expired, or answers 423 when `wait` ends first.

The request no longer renews the lock, so it expires on its own at most `lock` seconds after the answer. With Redis, that time counts from when Redis carried out the request's last renewal, which a Redis that answers slowly may do after the answer. A release that arrives late frees the lock only while it still belongs to this request.

The 2 seconds apply only to freeing the lock. A cache that does not answer while the request takes the lock (`wait` counts only between attempts) or checks it before saving the session holds the answer back for as long as it does not answer.

A request that hangs holds its session's lock as long as the process lives. The other blocked requests of that session answer 423 after `wait`. No other session and no other route is affected.

A blocked request saves its session only while it holds the lock, and checks that in the cache right before the write. When it has lost the lock, the request answers with an error and saves nothing. The lock is lost when another holder took it, when the cache failed for longer than two thirds of `lock`, or when the cache could not confirm the lock right before the write. What the browser sees depends on the request:

- A request that writes back its session: the error, nothing saved, and the browser keeps its session cookie.
- A sign-in, or a sign-out of a stored session: the error, and the old session ids are destroyed. The browser drops the session cookie.
- A sign-out of a request without a stored session: it usually has nothing to write and works as usual.

A write can still land after the lock ended in these cases. The version check then merges the write instead of overwriting.

- The event loop is blocked for longer than the lock lasts.
- A write takes longer than what is left of the lock: a slow session store, or a cache that fails while the write runs.
- The lock is taken away in the moment between the check and the write.
- The lock is taken away while a renewal runs (force-released, evicted, or lost in a cache restart), and another request takes and frees it before the renewal arrives: the renewal takes it back without noticing.
- The servers' clocks differ and the cache is the `file` or `database` cache.

The lock also lives as long as the request does, and that includes the time it waits for its body. A slow upload to a blocked route can keep the other blocked requests of its session waiting until its body has arrived. They answer 423 after `wait`. The server's request timeout (about 300 seconds) ends an upload that takes longer. Take large uploads on a route of their own, without `block()`. A proxy that reads the whole body before it passes the request on keeps a slow sender away from the lock. The `deploy/nginx.conf` of `marmeon make:docker --nginx` does so. It passes uploads to a local disk on without buffering them, but their route takes no lock. The `deploy/Caddyfile` of `--caddy` passes every body on as it arrives.

`block()` puts requests in order. It does not protect a session from somebody who shares it: whoever holds a stolen session cookie can keep the blocked routes of that session busy, with slow requests or with many at once. The way out is to sign out and sign in again:

- Signing out does not wait for the lock in the starter kit. With the `file`, `database`, `redis` and `memory` drivers, it ends the session for the user and for whoever holds the cookie. The remember-me cookie of this sign-in stops working as well ([signing out](authentication.md#signing-out)).
- The next sign-in has a session and a lock of its own, and so has another device. "Sign out other devices" and the password change do not wait for the old lock there.
- Both ask for the password, and whoever held the cookie may have used up the account's [password checks](authentication.md#how-password-checks-are-counted) for the day. Then sign out and [reset the password](passwords.md#resetting-the-password) by email: the reset asks for no current password, ends every session of the account and starts the day's count over.

A request that is already running when the session ends can still finish as the signed-in user, as the [next section](#signing-out-while-requests-run) says. Outside a transaction of yours, it can no longer pass `checkPassword()` once the account has a new session key, as after a password reset ([password checks](authentication.md#how-password-checks-are-counted)). Signing out alone does not change that key. Whoever sends the body of a request slowly decides when it finishes, on any route, up to the server's request timeout (about 300 seconds).

A blocked request that keeps losing the race to write the session (see [how sessions are stored](#how-sessions-are-stored)) gives up after 2 seconds, so a flood of requests does not hold the lock of its session for long. Its changes to the session are not saved and it answers 500, and the error it reports names the route. The session cookie stays, the cookies the request bound to the session expire, and the answer is private. The warning is for routes without `block()`.

[`OAuth.callback()`](oauth.md#the-callback) also writes the session, when it takes the flow. On a `block()` route that write has 2 seconds of its own. If it gives up, `callback()` answers `invalid` and sends nothing to the provider.

The methods that check a [passkey](passkeys.md#what-it-protects-against-and-what-not) write the session in the same way, when they take the challenge. If that write gives up, `Passkeys.signIn()`, `confirm()` and `register()` answer `no-challenge`, and `TwoFactor.challenge()` and `stepUp()` answer `invalid-code`.

## Signing out while requests run

A request that started before a sign-out finishes after it, with the session as it was: still signed in. With the `file`,
`database`, `redis` and `memory` drivers, it cannot bring that session back. Its write finds the session destroyed, saves
nothing and sends no cookie, so the browser keeps the cookie of the sign-out.

`UserSessions` ends every stored session of one user at once, with the `database` driver. It is the low-level part of `AccountSessions` of `@marmeon/auth`, which
also ends what else signs the user in: call [`end()`](authentication.md#ending-every-session-of-a-user) for an account that stays, and
[`forget()`](authentication.md#after-an-account-is-deleted) for one you delete.

### When a session ends

Code that holds something for a session, such as an open live stream, must let go when the session ends. `SessionEndings` of
`@marmeon/session` tells it once the store has destroyed the old id, also when the new session then cannot be written
([when saving fails](#when-saving-a-sign-in-or-sign-out-fails)):

```ts title="modules/notes/NotesServiceProvider.ts"
import type { Application, ServiceProvider } from '@marmeon/core';
import { SessionEndings } from '@marmeon/session';
import { NoteDrafts } from './NoteDrafts.ts';

export class NotesServiceProvider implements ServiceProvider {
  boot(app: Application): void {
    const drafts = app.container.make(NoteDrafts);
    app.container.make(SessionEndings).listen((scope) => drafts.forget(scope));
  }
}
```

A listener gets the old session's scope, a hash of its id, never the id itself, which is a secret. A listener that fails does not
stop the others. `listen()` returns a function that stops listening, for a provider's `shutdown()`. The live updates of the
framework close the streams of an ended session this way, in every process.

### When saving a sign-in or sign-out fails

When the store fails while a request signs in or out, the request answers with the error (500) and marks the answer private. On a
client-side visit or action the 500 becomes the `409` that reloads the page, as for a sign-in with a password or passkey and a
sign-out; the cookie expiries, the private marking and, for a sign-out, `Clear-Site-Data` still reach the browser. The old ids that the store already destroyed count as ended: `SessionEndings` hears them, and live streams close. An id whose `destroy`
failed is heard by nobody: its streams end at the latest after `LIVE_MAX_STREAM_SECONDS` (15 minutes, see [Real-time Updates](realtime.md#configuration)). The new session is not
written, and no session cookie with a value is set. The browser's session cookie is expired instead, together with the cookies that
belong to the new session, such as `XSRF-TOKEN` and the remember-me cookie of a sign-in with `remember: true`. A sign-in by the
remember-me cookie itself is the exception: it keeps the rotated cookie it sets, because that is the only one that still works. The
sign-in's row in `sign_ins` is ended as well, its remember-me token with it, so `auth.signIns()` does not list a browser that never
signed in; a sign-in by the remember-me cookie keeps its row. When the sign-in store fails at that too, the error is logged and the row
stays listed until it ages out, a remember-me row until its token expires (at most `AUTH_REMEMBER_DAYS` days), and `auth:prune-tokens` then deletes it.
A leftover token signs nobody in: its cookie was expired in the answer, and a sign-in without remember has no token.
If the store failed before it destroyed an old id, that session stays in the store until it expires, but the browser no longer holds its
cookie. A copy of that cookie elsewhere keeps working until then. After a failed sign-out, a copy of the remember-me cookie made before
keeps working until its token expires, at most `AUTH_REMEMBER_DAYS` days after the sign-in, when the sign-in row cannot be ended either
(a database session store during a database outage).

A failed save of an ordinary request, without a new session id, also answers 500 and keeps the session cookie, so a short outage
of the store signs nobody out. The exception is a session signed in before `sign_ins` rows existed: it gets its row on its next
request, and when the store reports a failure for a write that landed all the same, that row is ended and the session signs out. A request that gives the session a new id is no ordinary request: signing in or out (also when
auth ends a session that is over) and confirming a password or a re-authentication lose their session cookie when the store fails. Cookies that the request set for the new session, such as a new `XSRF-TOKEN`, are still expired.

The `SignedIn` event of a sign-in whose new session is not written is not dispatched. The `SignedOut` event of a sign-out is
dispatched once the store has destroyed the old id, also when the new session then cannot be written, and not while the old
session is still stored ([events](authentication.md#events)).

### When the store cannot read the session

When the store cannot read the session at the start of a request, because a database or Redis is down or the process may not
read the session file, the request answers 500. The browser keeps its session cookie and no new session starts, so you are
still signed in once the store reads again.

## Requests that only read

An island, a live validation, an upload, an event stream, the session's epoch check and a page rendered as the base of a layer for its
deep link read the session but never write it. Nothing they do is saved, they set no cookie, and flash
data stays for the page. A write there throws in development and in tests, and is logged and dropped everywhere else. The
[request lifecycle](lifecycle.md#requests-that-only-read) page lists every such request.

Code that runs for those requests too, such as a route's [`afterAuthorize` hook](routing.md#after-the-checks), asks `session.readOnly`
before it writes. It is `true` in each of those requests, and `false` on an ordinary page until its session is saved, or saving it failed; work the
page does after that, such as a stream that goes on after the headers, finds it `true`:

```ts
if (!session.readOnly) session.put('last_workspace', workspace.id);
```

A `GET` or `HEAD` request counts as an event stream when its `Accept` header lists `text/event-stream`, on any route without
`.block()`. The client writes that header, so on such a route the client decides whether the request may write: outside development
and tests, `pull()` then returns the value and leaves it, so it can return the same value again, and `put()`, cookies and work
deferred with `AfterResponse` are dropped.

Take a value that must work only once, or count the attempts at it, in a `POST` route with [`.block()`](#requests-that-must-not-overlap).
It is never an event stream, and the blocked requests of one session run one at a time. Give every route that takes the value
`.block()`. [`OAuth.callback()`](oauth.md#the-callback) needs none: it takes its flow out of the stored session itself, with one limit that page names. A `GET` route with `.block()` is no event stream either, but a layer that names the route as its `base` still renders it as
a request that only reads.

## A store of your own

A store extends `SessionStore` of `@marmeon/session`, calls `super()` and implements its methods. If nothing is bound for `SessionStore`, building the abstract class itself fails with K1 and the line `SessionStore is abstract: bind a store with container.singleton(SessionStore, YourStore)`.

```ts
abstract class SessionStore {
  abstract read(key: string): Promise<{ data: string; version: number } | undefined>;
  abstract write(key: string, data: string, options: { expectedVersion: number | undefined; lifetimeSeconds: number; userId?: string | null }): Promise<'written' | 'conflict' | 'gone'>;
  abstract destroy(key: string): Promise<void>;
  abstract gc(lifetimeSeconds: number): Promise<number>;
  destroyUser?(userId: string): Promise<number>;
}
```

The class is also the key you bind your store under: `container.singleton(SessionStore, YourStore)`. A class that only `implements` the
contract, and an object literal, do not compile: the class carries a private mark that only a subclass has, so a member added later
cannot break a store silently. [What your app implements](authentication.md#what-your-app-implements) lists the contracts, and [which members are security-relevant](authentication.md#security-relevant-members) tells which members get a default. Extend only
`SessionStore` itself, never one of the stores the framework ships.

`key` is the hash of the session's id and `data` is opaque text: keep both as they are. A write with `expectedVersion: undefined`
creates the key at version 1, and answers `conflict` when something is stored under it already. A write with a number replaces
exactly that version: `conflict` when the stored version differs, `gone` when there is none. Compare and write in one atomic step.
`destroyUser` is optional (it is not security-relevant, since a session it leaves standing ends at its next request), has no default and ends every session of a user; a store without it keeps sessions until their next request ends them (`UserSessions.canEnd()` says which). With `noImplicitOverride`, write `override` before it.

`read` returns `undefined` only when no live session is stored under the key. When the store cannot read, `read` throws, and
the request answers 500 and keeps its session. A `read` that returned `undefined` instead would start a new session and sign
the user out.

## Testing

`.env.test` of a new app sets `SESSION_DRIVER=memory`. A test can start with session data, and assert what a request left in it:

```ts title="modules/notes/session.test.ts"
import { createTestApp, type TestApp } from '@marmeon/testing';
import { beforeEach, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '#modules/auth';
import { NoteRepository } from './NoteRepository.ts';

let app: TestApp;
beforeEach(async () => {
  app = await createTestApp(application, { database: 'refresh' });
});

it('remembers the notes a visitor opened', async () => {
  const ada = await app.factory(UserFactory).create();
  const note = await app.make(NoteRepository).insert({ user_id: ada.id, title: 'Draft', body: '' });
  await app.actingAs(ada).withSession({ recentNotes: [42] }).get(`/notes/${note.id}`).assertOk().assertSessionHas('recentNotes', [note.id, 42]);
});
```

`assertSessionMissing(key)` checks that a key is gone. The [HTTP tests](http-tests.md#sessions-and-signing-in) page covers sessions, signing in and flash messages.
