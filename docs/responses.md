# Responses

## Introduction

What a controller returns becomes the response. Most controllers answer with a page or a redirect, and the base class `Controller`
has a method for each kind of answer:

```ts title="modules/notes/controllers/ShowNoteController.ts"
import type { Authenticated } from '@marmeon/auth';
import type { Row } from '@marmeon/database';
import { Controller, type HttpContext } from '@marmeon/http';

export class ShowNoteController extends Controller {
  handle(ctx: HttpContext<Authenticated, { note: Row<'notes'> }>) {
    if (ctx.params.note.user_id !== ctx.user.id) return this.redirect().route('notes.index');
    return this.view('notes/Show', { note: ctx.params.note });
  }
}
```

A result is a description, not a finished response. The framework turns it into one at the end of the request, because only then
does it know who asked: a browser's first visit gets a server-rendered document, a visit inside the app gets the page as JSON.

## Pages

`this.view(name, props)` answers with a page. The name is the view's path inside its module's `views/` folder:
`notes/Show` is `modules/notes/views/Show.tsx`. A name without a view is a compile error, and so is a prop the view does not get,
since the view takes its props from the controller's type:

```tsx title="modules/notes/views/Show.tsx"
import type { PageProps } from '@marmeon/http';
import { Head } from '@marmeon/react';
import type { ShowNoteController } from '../controllers/ShowNoteController.ts';

export default function Show({ note }: PageProps<ShowNoteController>) {
  return (
    <main>
      <Head title={note.title} />
      <h1>{note.title}</h1>
      <p>Written {note.created_at}</p>
    </main>
  );
}
```

Props travel as JSON, and the view's types say so: a `Date` prop arrives as a string, a `Map` as an empty object, and a field that
is `undefined` not at all. Send only what the page shows. Every prop reaches the browser, so a column such as a password hash must
never be in it.

The status defaults to 200. A last argument of options sets another, and headers:
`this.view('notes/Gone', { id }, { status: 410 })`. A status that is not a whole number from 200 to 599 throws a `TypeError`, and a view always has a body, so 204, 205 and 304 throw too. The [pages](pages.md) page covers views, layouts and the head.

### Props that load later

A prop can be more than a value. A function is called only when the response includes the prop, `optional()` sends a prop only
when the page asks for it, `defer()` loads it right after the page shows, and `merge()` appends what a partial reload brings:

```ts title="modules/notes/controllers/ShowNoteHistoryController.ts"
import type { Authenticated } from '@marmeon/auth';
import type { Row } from '@marmeon/database';
import { Controller, defer, optional, type HttpContext } from '@marmeon/http';
import { NoteHistory } from '../NoteHistory.ts';

export class ShowNoteHistoryController extends Controller {
  readonly #history: NoteHistory;

  constructor(history: NoteHistory) {
    super();
    this.#history = history;
  }

  handle(ctx: HttpContext<Authenticated, { note: Row<'notes'> }>) {
    const { note } = ctx.params;
    return this.view('notes/Show', {
      note,
      history: defer(() => this.#history.of(note.id)),
      stats: optional(() => this.#history.stats(note.id)),
    });
  }
}
```

The [deferred props](deferred-props.md) page explains each of them, with islands and polling.

### Shared props

Some props belong to every page: the signed-in user, the languages of a switcher. A middleware shares them with `SharedData`, and
`interface SharedProps` declares their types:

```ts title="middleware/ShareAppProps.ts"
import { once, SharedData, type HttpContext, type Next } from '@marmeon/http';
import { Locales } from '@marmeon/i18n';

declare module '@marmeon/http/page' {
  interface SharedProps {
    /** Optional: a path without a route passes no group's middleware, and its error page has no shared props. */
    locales?: readonly string[];
    support?: { email: string };
  }
}

export class ShareAppProps {
  readonly #shared: SharedData;
  readonly #locales: Locales;

  constructor(shared: SharedData, locales: Locales) {
    this.#shared = shared;
    this.#locales = locales;
  }

  handle(_ctx: HttpContext, next: Next<{}>) {
    this.#shared.share('support', { email: 'help@example.com' }).share('locales', once(() => this.#locales.supported));
    return next();
  }
}
```

