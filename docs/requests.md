# Requests

## Introduction

Every controller and middleware gets the request's context, `ctx`. It holds the raw request, the route's parameters, the query
string, the body, the cookies and the client's address:

```ts title="modules/notes/controllers/SearchNotesController.ts"
import { Controller, type HttpContext } from '@marmeon/http';

export class SearchNotesController extends Controller {
  async handle(ctx: HttpContext) {
    const term = ctx.query.get('q') ?? '';
    const input = await ctx.input();
    return this.json({ term, sort: input.sort, theme: ctx.cookies.get('theme'), from: ctx.ip });
  }
}
```

Most controllers read less than this by hand. A request definition validates the body into `ctx.body` and parses the query into a
typed `ctx.query`, so the controller works with checked values. This page covers both ways.

## The request

`ctx.request` is the standard `Request` of the Fetch API: `ctx.request.method`, `ctx.request.url`,
`ctx.request.headers.get('user-agent')`. Behind a trusted proxy, its URL carries the scheme and host the client asked for, taken
from `X-Forwarded-Proto` and `X-Forwarded-Host`.

A plain HTML form can only send `GET` and `POST`. A `POST` whose form body has a `_method` field of `PUT`, `PATCH` or `DELETE`
reaches the router as that method. The field counts only in a form's body, never in the query, so a link cannot change a
request's method. It also counts only within the first 16 KB of the body, before the first file of a multipart form. `<Form>`
writes the field first, so this matters only for a form you write by hand: put `_method` before any file field.
A client that builds multipart bodies itself needs a boundary of at most 70 characters, the maximum of the format: the field does
not count behind a longer one.

