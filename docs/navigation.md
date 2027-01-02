# Navigation & View Transitions

## Introduction

A Marmeon app moves between pages without loading a new document. A `<Link>` asks the server for the next page's props, the
browser swaps the page in place, and the layout around it stays:

```tsx title="modules/notes/views/Index.tsx"
import type { PageProps } from '@marmeon/http';
import { Head, Link } from '@marmeon/react';
import type { ListNotesController } from '../controllers/ListNotesController.ts';

export default function Index({ notes }: PageProps<ListNotesController>) {
  return (
    <main>
      <Head title="Notes" />
      <ul>
        {notes.map((note) => (
          <li key={note.id}>
            <Link route="notes.show" params={{ note: note.id }} prefetch>
              {note.title}
            </Link>
          </li>
        ))}
      </ul>
    </main>
  );
}
```

Each visit writes a history entry, so Back and Forward work as in any website. The entry holds the URL and the scroll position,
never the page's data. This page covers links and visits, prefetching, the history, what happens to unsaved changes when the user
leaves, and how to animate page changes with view transitions.

## Links

### Links to routes

`<Link route>` takes a route name, its parameters and its query, all checked against `bootstrap/routes.ts`:

```tsx
<Link route="notes.show" params={{ note: note.id }}>{note.title}</Link>
<Link route="notes.index" query={{ sort: '-updated', page: 2 }}>Recently edited</Link>
<Link href="https://example.com/help">Help</Link>
```

