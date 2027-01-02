# Deferred Props & Islands

## Introduction

A page does not have to wait for its slowest data. A controller can mark a prop with `defer()`, and the page renders without it
while the prop follows right after:

```ts title="modules/notes/controllers/ShowNoteController.ts"
import type { Authenticated } from '@marmeon/auth';
import type { Row } from '@marmeon/database';
import { Controller, defer, optional, type HttpContext } from '@marmeon/http';
import { NoteHistory } from '../NoteHistory.ts';

export class ShowNoteController extends Controller {
  readonly #history: NoteHistory;

  constructor(history: NoteHistory) {
    super();
    this.#history = history;
  }

  handle(ctx: HttpContext<Authenticated, { note: Row<'notes'> }>) {
    const { note } = ctx.params;
    return this.view('notes/Show', {
      note,
      revisions: defer(() => this.#history.revisions(note.id)),
      backlinks: defer(() => this.#history.backlinks(note.id), 'sidebar'),
      stats: optional(() => this.#history.stats(note.id)),
    });
  }
}
```

```tsx title="modules/notes/views/Show.tsx"
import type { PageProps } from '@marmeon/http';
import { Deferred, Head, WhenVisible } from '@marmeon/react';
import type { ShowNoteController } from '../controllers/ShowNoteController.ts';

export default function Show({ note, revisions, stats }: PageProps<ShowNoteController>) {
  return (
    <main>
      <Head title={note.title} />
      <h1>{note.title}</h1>
      <Deferred<ShowNoteController> data="revisions" fallback={<p aria-busy="true">Loading the history…</p>}>
        {() => <ul>{revisions!.map((revision) => <li key={revision.id}>{revision.summary}</li>)}</ul>}
      </Deferred>
      <WhenVisible<ShowNoteController> data="stats" fallback={<p aria-busy="true">…</p>}>
        {() => <p>{stats!.words} words, read {stats!.reads} times</p>}
      </WhenVisible>
    </main>
  );
}
```

This page covers props that load after the page, partial reloads and polling, props that merge into what the page has, and
islands: parts of a page with a route of their own.

## Props that load later

### Deferred props

A `defer()` prop is left out of the page's first answer. On a first visit, the server computes it after the page's first part went
out and streams it into the same response. After a visit inside the app, the browser asks for it right after the page shows.
`<Deferred data>` shows its fallback until the prop is there, also in the server's HTML:

```tsx
<Deferred<ShowNoteController> data={['revisions', 'backlinks']} fallback={<Spinner />}>
  {() => <History revisions={revisions!} backlinks={backlinks!} />}
</Deferred>
```

The children are a function, so they render only once the props are there, and may use them without checks. Deferred props of one
group come in one request, and groups load in parallel: `defer(fn, 'sidebar')` puts a prop in the group `sidebar`, and the default
group is `default`. A visit or `router.reload()` of the whole page leaves them out again, and the fallback shows until they are
back. A revalidation of the whole page, such as the reload after an action, a live update or a reload on Back, keeps the old
values on screen until the new ones land.