`ctx.route` is the route that matched, and `ctx.params` holds the path's parameters: strings, or records where the route binds
them. The [routing](routing.md#route-parameters) page covers parameters.

## Input

### The body

`ctx.input()` parses the body once and returns it:

```ts title="modules/notes/controllers/ImportNotesController.ts"
import { Controller, type HttpContext } from '@marmeon/http';

export class ImportNotesController extends Controller {
  async handle(ctx: HttpContext) {
    const input = await ctx.input(); // { notes: [{ title: 'A' }, { title: 'B' }] }
    const count = Array.isArray(input.notes) ? input.notes.length : 0;
    return this.json({ received: count });
  }
}
```

It reads JSON objects, `application/x-www-form-urlencoded` and `multipart/form-data` alike. Form fields nest by brackets, as in
`notes[0][title]`, `tags[]` and `user[name]`. An object whose keys are exactly `0` to `n-1` becomes a list, and a later field of the
same name wins. The input itself is always an object, also when its fields are named `0` and `1`. A key named `__proto__` is
dropped at any depth, in JSON bodies as in form fields. Bodies of other types, such as `text/plain`, give `{}`.

In a form body, a field nested deeper than 20 brackets is answered with `400`. A JSON body may be 256 levels deep, the input
itself included, and a deeper one is answered with `400`. A [`<Form>`](forms.md) without a file field sends JSON when JavaScript
runs, so the JSON limit applies to it.

The input is the body and only the body. The query string never goes into it, so no link can fill in a field of a form. A `GET`
or `HEAD` request has the input `{}`. The parsed body is kept, so call `ctx.input()` as often as you like, but do not read
`ctx.request`'s body yourself after it: a body can be read only once.

| Request | Answer |
| --- | --- |
| A body over `SERVER_MAX_BODY_MB`, or over the route's `maxBodyBytes()` | 413. The bytes are counted as they arrive, whatever `Content-Length` says. |
| Malformed JSON | 400, `Malformed JSON body.` |
| JSON that is not an object | 400, `The JSON body must be an object.` |
| A multipart body that cannot be parsed | 400, `Malformed multipart body.` |
| A multipart boundary that is missing, empty or over 70 characters | 400, `Malformed multipart body.` |
| Brackets nested more than 20 levels deep | 400 |
| A form body with more than `SERVER_MAX_FORM_FIELDS` fields and groups | 413, `The form body has more than 50000 fields and groups.` (the number is your limit) |

One form body may build 50,000 fields and groups by default. Every field counts, also one that repeats or replaces another and an
empty file field. In a multipart body, every part is a field. Every group that brackets make counts too: `rows[0][a]=1&rows[0][b]=2`
is two fields and two groups, `rows` and `0`. So 900 rows of 50 columns fit, as 45,000 fields and 901 groups. Nothing is cut off: you
get the whole input or a `413`. Set `SERVER_MAX_FORM_FIELDS` for a larger form. JSON bodies have no such limit.
`rules` do stop checking lists after [1,000 problems](validation.md#available-rules).

#### A smaller limit on one route

A public form needs far less than the server's limit, and an open route should not buffer more than it takes. `maxBodyBytes(bytes)` on a
route, or on a group (`Route.maxBodyBytes(…).group(…)`), refuses a larger body with a 413. A body that declares its length (`Content-Length`) over the limit is refused before any
middleware runs. One that does not, such as a chunked body, is cut off by the first read that crosses the limit, and in the `web` group that read
is the CSRF check's, which reads a form's body. Files in a multipart body are counted as they arrive, like any other bytes.

```ts title="modules/feedback/routes.ts"
import { defineRoutes, everyone } from '@marmeon/http';
import { SendFeedbackController } from './controllers/SendFeedbackController.ts';

export default defineRoutes((Route) => {
  Route.authorize(everyone).post('/feedback', SendFeedbackController).maxBodyBytes(32 * 1024);
});
```

It only lowers: the limit that applies is the smallest of `SERVER_MAX_BODY_MB` and every `maxBodyBytes()` on the way, so a route cannot
accept more than the server does. The value is a positive whole number of bytes; anything else throws a `TypeError` when the route is
defined. Neither this limit nor `SERVER_MAX_BODY_MB` applies to a body a controller reads itself from `ctx.request` (`text()`,
`arrayBuffer()`, the stream): only `ctx.input()`, request definitions and the webhook checks count the bytes. The file of an `upload()` field goes to its own route, so a small limit on the form does not limit the file.

### Validated input

`ctx.input()` gives you whatever the client sent. A request definition checks it first: the controller then reads `ctx.body`, the
schema's output, and never runs for input that failed:

```ts title="modules/notes/controllers/StoreNoteController.ts"
import { Controller, defineRequest, type ContextOf } from '@marmeon/http';
import { rules as r } from '@marmeon/validation';

export const StoreNoteRequest = defineRequest({
  schema: r.object({
    title: r.string().trim().required().max(120),
    tags: r.array(r.string().max(30)).max(10).default([]),
  }),
});

export class StoreNoteController extends Controller {
  static request = StoreNoteRequest;

  handle(ctx: ContextOf<typeof StoreNoteRequest>) {
    return this.json({ title: ctx.body.title, tags: ctx.body.tags }); // string, string[]
  }
}
```

Invalid input is a 422 with the errors per field for a JSON client and for a route without a session, such as an `api` route. A
page's form goes back with the errors and the old input. The [validation](validation.md) page covers the rules and their messages,
and shows a [schema built per request](validation.md#a-schema-built-per-request) for a form whose fields are rows.

## The query string

Without a query schema, `ctx.query` is the `URLSearchParams` of the URL: `ctx.query.get('page')` is a string or `null`.

### Query schemas

A request's `query` parses the query string into typed values. Links outlive their pages and people type URLs, so a query never
answers 422: a field that does not fit takes its default instead.

```ts title="modules/notes/controllers/ListNotesController.ts"
import { Controller, defineRequest, type ContextOf } from '@marmeon/http';
import { rules as r } from '@marmeon/validation';

export const ListNotesRequest = defineRequest({
  query: r.query({
    q: r.string().trim().max(60).default(''),
    sort: r.in(['title', '-title', 'created', '-created']).default('created'),
    tag: r.array(r.string()).default([]),
    page: r.integer().min(1).default(1),
  }),
});

export class ListNotesController extends Controller {
  static request = ListNotesRequest;

  handle(ctx: ContextOf<typeof ListNotesRequest>) {
    // ctx.query: { q: string; sort: 'title' | '-title' | 'created' | '-created'; tag: string[]; page: number }
    return this.view('notes/Index', { query: ctx.query });
  }
}
```

`/notes?sort=DROP%20TABLE&page=2` lists the notes by date on page 2, with a 200. The rules for a query are strict, and the
compiler holds a schema to them:

- **Every field has a default or is optional**, so an empty query is valid and every field can fall back.
- **Every field takes a string**, because a URL holds strings: `r.integer()`, `r.boolean()` and `r.in([10, 25])` take their
  spelling.
- **Every output can go back into a URL**: a string, a number, a boolean or a list of them.

A field that breaks a rule is a compile error naming it, such as `query fields need a default or must be optional: 'page' is
required`.

### How a query is parsed

- A field the schema rejects is taken out, and the rest is checked again, so the field gets its default.
- A key that appears twice is a list: `?tag=a&tag=b`. A single value where the schema wants a list is a list of one: `?tag=a`.
- Keys the schema does not know are ignored, and `__proto__` is no key.
- A value with a NUL character (`?q=a%00b`) is no string, so a field of `r.string()` takes its default.
- An empty field such as `?q=` follows the field's type: `''` for `r.string()`, missing for `r.integer()`.

A `GET` with an invalid or unknown field can go to its clean URL instead. `queryOptions: { onInvalid: 'redirect' }` answers it with
a 302 to the same path with only the valid fields that differ from their defaults, so the address bar shows what the page shows.
Requests of other methods always fall back. The `signature` and `expires` of a [signed URL](urls.md#signed-urls) do not
trigger the redirect, so a valid signed link reaches the handler. A URL with a `signature` key counts as signed when the
schema takes no field of that name, whether or not the route checks it. With another invalid or unknown field it answers 400
like `'reject'` instead of a redirect, because a redirect would change the query and break the signature. When the schema
takes a field named `signature` or `expires`, that key counts like any other field. The miss described under `'reject'`
below applies too: an invalid value of such a field falls back without a redirect.

`queryOptions: { onInvalid: 'reject' }` answers a 400 when the URL has a key the schema drops, whether the key is unknown
(`?srot=name`) or its value is invalid (`?sort=nmae`). The message names the keys, never the values, and shows braces, apostrophes and control characters of a key as `\uXXXX` escapes.

- It covers every method, and a request an interceptor answers, such as an upload target. The 400 comes before the body is
  validated. A [live validation](validation.md#never-in-a-live-validation) answers it only for
  what it can judge there.
- `__proto__` counts as a refused key.
- The `signature` and `expires` of a [signed URL](urls.md#signed-urls) never count when the schema does not take a field of that
  name, so a signed link passes. The one miss is a field of that name without a default that is not among the top-level
  `properties` of the schema's JSON Schema: the schema publishes none (a Valibot field that is only `optional()`), its converter
  throws or answers async, or the object sits deeper than one `anyOf`, `allOf` or `oneOf`. An invalid value there passes.

It suits a page whose links only your own code builds, such as an admin area:

```ts title="modules/notes/controllers/ListArchivedNotesController.ts"
import { Controller, defineRequest, type ContextOf } from '@marmeon/http';
import { rules as r } from '@marmeon/validation';

export const ListArchivedNotesRequest = defineRequest({
  query: r.query({
    sort: r.in(['title', '-title']).default('title'),
    page: r.integer().min(1).default(1),
  }),
  queryOptions: { onInvalid: 'reject' },
});

export class ListArchivedNotesController extends Controller {
  static request = ListArchivedNotesRequest;

  handle(ctx: ContextOf<typeof ListArchivedNotesRequest>) {
    return this.view('notes/Archive', { query: ctx.query });
  }
}
```

Leave it off a public page: others add keys to your links (`utm_source`, `fbclid`), and each of them would answer 400. It helps
you find a mistyped key, but it is no security check, because `r.query` drops a key it does not know, so it never reaches
`ctx.query` in any mode. A route that sets `'reject'` without a `query` schema, or an `onInvalid` other than `'fallback'`,
`'redirect'` and `'reject'`, fails when the app starts.

The page gets the parsed query and its defaults with it, so the browser never parses a URL itself. `<Link query>` and
`useQueryState()` are typed by the same schema, and the [pagination](pagination.md#searching-and-sorting) page shows them. A
[data table](tables.md#the-url-is-strict) is stricter on purpose: an unknown sort or filter there answers 400.

## Files

A file field of a `multipart/form-data` body arrives in `ctx.input()` as a `File`. The whole body is held in memory and counts
against `SERVER_MAX_BODY_MB`, and an empty file field, where nothing was chosen, is left out.

For files from your users, use the `upload()` rule of `@marmeon/storage` instead. The browser sends the file ahead of its form,
streamed to a private disk with progress, and the form sends a token in its place. On submit, the rule checks the token, the size
and the file's type by its first bytes, never by its name:

```ts title="modules/notes/controllers/AttachFileController.ts"
import { can } from '@marmeon/auth';
import { Controller, defineRequest, type ContextOf } from '@marmeon/http';
import { Storage, upload } from '@marmeon/storage';
import { rules as r } from '@marmeon/validation';
import { NotePolicy } from '../policies/NotePolicy.ts';

export const AttachFileRequest = defineRequest({
  schema: r.object({ file: upload({ maxBytes: 5_000_000, mime: ['image/png', 'image/jpeg', 'application/pdf'] }) }),
  authorize: can(NotePolicy, 'update', 'note'),
});

export class AttachFileController extends Controller {
  static request = AttachFileRequest;

  readonly #storage: Storage;

  constructor(storage: Storage) {
    super();
    this.#storage = storage;
  }

  async handle(ctx: ContextOf<typeof AttachFileRequest>) {
    const path = await ctx.body.file.store(this.#storage.disk('local'), `notes/${ctx.params.note.id}`);
    return this.json({ path });
  }
}
```

`store()` uses the upload once and moves it to its place, under a random name. Whoever may send the form may upload its files: the
route's middleware and `authorize` decide both, and the route has to say who may call it, as the
[authorization](authorization.md#every-route-decides) page explains. An upload belongs to the session it was made in. The [file
storage](storage.md#uploads) page explains disks, the uploads table and its clean-up, and the [forms](forms.md#uploads) page shows
the browser's side.

## Cookies

`ctx.cookies` reads the cookies the client sent and queues the ones the response sets:

```ts title="modules/notes/controllers/UpdateNoteLayoutController.ts"
import { Controller, defineRequest, type ContextOf } from '@marmeon/http';
import { rules as r } from '@marmeon/validation';

export const UpdateNoteLayoutRequest = defineRequest({
  schema: r.object({ layout: r.in(['grid', 'list']) }),
});

export class UpdateNoteLayoutController extends Controller {
  static request = UpdateNoteLayoutRequest;

  handle(ctx: ContextOf<typeof UpdateNoteLayoutRequest>) {
    ctx.cookies.set('notes_layout', ctx.body.layout, { maxAge: 60 * 60 * 24 * 365 });
    return this.back();
  }
}
```

`get(name)`, `has(name)` and `all()` read what the client sent, never what this request queued. `set(name, value, options)` and
`delete(name, { path, domain })` queue a cookie for whatever response the request ends with: a page, a redirect or an error page.
Pass `delete` the same `path` and `domain` the cookie was set with. Incoming cookies whose names are not RFC 6265 tokens, such as `a[b]` or `x:y`, are ignored.

`set` throws a `TypeError` for a value that has half of a surrogate pair, encrypted or not: check it with [`wellFormed()`](validation.md#lone-surrogates). It throws for a `path` or `domain` with `;`, a control character or a character above U+00FF, and `delete` does too. It throws for a `sameSite` other than `lax`, `strict` or `none`, a `maxAge` that is not a span of time and an `expires` that is not a valid date.

| Option | Default |
| --- | --- |
| `path` | `/`. |
| `httpOnly` | `true`: scripts cannot read the cookie. |
| `sameSite` | `lax`. `none` requires `secure`, and throws without it. |
| `secure` | `true` when `APP_URL` starts with `https://`, or as `SESSION_SECURE_COOKIE` says. `secure: false` turns it off for one cookie. |
| `maxAge`, `expires` | none: a session cookie, which ends when the browser session does. `maxAge` is a number of seconds or a [`Duration`](time.md#spans-of-time) (`{ days: 365 }`), written as whole seconds, rounded down. |
| `domain` | none: the cookie belongs to the host that set it. |

A name that starts with `__Host-` is only set with `secure`, `path: '/'` and no `domain`, as a browser demands; anything else throws, also for `delete`. A name that starts with `__Secure-` needs `secure`. Both prefixes match in any case. The session and remember-me cookies carry `__Host-` when cookies are `Secure` ([details](session.md#the-__host--prefix)).

In the `web` group, every cookie is encrypted with the app's key on its way out and decrypted on its way in. A cookie that fails to
decrypt, such as one a page's script wrote, is gone from `ctx.cookies`. The `XSRF-TOKEN` cookie is the one exception, since your
page's JavaScript reads it. Routes of the `api` group read and write cookies as they are.

`CookieEncryption.except(...names)` leaves more cookies unencrypted, for a script of your own that has to read one. A service
provider takes `CookieEncryption` from the container and calls it. A value in such a cookie is readable and writable by whoever
holds the browser, and by every script of the page. Never name a session or remember-me cookie, and nothing that decides who
someone is or what they may do.

Requests that only read, such as an island's, may not set cookies. A `set` there throws in development and in tests, and is
logged and dropped everywhere else.
The [request lifecycle](lifecycle.md#requests-that-only-read) page lists them.

## The client's address

`ctx.ip` is the client's IP address. Without trusted proxies it is the address of whoever connected. Behind a proxy listed in
`SERVER_TRUSTED_PROXIES`, it is the right-most `X-Forwarded-For` entry that is not a trusted proxy itself, since entries further left are
whatever the client claimed. In tests, `ctx.ip` is undefined unless the request comes from `app.withIp('203.0.113.9')`, which
sends it like a socket's peer address (see the [HTTP tests](http-tests.md#request-defaults) page).

A service that has no `ctx`, such as a listener of the sign-in event or the listener of an [audit trail](events.md#an-audit-trail),
injects `ClientInfo` of `@marmeon/http` instead. It holds the request's `ip` and `userAgent`, and both are undefined outside a
request. The [deployment](deployment.md#trusted-proxies) page
explains how to list your proxies.

## What the client expects

`ctx.expectsJson()` is true when JSON is the first type in the request's `Accept` header, or for an `XMLHttpRequest` that
accepts anything. The framework asks it too: a guest who expects JSON gets a 401 from `authenticate()` instead of a redirect to
the login page, and invalid input gets a 422 with the errors instead of a redirect back to the form.
These answers, and the redirects they replace, carry `Vary: Accept, X-Requested-With`; your own middleware should do the same, see
[middleware](middleware.md#middleware-objects).

## The CSP nonce

`ctx.nonce()` returns the nonce of the response's Content-Security-Policy, the same value for the whole response. Pages rendered
from `index.html` carry it already, so you need it only for HTML your controller writes itself:
`<script nonce="${ctx.nonce()}">`. The [Content Security Policy](csp.md#the-nonce) page explains the policy.

## Configuration

| Variable | Default | Effect |
| --- | --- | --- |
| `SERVER_MAX_BODY_MB` | `8` | The largest request body in MB (1,024-based), a whole number from 1 to 1024, because the body is buffered in memory; larger files go through `upload()`. A larger body is a 413. Less than 1 MB: `createHttpKernel(application, { maxBodyBytes })`. One route can lower it with [`maxBodyBytes()`](#a-smaller-limit-on-one-route). Uploads through `upload()` have their own limit. |
| `SERVER_MAX_FORM_FIELDS` | `50000` | The most [fields and groups](#the-body) one form body may build, a whole number from 1 to 1000000. A larger form is a 413. In a test, `createHttpKernel(application, { maxFormFields })`. |
| `SERVER_TRUSTED_PROXIES` | none | The proxies whose `X-Forwarded-*` headers count, as addresses or ranges, or `*`. |

## Testing

A test sends the body as a form, as JSON or as multipart, and the query in the path:

```ts title="modules/notes/notes.test.ts"
import { createTestApp, type TestApp } from '@marmeon/testing';
import { beforeEach, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '#modules/auth';

let app: TestApp;
beforeEach(async () => {
  app = await createTestApp(application, { database: 'refresh' });
});

it('falls back to the default sort', async () => {
  const ada = await app.factory(UserFactory).create();
  await app.actingAs(ada).get('/notes?sort=nope').assertOk().assertPage('notes/Index');
});
```

`app.post(path, { form })`, `{ json }` and `{ multipart }` send the body, and `app.upload()` sends a file the way the browser
does. The [HTTP tests](http-tests.md) page covers every request helper.