List the class in the `web` key of `middleware` in `bootstrap/app.ts`. A function is evaluated only when a page renders, at most
once per request, never for a redirect or JSON. If one throws, the page fails once the others have settled, with the error of
the first in prop order (shared props first). The wrappers of page props work here too. The page's own prop of the same name
wins, and `usePage().props` reads the shared ones in any component.

> [!WARNING]
> A middleware runs before the route's bindings and checks. Do not share anything about a bound record from it: the page of a
> 404 or 403 for somebody who may not see the record would carry it. Share it with the route's
> [`afterAuthorize`](routing.md#after-the-checks) instead, which runs only once every check has passed:
>
> ```ts
> const project = Route.bind('project', ProjectRepository).authorize(can(ProjectPolicy, 'view', 'project')).afterAuthorize((ctx, resolve) => {
>   resolve(SharedData).share('project', { name: ctx.params.project.name });
> });
> ```

Declare shared props as optional. A path that matches no route passes no group's middleware, so its 404 page renders without
them, inside the same layout. The starter kit shares the signed-in user as `auth`, and the session shares the validation errors of
the last form as `errors`, its input as `_old` (bound to the submit and the form name it came with), the conflict of a stale save as `_conflict` and the name of the form they were sent back from as `_form`
(`null` when none names one, see [session](session.md#flash-data)). A page's own prop called `_conflict`, `_form` or `_old` is dropped, because
it would fake or hide what a form shows; the shared one always wins.

To pass the app's name or a public key from configuration to the browser, share it here. See [values for the
browser](configuration.md#values-for-the-browser).

### Once props

`once()` sends a prop with the first page that has it. The browser then keeps it for as long as the tab shows the app, and tells
the server which ones it holds, so the server skips them on later pages:

```ts
share('locales', once(() => this.#locales.supported));
countries: once(() => this.#countries.all(), { key: 'countries', for: { days: 1 } }),
```

The `key` lets several views share one value, and `for` (a [`Duration`](time.md#spans-of-time)) sends it again after that time. A full page load, such as
signing in or out, a new build or a language switch, starts over. A change of the page's language during client-side navigation (through the URL, say)
sends once props again too. A once prop is for data that is the same on every page, such as
a country list. Anything that changes while the page is open is a normal prop, and its value must be plain data: a `Map`, a
function or a promise inside it is a compile error.

## Redirects

`this.redirect()` sends the browser elsewhere. Name the route, and its parameters and query are checked against your routes:

```ts title="modules/notes/controllers/StoreNoteController.ts"
import type { Authenticated } from '@marmeon/auth';
import { Controller, defineRequest, type ContextOf } from '@marmeon/http';
import { rules as r } from '@marmeon/validation';
import { NoteRepository } from '../NoteRepository.ts';

export const StoreNoteRequest = defineRequest({
  schema: r.object({ title: r.string().trim().required().max(120) }),
});

export class StoreNoteController extends Controller {
  static request = StoreNoteRequest;

  readonly #notes: NoteRepository;

  constructor(notes: NoteRepository) {
    super();
    this.#notes = notes;
  }

  async handle(ctx: ContextOf<typeof StoreNoteRequest> & Authenticated) {
    const note = await this.#notes.insert({ user_id: ctx.user.id, title: ctx.body.title, body: '' });
    return this.redirect().route('notes.show', { note: note.id }, { tab: 'edit' });
  }
}
```

| Call | Goes to |
| --- | --- |
| `this.redirect('/notes')` | The URL as written. |
| `this.redirect().route(name, params, query)` | A named route. Parameters the path does not take go into the query. |
| `this.back(fallback)` | The previous page of this site, from the `Referer` header, or `fallback`, by default `/`. |
| `this.redirect().intended().route(name)` | The page remembered when a middleware sent the user to a sign-in, a password confirmation or a second factor, else the route. The guard that completed such a step in this request decides whose page it is, the route's guard only when none did ([the rules](authentication.md#protecting-routes)). |

A redirect answers a `GET` or `HEAD` with 302 and every other method with 303, so the browser follows a form's `PUT` or `DELETE` with a
`GET`. `.status(301)` sets another status, and `.header(name, value)` adds a header.

`back()` takes only a `Referer` of this host, and `intended()` only a path of this site, so neither can lead to another site. A referring page whose path starts with several slashes or backslashes (`https://app//evil.example`) is sent to `/evil.example` on this site, never to the host that a browser would read out of `//evil.example`.
`this.redirect(url)` goes wherever you say.

A request that keeps the page, such as a partial reload or an upload in a dialog, should not rely on `back()`, because the page may send no `Referer`. Name the page with `redirect().route(…)` or pass `back(fallback)`.

A client-side visit, form submission or upload request that is answered with a redirect to another origin (`this.redirect('https://other.example')`)
does not follow it: the server answers `409` with `x-marmeon-location` instead, and the browser leaves the app with a full page
load. The visit's `fetch` would otherwise send its `x-xsrf-token` header on to that origin. "Another origin" is measured against
the origin the request came to, so `//other.example` counts too. Redirects within the app, and the redirects of plain browser
requests, are unchanged.

> [!WARNING]
> Never pass a URL from the request, such as a `?next=` parameter, to `this.redirect(url)`. Anyone could send a link that leads
> through your app to a site of theirs. Check such a value with `isLocalPath()` of `@marmeon/http` first, which accepts only a
> path of this site. A path that dot segments turn into `//host`, such as `/a/..//host`, is refused as well.

### Flash data and flash messages

A redirect can carry data to the next request:

```ts
return this.back().with('email', ctx.body.email);
```

`with(key, value)`, or `with({ … })` for several, keeps the values in the session for the next request, where the injected
`Session` reads them with `get()`. `withErrors(errors)` and `withInput(input)` flash a form's errors and its input. `errors` is a `Record<string, readonly string[]>`, the field's name (`'email'`, or `'address.city'` for a nested one) with its messages: `withErrors({ email: ['Already taken.'] })`. A field whose
name looks secret, among them one that contains "password", "passcode", "secret", "token", "credential", "signature", "jwt", "recovery", "card", "cvc", "cvv" or
"iban", an API key, private key or session id, or a one-time code (`otp`, `totp_secret`, `code`, `sms_code`, `backup_codes`;
not `footprint`, `zip_code`, `language_code` or `promoCode`), the `_token`, a top-level `_back` and every file are left out of the input. The names follow the rules of [remembered input](forms.md#remembering-input), without `include`, and every field whose name your app added with `redact.keys` (or a package with `addKeys()`) is left out as well. The input that is kept goes to the browser as the page's `_old` prop, so flash only
input the user may see, never a value your server added. The framework does both for you when validation
fails, so you rarely call them. The errors and the input, whichever way you flashed them, wait for the page of that submit (for five minutes at most), as the
conflict of a stale save does, so a prefetch or another tab in between neither takes nor shows them; read them through the `errors`
and `_old` props and `old()`. See [flash data](session.md#flash-data). A page with several forms names each one with `formName`, so the errors reach only the form they belong to: see [several forms on one page](forms.md#several-forms-on-one-page).

A flash message is something to show the user once, such as "Note saved.":

```ts
return this.redirect().route('notes.index').flash('toast', { kind: 'success', message: 'Note saved.' });
```

It waits in the session for the next response the user sees, and fires exactly once in the browser, where the layout shows it
with `useFlash('toast', …)`. A prefetch or an island in between never takes it. The page that carries it is never kept by a cache ([headers](#headers)). Declare the keys and their data in
`interface FlashData`, and a wrong key or a wrong shape is a compile error:

```ts title="modules/notes/flash.ts"
declare module '@marmeon/http/page' {
  interface FlashData {
    toast: { kind: 'success' | 'error' | 'info'; message: string };
  }
}

export {};
```

A package declares its own keys in `PackageFlashData` instead, which leaves your `FlashData` as it is (see
[flash messages of a package](package-pages.md#flash-messages-of-a-package)).

A page and an action's JSON can carry a flash message too: `this.view(…).flash(…)` and `this.json(…).flash(…)`. Both flash data
and flash messages need a started session, so a route of the `api` group cannot use them: the redirect fails with an error that
names the route by its methods and pattern, and its name when it has one (never the path the request came with), and says to put it in the `web`
group, or to add `StartSession` to its group.

## JSON

`this.json(data)` answers with JSON. Its type travels to the browser: an action that calls the route gets
`result.data` typed as the data the JSON carries:

```ts title="modules/notes/controllers/PinNoteController.ts"
import type { Authenticated } from '@marmeon/auth';
import type { Row } from '@marmeon/database';
import { Controller, type HttpContext } from '@marmeon/http';
import { NoteRepository } from '../NoteRepository.ts';

export class PinNoteController extends Controller {
  readonly #notes: NoteRepository;

  constructor(notes: NoteRepository) {
    super();
    this.#notes = notes;
  }

  async handle(ctx: HttpContext<Authenticated, { note: Row<'notes'> }>) {
    await this.#notes.update(ctx.params.note.id, { pinned: true });
    return this.json({ pinned: ctx.params.note.id });
  }
}
```

The status defaults to 200; `this.json(data, { status: 201 })` sends another. `this.json(undefined)` answers 204 with no body. A status that is not a whole number from 200 to 599 throws a `TypeError`, and so does 204, 205 or 304 with data.
An API client gets the same JSON, and the [actions](actions.md) page shows how a page calls such a route without leaving.

## Conflict

`conflict(current)` answers a save that went stale: someone else changed the record first. It is a function you import from
`@marmeon/http`, not a method of the controller. Return it, do not throw it. A data layer that gives a `Result` maps its `err` to it:

```ts title="modules/notes/controllers/SaveNoteController.ts"
import { can } from '@marmeon/auth';
import type { Row } from '@marmeon/database';
import { conflict, Controller, defineRequest, type ContextOf } from '@marmeon/http';
import { rules as r } from '@marmeon/validation';
import { NotePolicy } from '../policies/NotePolicy.ts';
import { NoteRepository } from '../NoteRepository.ts';

export const SaveNoteRequest = defineRequest({
  schema: r.object({ body: r.string().required(), version: r.integer().required() }),
  authorize: can(NotePolicy, 'update', 'note'),
});

export class SaveNoteController extends Controller {
  static request = SaveNoteRequest;

  readonly #notes: NoteRepository;

  constructor(notes: NoteRepository) {
    super();
    this.#notes = notes;
  }

  async handle(ctx: ContextOf<typeof SaveNoteRequest, { note: Row<'notes'> }>) {
    const saved = await this.#notes.saveIfCurrent(ctx.params.note.id, ctx.body.body, ctx.body.version);
    if (!saved.ok) return conflict({ version: saved.error.version, body: saved.error.body });
    return this.json({ version: saved.value.version });
  }
}
```

An action gets `{ kind: 'conflict', current, message }`, with `current` typed as `Serialize<T>` (what JSON makes of it). An API client
gets status `409` with `{ message, current }` and the header `x-marmeon-conflict: 1`. `message` is the framework's text in the
request's language; `conflict(current, { message: 'notes.stale' })` sends a text of yours or a key of your language files. The
second argument takes `message` and nothing else; any other option is a `TypeError`.

The answer to an action or an API client is never cached, takes no flash messages and never carries a location. A request that asks
for a page, such as a visit or a form of `useForm`, or a request whose first accepted type is HTML, such as a form posted without
JavaScript, is answered like a failed validation: it goes back to the page its `_back` field names (for a form sent from this site), else the page it came from (the `Referer`, else `/`; see [validation](validation.md#from-schema-to-handler)), and the
session keeps the conflict and the input of the form for that page. The page of the document that sent the form takes it, once; a
prefetch or another tab's request in between leaves it waiting. The form shows it as `form.conflict`; see
[forms](forms.md#conflicts).

Going back needs a write (`POST`, `PUT`, `PATCH` or `DELETE`) in a route with a session, such as the `web` group. A request that
asks for a page and is a `GET`, or reaches a route without a session, answers `406`, whatever headers the client sent: an API route
never turns into a redirect or a failure. An action or a JSON client still gets the `409`. Every other request is answered, an API client with no `Accept` header or with `*/*` included.
A table's action cannot return it; see [tables](tables.md#the-answer).

## Other results

| Result | Response |
| --- | --- |
| A `Response` made by your code | Goes out as it is. |
| A string | Text: `text/plain; charset=utf-8`, the body as written. |
| An `Html`, from the `html` template | HTML: `text/html; charset=utf-8`. |
| An object or an array | JSON. |
| `null` or `undefined` | An empty 204. |

A `HEAD` request to a route gets the `Content-Length` of a string, an `Html`, an object or an array; [Bodies and connections](deployment.md#bodies-and-connections) lists the cases where it gets none.

A `Response` that your code made goes out as it is, also a subclass of `Response` and a clone of one. A `Response` from `fetch()` or its clone, `Response.error()`, and one whose body is read or locked are refused with a `TypeError`, and the request answers `500`. `fetch()` has already decoded a compressed body, so build a `Response` of your own from its body and the headers you choose to pass on, and leave out `Content-Encoding` and `Content-Length`. The refusal applies to what a route, a table action and the error handler return. A middleware that returns such a `Response` sends it as it is, every header included, so a middleware builds a `Response` of its own from the body and the headers it chooses, without `Content-Encoding` and `Content-Length`. A `Response` with a body, or one that the framework made, such as a page, JSON, a redirect or an error page, belongs to the first request that a route, the error handler or a middleware returns it for. When a middleware or the route hands it to another request too, that request is refused at that layer, before any middleware outside it gets the response. The answer of the error handler is claimed the same way: a handler that keeps one gets a fresh `500` for the second request. The request answers a reported `500`, for every method, `HEAD` included. Two framework answers are not tracked: the redirect of the devtools pages and the `HEAD` answer of their event stream. The first request keeps its answer and its headers. A body-less `Response` that your middleware builds itself, such as `new Response(null, { status: 403 })`, is not tracked. It goes to every request with every header it carries. A clone is a new `Response`: it carries the headers the original had when it was cloned, and it is not tracked either, so a middleware that hands out `cached.clone()` sends those headers to every request. The first request to return a `Response` owns it. A middleware that waits between building a response and returning it can hand it to a request that overtakes. A middleware that keeps a response and sets a header before handing it out again sets that header on the first request's response. Build a `Response` for each request.

> [!WARNING]
> A string is never markup: the browser shows `<script>` in it as text. To send HTML, return the `html` template below or a
> page.

### HTML you write yourself

The `html` template of `@marmeon/core` escapes every value it interpolates, so a name like `<script>` arrives as text:

```ts title="modules/notes/controllers/ShowNoteSnippetController.ts"
import type { Row } from '@marmeon/database';
import { html } from '@marmeon/core';
import { Controller, type HttpContext } from '@marmeon/http';

export class ShowNoteSnippetController extends Controller {
  handle(ctx: HttpContext<{}, { note: Row<'notes'> }>) {
    const { note } = ctx.params;
    return html`<article><h1>${note.title}</h1><p>${note.body}</p></article>`;
  }
}
```

Its result goes out as `text/html`; a plain string with the same characters goes out as text. Nested templates and lists of them stay markup, and `null`, `undefined` and `false` vanish. `raw(markup)` marks markup you trust,
never input. The escaping covers text and quoted attributes, not URLs: put only links you built yourself into an `href`. A script
tag in such HTML needs the response's nonce, `ctx.nonce()`, under a Content-Security-Policy.

### Headers

A redirect takes headers with `.header(name, value)`. A page or JSON takes them, and its status, in a last argument of
options: `this.view(name, props, { status, headers })` and `this.json(data, { status, headers })`. The functions `view()` and
`json()` of `@marmeon/http` take the same options:

```ts title="modules/notes/controllers/ShowDraftController.ts"
import type { Authenticated } from '@marmeon/auth';
import type { Row } from '@marmeon/database';
import { Controller, type HttpContext } from '@marmeon/http';

export class ShowDraftController extends Controller {
  handle(ctx: HttpContext<Authenticated, { note: Row<'notes'> }>) {
    return this.view('notes/Show', { note: ctx.params.note }, { headers: { 'x-robots-tag': 'noindex' } });
  }
}
```

The view's props are typed from this controller the same way. A header that every response of some routes needs belongs in a
middleware, which the [middleware](middleware.md#changing-the-response) page shows.

Pages of a signed-in user go out with `Cache-Control: no-store, private`, so the browser does not show them again after a
sign-out. A route that may be kept sets its own header, for example with the `cacheControl()` middleware:

```ts
Route.middleware(authenticate()).middleware(cacheControl('private, max-age=60')).authorize(everyone).get('/notes/report', ShowReportController);
```

A page that carries a flash message, a `_conflict` prop or the input of a form (`_old`) is sent with `no-store`, and the
`cacheControl()` middleware does not apply to it, since it sets the header only when none is set. From the `Cache-Control` you give the view in `headers`, the page keeps
only `private`, `no-cache`, `no-transform` and `must-revalidate` (a qualified `private="x"` becomes `private`); every other directive is dropped, and so
are `CDN-Cache-Control` and `Surrogate-Control`.

The answer to an action or a live validation, and the `409` that makes the client load a page fully, are always `no-store`, also without a
session. That replaces a `Cache-Control` of your route or middleware and removes `CDN-Cache-Control` and `Surrogate-Control`. When an
island's route refuses or fails, the answer is `no-store` unless you set a `Cache-Control` of your own; that one is made `private`, and the two CDN headers are removed.

The framework also sends these answers as `no-store` without `CDN-Cache-Control` and `Surrogate-Control`, even when a middleware sets
`Cache-Control` or one of the other two on them later:

- an answer of [`credentialPage()`](security.md#a-link-that-is-a-credential), with `query` only for a URL that carries one of the parameters
- every answer of a [temporary file link](storage.md#public-and-private-files)'s route, a refused signature included
- a page that carries a flash message, `_old` or `_conflict`
- the `409` of `conflict()` to an API client
- the answer of `closeLayer()` to an open layer
- the redirect of a localized route to the visitor's locale
- the session's epoch and the live stream
- an MCP endpoint
- a table's CSV export and the [answer of a table action](tables.md#the-answer); a refusal by the page's middleware or `authorize` keeps its headers
- the document of a layer whose base is one of these

Their `Cache-Control` keeps `private`, `no-cache`, `no-transform` and `must-revalidate` beside `no-store`. A
`no-store` that you set yourself does not make an answer one of these. A CDN header that you set beside it stays, as long as the
answer belongs to no session and sets no cookie. An answer that your middleware puts in place of one of these is treated the same.
An answer that a global middleware gives before the route runs is your own and keeps its headers, except on the paths of the session's epoch and the live stream. A header that only one CDN or proxy reads, such as `X-Accel-Expires`, is not removed: do not
set one on these routes. A page that renders an island of a `credentialPage()` route needs the middleware on its own route too.

Never use `public` for anything that depends on the user: a shared cache would hand it to the next visitor. A page whose URL is a
credential takes the `credentialPage()` middleware instead; it also sets `Referrer-Policy: no-referrer`, so the token does not leave in a `Referer`.
That leaves `back()` without a `Referer` on such a page: a form on it returns by an explicit redirect. See
[a link that is a credential](security.md#a-link-that-is-a-credential).

A response that sets a cookie, or belongs to a session, is never shared: the framework turns `public` into `private` (dropping `s-maxage`, `proxy-revalidate`, `CDN-Cache-Control` and `Surrogate-Control`) and logs a warning once per route. Beside `no-store`, it also drops `must-understand`. Cache public pages in a group without the session. Such a page's islands run without the visitor's cookies, and an island whose route starts the session loads in the browser instead ([how islands load](deferred-props.md#how-islands-load)).

Since that answer stays in the browser's cache, the app signs out with `history.clear({ siteData: ['cache', 'storage'] })` after `signOut()`; see [the browser's storage on sign-out](client-features.md#the-browsers-storage-on-sign-out).

#### Protocol headers

A page and its JSON are the same URL: the client sends request headers that change the answer, so a shared cache in front of the
app must keep one copy per combination. `@marmeon/http/protocol` exports their names: `PAGE_HEADER` (`x-marmeon`, the client wants
the page object as JSON; its value is `PROTOCOL_VERSION`), `REGION_HEADER` (an island or a layer), `PARTIAL_COMPONENT_HEADER`, `PARTIAL_DATA_HEADER` and
`PARTIAL_EXCEPT_HEADER` (a partial reload), `PURPOSE_HEADER` (a prefetch, with the browser's own `sec-purpose`), `ONCE_HEADER` and
`ONCE_SCOPE_HEADER` (the once props the tab holds) and `VERSION_HEADER` (the build the client runs). A middleware that caches
publicly names all of them in `Vary`; leaving one out lets the cache serve an island, a partial reload or a page without its once
props to a request that asked for another:

```ts title="modules/site/middleware/CachePublicly.ts"
import {
  ONCE_HEADER,
  ONCE_SCOPE_HEADER,
  PAGE_HEADER,
  PARTIAL_COMPONENT_HEADER,
  PARTIAL_DATA_HEADER,
  PARTIAL_EXCEPT_HEADER,
  PURPOSE_HEADER,
  REGION_HEADER,
  VERSION_HEADER,
} from '@marmeon/http/protocol';

export const PAGE_VARY = [
  PAGE_HEADER,
  REGION_HEADER,
  PARTIAL_COMPONENT_HEADER,
  PARTIAL_DATA_HEADER,
  PARTIAL_EXCEPT_HEADER,
  PURPOSE_HEADER,
  'sec-purpose',
  ONCE_HEADER,
  ONCE_SCOPE_HEADER,
  VERSION_HEADER,
];
```

An app with package entries adds `ENTRY_HEADER` (`x-marmeon-entry`, the document the tab runs in) to that list: the same URL is a page for one document and a `409` for another.

The same entry has the `PageObject` and `RegionObject` types of the answer, and the checks `isPrefetch(request)`,
`isActionRequest(request)` and `regionOf(request)`. The header names and the page object are public API, so a change to
them is a breaking change of the framework. The types you augment (`Views`, `SharedProps`, `FlashData`, and `PackageFlashData` for a
package) are in `@marmeon/http/page`.

### Cookies

`ctx.cookies.set(name, value, options)` queues a cookie for whatever response the request ends with, a page, a redirect or an
error page alike. The [requests](requests.md#cookies) page covers the options and their defaults.

`set()` throws a `TypeError` that names the cookie when the value has half of a surrogate pair, encrypted or not. Check a value with [`wellFormed()`](validation.md#lone-surrogates). The same error follows a `path` or `domain` with `;`, a control character or a character above U+00FF.

### Downloads

`serveFile()` of `@marmeon/storage` answers with a file of a disk:

```ts title="modules/notes/controllers/DownloadAttachmentController.ts"
import type { Authenticated } from '@marmeon/auth';
import type { Row } from '@marmeon/database';
import { Controller, type HttpContext } from '@marmeon/http';
import { serveFile, Storage } from '@marmeon/storage';

export class DownloadAttachmentController extends Controller {
  readonly #storage: Storage;

  constructor(storage: Storage) {
    super();
    this.#storage = storage;
  }

  handle(ctx: HttpContext<Authenticated, { attachment: Row<'attachments'> }>) {
    const { attachment } = ctx.params;
    return serveFile(this.#storage.disk('local'), attachment.path, ctx.request, {
      cacheControl: 'private, no-store',
      filename: attachment.name,
      ranges: true,
    });
  }
}
```

The file streams from the disk with `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox`. Everything but
raster images goes out as an attachment, so HTML, SVG or a PDF is downloaded instead of shown on your app's origin. A missing file
is a 404. The route's middleware and policy decide who may download: check them as for any other route.

A player seeks in a video by asking for parts of it. `ranges: true` makes `serveFile()` answer a `Range` request of a GET with
`206 Partial Content`, or with `416` when the range starts at or after the file's end or asks for the last 0 bytes, and ask the
disk for those bytes only, as the controller above does.

Only a disk from `Storage` that honours ranges (local, memory, S3, or a driver with `acceptsRanges: true`) answers a range. A disk
object of your own, or a wrapper around any disk, one from `Storage` included, gets the whole file. A route that changes the bytes `serveFile()` returns leaves
`ranges` off. A wrapper that changes no bytes, such as a key prefix or logging, is not needed: map the key in the route and pass
the disk from `Storage`.

Without the option every request gets the whole file. Leave it off where one request must be one download: a route that counts
downloads, spends a one-time link or throttles by bytes would see one request per seek. The
[file storage](storage.md#ranges-and-video) page lists what a `206` keeps and what a route in front of it sees.

A file your code makes, a JSON export say, goes out as a `Response` of its own. `contentDisposition()` of
`@marmeon/http` names it (`@marmeon/storage` exports the same function): the encoder `serveFile()` and the table exports use, safe for any name, even one made from what a person typed.
The header gets an ASCII fallback in which quotes, backslashes, slashes, percent signs, control characters and non-ASCII characters are `_`
(a line break cannot split the header), and the real name as `filename*` (UTF-8, RFC 8187). Use `'inline'` instead of
`'attachment'` only for a type a browser may show on your app's origin, a raster image.

```ts title="modules/account/controllers/ExportProfileController.ts"
import type { Authenticated } from '@marmeon/auth';
import { contentDisposition, Controller, type HttpContext } from '@marmeon/http';

export class ExportProfileController extends Controller {
  handle(ctx: HttpContext<Authenticated>) {
    return new Response(JSON.stringify({ name: ctx.user.name, email: ctx.user.email }, null, 2), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': contentDisposition('attachment', `${ctx.user.name}-profile.json`),
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  }
}
```

`private, no-store` keeps a shared cache from holding one account's data. The name keeps the characters of the person's name
(`Zoë-profile.json` downloads as written); the length is not limited, so cut a long one yourself.

A generated image of a one-time link, say a QR code, is as secret as the link, so its route takes
`credentialPage()`:

```ts
Route.middleware(credentialPage()).authorize(everyone).get('/invites/:token/code.png', ShowInviteCodeController);
```

A test reads the image with `bytes()`:

```ts
const image = await app.get(`/invites/${token}/code.png`).assertOk().assertHeader('content-type', 'image/png');
expect(Array.from(image.bytes().slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
```

A file the browser should fetch later, say from a mail, gets a signed link instead:
`await this.#storage.disk('local').temporaryUrl(key, { expiresIn: { minutes: 5 } })`. Redirect to it, or send it along. The
[file storage](storage.md#public-and-private-files) page covers disks and their URLs.

## Testing

A test asserts what a controller answered:

```ts title="modules/notes/notes.test.ts"
import { createTestApp, type TestApp } from '@marmeon/testing';
import { beforeEach, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '#modules/auth';
import type { ShowNoteController } from './controllers/ShowNoteController.ts';
import { NoteRepository } from './NoteRepository.ts';

let app: TestApp;
beforeEach(async () => {
  app = await createTestApp(application, { database: 'refresh' });
});

it('shows a note to its author', async () => {
  const ada = await app.factory(UserFactory).create();
  const note = await app.make(NoteRepository).insert({ user_id: ada.id, title: 'Draft', body: '' });
  await app.actingAs(ada).get(`/notes/${note.id}`).assertOk().assertPage<ShowNoteController>('notes/Show', { note: { title: 'Draft' } });
});
```

`assertRedirect(url)`, `assertJson(data)`, `assertFlash(key, data)` and `assertHeader(name, value)` check the other kinds of
answer. The [HTTP tests](http-tests.md) page covers every assertion.
