# Testing Pages

## Introduction

A page test visits a route and checks which page it renders and with which props. The props are typed by the page's controller,
so a test that checks a prop the controller no longer sends stops compiling:

```ts title="modules/notes/show.test.ts"
import { createTestApp } from '@marmeon/testing';
import { it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '#modules/auth';
import type { ShowNoteController } from './controllers/ShowNoteController.ts';
import { NoteFactory } from './factories/NoteFactory.ts';

it('shows a note to its author', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const ada = await app.factory(UserFactory).create();
  const note = await app.factory(NoteFactory).create({ user_id: ada.id, title: 'Groceries' });
  await app
    .actingAs(ada)
    .navigating()
    .get(`/notes/${note.id}`)
    .assertOk()
    .assertPage<ShowNoteController>('notes/Show', { note: { title: 'Groceries' } });
});
```

`navigating()` sends the request as a client-side visit, so the answer is the page object as JSON. The test never renders React
unless it asks for [server rendering](#server-rendering).

## Asserting a page

`assertPage(component, props)` passes when the answer renders that page. `props` is either a part of the props, compared deeply,
or a function that receives them:

```ts title="modules/notes/index.test.ts"
import { createTestApp } from '@marmeon/testing';
import { expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '#modules/auth';
import type { ListNotesController } from './controllers/ListNotesController.ts';
import { NoteFactory } from './factories/NoteFactory.ts';

it('lists the notes in their order', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const ada = await app.factory(UserFactory).create();
  await app.factory(NoteFactory).create({ user_id: ada.id, title: 'Groceries' });
  await app.factory(NoteFactory).create({ user_id: ada.id, title: 'Recipes' });
  await app.actingAs(ada).navigating().get('/notes').assertPage<ListNotesController>('notes/Index', (props) => {
    expect(props.notes.data.map((note) => note.title)).toEqual(['Groceries', 'Recipes']);
  });
});
```

With a controller as the type argument, the component must be the view that controller renders, and the props are its props.
Without one, the component must be one of the app's views, so a misspelt name is a compile error either way.

A request without `navigating()` is a page load, and its answer is the HTML document. `assertPage()` reads the page object from
the document's page script, so it works on both. `response.page()` returns the whole page object, with its `url`, its `props`,
the deferred groups in `deferredProps` and the flash messages in `flash`.

## Deferred and optional props

A first visit leaves out deferred props and names their groups. A partial reload, as the browser sends it for a deferred group,
brings them:

```ts title="modules/notes/revisions.test.ts"
import { createTestApp } from '@marmeon/testing';
import { expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '#modules/auth';
import type { ShowNoteController } from './controllers/ShowNoteController.ts';
import { NoteFactory } from './factories/NoteFactory.ts';

it('loads the revisions after the page', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const ada = await app.factory(UserFactory).create();
  const note = await app.factory(NoteFactory).create({ user_id: ada.id });

  const first = await app.actingAs(ada).navigating().get(`/notes/${note.id}`).assertOk();
  expect(first.page()!.props).not.toHaveProperty('revisions');
  expect(first.page()!.deferredProps).toEqual({ default: ['revisions'], sidebar: ['backlinks'] });

  const later = await app.actingAs(ada).reloading<ShowNoteController>('notes/Show', { only: ['revisions'] }).get(`/notes/${note.id}`);
  expect(Object.keys(later.page()!.props).sort()).toEqual(['_conflict', '_form', '_old', 'errors', 'revisions']);
});
```

`reloading<Controller>(component, { only, except })` sends a partial reload of `component`, the page on screen. `only` and
`except` are typed by the controller's props. An `optional()` prop arrives the same way, only when a partial reload names it. A
partial reload runs the route's middleware like any request, so a guest gets the redirect, not the props. The
[deferred props](deferred-props.md#props-that-load-later) page explains both kinds.

`prefetching()` sends the request as a prefetch of a link. Its answer is the page, but it takes no flash message: the message
waits for the visit that shows the page.

## Islands

`island(name, params, query)` sends the request an `<Island route>` sends, by the island route's name:

```ts title="modules/notes/recent.test.ts"
import { createTestApp } from '@marmeon/testing';
import { expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '#modules/auth';
import type { ShowRecentNotesController } from './controllers/ShowRecentNotesController.ts';
import { NoteFactory } from './factories/NoteFactory.ts';

it('shows the latest notes in the island', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const ada = await app.factory(UserFactory).create();
  await app.factory(NoteFactory).count(4).create({ user_id: ada.id });
  await app
    .actingAs(ada)
    .island('notes.recent', {}, { limit: 3 })
    .assertIsland<ShowRecentNotesController>('notes/RecentNotes', (props) => expect(props.notes).toHaveLength(3));
  await app.island('notes.recent').assertIslandStatus('unauthorized');
});
```

`assertIsland(component, props)` checks the island's view and props, typed by its controller. When the island's route refuses,
the island gets no props, only an outcome: `assertIslandStatus()` passes for `'unauthorized'` after a redirect or a `401`, for
`'forbidden'` after a `403`, and for `'exception'` after an error. `islanding()` sends the same kind of request to a path you
give, and `response.island()` returns the island's region object. The route name is checked by the compiler, and only an island's
route is accepted:

```text
Argument of type '"notes.index"' is not assignable to parameter of type '"'notes.index' renders a page, not an island — its controller returns this.view(…); an island's returns this.island(…)"'.
```

## Layers

`layer(name, params, query)` opens a layer the way `<Link layer>` does. `layering()` sends any other request from inside a layer,
such as the form that saves it:

```ts title="modules/notes/edit.test.ts"
import { createTestApp } from '@marmeon/testing';
import { expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '#modules/auth';
import type { EditNoteController } from './controllers/EditNoteController.ts';
import { NoteFactory } from './factories/NoteFactory.ts';

it('edits a note in a layer over the note', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const ada = await app.factory(UserFactory).create();
  const note = await app.factory(NoteFactory).create({ user_id: ada.id, title: 'Groceries' });

  const opened = await app.actingAs(ada).layer('notes.edit', { note: note.id }).assertOk();
  opened.assertLayer<EditNoteController>('notes/Edit', { note: { title: 'Groceries' } });

  const deepLink = await app.actingAs(ada).get(`/notes/${note.id}/edit`, { headers: { accept: 'text/html' } }).assertOk();
  deepLink.assertPage('notes/Show');
  expect(deepLink.layers().map((layer) => layer.component)).toEqual(['notes/Edit']);

  await app
    .actingAs(ada)
    .layering()
    .put(`/notes/${note.id}`, { json: { title: 'Shopping', body: '' } })
    .assertLayerClosed({ reload: ['note'] })
    .assertFlash('toast', { message: 'Note saved.' });
});
```

`assertLayer(component, props)` passes for a layer's page object, typed by its controller. A request of the layer's URL without
`layer()` is a deep link: the document renders the base page, and `layers()` lists the layers stacked on it, bottom first.
`assertLayerClosed({ layers, reload })` passes when the answer closes the layer, one layer unless `layers` says more, and reloads
the props in `reload` beneath it. The [dialogs](dialogs.md) page explains layers.

## Instant visits

`app.placeholder(route, instant)` renders the placeholder an [instant visit](navigation.md#instant-visits) shows before the page's
answer: the target view's `placeholder`, with what the link passes, inside the view's layouts. It needs `ssr: true`. The markup it
returns has `assertSee()` and `assertDontSee()`, and the page's own text is never in it:

```ts title="modules/notes/instant.test.ts"
import { createTestApp } from '@marmeon/testing';
import { it } from 'vitest';
import application from '../../bootstrap/app.ts';

it('shows the title at once, and nothing of the page', async () => {
  const app = await createTestApp(application, { ssr: true });

  const placeholder = await app.placeholder('notes.show', { title: 'Groceries' });
  placeholder.assertSee('Groceries').assertSee('Loading…').assertDontSee('Milk');
});
```

`instant` is typed by the controller's `declare readonly instant: { … }`, as the link's `instant` prop is. Leave it out, or pass
`true`, when the controller declares `instant: {}`. A wrong key, or a route whose controller declares none, is a compile error:

```text
Object literal may only specify known properties, but 'titel' does not exist in type '{ title: string; }'. Did you mean to write 'title'?
```

The layouts render without the page's props and the shared props, as for a guest. The page's `url` is the route's pattern, and there
is no `locale`.

The helper finds the view in `.marmeon/routes.json`, which lists the page a controller writes out once (`this.view('notes/Show', …)`).
It fails, with the reason, for a route whose controller computes the view's name, for a view without a `placeholder` and
for a placeholder that throws. `html` holds the markup as a string, for a check the two assertions do not cover.

## Actions

`acting()` sends a request as `useAction()` does. An action's answer is its data, a `422` with the field errors, or, for a
redirect, a `204` with the target in a header. Any controller can answer an action, also one that redirects:

```ts
await app.actingAs(ada).acting().delete(`/notes/${note.id}`).assertOk().assertJson({ deleted: note.id }).assertFlash('toast');
await app.actingAs(ada).acting().post('/notes', { json: { title: 'Groceries' } }).assertActionRedirect();
```

`assertActionRedirect(url)` passes for that `204`, and with `url` when it leads there. The [actions](actions.md) page covers
actions. The mails, jobs and live hints an action leaves behind land on the [fakes](fakes.md), where the test checks them.

### An action's flash message

An action's own answer delivers its flash message, also when it redirects. The page it redirects to comes without the message. A
test that renders that page with a `flash` of its own, such as `<TestRouter page={{ flash: […] }}>`, therefore passes although the
browser never gets the page like that. Send the action, and then the visit that follows it:

```ts
const browser = app.actingAs(ada).keepingCookies();

await browser
  .acting()
  .post('/notes/archive', { json: { notes: [note.id] } })
  .assertActionRedirect('/notes')
  .assertFlash('archived', { done: 1, skipped: 0 });
await browser.navigating().get('/notes').assertPage('notes/Index').assertNoFlash('archived');
```

`keepingCookies()` keeps both requests in one session, as in a browser. The test proves what the server sends. That the page
[shows the result](actions.md#showing-the-result-after-a-redirect) after the visit takes a check in the browser.

## Server rendering

By default a test answer carries the page object only, and no markup: fast, and without Vite. With `ssr: true` the test app
renders pages on the server through the app's `vite.config.ts`, as `marmeon dev` does, so the markup and the document head are
testable:

```ts title="modules/notes/ssr.test.ts"
import { createTestApp } from '@marmeon/testing';
import { it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '#modules/auth';
import { NoteFactory } from './factories/NoteFactory.ts';

it('renders a note on the server, and the browser takes it over', async () => {
  const app = await createTestApp(application, { database: 'refresh', ssr: true });
  const ada = await app.factory(UserFactory).create();
  const note = await app.factory(NoteFactory).create({ user_id: ada.id, title: 'Groceries' });
  await app
    .actingAs(ada)
    .get(`/notes/${note.id}`, { headers: { accept: 'text/html' } })
    .assertOk()
    .assertServerRendered()
    .assertHydrates()
    .assertSee('<h1>Groceries</h1>');
});
```

- **`assertServerRendered()`** fails with the error the render threw, in the page's frame or after it.
- **`assertHydrates()`** renders the page again from the JSON the browser receives and compares the markup. A prop that the
  server renders differently from what it sends fails here, such as a `Date` that reaches the browser as a string. The comparison
  uses the response's CSP nonce, as the browser reads the document. It also fails when the browser's HTML parser would build
  another tree than the markup says. It checks these nestings:
  - a block (`<div>`, `<ul>`, `<li>`, `<table>`, a [link that sends](navigation.md#links-that-send), …) inside a `<p>`, which the parser
    closes first;
  - a `<form>` inside a `<form>`, an `<a>` inside an `<a>`, a `<button>` inside a `<button>`, an `<option>` inside an `<option>`;
  - an `<li>` inside an `<li>`, and a `<dt>` or `<dd>` inside one, with nothing but a `<div>`, a `<p>` or inline elements between them;
  - a table row, cell or section outside a `<table>`, a `<tr>` right inside a `<table>` (the parser adds a `<tbody>`), a `<col>` right
    inside one (a `<colgroup>`), and a cell right inside a `<tbody>`, `<thead>` or `<tfoot>`.

  Other content, such as a block inside an `<a>`, is not checked.
- **`assertSee(text)`** and **`assertDontSee(text)`** search the markup as it is written, not the text a reader sees. React
  separates two adjacent text nodes with `<!-- -->`, so `<span>{count} guests</span>` renders `3<!-- --> guests` and
  `assertSee('3 guests')` fails; escaped characters (`&amp;`, `&#x27;`) are not found as `&` or `'` either. Search for a part
  of the text, or for the element. A test that a stored `<script>alert(1)</script>` comes out escaped relies on this:
  `assertDontSee('<script>alert(1)')`. A bare `'<script'` would match the page's own script tags.

  They search the whole body, not only the elements: the attributes (`class`, `href`, the CSP `nonce`), the `<script>` tags, and
  the page's data, which sits in `<script type="application/json">` blocks: the page object (`marmeon-page`, every prop), the
  data of islands (`marmeon-island-…`) and deferred props (`marmeon-deferred-…`). JSON-LD from `<Head>` is
  `application/ld+json` and stays in the markup: the page publishes it on purpose. A text that only exists as data, such as a
  stored link the page leaves out of its markup, is therefore seen. Three consequences:

  - To prove a value never reaches the browser (a secret, another user's data), keep `assertDontSee()` on the whole body: a prop
    is in the document as well. It searches the raw body, and the JSON blocks write `<` as `<`, so search a value that
    contains `<` by a part without it.
  - `assertSee()` on an `ssr` page proves the text is in the document, not that it is rendered: search for the element
    (`<h1>Groceries</h1>`).
  - A flash message is part of the page object, so `assertSee()` and `expect(response.body).toContain(…)` find its text even
    when no component renders it. A toast never renders on the server: `useFlash()` runs in the browser only. A `<noscript>`
    shows the message to browsers without JavaScript only. `assertFlash()` proves the response delivers the message
    ([flash messages in HTTP tests](http-tests.md#flash-messages)); that a layout shows it as a toast takes a check in the
    browser. See [flash messages](pages.md#flash-messages).

  A test of what the markup shows cuts those blocks out first. That is safe because `scriptJson()` escapes `<` in them, so no
  value contains `</script>`. The test below is for a note page that renders the body as Markdown and leaves out `javascript:`
  links:

  ```ts title="modules/notes/ssr.test.ts"
  import { createTestApp } from '@marmeon/testing';
  import { expect, it } from 'vitest';
  import application from '../../bootstrap/app.ts';
  import { UserFactory } from '#modules/auth';
  import { NoteFactory } from './factories/NoteFactory.ts';

  const markupOf = (body: string) => body.replace(/<script type="application\/json"[^>]*>[\s\S]*?<\/script>/g, '');

  it('leaves a stored script link out of the markup', async () => {
    const app = await createTestApp(application, { database: 'refresh', ssr: true });
    const ada = await app.factory(UserFactory).create();
    const note = await app.factory(NoteFactory).create({ user_id: ada.id, title: 'Groceries', body: '[x](javascript:alert(1))' });
    const response = await app
      .actingAs(ada)
      .get(`/notes/${note.id}`, { headers: { accept: 'text/html' } })
      .assertOk();

    expect(response.body).toContain('javascript:alert'); // the stored text, as data in the props
    expect(markupOf(response.body)).not.toContain('javascript:alert');
  });
  ```

  Without `ssr`, the body holds only the page object's JSON.

The test app renders every page completely, its islands included, as for a search engine, so the markup does not depend on
timing. An island with `load="visible"` is never rendered on the server. The first render of a test app starts Vite and loads
the page's modules, which takes a moment. A test file with many rendering tests can share one app made in `beforeAll` and closed
in `afterAll`, at the price that its tests share one database transaction.

### One Vite server per file

Every `ssr: true` test app starts its own Vite server, which costs seconds. `startSsrServer(application)` starts one that all the
test apps of a file share, so each test keeps its own app, database transaction and session:

```ts title="modules/notes/ssr.test.ts"
import { createTestApp, startSsrServer, type SsrServer } from '@marmeon/testing';
import { afterAll, beforeAll, it } from 'vitest';
import application from '../../bootstrap/app.ts';

let server: SsrServer;
beforeAll(async () => {
  server = await startSsrServer(application);
}, 30_000);
afterAll(() => server?.close());

it('renders a note on the server', async () => {
  const app = await createTestApp(application, { database: 'refresh', ssr: true, ssrServer: server });
  await app.get('/notes/1', { headers: { accept: 'text/html' } }).assertServerRendered();
});
```

- Closing a test app never closes the server. Close it in `afterAll`; a test app made on a closed server throws.
- `ssrServer` needs `ssr`, and the server must come from the same application (the same `root`). Both throw otherwise.
- Render errors and resolved islands belong to the request that caused them, never to another test app.
- The server keeps the modules it has loaded, as `marmeon dev` does. A test that changes the state of a view module, such as a
  module-level cache, starts a server of its own.

### Streaming

`ssr: 'stream'` answers as for a browser: the page's frame first, then the islands and deferred props that were not ready, in the
same response. `app.stream(path)` resolves with the raw `Response` before its body is read, so a test can follow the parts as
they arrive:

```ts
const response = await app.actingAs(ada).stream(`/notes/${note.id}`);
const html = await response.text();
expect(html).toMatch(/data-island="notes\.recent" data-status="ready"/);
```

`assertHydrates()` works for a streamed page too: it compares the document as it stands once every part arrived. The
[pages](pages.md#server-rendering) page explains streaming.

## Components on their own

Tests run in Node, without a browser. A component that needs no request can render to a string with React's server renderer.
A test file ends in `.test.ts`, so build the element with `createElement`. It may sit next to the component, in `views/` too: a
test there is no page.

```ts title="modules/notes/note-title.test.ts"
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { NoteTitle } from './components/NoteTitle.tsx';

it('marks a pinned note', () => {
  const markup = renderToStaticMarkup(createElement(NoteTitle, { title: 'Groceries', pinned: true }));
  expect(markup).toBe('<h2>Groceries <small>Pinned</small></h2>');
});
```

Effects do not run in a server render, and nothing is clicked. A component that translates needs the translation context
around it, as the starter kit's own dialog test shows. A component that uses the router, an action or `usePage()` needs the app
around it: [`<TestRouter>`](#components-that-use-the-router) provides it. Behaviour that needs a real browser, such as a focus
or a view transition, is best checked in the running app.

### Components that use the router

`<TestRouter>` of `@marmeon/react/testing` is the app around a component under test. It renders the real app with the real
navigator, over a server that lives in the test. It is [experimental](releases.md#experimental): it can change in any minor
version. It gives the component:

- the page: `usePage()`, `useRoute()` and `<Link route>` work, and `useAction()` sends its requests;
- the messages of the page's locale, for `useTranslation()`;
- the answers you write for each action, and for the reloads of the page (see [below](#actions-in-a-component-test)).

```tsx title="modules/notes/note-title.test.tsx"
import { TestRouter } from '@marmeon/react/testing';
import { routes } from 'virtual:marmeon/routes';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { NoteTitle } from './components/NoteTitle.tsx';

it('shows the title of the page it is on', () => {
  const markup = renderToStaticMarkup(
    <TestRouter page={{ url: '/notes/1', props: { title: 'Groceries' } }} routes={routes}>
      <NoteTitle />
    </TestRouter>,
  );
  expect(markup).toContain('Groceries');
});
```

`page` is what `usePage()` returns: `url` (a path of this site, default `/`), `component` (default `test/Page`), `props`, `route`,
`locale`, `timeZone`, `query` and `flash`. It is read once, when `<TestRouter>` mounts. A component reads the page's props with
`usePage()`, as it does in the app: a prop you pass to the component directly does not change when an
[optimistic update](actions.md#optimistic-updates) patches the page.

`routes` is the list of routes the browser knows. Pass `routes` of `virtual:marmeon/routes` (the [Vite plugin](vite.md) provides
it, and `marmeon route:types` writes its types) or a literal such as `{ 'notes.store': { method: 'post', path: '/notes' } }`.
`catalog` holds the messages of `page.locale`:

```ts title="modules/notes/lang.test.ts"
import { Catalog } from '@marmeon/i18n/messages';
import en from './lang/en.ts';

const catalog = new Catalog({ fallback: 'en' }).add('en', 'notes', en);
```

Rendered with `renderToStaticMarkup` in the Node environment, `<TestRouter>` renders as on the server: `usePage`, `useRoute`,
`<Link route>`, `useTranslation` and `useAction` render, and `submit()` throws `[marmeon:R7]`.

A wrong setup throws `[marmeon:R23]` while it renders: an answer for a route that `routes` lacks, a `catalog` without
`page.locale`, a `page.url` that is no path of this site.

### Actions in a component test

To click and wait, use `happy-dom` (`pnpm add -D happy-dom`), put `// @vitest-environment happy-dom` on the first line of the
file and wrap each click in React's `act`. `actions` holds the server's answer for each action by route name. The component
sends the action through the shipped transport, so the pending state, the optimistic patch and its rollback, `confirm`,
`cancel()`, flash messages and `usePendingSubmissions()` behave as in the app:

```tsx title="modules/notes/notes.test.tsx"
// @vitest-environment happy-dom
import { TestRouter } from '@marmeon/react/testing';
import { routes } from 'virtual:marmeon/routes';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { NoteList } from './components/NoteList.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('removes a note at once and keeps it removed', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);

  await act(async () =>
    root.render(
      <TestRouter
        page={{ url: '/notes', props: { notes: [{ id: 1, title: 'Groceries' }] } }}
        routes={routes}
        actions={{ 'notes.destroy': { kind: 'data', data: { removed: 1 } } }}
      >
        <NoteList />
      </TestRouter>,
    ),
  );
  await act(async () => container.querySelector('button')!.click());
  expect(container.textContent).not.toContain('Groceries');
});
```

An answer is one of these kinds. It is typed by the route's controller: a kind its controller cannot answer does not compile.

| Kind | The server answers | The component's `result` |
| --- | --- | --- |
| `{ kind: 'data', data }` | `200` with `data` as JSON; `status` may be another 2xx except 204 and 205, and without `data` the answer is a `204` | `kind: 'data'` |
| `{ kind: 'redirect', redirect }` | `204` that points to `redirect` | `kind: 'redirect'`, never followed |
| `{ kind: 'invalid', errors }` | `422` with the errors keyed by field, by path (`items.0.name`) or by `_` | `kind: 'invalid'`, the first message per key |
| `{ kind: 'conflict', current, message }` | `409` with the conflict marker | `kind: 'conflict'` |
| `{ kind: 'exception', exception }` | a failure status, or no answer at all (`{ type: 'network' }`) | `kind: 'exception'` |

An answer may be a function of the call. It gets `{ url, method, body }`, and a promise it returns holds the call pending until it
settles. That is how you test a pending state, a ghost row or `cancel()`:

```tsx title="modules/notes/slow.test.tsx"
const gate = Promise.withResolvers<void>();

const actions = {
  'notes.store': async (call: { body: unknown }) => {
    await gate.promise;
    return { kind: 'data' as const, data: { id: 3, title: (call.body as { title: string }).title } };
  },
};
// … click, assert the pending state, then `gate.resolve()` inside `act`.
```

A `confirm` of the component asks the `confirm` prop of `<TestRouter>`. It returns `true` or `false`, or the text a prompt
wants typed. A component that confirms in a test that has no `confirm`, or whose `confirm` throws or returns no answer (`true`, `false` or a text), fails it, and nothing is sent. A failed
`expect` inside `confirm` fails the test, so it is not read as a no.

An action's `reload` (`submit({ reload: router.reloading(…) })`, see [actions](actions.md#reloading-after-an-action)) and `router.reload()`
ask the server for the page's props again. `reload` of `<TestRouter>` answers them: it gets `{ only, except }` of the reload and
returns the props the server sends, or a promise of them. The page keeps its other fields, except its `flash`, which the server
sends once. Only the props a partial reload names land, so a function may return all of them. Not modelled are `always()` props
and the shared `errors`, which the server sends anyway, and `optional` and `defer` props, which it leaves out of a plain reload.
A promise holds the reload pending, and a ghost row stays until the props land:

```tsx title="modules/notes/reload.test.tsx"
const gate = Promise.withResolvers<void>();

const reload = async () => {
  await gate.promise;
  return { notes: [{ id: 1, title: 'Groceries' }], total: 1 };
};

// … render, with the `routes` of the earlier example:
<TestRouter
  page={{ url: '/notes', props: { notes: [], total: 0 } }}
  routes={routes}
  actions={{ 'notes.store': { kind: 'data', data: { id: 1 } } }}
  reload={reload}
>
  <NoteList />
</TestRouter>;
// … click, assert the ghost row, then `gate.resolve()` inside `act`.
```

A `reload` answer applies to the page on screen as it is: its own URL, with no other data. A visit to that URL, such as a `<Link>`
to the page you are on, is answered by `reload` too, as the server answers it with the page. A `reload` that throws, or that
returns no props object, fails the test.

#### What fails

`<TestRouter>` answers actions, and the reloads of its page when you pass `reload`. Everything else it has no answer for fails your test run with `[marmeon:R22]` and a message
that names it, so a missing answer is never a silent success. Inside `act()` the `act` call rejects with it. A refusal that
happens after `act()` returned (a timer, a debounce, a request from a mount effect that settles later) fails the run as an
unhandled rejection. Vitest then lists the test as passed, but the run ends red with the error under "Unhandled Errors". Wrap
your interactions in `act()`, so the error points to the line that caused it.

This relies on React's own report of an uncaught error. A root that you create with your own `onUncaughtError`, or an error
boundary that you put around `<TestRouter>`, receives the R22 instead. Vitest's `dangerouslyIgnoreUnhandledErrors` hides it.

A refusal is one of these:

- an action without an answer in `actions`, or one whose answer matches two routes;
- a request that matches no route of `routes` (also when you passed no `routes`), and a request to another site;
- a request that is no action: a visit to another URL (a `<Link>` click, `onRedirect: 'visit'`; for the page's own URL, see [above](#actions-in-a-component-test)), a reload of an island, of another page, or with other data (a query, as in a "load more" link), a reload of the page without a `reload` prop, a prefetch, a live
  validation, an upload ahead of a form (`<FileInput>`) and a stream; an action with files is answered like any other;
- an answer no server sends: a `kind` that does not exist, a status outside its range, or a missing `errors`, `redirect` or
  `message`; an answer function or a `reload` that throws also fails the run, and is never read as offline or cancelled; a
  `reload` that returns no props object is refused too;
- a full page load and a step back in the history;
- a `confirm` without a `confirm` prop, and a `confirm` function that throws or returns no answer.

An error a component throws while rendering reaches the test as it is: there is no error page, and no request for a fresh copy of
the props.

Three limits: `prefetch="viewport"` does nothing, because the test has no `IntersectionObserver`, a URL without the locale
prefix of `urlLocales` is not modelled, and Vitest's browser mode is not covered by this (it has not been checked).