On a first visit, the deferred props are computed after the page's headers went out, so they only read, as islands do. The
[warning below](#how-islands-load) explains what that rules out.

### Props loaded when seen

An `optional()` prop is never part of a full answer. The page gets it only when it asks for it by name. `<WhenVisible>` asks once
its element scrolls into view:

```tsx
<WhenVisible<ShowNoteController> data="stats" buffer={200} fallback={<p aria-busy="true">…</p>}>
  {() => <Stats stats={stats!} />}
</WhenVisible>
```

`buffer` starts the request that many pixels before the element is visible. `as` names the watched element, a `div` by default.
`reload` takes a whole reload instead of prop names. In a browser without `IntersectionObserver` it loads right away. A
`defer()` prop works with `<WhenVisible>` too.

### Partial reloads

A partial reload asks the server for some props of the page on screen. The server computes only those:

```tsx
const router = useRouter<ShowNoteController>();
<button type="button" onClick={() => void router.reload({ only: ['stats'] })}>Refresh</button>
```

`only` names the props to send, and `except` sends all but those. An `optional()` or `defer()` prop comes only when `only` names
it. A prop wrapped in `always()` comes with every partial reload, as the validation errors do. A plain function as a prop is
called only when the answer includes it, so a partial reload of other props never runs it. `<Link only>` and `useRouter()`'s
`visit()` take the same options, and the prop names are checked against the controller.

`router.reload()` keeps component state. `<Link only>` and `visit()` keep it only with `preserveState`, which is the default for
a method other than `GET`. Without it, the page mounts anew, and the [navigation guard](navigation.md#leaving-with-unsaved-changes) asks first.

### Polling

`usePoll()` reloads the page in the background at an interval:

```tsx
usePoll<ShowNoteController>({ intervalMs: 15_000 }, { only: ['revisions'] });
```

The poll shows no progress bar and cancels no visit. It pauses while the tab is hidden and catches up when the tab is shown again.
It stops when the component unmounts. The first argument sets the interval as `intervalMs` and takes `keepAlive: true` to poll in a hidden tab too, and
`autoStart: false` to start later; the second is the reload options (`only`, `except` …), optional. `usePoll()` returns `{ start, stop }`.

## Merged props

A prop marked `merge()` is merged into what the page has when a partial reload brings it, instead of replacing it. That makes "load
more" a partial reload:

```ts title="modules/notes/controllers/ListNotesController.ts"
import type { Authenticated } from '@marmeon/auth';
import { Controller, defineRequest, merge, type ContextOf } from '@marmeon/http';
import { rules as r } from '@marmeon/validation';
import { NoteRepository } from '../NoteRepository.ts';

export const ListNotesRequest = defineRequest({
  query: r.query({ cursor: r.string().optional() }),
});

export class ListNotesController extends Controller {
  static request = ListNotesRequest;

  readonly #notes: NoteRepository;

  constructor(notes: NoteRepository) {
    super();
    this.#notes = notes;
  }

  async handle(ctx: ContextOf<typeof ListNotesRequest> & Authenticated) {
    const page = await this.#notes.pageFor(ctx.user.id, ctx.query.cursor);
    return this.view('notes/Index', { notes: merge(page).matchOn('data.id') });
  }
}
```

```tsx
{notes.meta.nextCursor && (
  <Link route="notes.index" query={{ cursor: notes.meta.nextCursor }} only={['notes']} preserveUrl preserveScroll preserveState>
    Load more
  </Link>
)}
```

How a prop merges:

- **Arrays** are appended. With `matchOn('id')`, an item whose key the page has already takes the old item's place, so nothing
  shows twice. A key can be a path into the items, such as `'user.id'`.
- **Objects** are merged one level deep with `merge()`, and all the way down with `deepMerge()`.
- **A paginator**, `{ data, meta }`, appends its `data` and takes the new `meta`. Match its items with `matchOn('data.id')`.

`preserveUrl` keeps the list's URL in the address bar, so a reload starts at the top instead of showing one later page alone. For
infinite scroll, put `<WhenVisible always reload={{ data: { cursor }, only: ['notes'], preserveUrl: true }} />` at the end of the
list: `always` loads again each time it comes into view. `defer(fn).merge()` merges a deferred prop the same way once it has
loaded.

Whether a reload merges depends on where it comes from:

- **"Load more"**, a visit or reload that brings `query` or `data`, appends.
- **A revalidation** replaces what it brings: the reload after an [action](actions.md#reloading-after-an-action), a live update,
  and a reload on Back. The server's answer is the state now, so a row deleted meanwhile is gone, and a list that had loaded more
  starts over at its first page. `reset: []` on the reload merges instead.
- **A visit can decide**: `reset: ['notes']` replaces the list, as a new sort or filter wants.

The [pagination](pagination.md) page shows lists with pages, cursors and query schemas.

## Islands

An island is a part of a page that is the view of another route. It has its own controller, middleware, authorization and query,
so one island can sit on several pages, and a slow or forbidden part never holds up the page.

### The island's route

An island's controller answers with `this.island()`. Its route is a `GET` route like any other. The server recognises an island's route by
that call: a class that calls `this.island()` (or `island()` imported from `@marmeon/http`, also as `http.island()` of a namespace import, and not re-exported through a module of your app) in one of its methods is marked when it is loaded
([where the lists come from](container.md#where-the-lists-come-from)). A closure, or a controller whose `island()` call sits in a function outside
the class, is no island's route: an island's request to it is a 404, in every mode, so keep the call in the controller class.

```ts title="modules/notes/controllers/ShowRecentNotesController.ts"
import type { Authenticated } from '@marmeon/auth';
import { Controller, defineRequest, type ContextOf } from '@marmeon/http';
import { rules as r } from '@marmeon/validation';
import { NoteRepository } from '../NoteRepository.ts';

export const RecentNotesRequest = defineRequest({
  query: r.query({ limit: r.integer().between(1, 20).default(5) }),
});

export class ShowRecentNotesController extends Controller {
  static request = RecentNotesRequest;

  readonly #notes: NoteRepository;

  constructor(notes: NoteRepository) {
    super();
    this.#notes = notes;
  }

  async handle(ctx: ContextOf<typeof RecentNotesRequest> & Authenticated) {
    return this.island('notes/RecentNotes', { notes: await this.#notes.recent(ctx.user.id, ctx.query.limit), now: new Date() });
  }
}
```

```ts
notes.get('/islands/recent', ShowRecentNotesController).name('recent'); // `notes` is a registrar with a decision
```

An island's route answers only an island's request. Opened directly, visited, linked or prefetched, it is a 404 before its
middleware runs (only the global middleware does), so a guest is not sent to the login first and nothing is remembered for after it.
A controller that answers a page from one branch and an island from another loses the page: write two routes. A route of
another method refuses an island's controller at compile time. An island gets no shared props: the page around it has them.

### Embedding an island

`<Island route>` renders the island where it stands:

```tsx title="modules/notes/views/Dashboard.tsx"
import type { PageProps } from '@marmeon/http';
import { Head, Island } from '@marmeon/react';
import type { ShowDashboardController } from '../controllers/ShowDashboardController.ts';

export default function Dashboard(_props: PageProps<ShowDashboardController>) {
  const loading = <p aria-busy="true">Loading…</p>;
  return (
    <main>
      <Head title="Dashboard" />
      <Island route="notes.recent" query={{ limit: 3 }} fallback={loading} />
      <Island route="notes.activity" load="visible" pollMs={30_000} fallback={loading} unauthorized={<p>Confirm your address to see this.</p>} />
    </main>
  );
}
```

| Prop | Effect |
| --- | --- |
| `route`, `params`, `query` | The island's route, its parameters and its first query, typed by its query schema. Only an island's route is accepted. |
| `href` | Instead of `route`: the URL of an island route the server chose, a path of this site with its query. See [islands the server chooses](#islands-the-server-chooses). |
| `fallback` | Shown until the island is there. |
| `unauthorized` | Shown when its route turns the user away: a redirect, such as to the sign-in page, a 401 or a 403. |
| `error` | Shown when it failed. A function gets `retry`. Default: a short notice. |
| `load` | `'visible'` loads it once it scrolls into view. Default `'eager'`. |
| `buffer` | With `load="visible"`, starts that many pixels early. |
| `pollMs`, `keepAlive` | Reloads it every `pollMs` milliseconds once it is loaded, paused in a hidden tab unless `keepAlive`. |
| `as`, `className`, `id` | The element around it, a `div` by default. It carries `data-island` and `data-status`. |

### Islands the server chooses

`<Island route>` takes a name the build can read from the code, such as a literal, so a page cannot take the route from its props. When the
server decides which panels a page shows, say because other modules offer them, it sends each panel's URL, built with `router.url()`,
and the page embeds it with `<Island href>`:

```ts title="modules/dashboard/controllers/ShowDashboardController.ts"
import { Controller } from '@marmeon/http';
import { Router } from '@marmeon/router';

export class ShowDashboardController extends Controller {
  readonly #router: Router;

  constructor(router: Router) {
    super();
    this.#router = router;
  }

  handle() {
    return this.view('dashboard/Show', {
      // The panels come from the server's side: here a list, in a real app what the modules registered.
      panels: [
        { title: 'Recent notes', url: this.#router.url('notes.recent', {}, { limit: 3 }) },
        { title: 'Activity', url: this.#router.url('notes.activity') },
      ],
    });
  }
}
```

```tsx title="modules/dashboard/views/Show.tsx"
import type { PageProps } from '@marmeon/http';
import { Island } from '@marmeon/react';
import type { ShowDashboardController } from '../controllers/ShowDashboardController.ts';

export default function Show({ panels }: PageProps<ShowDashboardController>) {
  return (
    <main>
      {panels.map((panel) => (
        <section key={panel.url}>
          <h2>{panel.title}</h2>
          <Island href={panel.url} fallback={<p aria-busy="true">Loading…</p>} unauthorized={<p>Not for you.</p>} />
        </section>
      ))}
    </main>
  );
}
```

The query belongs in the `href`. `useIsland().reload({ query })` still works, because it changes the query of the island's own URL. The other
props are the same as with `route`, except that `params` and `query` are not props of an `href` island.

The `href` must be a path of your app, such as `/dashboard/islands/members?limit=3`. The page checks it before anything is
requested, both while rendering on the server and in the browser. These are all refused: another origin (`https://other.example/…`), a
URL that starts with `//` or `/\`, a scheme such as `javascript:`, a path without its leading `/`, spaces and control characters, and a
path that dot segments fold into `//host`. In development and in tests a refused `href` throws `[marmeon:R21]` while rendering; in
production the island shows its `error` and sends no request.

That check only keeps the request on your site. The server then lets an island's request reach only a route whose controller calls
`this.island()`; any other route (a page, a JSON endpoint, a closure) and any path no route answers is a 404 before the first middleware
runs, so a wrong `href` runs nothing. Still, build the `href` with `router.url()` from a route name the server picks, such as one
a module registered. Never build it from the request (its query, parameters or body) or from content a user stored, since whoever controls the
`href` chooses which island loads for the visitor, with the visitor's cookies, and runs its middleware and controller.
Only the route's outcome reaches the page: `unauthorized` for a redirect or a 401, `forbidden` for a 403, or an error with its status and, for a JSON error, its `message`. A success that is no island (a controller that answered a page from one of its branches) becomes a 404 with nothing of its body.
A route behind your own ETag middleware may answer a revalidation with a `304` that keeps the island's `x-marmeon-region: island` and `vary` headers: it passes unchanged, and the browser hands the island its cached answer. Compare the tag only after the route's other middleware and controller have run, so a visitor who lost access gets the refusal, not the cached island. A `304` without the island header is `unauthorized`, as a redirect is.
Who may see an island is decided by the island's own route, and its `unauthorized` prop shows what a refusal leaves.

An island embedded by `href` has no route name in the browser's route manifest, so the build cannot preload its view before the response
arrives. The code loads after the island's data, as it does for a `<Link href>`. When a page can choose among a fixed set of islands you
would rather ship with the page, keep writing `<Island route>` in a component for each and choose the component by key.

### Inside an island

The island's view takes its props from the controller with `IslandProps`, and `useIsland()` reloads it:

```tsx title="modules/notes/views/RecentNotes.tsx"
import type { IslandProps } from '@marmeon/http';
import { Link, useIsland } from '@marmeon/react';
import type { ShowRecentNotesController } from '../controllers/ShowRecentNotesController.ts';

export default function RecentNotes({ notes }: IslandProps<ShowRecentNotesController>) {
  const island = useIsland<ShowRecentNotesController>();
  return (
    <>
      <ul>
        {notes.map((note) => (
          <li key={note.id}>
            <Link route="notes.show" params={{ note: note.id }}>{note.title}</Link>
          </li>
        ))}
      </ul>
      <button type="button" disabled={island.pending} onClick={() => void island.reload({ query: { limit: island.query.limit + 5 } })}>
        More
      </button>
    </>
  );
}
```

In an island's view, `usePage()` and `useRouter()` are the page's: shared props, the user, the locale. The island's own deferred props arrive in the view's props: `props.stats === undefined` until they are loaded. `<Deferred>` and `<WhenVisible>` read the page.

`useIsland()` gives the island's `props`, its `query` with the defaults filled in, its `status`, `pending` while a request runs,
and the `failure` of the last reload. `reload({ query, only, except, reset })` asks again for this island only, and its `query` is
checked against the route's query schema. A link inside an island navigates the page. `<Head>` inside an island throws in
development and renders nothing in production, because the page owns the head.

A form inside an island, or beside one, sends a visit of the page. When a form with a method other than `GET` brings the same page
back, the page keeps its state, and an island that has loaded keeps showing what it had. Give a form whose answer changes an island
`preserveState={false}`:

```tsx
<Form route="notes.archive" params={{ note: note.id }} preserveState={false}>
  <button>Archive</button>
</Form>
```

The page then mounts anew, and the islands in its view load again. What the user typed elsewhere on the page is lost, and a form with a
[guard](forms.md#unsaved-changes) asks first. Inside the island, you can keep the page and reload only the island: send an
[action](actions.md#in-a-dialog-or-an-island) with `reload: island.reloading()`. It needs JavaScript.

### How islands load

On a first visit, the server runs each island's route while the page streams, in the same process, with its own middleware and
authorization. The island arrives in the same response, behind a boundary the page does not wait for, and the browser shows it
without a request. After a visit inside the app, the browser loads the page's islands in parallel. Two identical islands share one
request. Islands with `load="visible"` always load in the browser.

A page that starts no session (a group without `StartSession`) may be kept by a shared cache and handed to every visitor, so
nothing of the visitor's may reach its document. On such a page an island whose route starts the session (`StartSession` in its
group or route) always loads in the browser: the server renders its `fallback`, and the island appears after hydration with the
visitor's own session. Every other island of the page still renders on the server, but without the request's cookies. To render
a session island on the server, put the page in the session group. The islands of that page see the cookies only while the
page is private, that is, for a visitor whose session the store already keeps: a signed-in one, or a guest whose session holds
data. For a guest without a kept session they see none, and an island that reads a cookie there gets none. Move what such an
island needs into the page's props or load it in the browser.

> [!WARNING]
> An island's request only reads, and so does a deferred prop streamed with the first page. Neither may write the session, set a
> cookie or queue work after the response, and neither takes a flash message: the page itself takes its flash messages as usual,
> also when its deferred props stream with it. In development and in tests such a write throws a
> `ReadOnlyError` that names the island or the streamed prop and where the write belongs. In production it is dropped and logged. An island's request is read-only wherever it runs. A deferred group
> that the browser loads later is an ordinary request of the page's route, so a deferred prop that writes works after a visit
> inside the app and loses the write on a first visit. Keep writes in the page's controller or in an action.

The island lives with the page's history entry: Back and Forward show it again from memory, and a static `revalidateOnBack` on its
view reloads it in the background, as for a page.

When an island's route redirects or answers 401 or 403, the island shows `unauthorized`, and the page never navigates. When it
fails, it shows `error`, and the rest of the page stays as it is.

## Props that follow changes elsewhere

A page, a layer or an island can follow a live channel and reload props when the server says something changed. The
[real time](realtime.md#following-a-channel) page covers it, and `useLiveUpdates()` for a page with unsaved changes.