A route under [`Route.localized()`](routing.md#routes-under-a-locale) takes the locale of the page on screen, so on a German page
`<Link route="about.index">` leads to `/de/about` (to `/about` when `de` is the [locale without a prefix](routing.md#the-default-locale-without-a-prefix)), and `params={{ locale: 'en' }}` chooses another language
([language switcher](localization.md#a-language-switcher)). The same goes for `route()`, `useRoute()`, `<Form route>`, `useForm(name)`, `useAction(name)` and `<Island route>`.

A typo in the name, a missing parameter or a query field the route's query schema does not have is a compile error. A link to the
page on screen leaves out query fields that are at their default. `href` takes any URL instead, unchecked. A link opens normally
when it is not a plain left click, when it leads to another site, or when its `target` is not `_self`.

`<Link route>` takes only routes that the browser may know and that render a page. An island's route, an API route and an
`.internal()` one are compile errors. The [URL generation](urls.md#in-the-browser) page explains which routes the browser knows,
and `useRoute()` for a URL without a link.

### Links that send

A link to a route of another method, such as `POST` or `DELETE`, renders a `<button>` that sends the request with the CSRF
token. The button sits in a real `<form>`, so it also works without JavaScript and before the app has started:

```tsx
<Link route="auth.logout">Sign out</Link>
<Link route="notes.archive" params={{ note: note.id }} confirm={{ message: 'Archive this note?', destructive: true }}>
  Archive
</Link>
```

`method` and `data` set the method and the body of an `href` link. `confirm` asks first, through the app's dialog: a message, or
an object with `title`, `confirmLabel`, `destructive` and `prompt`, a text the user must type. A no sends nothing.

Without JavaScript the browser posts the form, as it does for a [form](forms.md#without-javascript): `PUT`, `PATCH` and `DELETE`
travel as a hidden `_method` field, the page's CSRF token as `_token`, and the strings and numbers of `data` as hidden fields.
The token goes only to this site: a link whose `href` the browser reads as another origin, such as one with a scheme or `//`, sends
none. The button takes no `formAction`, `formMethod`, `formTarget` or `formEncType`: they would send the form, token and all, to
another address or by another method than the one checked. Write a `<form>` of your own for such a button.
With JavaScript, every request of a visit, a reload, an action, an island or an upload's first step goes to this site's origin,
even from a page whose path starts with two slashes. An answer that comes from another origin, such as a redirect followed to
another site, is never read as a page: a visit, a reload or a layer loads that address in the browser, and a prefetch or a
background reload drops it. An upload's target route must be on this site; its second step may go to a presigned URL elsewhere.
Other values of `data` go along with JavaScript only. A link with `confirm` never sends without asking, so without JavaScript its
button does nothing. With JavaScript the click sends the request once, as a visit, and the browser does not post the form as well.

The form has the class `marmeon-link`, and `@marmeon/react/styles.css` lays it out as if it were not there, so the button flows
with the text around it. Without that stylesheet the form is a block of its own. Give the button its look through `className`.

A link that sends is a form in the markup, so it cannot sit where HTML allows no form: not in a `<p>`, a heading, a `<span>` or
another element that holds only text, and not in another form or `<Form>`. The browser would move it out of a `<p>` while it reads
the page, and the page would not hydrate. Put it in a `<div>`, a list item or a `<nav>` instead:

```tsx
<div role="note">
  Not confirmed yet. <Link route="auth.verification.send">Send the mail again</Link>
</div>
```

`assertHydrates()` in a [page test](testing-pages.md#server-rendering) fails on such markup.

### The current link

The link to the page on screen gets `aria-current="page"` and `data-current`, so assistive technology announces it and your
stylesheet can mark it. It is current when its URL is exactly the page's URL, with the query in any order. `activeMatch` makes it
current for more pages:

```tsx
<Link route="notes.index" activeMatch="notes.*">Notes</Link>
<Link route="auth.security" activeMatch={['auth.security', 'auth.tokens']}>Settings</Link>
<Link route="entries.index" params={{ collection: 'posts' }} activeMatch={{ name: 'entries.*', params: { collection: 'posts' } }}>
  Posts
</Link>
```

`activeMatch` takes a route name, a prefix with `*`, `*` alone, or a list of them, checked against your routes. To mark a link only
for one record or section, pass `{ name, params }` instead of the name: the link is current when the name matches and every
named path parameter equals the page's. The last link above stays current on every entry route of the `posts` collection, and on none
of another collection's. Values compare as text against what the URL holds, so `7` matches `/users/7`. A bound parameter compares the
URL's route key, not the record. A parameter whose value is `undefined` is left out of the comparison, so a pattern built from a
missing id is current on every page of the name. A localized route's parameters include `locale`, so `params: { locale: 'de' }`
works. For an address without the locale prefix, `locale` is the default locale. TypeScript checks `params` against the routes the
pattern covers: a name or key they lack is an error.
A link whose visit is under way gets `data-pending`.

On a page of an `.internal()` route, or of one in [`clientRoutes.except`](urls.md#which-routes-the-browser-knows), `activeMatch`
matches nothing, not even `*`. Only a link to the page's own URL is current there. To mark a section, compare
`usePage().component` or send a prop of your own.

Tabs are links too: make each one a route of its own when it is a page with its own address and checks, marked by `activeMatch`.
Make them a field of the page's query, declared in the route's request as `query: r.query({ tab: r.in(['summary', 'activity']).default('summary') })`,
when they show one record in different views; then `<Link route="notes.show" params={{ note: note.id }} query={{ tab: 'activity' }} preserveState>` or [`useQueryState()`](pagination.md#searching-and-sorting) switches them.

### Link options

| Prop | Effect |
| --- | --- |
| `replace` | Replaces the current history entry instead of adding one. |
| `preserveScroll` | Keeps the scroll position. By default a new page starts at the top. |
| `preserveState` | Keeps the page's component state when the same page comes back. A method other than `GET` does so by default. Without it, the page mounts anew, also after a partial reload. |
| `preserveUrl` | Keeps the address bar's URL, for "load more". Add `preserveState` to keep what the user typed. |
| `async` | Runs in the background: no progress bar, and it cancels no other visit. Its answer is dropped when it would take a guarded page or dialog off the screen, or mount it anew. |
| `only`, `except`, `reset` | A partial reload of the page on screen. Keeps component state only with `preserveState`, which is the default for a method other than `GET`. See [deferred props](deferred-props.md#partial-reloads). |
| `prefetch`, `cacheForMs` | Fetches the page ahead. See [prefetching](#prefetching). |
| `preload` | Loads the target's code ahead, without asking the server. See [loading the code only](#loading-the-code-only). |
| `instant` | Shows the target's placeholder at once. See [instant visits](#instant-visits). |
| `layer` | Opens the page as a dialog over this one. See [dialogs](dialogs.md). |
| `viewTransition` | Animates this page change. See [view transitions](#view-transitions). |
| `confirm` | Asks before the visit. |

## Visiting from code

`useRouter()` visits without a link:

```tsx title="modules/notes/views/Search.tsx"
import type { PageProps } from '@marmeon/http';
import { useRouter } from '@marmeon/react';
import { useEffect } from 'react';
import type { SearchNotesController } from '../controllers/SearchNotesController.ts';

export default function Search({ results }: PageProps<SearchNotesController>) {
  const router = useRouter<SearchNotesController>();
  useEffect(() => router.on('finish', () => document.getElementById('results')?.focus()), [router]);
  return (
    <main>
      <button type="button" onClick={() => void router.visit('/notes', { replace: true })}>All notes</button>
      <button type="button" onClick={() => void router.reload({ only: ['results'] })}>Refresh</button>
      <ul id="results" tabIndex={-1}>{results.map((note) => <li key={note.id}>{note.title}</li>)}</ul>
    </main>
  );
}
```

- **`visit(url, options)`** takes the link options above, plus `method`, `data` and `headers`. It resolves with the page's
  `PageInfo` (the same fields `usePage()` returns; `route`, `locale`, `query` and `flash` are present only when the page has them).
  It resolves with `undefined` when the visit did not land: it was cancelled or superseded by another visit, `confirm` or a
  guard refused it, it ended in a network or server exception, or the server refused a write with its error page. A visit also
  ends when its page is replaced or mounts anew, or its dialog closes, while a question is open. If that happens before the
  request is sent, the visit sends nothing, and no event or callback fires. A visit overtaken before it sent resolves with `undefined` without `onCancel`. A
  background visit (`async`) is still sent after a yes. A page your
  controller returns itself with a 4xx status is a page that landed. So is the page of a rejected form, and the page a
  [middleware sent a write to](forms.md#sending): a page is no proof of a save, so use `onSuccess`.
- **`reload(options)`** asks the server for the page on screen again, keeping the scroll position and the component state. It resolves like `visit()`.
- **`prefetch(url)`** fetches a page ahead.
- **`on(event, listener)`** listens to every visit and returns the function that stops listening. The events are `start`,
  `progress`, `success`, `error` (the answer brought validation errors), `exception` (offline, a server error, or a write the
  server refused), `cancel`,
  `finish` and `version`. A write that a middleware turned away never fires `success`. `error` fires only when the page it lands on carries a validation message; `exception` and `cancel` fire as for any visit. `success` hands the listener the page that landed as `PageInfo`, the fields `usePage()` returns; the
  `server` kind of `exception` carries the server's error page the same way (`page`), or the plain HTML of an answer from in
  front of the server (`html`).

Only `http:` and `https:` addresses are loaded. A `visit()`, a link click, an action's redirect and a `409` with
`x-marmeon-location` that name any other scheme, such as `javascript:`, `data:` or `blob:`, load nothing, however the scheme is
written (`JavaScript:`, a leading space, a tab inside it): the browser's URL parser decides, never the first characters. In
development the console says which scheme was refused. A `409` from signing in or out that names such an address still ends the
document: the page on screen loads again, so nothing of the signed-in user stays in memory. A link that sends to such an address
renders a button that submits nothing, in a form without an `action`. A GET `<Link>` renders the `href` you give it as an
anchor, and the browser decides what a click does there (React neutralises `javascript:` URLs, and browsers block top-level `data:`
navigation), so check an address a user wrote before you pass it on. A location that starts with `/` is a path of this site, even `//host/x`, so another host needs a full URL. Another `https:` site is loaded.

With the controller's type, `useRouter<SearchNotesController>()` checks the prop names of `only`, `except` and `reset`. A visit
also takes the callbacks `onStart`, `onProgress`, `onSuccess`, `onError`, `onException`, `onCancel` and `onFinish` for itself.
`onSuccess` gets the page as `PageInfo`, like `visit()` resolves with. The server's protocol fields (version, deferred props, layers,
the CSRF token) are not part of it: `useNewVersion()` and `on('version')`, `<Deferred>` and `<WhenVisible>`, `useLayer()` and `xsrfToken` have them.

## Prefetching

A prefetched page shows at once when the user clicks:

```tsx
<Link route="notes.show" params={{ note: note.id }} prefetch>{note.title}</Link>
<Link route="notes.index" prefetch="mount" cacheForMs={60_000}>Notes</Link>
```

`prefetch` or `prefetch="hover"` fetches the page when the pointer rests on the link for 75 milliseconds, or presses it.
`prefetch="mount"` fetches it as soon as the link renders, and `prefetch={['hover', 'mount']}` does both. The page is kept for
`cacheForMs` milliseconds, 30 seconds by default.

`prefetch="viewport"` fetches the page when its link scrolls into view: a feature list, a footer, the next pages of an article.
It is the third trigger, and it combines with the others: `prefetch={['hover', 'viewport']}`. The limits are fixed, because a
page with hundreds of links must not send hundreds of requests while someone scrolls:

- A link must be at least half visible for 250 milliseconds. Scrolling past it fetches nothing, and a link that leaves the view
  before its turn drops out of the queue.
- At most two viewport prefetches run at once, and at most 20 start for each page on screen. The links that are left wait in
  order. A visit to another page starts the count again; a reload of the same page (a poll, a live update) does not. A link
  that sends nothing, such as one to the page on screen or to a page already fetched, does not count.
- Nothing is fetched while the document is hidden, with Save-Data on, or on a `2g` or `slow-2g` connection. Without
  `IntersectionObserver` the trigger does nothing.

A viewport prefetch is an ordinary one: `Purpose: prefetch`, `cacheForMs`, 30 pages at most, dropped by any write. Data in the
viewport stays opt-in for each link and is never a default, since every request runs the route's middleware and controller for
a click that may never come. Use it for a handful of links that are likely to be clicked, not for a long list of user content.

A prefetch is an ordinary `GET` of the route: its middleware, its authorization and its controller run, before the user has
clicked, and maybe without a click ever following. The request carries the header `Purpose: prefetch`, so the server can tell
it apart. A `GET` route must therefore never change anything, such as counting a view, marking a message read or redeeming a link:
do that in a `POST`.

Only `GET` links to whole pages are prefetched. A link with `only` or `except`, a link that sends, an action and an island never
are. Any request that writes, and leaving the document, drops every prefetched page. A prefetch never takes a flash message: the
click asks the server, whose answer brings it. The prefetching code loads with the first prefetch, so an app without `prefetch`
never downloads it.

### Loading the code only

`preload` loads the code of the target page and asks the server nothing. A click then shows a page whose view is there already, and
an [instant visit](#instant-visits) shows its placeholder at once:

```tsx
<Link route="notes.show" params={{ note: note.id }} preload>{note.title}</Link>
<Link route="notes.index" preload="viewport">Notes</Link>
<Link route="notes.show" params={{ note: note.id }} instant={{ title: note.title }} preload="viewport">{note.title}</Link>
```

It takes the same triggers as `prefetch`: `true` or `'hover'`, `'mount'`, `'viewport'`, or several. It combines with `prefetch`, and
a link with both loads the code and fetches the page. `preload` is its own prop because `prefetch` promises a `GET` of the page,
and `preload` never sends one: it loads only the static files of the build, the same as any visit does, and nothing runs on the
server.

- Only a `GET` link with `route` to a page preloads, and `route` must name a route that has a view. A link with `href`, a
  link with `only` or `except`, an action and an island do nothing; development says so once in the console. An action is a
  compile error.
- The `viewport` trigger shares the queue of `prefetch="viewport"`: half visible for 250 milliseconds, two loads or prefetches at
  once, nothing while the document is hidden, with Save-Data on, or on a `2g` connection. A code load asks the server nothing, so
  it does not count toward the 20 prefetches for each page on screen; a link with both still loads its code once the 20 are
  reached. A view that was loaded before costs no request, but its link still takes its turn in the queue. The code that watches loads lazily with the first viewport link.

## Instant visits

An instant visit shows the target page's placeholder at once, inside the target's layouts, and the page when its answer lands.
The controller declares what a link hands the placeholder, and the view brings the placeholder:

```ts title="modules/notes/controllers/ShowNoteController.ts"
import type { Authenticated } from '@marmeon/auth';
import type { Row } from '@marmeon/database';
import { Controller, type HttpContext } from '@marmeon/http';

export class ShowNoteController extends Controller {
  declare readonly instant: { title: string };

  handle(ctx: HttpContext<Authenticated, { note: Row<'notes'> }>) {
    return this.view('notes/Show', { note: ctx.params.note });
  }
}
```

```tsx title="modules/notes/views/Show.tsx"
import type { PageProps } from '@marmeon/http';
import { Head, type Placeholder } from '@marmeon/react';
import type { ShowNoteController } from '../controllers/ShowNoteController.ts';

export default function Show({ note }: PageProps<ShowNoteController>) {
  return (
    <main>
      <Head title={note.title} />
      <h1>{note.title}</h1>
      <p>{note.body}</p>
    </main>
  );
}

function ShowPlaceholder({ title }: { title: string }) {
  return (
    <main aria-busy="true">
      <Head title={title} />
      <h1>{title}</h1>
      <p>Loading…</p>
    </main>
  );
}
Show.placeholder = ShowPlaceholder satisfies Placeholder<ShowNoteController>;
```

The link passes the values: `<Link route="notes.show" params={{ note: note.id }} instant={{ title: note.title }}>`. A controller
that declares `instant: {}` takes `instant` alone. A link with `instant` to a route whose controller declares nothing is a compile
error.

A test renders the placeholder with `app.placeholder('notes.show', { title })` and asserts on its markup
([testing pages](testing-pages.md#instant-visits)).

The placeholder never gets the page's props, only what the link handed it. The history entry is written when the page lands. A
visit that fails or is cancelled shows the page on screen again, and Back during the visit cancels it. A page fetched ahead shows
at once without a placeholder. The code loads when the first instant link renders. To have the target's view there before the click,
add `preload`: `<Link instant={{ title }} preload="viewport">` loads it when the link scrolls into view
([loading the code only](#loading-the-code-only)).

Only a plain `GET` visit of a page shows a placeholder. A link with `only` or `except`, a link with `layer` and a visit in the
background go as usual, without one.

In development, a plain `GET` visit that takes longer than a second with no placeholder and nothing fetched ahead logs one warning
per route (`C14`) — the signal to give that view a placeholder or to prefetch the link. Production builds carry no such code.

## Showing that a visit runs

A new app shows a thin bar at the top of the window for visits slower than 250 milliseconds. It is the `progress` option in
`bootstrap/client.tsx`:

```tsx
void createMarmeonApp({ resolve: resolvePage, title, routes, messages, progress: progressBar({ delayMs: 250 }) });
```

`progressBar()` takes `delayMs` and `color`, and the CSS variables `--marmeon-progress-color`, `--marmeon-progress-height` and
`--marmeon-progress-z-index` style it. Visits in the background never show it. Leave the option out, and the app carries none of
its code.

Without the bar, every app still knows that a visit runs. `<html>` gets `aria-busy="true"`, the link being visited gets
`data-pending`, and `usePending(name)` tells whether a route's visit or action is under way:

```tsx
const saving = usePending('notes.update', { delay: 'short' });
<button disabled={saving} data-pending={saving || undefined}>Save</button>
```

`delay: 'short'` waits 150 milliseconds before it says yes, so fast requests do not flicker. `delayMs: 300` waits that many
milliseconds instead; give one of the two. An indicator of your own is a
function of the visit events that returns its stop:

```ts title="bootstrap/spinner.ts"
import type { ProgressIndicator } from '@marmeon/react';

export const spinner: ProgressIndicator = (navigator) => {
  const stops = [
    navigator.on('start', (visit) => visit.async || document.body.classList.add('loading')),
    navigator.on('finish', (visit) => visit.async || document.body.classList.remove('loading')),
  ];
  return () => stops.forEach((stop) => stop());
};
```

Pass it as `progress: spinner`. CSS alone also works: `html[aria-busy='true'] main { opacity: 0.6 }`.

## Back and Forward

### What the history holds

A history entry holds the page's URL, its component's name, its scroll positions and a key. A dialog's entry adds its depth and
the keys of the entries beneath it, and every entry carries the session's epoch, an opaque value that
[tab sync](client-features.md#tab-sync) compares. It never holds the page's props.
The props of the last 20 pages live in the tab's memory, so Back shows them at once. Back to a page memory let go of, after a
reload or a session restore for example, asks the server again, through the route, its middleware and its policies.

So what a user saw never lands on disk: not in the history's state, not in the browser's storage. The pages of a signed-in user go
out with `Cache-Control: no-store`, so the browser's cache does not keep them either. A route that sets its own `Cache-Control`
keeps that header, and then the browser may keep the page. A page with a flash message, a `_conflict` or the input of a form is the exception: it always gets `no-store` ([response headers](responses.md#headers)). When the user signs out in another tab, every
tab lets go of what it kept. The [client features](client-features.md#every-feature-forgets-on-sign-out) page explains how.

Where the browser has the Navigation API, `history.state` is `null`. Read the URL from `location` or from `usePage().url`, and
keep state of your own with `useRemember()`. When another script, such as an analytics snippet, calls `history.replaceState()`,
it erases the entry's state. The app writes it again when the entry is left, so Back still finds it.

### Scroll positions

Back and Forward restore the scroll position of the window and of every element with the `scroll-region` attribute:

```tsx
<aside scroll-region="">…</aside>
```

A new page starts at the top, unless the visit has `preserveScroll`.

### Reloading on Back

Back shows the page from memory, exactly as it was. A page whose data changes often can ask for some props again in the
background:

```tsx
Show.revalidateOnBack = ['note'] as const satisfies RevalidateOnBack<ShowNoteController>;
```

`true` reloads every prop, a list reloads those props, and leaving it out reloads none. The page shows at once and the reload
follows without a progress bar. A layer and an island can declare it too.

### Remembered state

`useRemember()` is `useState` that survives Back and Forward:

```tsx
const [tab, setTab] = useRemember('note-tab', 'body');
```

The value belongs to the history entry, in memory only. A reload, signing in or out, a new build and a language switch start
over. A key named like a password (`password`, `passcode`, `passphrase`) is a compile error, and so is one named like a token, a
secret, a credential, an API or private key, a session id, a recovery or one-time code (`otp`, `code`, `sms_code`) or a card
(`card_number`, `cvc`, `iban`), unless you pass `{ sensitive: true }`. Inside a remembered value, fields named so are left out
at any depth, and so are files. `zip_code`, `language_code` and `promoCode` are ordinary names. A form can remember its input the same way, which the [forms](forms.md#remembering-input) page shows.

### The Navigation API and the fallback

| Browser | How the app follows the history |
| --- | --- |
| Chrome and Edge 102+, Firefox 147+, Safari 26.2+ | The Navigation API, built into the app's code. |
| Older browsers, Safari before 26.2 included | The History API, through a small fallback that loads only there. |

With the Navigation API, the app handles only its own navigations: the visits it starts, and Back and Forward between its own
entries. A plain `<a href>`, a plain form, another site and an entry another script added stay the browser's. Entry keys survive a
reload and a session restore, so Back after a reload is still the app's navigation. The browser's loading indicator shows while
Back or Forward asks the server.

`createMarmeonApp()` loads the fallback only when `window.navigation` is missing, together with the first page. No other browser
downloads it.

## Leaving with unsaved changes

A navigation guard asks before the user leaves unsaved changes. A form turns it on with `guard`, and `useBlocker()` turns it on
for anything else:

```tsx
const form = useForm('notes.update', { title: note.title, body: note.body }, { params: { note: note.id }, guard: 'Discard your changes?' });
useBlocker({ when: drawing.length > 0, message: 'Discard your drawing?' });
```

While the guard holds, a visit elsewhere, Back, Forward and closing the dialog it is in ask first, through the app's confirm
dialog. Closing the tab and reloading get the browser's own question, whose words a page cannot choose. The form's own submit
passes its guard.

A reload of what is on screen that keeps component state asks nothing before it goes: `router.reload()`, and a partial
reload or "load more" with `preserveState`. Without it, the page or dialog mounts anew, so the guard asks before the
request. To keep the input, add `preserveState`, as in `<Link href="/notes/1/edit" only={['notes']} preserveState>`. A full
visit to another address asks even with `preserveState`, because the answer may be another page. A guard that starts to hold
while a partial reload or "load more" is out is asked about when the answer would take its page or dialog. A guard the user
already chose to leave is not asked about again.

A confirm dialog of your app answers later, so the screen can change while a question is open. A guard that starts to hold
meanwhile is asked about next, in one more question at most. That bound holds for the questions before the request, and again
for the questions about its answer. When yet another guard starts to hold during the second question, the navigation stops as
on Stay. When the page the visit started from is replaced or mounts anew, or its dialog closes, the visit ends and your
answer changes nothing. A click you make while the next page is already being drawn counts for that page too. The question
about a new version and the one about a session changed in another tab are about the document, so their yes still loads it.

The guard does not know where in the page it stands. A guard in a layout that stays is asked about too, though its state
would survive. A dialog visited again at its own address keeps its state with `preserveState` plus `replace`, `only`,
`except` or `preserveUrl`, or with `layer.reload()`.

The exception to asking nothing is an answer that is a page of the app but not the one the visit kept, such as `back()`
without a `Referer`, which lands on `/`, or the same page under another address, or an answer that closes a dialog over the
one it kept. Then the guard asks before that page is shown. Stay keeps the page, its props and its address, but the request
has already run on the server, so an uploaded file is stored, and its flash messages show. A dialog's request that the
server answers with a page asks about the page and the dialogs beneath it.

The server's answer that closes dialogs (`closeLayer()`) asks the same way. It asks about every dialog it closes that the request
did not ask about before it went: the dialogs beneath with `closeLayer({ layers: 2 })`, and the dialog itself when the visit
kept its state. Stay keeps them open, and the close's flash messages show.

The same holds for an answer that leaves the app or is no page, such as a redirect to another site, a download or a JSON `401`.
The browser would load it as a new document, so the guard asks first. Stay keeps the page and loads nothing.

Background requests never ask. An answer that would close a dialog with a guard, replace a guarded page, mount a guarded page or
dialog anew or leave the app is dropped instead: a page, a dialog in place, a dialog over a dialog, a close and another document.
Polls and `<WhenVisible>` keep the state, so they land. A sign-in or sign-out never
asks either, because it always loads the page anew.

What a page may stop is limited on purpose, so that no page can trap its user:

- **Back after a recent click or key press** is cancelled. The address bar never changes, and Stay keeps everything.
- **Back without one**, such as a Back long after the last click or the second of two quick Backs, goes. The guard brings the user
  back to the entry they left at once and then asks. The address bar shows the other entry for a moment.
- **Leave** goes again, a moment later, and only while the entry it was asked on is still shown.
- **In the fallback**, the browser has always moved already. The guard goes back by the counted number of entries, asks, and goes
  again on Leave.

So two quick Backs escape the cancel, but never the question. Live updates wait while a guard holds, and a sign-out in another
tab asks before it reloads this one.

## A new version of the app

When the server runs a newer build than the tab, its answer to the next visit says so, and the browser loads the page as a whole
document. With unsaved changes on screen, it asks first. While that question is open, further answers of the new build do not
ask again. An app can postpone that load and show a notice instead:

```tsx title="layouts/NewVersionBanner.tsx"
import { useNewVersion, useRouter } from '@marmeon/react';
import { useEffect } from 'react';

export function NewVersionBanner() {
  const router = useRouter();
  useEffect(() => router.on('version', (event) => event.unsaved && event.preventDefault()), [router]);
  const waiting = useNewVersion();
  if (!waiting) return null;
  return (
    <p role="status">
      A new version is available. <button type="button" onClick={() => waiting.reload()}>Load it</button>
    </p>
  );
}
```

`event.preventDefault()` keeps the page. `useNewVersion()` then returns `{ location, reload() }`, and the user's next visit loads
the new version anyway. Signing in or out also loads a whole document, and that load cannot be postponed.
The browser writes every `409` to the console, such as `Failed to load resource: the server responded with a status of 409`, and
it does so here too. That line is this reload, not an error, and no script can hide it.

### A tab of another protocol version

Every request of the client names the version of the page protocol it speaks, in `x-marmeon: 1`: visits, partial reloads, islands,
layers, prefetches, actions, live validations and uploads. `PROTOCOL_VERSION` in `@marmeon/http/protocol` is that value. A server
answers a request that comes from the client but names another version, or none, with `409` before it routes it. No middleware and no
controller runs, whatever the method, so a form, an action or a validation of an old tab never reaches code that reads it
differently. The answer carries the address to load in `x-marmeon-location`: the URL of a visit, and for a write the page it was sent
from (its `Referer`, when it is this site's), else `/`. It sets and stores nothing, and no cache keeps it. In development and
tests its body says why, starting with `[marmeon:H1]`; in production the body is empty.

The tab loads that address as a whole document. A visit follows the rules above: with unsaved changes it asks, and the app can
postpone it. An action, a live validation or an upload cannot be postponed, because what it sends cannot be answered. Whatever
the user typed into a form there and had not sent is lost.

### A visit into another entry

A [package with an entry of its own](pages.md#their-document) renders its pages in a document of its own, with the code of that
entry only. A tab that runs in one document cannot show a page of another, so a visit across the border loads the page fully:
the server answers `409` with `x-marmeon-location` and `x-marmeon-reload: entry`, and the browser loads that address as a whole
document. That load cannot be postponed and nothing on the page is asked first, unlike [a new version](#a-new-version-of-the-app).

The server knows which document the tab runs in from `x-marmeon-entry`, which the client sends with every request once its
document is a package entry's (`PageObject.entry` names it); none means the app's. That works whether or not the asset version
is checked. The answer comes before any prop of the page is computed, and it carries none: the location is the path and query of the
request, never an address a proxy forwarded to, and no cache keeps it. It applies to every method, but a write has already run its
controller when the controller returns the page, and the browser then loads the same URL with GET. A write route whose answer would be a
page of another entry should redirect to it instead; in development the server logs a warning when that happens. The error page and the
layers' backdrop belong to no entry: a visit that fails shows its error in the document the tab runs in. A page that is a layer follows the same rule, and a layer opened by its URL over a base of another
entry shows alone over the neutral surface, in the layer's own document. An island of another entry answers `404`, and none of its props runs.

An app without package entries sends no `x-marmeon-entry`, adds nothing to `Vary`, and never answers `409` for an entry.

### The headers of the protocol

The client core sends and reads these; an app needs them for a test, a proxy or a cache rule, and a client of another kind speaks
them. Their names and meanings are public API. `@marmeon/http/protocol` exports each constant but the two marked internal, which only the framework's packages import; their header names are still public.

| Constant | Header | Sent with | What it says |
|---|---|---|---|
| `PAGE_HEADER` | `x-marmeon` | every request of the client core | The protocol version the client speaks (`PROTOCOL_VERSION`); the server answers with the page object as JSON. |
| `VERSION_HEADER` | `x-marmeon-version` | every request of the client core that has a build version (not in development) | The asset version the client was built with; a mismatch answers `409`. |
| `ENTRY_HEADER` | `x-marmeon-entry` | every request of a client whose document is a package entry's | The package entry the client runs in; a page of another document answers `409` (`entry`). Absent: the app's. |
| `PARTIAL_COMPONENT_HEADER` | `x-marmeon-partial-component` | a partial reload | The component the client shows; only for that component does the server leave props out. |
| `PARTIAL_DATA_HEADER` | `x-marmeon-partial-data` | a partial reload | The props to send, comma-separated (`only`); `always()` props come anyway. |
| `PARTIAL_EXCEPT_HEADER` | `x-marmeon-partial-except` | a partial reload | The props to leave out, comma-separated (`except`). |
| `PURPOSE_HEADER` | `purpose` | a prefetch | `prefetch`: the user has not asked for the page yet, so a GET that does more than show skips that. |
| `REGION_HEADER` | `x-marmeon-region` | an island's or a layer's request | `island`: the server answers with the island's region object, never a page. `layer`: a layer route answers with its page object marked `layer`, a page route with its page. |
| `REGION_STATUS_HEADER` | `x-marmeon-region-status` | the answer to an island's request | How it ended without a region object: `unauthorized` or `forbidden` with `204`, `exception` with the error's status (500 if lower). |
| `ONCE_HEADER` | `x-marmeon-once` | every page request of the client core | The keys of the once props the browser holds, comma-separated; the server does not compute them again. |
| `ONCE_SCOPE_HEADER` | `x-marmeon-once-scope` | every page request of the client core | The scope the held once props were sent under; the server skips them only for the same scope. |
| `ACTION_HEADER` | `x-marmeon-action` | an action (`useAction`) | The request does not navigate: the answer is data, never a page, and is never cached. |
| `ACTION_REDIRECT_HEADER` | `x-marmeon-redirect` | the `204` of an action, or the envelope that replaces it; the `204` of a turned-away write | Where the redirect led. For an action, the client reports it and does not go there. For a turned-away write, the client asks for that page itself. |
| `VALIDATE_HEADER` | `x-marmeon-validate` | a live validation | The fields to check, comma-separated; the server answers `204` or `422` and never runs the controller. |
| `VALIDATED_HEADER` | `x-marmeon-validated` | the `204` and `422` of a live validation | The fields that were checked, so a client tells the answer from a proxy's. |
| `UPLOAD_HEADER` | `x-marmeon-upload` | an upload's requests | The request asks for an upload target, or is the one that receives the file (with the token's id). |
| `FLASH_HEADER` | `x-marmeon-flash` | the answer to an action | The flash messages the action delivers, as URI-encoded JSON, at most 1 KB when the request sends `FLASH_BODY_HEADER`: larger ones travel in the body. The `409` of a sign-in or sign-out (`ClearClientHistory`) drops the header, and a body that is no plain JSON, or a header that is no array of messages, keeps it. |
| `FLASH_BODY_HEADER` | `x-marmeon-flash-body` | an action, and its answer | On the request: `true`, the client accepts flash messages in the body. On the answer: `true`, the JSON body is `{ status, data?, flash }`. It comes once the flash messages exceed the header's limit, and holds all of them, the controller's status and its data. A redirect's envelope has the status `204` and no data, answered with `200`; the redirect is in `x-marmeon-redirect`. Without the request header, the answer carries the messages in `x-marmeon-flash`, whatever their size. |
| `FLASH_WAITING_HEADER` | `x-marmeon-flash-waiting` | the answer to a prefetch | Flash messages, or what a refused form was sent back with, are waiting for the page the user is shown; the client asks the server instead of showing the prefetched page. |
| `LAYER_CLOSE_HEADER` | `x-marmeon-layer-close` | the answer to a layer's request | `true`: the JSON body says how many layers close and what reloads beneath them. |
| `LOCATION_HEADER` | `x-marmeon-location` | a `409` | The address the client loads as a whole document. |
| `DOCUMENT_HEADER` (internal) | `x-marmeon-document` | every request of a tab with tab sync (the default) | A random id of the tab's document: flash messages its request causes go only to it, and tab sync names it. |
| `CONNECTION_HEADER` (internal) | `x-marmeon-connection` | every request of a tab that follows live hints | The id of the tab's document, so the server leaves that connection out of the hints its own request causes. |
| `SUBMIT_HEADER` (internal) | `x-marmeon-submit` | a form's submit (`useForm`, `<Form>`) and the redirect it follows | A fresh id per submit: what a refused form is sent back with (its errors, input or conflict) waits for the page request that carries the same id, not for a poll, a partial reload or another tab. |
| `CONFLICT_HEADER` | `x-marmeon-conflict` | the `409` of `conflict(…)` | `1`: the JSON body is `{ message, current }` and the `409` is no document change. Never sent with a location. |
| `ERROR_HEADER` | `x-marmeon-error` | the error page that answers a write | `1`: the exception handler made this page because the request failed; the client keeps the page on screen and reports an `exception`, unless the page carries validation errors or a conflict. Not sent with a page the controller returned itself, whatever its status. |
| `TURNED_AWAY_HEADER` | `x-marmeon-turned-away` | a visit's write (a form, `<Link method>`, `router.visit()`), and its answer | On the request: `1`, the client can read the answer. On the answer: `1` with `204`, a middleware redirected the write before its handler ran. The address is in `x-marmeon-redirect`, and the client shows that page without reporting a success. A middleware sets it on its own redirect, and the server makes the `204` of a 301, 302 or 303 to your app. Without the header on the request, the redirect stays as it is. |
| `RELOAD_HEADER` | `x-marmeon-reload` | a `409` with a location | `version`: a new build, which the client may postpone; `foreign`: a redirect to another site, which a partial reload or a dialog's request asks the navigation guard about first; `entry`: the page belongs to another package entry's document; anything else is a document change nothing can stop. |

A `409` is a document change only with `x-marmeon-location`, and the client checks that header first. `x-marmeon-conflict: 1` marks the
other kind: a controller's `conflict(…)`, with a JSON body, which an action reports as a result and no page follows. The server
never sends both headers; signing out drops the conflict header. A `409` with neither, such as `abort(409)`, is an exception.

[Protocol headers](responses.md#protocol-headers) says which of them belong in `Vary`.

## View transitions

A page change can animate with the browser's view transitions. Nothing animates until you ask for it.

### Turning them on

```tsx
<Link route="notes.show" params={{ note: note.id }} viewTransition>{note.title}</Link>
router.visit('/notes', { viewTransition: { types: ['slide'] } });
```

`viewTransition` on a link or a visit animates that page change, and Back from the page it opened animates alike. For every page
change, pass the option to the app in `bootstrap/client.tsx`:

| `createMarmeonApp({ viewTransition })` | What runs |
| --- | --- |
| `true` or `{ types: ['slide'] }` | The browser's view transition around each page swap. The browser crossfades the page. |
| `'react'` | Each page change renders in a React transition. React's `<ViewTransition>` components in your views animate. |

With the app's option on, `viewTransition={false}` leaves one link out. The code loads before the first page change that asks for
it.

### Animating in your stylesheet

The page loads first, and only the swap runs in the transition. Each transition has a type: `forward` for a new entry, `replace`
for `replace: true`, `back` and `forward` for Back and Forward, plus the types you pass. Your stylesheet animates by type:

```css title="styles/app.css"
::view-transition-old(root) { animation: 150ms ease-in both fade-out; }
::view-transition-new(root) { animation: 220ms ease-out both slide-in; }
html:active-view-transition-type(back)::view-transition-new(root) { animation-name: slide-in-back; }

@media (prefers-reduced-motion: reduce) {
  ::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) { animation: none !important; }
}
```

The keyframes are yours, and the framework ships none. Name the elements that should move in the stylesheet, with
`view-transition-name`. Never set the name in a `style` attribute, because a strict Content-Security-Policy blocks it. The
[styling](styling.md#no-style-attributes) page explains why. A name per element, such as one per row of a list, is set through the
CSSOM, which the policy allows: `element.style.viewTransitionName = 'note-7'`.

### React's `<ViewTransition>`

With `viewTransition: 'react'`, React animates only what is inside a `<ViewTransition>`. Wrap the page in your layout to animate
it as a whole, and give elements shared between two pages the same name:

```tsx title="layouts/AppLayout.tsx"
import type { LayoutProps } from '@marmeon/react';
import { ViewTransition } from 'react';

export function AppLayout({ children }: LayoutProps) {
  return (
    <ViewTransition name="page" default={{ forward: 'auto', back: 'auto', replace: 'auto', default: 'none' }}>
      {children}
    </ViewTransition>
  );
}
```

```tsx
<ViewTransition name={`cover-${note.id}`} share="cover" default="none">
  <img src={note.cover} alt="" className="cover" />
</ViewTransition>
```

Animate the `page` group with `::view-transition-old(page)` and `::view-transition-new(page)`. In this mode React keeps the old
page until the new one is ready instead of showing a loading fallback, waits briefly for a new image inside a `<ViewTransition>`,
and waits for an async action of React's that is under way. React sets each name through the CSSOM during the transition, and its
server markup carries no `style` attribute, so a strict policy blocks nothing of it. React animates only elements inside the
viewport, so a list item scrolled out of view has nothing to share.

React also runs a view transition for a streamed part of a page that appears inside a `<ViewTransition>`, such as an island.
Without `default`, the whole page crossfades for each streamed island of a document that loads. A page change has the type
`forward`, `back` or `replace`, and a streamed part has none. The `default` of the layout therefore animates page changes only,
and `default="none"` keeps a shared element still unless it moves between two pages. A `<ViewTransition>` without these props
animates streamed parts too. React does not check the reduced-motion preference for those, so the rule above is what stops them.

### When nothing animates

These page changes run without a transition:

- The user prefers reduced motion. No transition starts at all, because a transition freezes the page until the swap.
- The tab is hidden.
- The browser has no view transitions with types: Chrome before 125, Safari before 18.2.
- A partial reload, "load more", a background request and a form that comes back with its errors. They show the same page
  again, which is no page change.
- A dialog opening or closing. Its frame can animate itself in CSS.

The navigation guard asks before the visit starts, so a page change it stops starts no transition. A new visit ends an animation
that is still running. The transition code is a chunk of its own, loaded before the first page change that asks for one, so an app
that never animates never downloads it.

### Instant visits and shared elements

An instant visit shows the placeholder at once, without a transition, and the transition runs from the placeholder to the page.
An element shared by two pages has no partner in the placeholder, so it does not move. Leave `instant` off a link whose target
shares an element, and use `prefetch` there instead.

## Browser support

| | Safari 26.2+ | Safari 18.2 to 26.1 | Safari 18.0 and 18.1 | Safari before 18 |
| --- | --- | --- | --- | --- |
| History | The Navigation API | The fallback | The fallback | The fallback |
| Unsaved changes | Back cancelled after a recent click, else undone and asked | Undone, then asked | Undone, then asked | Undone, then asked |
| View transitions | With types | With types | None | None |

The app's tests cover both the Navigation API and the fallback, and Chrome is tested in a real browser. Safari's support is taken
from the specifications it implements and is not yet confirmed in Safari itself. Wherever Safari behaves differently, the
fallback's rule still holds: the guard goes back first and then asks.
