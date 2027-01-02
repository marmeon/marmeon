# Routing

## Introduction

A route connects an HTTP method and a path to the code that answers it. A module keeps its routes in its own `routes.ts`, and
each route usually points to an invokable controller: a class with a single `handle()` method.

```ts title="modules/notes/routes.ts"
import { authenticate, can } from '@marmeon/auth';
import { defineRoutes, everyone } from '@marmeon/http';
import { ListNotesController } from './controllers/ListNotesController.ts';
import { NotePolicy } from './policies/NotePolicy.ts';
import { NoteRepository } from './NoteRepository.ts';
import { ShowNoteController } from './controllers/ShowNoteController.ts';
import { StoreNoteController } from './controllers/StoreNoteController.ts';

export default defineRoutes((Route) => {
  const signedIn = Route.middleware(authenticate());

  // Every signed-in user may call these two: they read and write only the user's own notes.
  const mine = signedIn.authorize(everyone);
  mine.get('/notes', ListNotesController).name('notes.index');
  mine.post('/notes', StoreNoteController).name('notes.store');

  // A note named in the path is somebody's: the policy decides whether it is the signed-in user's.
  signedIn.bind('note', NoteRepository).authorize(can(NotePolicy, 'view', 'note')).get('/notes/:note', ShowNoteController).name('notes.show');
});
```

Every route says who may call it, or the app does not start. Here a registrar says it with `authorize(everyone)` and another with
a policy; a check of your own says it otherwise. The [authorization](authorization.md#every-route-decides) page has the rule. The
other examples on this page show the routing, and they sit in a registrar that has a decision, or leave it out where it is not the
topic.

Routes are typed from end to end. The path's parameters become typed properties of the controller's context, route names are
checked wherever you link to a route, and a route that cannot work, such as a binding without its parameter, is a compile error.

## Basic routes

### Route files

`defineRoutes()` declares a route file without registering anything. The module lists the file in its definition, and the app
loads it when it starts:

```ts title="modules/notes/index.ts"
import { defineModule } from '@marmeon/core';
import routes from './routes.ts';

export default defineModule({
  name: 'notes',
  routes,
});
```

`marmeon make:module notes` writes both files for you. The app loads a module only when it is listed in `modules` of
`bootstrap/app.ts`, and `make:module` adds it there (last, as routes match in module order). A module can list two route files, and each one is
loaded into its own middleware group:

| Module key | Group | Prefix | What the group does |
| --- | --- | --- | --- |
| `routes` | `web` | none | Encrypted cookies, the session, CSRF protection, the visitor's language. For pages and forms. |
| `apiRoutes` | `api` | `/api` | Nothing by itself: no cookies and no session. For clients that send an [API token](api-tokens.md). |

Routes load in the order of `modules: [...]` in `bootstrap/app.ts`, and within a file from top to bottom.

### Available methods

The registrar has a method for each HTTP verb:

```ts title="modules/notes/routes.ts"
import { authenticate, can } from '@marmeon/auth';
import { defineRoutes, everyone } from '@marmeon/http';
import { DeleteNoteController } from './controllers/DeleteNoteController.ts';
import { ListNotesController } from './controllers/ListNotesController.ts';
import { PinNoteController } from './controllers/PinNoteController.ts';
import { StoreNoteController } from './controllers/StoreNoteController.ts';
import { UpdateNoteController } from './controllers/UpdateNoteController.ts';
import { NotePolicy } from './policies/NotePolicy.ts';
import { NoteRepository } from './NoteRepository.ts';

export default defineRoutes((Root) => {
  const signedIn = Root.middleware(authenticate());
  const mine = signedIn.authorize(everyone); // the user's own notes
  mine.get('/notes', ListNotesController);
  mine.post('/notes', StoreNoteController);

  const note = signedIn.bind('note', NoteRepository);
  note.authorize(can(NotePolicy, 'update', 'note')).put('/notes/:note', UpdateNoteController);
  note.authorize(can(NotePolicy, 'update', 'note')).patch('/notes/:note/pin', PinNoteController);
  note.authorize(can(NotePolicy, 'delete', 'note')).delete('/notes/:note', DeleteNoteController);
});
```

`Route.options()` registers an `OPTIONS` route the same way. A `get` route answers `HEAD` requests too, without the body. A route
for `HEAD` alone (`Route.match(['HEAD'], …)`) answers only `HEAD`; when a `get` route has the same path, the one registered first
answers a `HEAD` request ([route order](#route-order)).
`Route.match(['GET', 'POST'], path, action)` registers several methods at once, and `Route.any(path, action)` registers `GET`,
`POST`, `PUT`, `PATCH`, `DELETE` and `OPTIONS`.

No route takes `TRACE`: `startServer()` answers it `501` before the router and any of your middleware run. Node closes the connection of a `CONNECT` and answers a `TRACK` with `400`.

`startServer()` never reads the body of a `HEAD` answer. It aborts `request.signal` once the answer is sent. The server never
cancels a stream you build yourself for a `HEAD`, so its `cancel()` does not run. Make a stream that pushes on its own stop when
`request.signal` aborts.

A plain HTML form can only send `GET` and `POST`. For a `PUT`, `PATCH` or `DELETE` route it posts a `_method` field, and the
request is routed as that method. The `<Form>` component writes the field for you. The [forms](forms.md#without-javascript) page
shows it.

A `GET` request has no body, so a `get` route refuses a controller whose request validates one. The compiler says why:

```text
a GET request has no body — validate its URL with `query` (defineRequest({ query }))
```

Validate the query string instead. The [requests](requests.md#query-schemas) page explains query schemas. The other way round, a
route of any other method refuses a controller that answers with an island, because an island only reads. The [deferred
props](deferred-props.md#islands) page explains islands.

### Closures

A route can also answer with a function. It gets the same context a controller gets:

```ts title="modules/status/routes.ts"
import { defineRoutes, everyone } from '@marmeon/http';

export default defineRoutes((Root) => {
  const Route = Root.authorize(everyone); // a closure has no request, so the registrar decides
  Route.get('/ping', () => 'pong');
  Route.get('/version', () => ({ version: '1.4.0' }));
});
```

A string becomes a text response, an `html` template (from `@marmeon/core`) an HTML one, an object or an array becomes JSON, and `null` or `undefined` becomes an empty `204`. A
`Response` that your code made goes out as it is. Closures suit tiny answers. Anything with dependencies, validation or a page belongs in
a controller, which the container builds for each request. The [controllers](controllers.md) page covers them.

## Route parameters

### Required parameters

A segment that starts with a colon is a parameter. Its value arrives in `ctx.params`, always as a string:

```ts title="modules/notes/routes.ts"
import { authenticate, can } from '@marmeon/auth';
import { defineRoutes } from '@marmeon/http';
import { ShowRevisionController } from './controllers/ShowRevisionController.ts';
import { NotePolicy } from './policies/NotePolicy.ts';
import { NoteRepository } from './NoteRepository.ts';

export default defineRoutes((Route) => {
  Route.middleware(authenticate())
    .bind('note', NoteRepository)
    .authorize(can(NotePolicy, 'view', 'note'))
    .get('/notes/:note/revisions/:revision', ShowRevisionController)
    .name('notes.revisions.show');
});
```

```ts title="modules/notes/controllers/ShowRevisionController.ts"
import type { Row } from '@marmeon/database';
import { Controller, type HttpContext } from '@marmeon/http';

export class ShowRevisionController extends Controller {
  handle(ctx: HttpContext<{}, { note: Row<'notes'>; revision: string }>) {
    return this.view('notes/Revision', { note: ctx.params.note.id, revision: ctx.params.revision });
  }
}
```

The route checks the controller against its path. A controller that expects a parameter the path does not have is a compile
error.

A value is decoded once: `%20` gives a space and `%2F` a `/`. A value that holds `.` or `..` as a segment once decoded
(`..%2Fsecret` reads `../secret`, `..%5Csecret` reads `..\secret`) ends in a 404 before the `web` group and the controller run, as
[the rest of the path](#the-rest-of-the-path) does. A value such as `..x`, `...` or `a.b` is no dot segment and arrives as it is. The rule holds for every parameter, an optional one and
`:locale` included, and it reads a value at least as widely as the standard `URL` parser does when the value goes into a URL unencoded: `%2e%2e` and `.\t.`
are dot segments too. Whoever puts a value into a URL or a path encodes it (`encodeURIComponent`); the check covers that reading, not
that of every other parser.

### Optional parameters

A question mark makes the last parameter optional. The route then matches with and without it, and the parameter's type is
`string | undefined`:

```ts
Route.get('/notes/archive/:year/:month?', (ctx) => ({ year: ctx.params.year, month: ctx.params.month ?? null }));
```

`/notes/archive/2026` and `/notes/archive/2026/10` both reach this route.

### The rest of the path

`:name*` as the last parameter takes the whole rest of the path as one value: nothing, one segment or many.

```ts
Route.get('/help/:path*', ShowHelpPageController).name('help.page');
```

`/help` reaches the controller with `ctx.params.path` set to `''`, `/help/accounts/passkeys` with `'accounts/passkeys'`, and
`/help/caf%C3%A9` with `'café'`. The type is `string`; a request to the route always has one. A parameter before it fills exactly
one segment, so `/:locale/help/:path*` counts `:locale` as one. A constraint that spans a `/` there (`/plus/:a{.+}/:path*`) would
overlap the rest, so a request where it took more than one segment ends in a 404.

The router reads the value itself, from the path as it came in, one segment at a time, and ignores what the server's own
matching made of it. A path that cannot be a path of your site ends in a 404 before the `web` group and the controller run,
never in a redirect:

- an empty segment (`//example.com/x`, `/help//a`);
- a segment that is `.` or `..`, also as the URL parser reads it once more (`%2e%2e`, from `%252e%252e`);
- a segment that holds, once decoded, a `/` (`%2F`), a `\` (`%5C`) or a control character (`%00`, `%0A`);
- a percent escape that is broken (`%ZZ`).

So `'/' + ctx.params.path` is always a path of your site: safe to compare or to use as a cache key. It is decoded, so do not glue it into a link (`a?b` would turn `b` into a query): build links with `route()` or `router.url()`, which encode each segment.

One path has a canonical form: the rest followed by a single `/`. `GET` and `HEAD` requests to `/help/a/` get a `301` to
`/help/a` with their query kept; any other method gets a 404. No route path of the framework ends in `/`, so the form without
it is the one a page is known by.

`:name*` takes no constraint and no `?`, and nothing may follow it. The app stops at start-up with
[H13](errors.md#server-error-codes) for `/a/:x*/b`, `/a/:x*{[a-z]+}` and `/a/:x*?`.

A `*` as the whole last segment (`/files/*`, `/*`) takes the rest of the path too, without a name. The same checks as for
`:name*` run (an empty, dot or `%2F` segment is a 404, a trailing `/` is redirected), and the controller gets no value. A
link to such a route is the path before the `*` (`/files`).

A link to the route takes the rest as a string, and it may be left out: `route('help.page', { path: 'accounts/passkeys' })`
gives `/help/accounts/passkeys`, `route('help.page')` gives `/help`. Each segment is encoded on its own and the `/` between
them stays. A value the server would refuse (`'a//b'`, `'/a'`, `'..'`, `'a\\b'`, or a `/` in a parameter before the rest) throws when the link is built, so a link is never
one the route answers with a 404. Leave out the leading `/` of the value.

### Parameter names

A parameter name is made of letters, digits and `_`, and starts with a letter or `_`: `:user_id`, not `:user-id`. The name is the
key in `ctx.params`, so it has to be a name the code can use. A parameter fills a whole segment: `/files/:name` takes
everything up to the next `/`, and text next to it (`/files/:name.json`) belongs into its constraint,
`/files/:name{[a-z]+\.json}`. Only the last parameter of a path may be optional.

The router refuses a pattern it could not read the same way everywhere, and the app stops at start-up with
[H13](errors.md#server-error-codes), naming the pattern:

- a name that is not a valid one (`/users/:user-id`);
- a name used twice in a pattern (`/a/:id/b/:id`);
- a constraint that is never closed (`/a/:year{[0-9]`), one that names a group (`(?<year>…)`), or one that is no regular expression on its own (`/b/:id{x)|(y}`);
- a back reference in a constraint (`/b/:id{(a|b)\1}`): the groups of all constraints are numbered together in one expression, so the number would point at another group. Write `(?:aa|bb)` instead;
- text right after a parameter in its segment (`/a/:x.json`);
- an optional parameter followed by more path (`/a/:x?/b`).

The router also refuses a `*` in fixed text that is not a whole last segment (`/a/*/b`, `/files*`) with H13. There it would
match only a literal `*`, and a route almost always means a wildcard, so the pattern is refused instead of changing its
meaning unnoticed. Write `/:rest*` to take the rest of the path under a name, or end the pattern in `/*` to take it without one.

### Constraints

A regular expression in braces after the name restricts what the parameter matches. A path whose value does not fit does not
match the route at all:

```ts
Route.get('/notes/:note{[0-9]+}', ShowNoteController).name('notes.show');
```

`/notes/42` reaches the controller. `/notes/latest` does not match this route, so another route can take it, or the request
ends in a 404.

A constraint with alternatives, such as `/notes/:note{new|edit}`, matches as a whole: `/notes/edit` reaches the route,
`/notes/editor` and `/notes/xedit` do not.

A constraint that allows a `/`, such as `/files/:path{.+}`, gives one value with the `/` in it, and a link to it encodes the
`/` as `%2F`. For a path of nested segments take [`:path*`](#the-rest-of-the-path): it is checked and decoded segment by
segment, and a link keeps the `/` between them. A value of such a constraint that holds `.` or `..` as a segment, as `a/..%2Fb` does
once decoded, ends in a 404 like any [required parameter](#required-parameters) with one.

A constraint runs to the brace that closes it, so it may hold braces of its own: `/archive/:year{[0-9]{4}}` takes four digits.
Links, the browser, the sitemap and the server read a path this way alike.

### Route order

When two routes match the same path, the one registered first answers. A [fallback](#the-fallback-route) is the exception: it always
comes last, wherever its module sits. Register fixed paths before the parameters that would
also match them:

```ts title="modules/notes/routes.ts"
import { authenticate, can } from '@marmeon/auth';
import { defineRoutes, everyone } from '@marmeon/http';
import { ListDraftsController } from './controllers/ListDraftsController.ts';
import { ShowNoteController } from './controllers/ShowNoteController.ts';
import { NotePolicy } from './policies/NotePolicy.ts';
import { NoteRepository } from './NoteRepository.ts';

export default defineRoutes((Root) => {
  const signedIn = Root.middleware(authenticate());
  signedIn.authorize(everyone).get('/notes/drafts', ListDraftsController).name('notes.drafts'); // the user's own drafts
  signedIn.bind('note', NoteRepository).authorize(can(NotePolicy, 'view', 'note')).get('/notes/:note', ShowNoteController).name('notes.show');
});
```

In the other order, `/notes/drafts` would reach `ShowNoteController` with `drafts` as the note. A trailing slash makes a
different path: `/notes/` does not match `/notes`.

Two routes with the same method and path can never both answer: the first one registered takes every request, and the second
never does. A `GET` route answers `HEAD` too, so it collides with a route for `HEAD` alone. `marmeon check` warns about it (`route-types`, [H15](errors.md#server-error-codes)) and so does the development
server at start, naming both routes and where each was registered. Parameter names do not make a difference (`/notes/:id` and
`/notes/:note` are one path), their constraints do (`/notes/:id{[0-9]+}` is another). A route that takes
[the rest of the path](#the-rest-of-the-path) (`/docs/:page*`) also holds every path below its own: a later `/docs`, `/docs/intro` or
`/docs/a/b` is never reached. `any()` counts for each method it lists. A route that answers `GET` answers `HEAD` too, so an
earlier `GET` route takes everything from a later route for `HEAD` alone (the warning says `never answers:`). An earlier route for
`HEAD` alone takes only the `HEAD` requests of a later `GET` route (the warning says `for HEAD`). When a later route lists more
methods than the earlier one, the warning names the methods that never reach it (`for GET`), and the
route still answers the others — change those methods or the path of one of the two. An optional last parameter gives a route
two paths: `/a/:x?` takes a later `/a` and a later `/a/:y`. A later `/a/:x?` is reported once both of its paths are taken, by one
earlier route or by two (`/a` and `/a/:y`). A [localized](#routes-under-a-locale) route also holds its address without a locale.
A route that is not localized and starts with a free parameter takes a localized route that loads after it when it also takes
that route's path with the locale as its first segment, in every locale: `/:lang/about` takes a localized `/about`, and `/:page`
a localized `/`. A constraint on that parameter (`/:lang{fr}/about`) is not compared with the app's locales, so
such a pair is not reported. It is a warning only: the app starts and the first route keeps answering.

## Named routes

A name gives a route an identity that does not change when its path does. Links, redirects and forms refer to routes by name:

```ts
Route.get('/notes/:note', ShowNoteController).name('notes.show');
```

Names are unique. A name used twice stops the app at start-up and names both routes:

```text
Route name [notes.show] is used twice: GET /notes/:note and GET /n/:note.
```

A route without a name still answers requests. Nothing can link to it by name, though, and the browser never learns about it.

### Generating URLs

Inside a controller's `handle()`, redirect to a named route with its parameters:

```ts
return this.redirect().route('notes.show', { note: note.id });
```

The `Router` builds a URL anywhere on the server. Inject it like any other service:

```ts title="modules/notes/NoteLinks.ts"
import { Router } from '@marmeon/http';

export class NoteLinks {
  readonly #router: Router;

  constructor(router: Router) {
    this.#router = router;
  }

  share(id: number): string {
    return this.#router.url('notes.show', { note: id }, { ref: 'share' }); // /notes/7?ref=share
  }
}
```

The third argument is the query string. A parameter the path does not take goes into the query string as well. In the browser,
`<Link route="notes.show" params={{ note: 7 }}>` and `useRoute()` build the same URLs. The [URL
generation](urls.md#in-the-browser) page covers signed URLs and the details.

### Typed route names

`marmeon route:types` writes `bootstrap/routes.ts`. The file declares every named route of the app with its method, path and
controller, and every view. Every API that takes a route name is checked against it. A wrong name is a compile error with a
suggestion:

```text
'notes.indx' is not a route name — did you mean notes.index?
```

A missing required parameter is a compile error too. `marmeon dev` keeps the file current while you work, and `marmeon build`
writes it before it builds. In CI, `marmeon route:types --check` fails when someone changed a route or a view and did not
regenerate the file. Commit `bootstrap/routes.ts` with your routes.

The file names a route's controller when a file of your app exports its class, which gives `useForm` the fields of that
route. For a class that a `.ts` file of your app declares with `class Name` and no file exports, `route:types` warns that the
class is not exported and the route has no fields. A controller your app does not define, such as one from a package in
`node_modules`, is left out without a warning. So is a class that a folder below your app with its own `package.json`
defines and does not export.

The file's third line, `// @marmeon-format 1`, names its format. A file without it, or with an older number, was generated by another version of Marmeon: `--check` says so instead of "out of date", and you run `marmeon route:types` and commit the file. A file with a newer number comes from a newer Marmeon: `--check` fails with "update @marmeon/*", and no command writes over the file.

`route:types` reads the routes without booting the app, so it needs no `.env` and no key. It sees the route files of your
modules. A route that a service provider registers in its `boot()` method serves requests but is not in the file.

### Routes in the sitemap

Call `.sitemap()` on a `GET` page anyone may open, and `/sitemap.xml` lists it. A route with parameters needs a `sitemap()` method
on its controller that returns its pages:

```ts
about.get('/about', ShowAboutController).name('index').sitemap();
```

The [search engines](seo.md#sitemap-and-robotstxt) page shows the method, the limits and what stops the start.

### Routes the browser never learns

By default, the browser can look up the named routes of the `web` group, so `<Link>` and `useRoute()` work without the server.
A client build ships only the names its code actually uses. Call `.internal()` on a route the browser has no business knowing:

```ts title="modules/auth/routes.ts"
import { authenticate } from '@marmeon/auth';
import { defineRoutes, everyone, signed } from '@marmeon/http';
import { VerifyEmailController } from './controllers/VerifyEmailController.ts';

export default defineRoutes((Route) => {
  Route.middleware(authenticate())
    .middleware(signed())
    .authorize(everyone) // the controller verifies the signed-in user's own address
    .get('/email/verify/:id/:hash', VerifyEmailController)
    .name('auth.verification.verify')
    .internal();
});
```

This is the link the server signs and mails to a new user. The browser never sees its name or its pattern, and naming it in
client code is a compile error:

```text
'auth.verification.verify' is not sent to the browser — API routes, .internal() routes and clientRoutes.except stay on the server
```

`Route.internal()` on a registrar makes every route registered through it internal. `clientRoutes.except` in
`defineApplication()` keeps more names out by pattern. Client code cannot name an API route either, unless
`clientRoutes.include` lists it, but a page that an API route answers still names the route until `except` lists it. The [URL
generation](urls.md#which-routes-the-browser-knows) page explains the rules.

## Route groups

Every attribute call on the registrar returns a new registrar. Routes registered through it share the attribute, and the
original stays unchanged. Keep the registrar in a constant and register through it:

```ts title="modules/notes/routes.ts"
import { authenticate, can } from '@marmeon/auth';
import { defineRoutes, everyone } from '@marmeon/http';
import { DeleteNoteController } from './controllers/DeleteNoteController.ts';
import { ListNotesController } from './controllers/ListNotesController.ts';
import { ShowNoteController } from './controllers/ShowNoteController.ts';
import { NotePolicy } from './policies/NotePolicy.ts';
import { NoteRepository } from './NoteRepository.ts';

export default defineRoutes((Route) => {
  const notes = Route.prefix('/notes').middleware(authenticate()).name('notes.');
  const note = notes.bind('note', NoteRepository);

  notes.authorize(everyone).get('/', ListNotesController).name('index'); // GET /notes, notes.index
  note.authorize(can(NotePolicy, 'view', 'note')).get('/:note', ShowNoteController).name('show'); // GET /notes/:note, notes.show
  note.authorize(can(NotePolicy, 'delete', 'note')).delete('/:note', DeleteNoteController).name('destroy'); // DELETE /notes/:note, notes.destroy
});
```

The attributes combine in any order:

| Method | Effect |
| --- | --- |
| `prefix(path)` | Puts `path` in front of every route's path. Parameters in the prefix reach every route's context. |
| `name(prefix)` | Puts `prefix` in front of every route's name: `name('show')` under `name('notes.')` is `notes.show`. |
| `middleware(m)` | Adds a middleware to every route. Call it once per middleware: more than one argument to `Route.middleware()` or `Route.authorize()` is a `TypeError`, so chain the calls. |
| `bind(param, binder)` | Resolves a parameter to a record for every route. See [route model binding](#route-model-binding). |
| `authorize(check)` | Asks `check` before any route answers. See [below](#asking-who-may-call-a-group). |
| `internal()` | Keeps every route out of the browser. See [above](#routes-the-browser-never-learns). |
| `localized()` | Puts every route under `/:locale`, limited to the app's locales. Call it first. See [routes under a locale](#routes-under-a-locale). |
| `group(callback)` | Calls `callback` with the registrar, to write a block of routes with the same attributes. |

`group()` reads well when a block of routes shares its attributes:

```ts
Route.prefix('/teams/:team').name('teams.').middleware(authenticate()).authorize((ctx) => ctx.user.teamIds.includes(ctx.params.team)).group((Route) => {
  Route.get('/notes', (ctx) => `The notes of ${ctx.params.team}`).name('notes.index'); // GET /teams/:team/notes
});
```

### Asking who may call a group

`authorize(check)` declares a check for every route of the registrar. It gets the route's context, with the records the registrar
binds, and a `resolve` function. `false` answers 403, and the check may throw its own `HttpError`. It runs after the bindings and
before everything else a route does: the request's `authorize`, the validation (a live validation included), an interceptor
such as a file upload, and the handler.

```ts title="modules/admin/routes.ts"
export default defineRoutes((Route) => {
  const admin = Route.prefix('/admin').middleware(authenticate()).authorize((ctx) => ctx.user.isAdmin);

  admin.get('/users', ListUsersController).name('admin.users.index');
  admin.delete('/users/:user', DeleteUserController).name('admin.users.destroy');
});
```

Bindings run before the registrar's check. A check that ignores the record therefore answers 404 for an id that does not exist
and 403 for one that does, which tells a caller which ids exist. Where ids must not be enumerable, use `can(...)` with a policy
that answers `denyAsNotFound()`.

A registrar that never registers a route makes `load()` fail: `Route.authorize(check);` on a line of its own would throw the
check away, and `const dev = Route.authorize(check); if (flag) dev.get(…)` fails whenever `flag` is false. Put the condition
around the whole `Route.authorize(check)…` call instead.

Checks add up: a group inside `admin` can call `authorize` again, and a request has to pass the registrar's checks and then its
own `authorize`. A later check never opens what an earlier one closed. `everyone`, exported by `@marmeon/http`, is the check that
says yes to anyone its middleware lets through: `Route.authorize(everyone)`. See [authorization](authorization.md#every-route-decides).

### After the checks

`afterAuthorize(hook)` runs code for every route of the registrar once every decision the router makes is made. It gets the same context as
`authorize`, with the bound records, and a `resolve` function. Use it for what depends on the record in the URL, such as the
props a layout shows about it:

```ts title="modules/workspaces/routes.ts"
import { defineRoutes, SharedData } from '@marmeon/http';

declare module '@marmeon/http/page' {
  interface SharedProps {
    workspace?: { name: string };
  }
}

export default defineRoutes((Route) => {
  const workspace = Route.prefix('/workspaces/:workspace')
    .middleware(authenticate())
    .bind('workspace', WorkspaceRepository)
    .authorize(can(WorkspacePolicy, 'view', 'workspace'))
    .afterAuthorize((ctx, resolve) => {
      resolve(SharedData).share('workspace', { name: ctx.params.workspace.name });
    });

  workspace.get('/', ShowWorkspaceController).name('workspaces.show');
});
```

A route runs its hooks in the order of their declaration, after the bindings, the registrar's checks and the request's own
`authorize`, and before an interceptor, the validation and the handler. A request that a binder answers with 404, a check refuses
or the request's `authorize` refuses never reaches them, so the page that tells a stranger "not found" or "forbidden" carries
nothing the hook shares. The redirect of a [localized](#routes-under-a-locale) route to its locale runs no hook either.
A pending password confirmation of [`confirmedPassword({ afterAuthorize: true })`](authentication.md#sudo-mode-after-the-checks) answers before the hooks run.

A check inside the handler runs after the hooks: the `authorize` of a table's routes, or a `Gate` call in `handle`. A hook
therefore shares nothing that the registrar's checks and the request's `authorize` do not already allow.

The language of a request can be set the same way, from a record: `resolve(RequestLocale).use(ctx.params.event.locale)`. See
[a page in the language of a record](localization.md#a-page-in-the-language-of-a-record).

A hook decides nothing. What it returns is ignored, it does not extend the context, and a route with a hook and no `authorize`
is still a route that does not say who may call it. It may throw an `HttpError`, which answers as it does from a check. A
registrar that never registers a route fails at `load()` for its hooks as it does for its checks.

A hook runs for every request to the route, and that includes the requests that only read: an [island](deferred-props.md#how-islands-load)
of the page runs its own route with the hooks of its registrar, and so does a [live validation](validation.md#live-validation) of a form.
Their session is read-only. A `session.put()` in a hook throws a `ReadOnlyError` in development and in tests, and is dropped and
logged in production, so a page that remembers something (the workspace a user visited last) breaks on its islands. A hook that
writes checks `session.readOnly` first, and writes only when it is `false`:

```ts
.afterAuthorize((ctx, resolve) => {
  const session = resolve(Session);
  if (!session.readOnly) session.put('last_workspace', ctx.params.workspace.id);
})
```

Better still, write the session in the controller of the page. That is safe from islands and live validations, but not
from every read-only request: a page that is the base of a layer is read-only when a deep link opens the layer. See
[requests that only read](lifecycle.md#requests-that-only-read) for all of them and [dialogs](dialogs.md#the-base) for the base.

`resolve` takes a class or a token, in a hook as in a check, so `resolve(Translator)` and `resolve(Clock)` work. A hook that runs
after a `RequestLocale.use()` gets a `Translator` that speaks the language it set, and so does a hook declared after it; the
`Translator` is the request's, which `SetLocale` has already given the visitor's language before the bindings. A middleware class
is no place to translate what a hook knows: it runs before the bindings and the hooks, so it sees neither the bound record nor
what the hook shares. Before `await next()` its `Translator` speaks the language from before a `RequestLocale.use()` in the hook;
after `next()` returns, it reads the language the hook set. Without an app (a
`Router` built on its own for a test) `resolve` builds classes with `new` and refuses a token with a `TypeError` that names it.

A resolver you pass yourself (`new Router({ resolve })`, `dispatch(…, { resolve })`, `validate(…, { resolve })`) gets a class or a
token. `(key) => container.make(key)` takes both. A resolver without a container refuses a token and builds a class itself:

```ts
import type { Constructor, Token } from '@marmeon/core';
import type { ClassResolver } from '@marmeon/router';

const resolve: ClassResolver = <T,>(key: Constructor<T> | Token<T>): T => {
  if (typeof key !== 'function') throw new TypeError('A token resolves only inside an app.');
  return new (key as new () => T)();
};
```

`Constructor<T>` is abstract, so `new key()` needs the cast to a class it can build. A resolver typed as taking only a class does
not compile.

### Routes under a page

`attach()` hangs the routes a package makes for a page under the page's path, such as an export
of the page's data. An attached route is registered through a registrar derived
from the page's, so it carries these parts of the page:

- the page's middleware, group and bindings, so its parameters resolve to the same records and a record of another parent is
  the same 404;
- the registrar's `authorize` checks, then the `authorize` of the page controller's request, then the `afterAuthorize` hooks;
- the `/:locale` of a [localized](#routes-under-a-locale) page.

An attachment can add checks and middleware to its routes, never take one away: `authorize(everyone)` inside it leaves the
page's checks where they are.

The checks run again for the attached route's own request. A check of the user or of a bound record therefore refuses there, too. A
check that reads `ctx.query` or the request's method sees those of the attached route, not the page's. A check inside the page
controller's `handle()` guards the page alone, so decide access in an `authorize`.

```ts title="modules/audit/routes.ts"
import type { RouteAttachment } from '@marmeon/http';

const exportCsv: RouteAttachment = {
  attachTo(routes) {
    routes.get('/_csv', ExportAuditController);
  },
};

export default defineRoutes((Route) => {
  // GET /audit/_csv passes the same middleware and checks as the page.
  Route.middleware(authenticate()).authorize(everyone).get('/audit', ListAuditController).attach(exportCsv);
});
```

A [table](tables.md#the-controller-and-the-routes) hangs its action, bulk and export endpoints on its page this way:

```ts title="modules/members/routes.ts"
Route.middleware(authenticate()).authorize(everyone).get('/members', ListMembersController).attach(MembersTable.endpoints());
```

`attachTo(routes, page)` runs once, synchronously, while the route file runs. The `site` of an attached route in a message is the line of the
`attach()` call. Only a `GET` route takes an attachment, and not one whose path has an optional parameter, because the attached
routes would have none to fill. After `Router.load` a route takes none. An attachment that reads the context the page's
middleware adds (`ctx.user`) says so in its `'~needs'` type, and the compiler asks for the middleware, such as `authenticate()`,
before the page.

### Middleware

Middleware runs before the controller and can answer instead of it. A route runs the global middleware first, then its group's
middleware, then its own, in the order you added them. A middleware listed twice runs once, at its first place.

Middleware can also add to the context. `authenticate()` adds the signed-in user, and the route's types know it:

```ts title="modules/notes/controllers/ListNotesController.ts"
import type { Authenticated } from '@marmeon/auth';
import { Controller, type HttpContext } from '@marmeon/http';

export class ListNotesController extends Controller {
  handle(ctx: HttpContext<Authenticated>) {
    return this.view('notes/Index', { author: ctx.user.name });
  }
}
```

Registered on a route without `authenticate()`, this controller is a compile error: it asks for `ctx.user`, and nothing on
that route provides it. The [middleware](middleware.md) page shows how to write your own and how the groups are ordered.

> [!NOTE]
> `authenticate()` lets in every signed-in account, also one whose address is not confirmed yet. Add `verified()` of
> `@marmeon/auth` after it where a page needs a confirmed address. With the starter kit's private registration that is every
> page of your own: the [starter kit](starter-kit.md#your-own-pages) page explains why.

## Routes under a locale

`Route.localized()` puts every route of the registrar under `/:locale`, so a page has one URL per language:

```ts title="modules/about/routes.ts"
export default defineRoutes((Route) => {
  const about = Route.localized().authorize(everyone).prefix('/about');

  about.get('/', AboutController).name('about'); // GET /en/about, GET /de/about
  about.get('/features/:feature', FeatureController).name('about.feature'); // GET /de/about/features/:feature
});
```

`locale` is a parameter of every route of the registrar: `ctx.params.locale` is a `string`. When the app starts, the
server limits the segment to the locales of the app, in the spelling the app gives them (`en|de|de-AT`). `/fr/about` and
`/DE/about` answer 404, with no redirect: a page and a language share one URL.

Call `localized()` first. The locale is the first segment of the path, so it throws a `TypeError` after `prefix()`, a second
time, and inside `load({ prefix })`.

A localized [fallback route](#under-a-locale) answers every path below `/:locale` that no route takes.

The same page without the locale, `/about`, answers every `GET` and `HEAD` request with a `302` to the visitor's preferred
language, such as `/de/about`. The route builds the target from its own pattern and the parameters that matched, and the query
string stays as it came. The response carries `Cache-Control: private, no-store` and `Vary: accept-language, cookie`, because
the session and the language header decide where it leads. A route of another method has no such URL. An app can
[serve its default locale at that address](#the-default-locale-without-a-prefix) instead.

The start stops, and names the routes or the locales it is about, when:

- no locales are bound: `Route.localized()` needs `@marmeon/i18n`;
- a route that is not localized starts with a locale of the app (`/de/impressum`), in any case: the URL would have two
  owners;
- another route of the app answers the URL without the locale: a `GET /` next to a localized `/`;
- the app supports no locale, or one that is not letters and digits joined by hyphens (`de-AT`): it cannot stand in a URL;
- the supported locales name one locale in two spellings (`en-US` and `en-us`): a page would have two URLs in one language.
  `@marmeon/i18n` never passes two spellings on: [`APP_LOCALES`](localization.md#configuration) refuses them with its own message,
  and without the variable the app keeps one spelling of each locale;
- with [the default locale without a prefix](#the-default-locale-without-a-prefix) also: that locale is none of the supported ones,
  a localized route has a locale of the app as its first fixed segment after `/:locale` (`/en/x`), another route answers the address
  of a localized route with a method they share, or a route registered after an address that starts with a parameter (`/:username`)
  has a fixed path (`/login`) and a method that address answers too, and no route before it answers that path with that method.

`marmeon route:types` needs no locales: it writes `localized: true` and the path with `/:locale` in front. The
[localization](localization.md#the-locale-in-the-url) page covers the languages themselves: which locale a request speaks, and
the `alternates` of a page. `SetLocale` chooses before the bindings run, so a page whose language is its record's sets it
afterwards with [`RequestLocale`](localization.md#a-page-in-the-language-of-a-record), on a route that is not localized: the URL
of a localized route names the locale.

### The default locale without a prefix

`APP_LOCALE_PREFIX=false` moves the pages of the default locale (`APP_LOCALE`) to the address without a locale. The other locales keep
their prefix. With `APP_LOCALE=en` and `de` as the other language, the page of the example above has these addresses:

| Address | Answer |
| --- | --- |
| `GET /about` | the page, in `en` |
| `GET /de/about` | the page, in `de` |
| `GET /en/about` | `301` to `/about`, the query kept |
| `POST /en/contact`, for a localized `POST /contact` | `404`: the form of the English page posts to `/contact` |

The address without a prefix is the route itself, not a redirect. Session, account and `Accept-Language` do not decide its language: one
URL is one language, and `/about` is always English, also for a visitor who chose German. The response carries `Content-Language` and no
`Vary: accept-language`, so it is as cacheable as any other localized page. A page in another language links to its own pages with their
prefix, and `<Link route>` on an English page leads to `/about`. `/en` alone, with a localized route at `/`, goes to `/`; where no
localized route answers `/`, it is a 404.

`GET` and `HEAD` of the prefixed address of the default locale answer `301`. Only the global middleware runs, so no session starts and no
cookie is set. The target is built from the route's pattern and the values that matched, never from the request's path, so no `//host` can become
the `Location`. The `301` carries `Cache-Control: max-age=3600`. Without it a browser
would keep the redirect for good, and a switch back to prefixes would send visitors round in a loop; with it, the loop lasts an hour at most. Another method is
a `404`: a form of the page posts to the address without a prefix, because `router.url()` and `<Form route>` build it.

A path that starts with a locale belongs to that locale. A parameter that looks like one (`/:username` with the value `EN`) therefore
cannot live at `/EN`: the page of the default locale keeps its prefix there, `/en/EN` answers it, and `/EN` is a 404. `router.url()`, the
`alternates` of the page and the sitemap build `/en/EN` for it.

The address of a page stands in the route order right behind its route, so the order of your route files holds for it as for any
route (see [Route order](#route-order)). Two things follow:

- A route that is not localized and starts with a parameter (`/:username`) takes the address of a localized route that loads after it,
  `/about` included. Register it after the localized routes, or answer such paths with [`Route.fallback()`](#the-fallback-route).
- A rest route that is not localized (`/:page{.+}`) takes `/sitemap.xml` and `/robots.txt` while a route carries `.sitemap()`, and the
  endpoints never answer ([Sitemap and robots.txt](seo.md#sitemap-and-robotstxt)). The address of a localized rest route hands both paths
  on to the endpoints.

The start checks what it can: a localized address that starts with a parameter, and a fixed path (`/login`) of a route registered after
it, with a method both answer, stop the app with [H9](errors.md#server-error-codes). A route before the localized address, such as the
`/:username` of the first point, is not checked: the order of the files protects there. H9 also stops a route that is not localized and
answers an address with a method the localized route has, and a localized route that starts with a locale after `/:locale` (`/en/x`),
whose address would be that locale's own path.

A localized [fallback](#under-a-locale) answers its default locale at the prefix without a locale, `/help/getting-started`.

Switching has consequences for what is already out there:

- A browser keeps the `301` of `/en/about` for up to an hour. Switching back leads that browser from `/about` to `/en/about` and back.
- A signed URL sent before the switch names `/en/…`. It leads to a `301`, and the signature of the new path does not fit: the answer is a `403`.
  URLs made after it, with `UrlSigner`, sign the address without a prefix.
- `csrfExcept` paths are compared as the request carries them. A `POST` to `/en/unsubscribe/…` is a `404`, so the entry that covers
  the default locale is `/unsubscribe/*`.
- The switch is read when the app starts. Change it and restart.

`marmeon route:types` and `marmeon route:list` write the same in both modes. `claimedBy()` follows the switch; see
[Asking whether a path is taken](#asking-whether-a-path-is-taken). The
[localization](localization.md#the-locale-in-the-url) page describes the `alternates`, `x-default` and the language switcher in this mode.

## Route model binding

A route usually loads a record by the id in its path, and answers 404 when there is none. A binding does that before the
controller is built. `bind()` names the parameter and the class that resolves it:

```ts title="modules/notes/routes.ts"
import { authenticate, can } from '@marmeon/auth';
import { defineRoutes } from '@marmeon/http';
import { ShowNoteController } from './controllers/ShowNoteController.ts';
import { NoteRepository } from './NoteRepository.ts';
import { NotePolicy } from './NotePolicy.ts';

export default defineRoutes((Route) => {
  const notes = Route.prefix('/notes').middleware(authenticate()).name('notes.');

  notes.bind('note', NoteRepository).authorize(can(NotePolicy, 'view', 'note')).get('/:note', ShowNoteController).name('show');
});
```

The controller gets the row instead of the string:

```ts title="modules/notes/controllers/ShowNoteController.ts"
import type { Authenticated } from '@marmeon/auth';
import type { Row } from '@marmeon/database';
import { Controller, type HttpContext } from '@marmeon/http';

export class ShowNoteController extends Controller {
  handle(ctx: HttpContext<Authenticated, { note: Row<'notes'> }>) {
    return this.view('notes/Show', { note: ctx.params.note });
  }
}
```

Bindings run after the route's middleware and before its request's `authorize` check. A guest is sent to the login before a 404
could tell them which notes exist, and the authorization can look at the record. Several bindings run in the order you declared
them. An optional parameter that is absent stays absent.

A binding needs its parameter in the path. Without it, the route is a compile error:

```text
Route.bind('note') needs a :note parameter in the path
```

> [!WARNING]
> A binding finds the record. It does not decide who may see it. A route that binds a record must ask a policy, as above, or the
> binding must be scoped to an owner or marked public: a route that lets `everyone` call it and binds a record by any key does
> not start, and the message names `{ public: true }` as the way out for records that are public by design
> ([a binding everyone may use](#a-binding-everyone-may-use)). See [every route decides](authorization.md#every-route-decides).

### Binding a repository

Every [repository](queries.md) is a binder. It looks the value up in its `id` column:

```ts title="modules/notes/NoteRepository.ts"
import { Repository } from '@marmeon/database';

export class NoteRepository extends Repository<'notes'> {
  static table = 'notes' as const;
}
```

The route parameter is looked up in the table's primary key. An integer key accepts digits only, up to 15 of them. `/notes/abc` is
a 404 without a query to the database. A table with a [UUID primary key](migrations.md#uuid-keys) takes UUIDs instead: anything
else is a 404 without a query, and a UUID in capitals finds its row. Any other column takes at most 255 characters. A table
without a single-column primary key cannot be bound without a `routeKey`. A route key of a timestamp, boolean, JSON or decimal
column is refused with a `TypeError` that names the column until you set a `routeKeyPattern`: a value that is not one of those would
make Postgres throw. To look records up by another column, set `routeKey`, and
`routeKeyPattern` for the values it accepts. A `routeKey` that names a `uuid` column, such as `public_id`, needs no pattern:

```ts title="modules/notes/NoteRepository.ts"
import { Repository } from '@marmeon/database';

export class NoteRepository extends Repository<'notes'> {
  static table = 'notes' as const;
  static routeKey = 'slug';
  static routeKeyPattern = /^[a-z0-9-]{1,80}$/;
}
```

### Scoped bindings

A record that belongs to another record is looked up within its parent. Pass `scopedBy` with the parent's parameter:

```ts title="modules/notes/routes.ts"
import { authenticate, can } from '@marmeon/auth';
import { defineRoutes } from '@marmeon/http';
import { AttachmentRepository } from './AttachmentRepository.ts';
import { ShowAttachmentController } from './controllers/ShowAttachmentController.ts';
import { NotePolicy } from './NotePolicy.ts';
import { NoteRepository } from './NoteRepository.ts';

export default defineRoutes((Route) => {
  const note = Route.prefix('/notes').middleware(authenticate()).name('notes.').bind('note', NoteRepository).authorize(can(NotePolicy, 'view', 'note'));
  const attachment = note.bind('attachment', AttachmentRepository, { scopedBy: 'note' });

  attachment.get('/:note/attachments/:attachment', ShowAttachmentController).name('attachments.show');
});
```

The attachment is looked up with `note_id` equal to the column of the note that the foreign key references, its primary key (a `slug`
if that is the note's key). A `column` that is no foreign key is a `TypeError` when the route is called: there is no parent column to compare with. An attachment of another note answers 404, so a
changed id in the URL cannot reach somebody else's attachment. The column defaults to the parent's name with `_id`. Pass
`column` when yours is called differently: `{ scopedBy: 'note', column: 'parent_note_id' }`. A `column` without `scopedBy` is a
compile error, and refused when the routes load: it would look the attachment up without its note. Only a binder that says it
scopes takes `scopedBy`: a repository does, a binder of your own declares it ([Your own binder](#your-own-binder)).

### A binding everyone may use

A binding finds any record by its key. When that is the point, because the page shows a profile every visitor may see, say so with
`public`:

```ts title="modules/user-profile/routes.ts"
import { defineRoutes, everyone } from '@marmeon/http';
import { ShowProfileController } from './controllers/ShowProfileController.ts';
import { ProfileDirectory } from './ProfileDirectory.ts';

export default defineRoutes((Route) => {
  Route.authorize(everyone)
    .bind('user', ProfileDirectory, { public: true })
    .get('/people/:user', ShowProfileController)
    .name('profiles.show');
});
```

A route that lets `everyone` call it and binds a record without `scopedBy` or `public` is reported by the router, because anyone
could read any record by changing the id. `public` excuses routes that only read (GET, HEAD); a route that changes data and lets everyone call it needs a real check. A
binding scoped by a public one is open too, and says so with its own `public: true`: `{ scopedBy: 'team', public: true }` means
public within its parent.

A page for a public record often takes a query as well: `/rooms/:room?day=2026-10-01`. A request with a query schema types
`ctx.query`, and `ContextOf` types the route's side of the context from the request's `authorize`. A request that has none
leaves `ctx.params` empty, so `handle` names the bound record itself, as the second argument of `ContextOf`:

```ts title="modules/rooms/controllers/ShowRoomController.ts"
import type { Row } from '@marmeon/database';
import { Controller, defineRequest, type ContextOf } from '@marmeon/http';
import { rules as r } from '@marmeon/validation';

export const ShowRoomRequest = defineRequest({
  query: r.query({ day: r.string().default('') }),
});

export class ShowRoomController extends Controller {
  static request = ShowRoomRequest;

  handle(ctx: ContextOf<typeof ShowRoomRequest, { room: Row<'rooms'> }>) {
    return this.view('rooms/Show', { room: { id: ctx.params.room.id, name: ctx.params.room.name }, day: ctx.query.day });
  }
}
```

The route supplies the decision (`Route.authorize(everyone)` and `{ public: true }`, as in [records nobody owns](authorization.md#records-nobody-owns)), and the compiler checks that it binds
`room`. Do not write `ContextOf<typeof ShowRoomRequest> & HttpContext<object, { room: Row<'rooms'> }>`: `HttpContext` brings the
raw `query` of the URL, which cannot be combined with the parsed one; the second argument of `ContextOf` lays the parameters over `params` only. A request whose `authorize` is `can(RoomPolicy, 'view', 'room')`
needs none of this, because `can()` brings the bound record into `ContextOf` by itself.

### Loading relations with the record

`with` names [relations](queries.md#relations) a repository loads with the record, in the same query:

```ts title="modules/notes/routes.ts"
import { authenticate, can } from '@marmeon/auth';
import { defineRoutes } from '@marmeon/http';
import { ShowNoteController } from './controllers/ShowNoteController.ts';
import { NotePolicy } from './NotePolicy.ts';
import { NoteRepository } from './NoteRepository.ts';

export default defineRoutes((Route) => {
  const notes = Route.prefix('/notes').middleware(authenticate()).name('notes.');

  notes.bind('note', NoteRepository, { with: ['tags'] }).authorize(can(NotePolicy, 'view', 'note')).get('/:note', ShowNoteController).name('show');
});
```

The relations come as `with()` loads them: every column but the secret ones, and no soft-deleted rows. The names are those of the
table's relations, so a wrong one is a compile error, and the bound value's type has the ones you name:

```ts title="modules/notes/controllers/ShowNoteController.ts"
import type { Authenticated } from '@marmeon/auth';
import type { RowWith } from '@marmeon/database';
import { Controller, type HttpContext } from '@marmeon/http';

export class ShowNoteController extends Controller {
  handle(ctx: HttpContext<Authenticated, { note: RowWith<'notes', 'tags'> }>) {
    return this.view('notes/Show', { note: ctx.params.note, tags: ctx.params.note.tags });
  }
}
```

`RowWith<'notes', 'tags'>` is the row of `notes` with `tags` loaded, the same type `findOrFail(id, { with: ['tags'] })`
returns. A scoped binding takes `with` too: `{ scopedBy: 'note', with: ['uploader'] }`. The names come from your routes, never
from the request.

### Your own binder

Any class with a `resolveRouteBinding(value)` method can bind a parameter. It returns the record, or `undefined` for a 404. The
container builds it for each request, so its constructor gets its dependencies injected:

```ts title="modules/notes/PublishedNotes.ts"
import type { Row } from '@marmeon/database';
import type { RouteBinder } from '@marmeon/http';
import { NoteRepository } from './NoteRepository.ts';

/** `/p/:note` — a published note by its slug, or a 404. */
export class PublishedNotes implements RouteBinder<Row<'notes'>> {
  readonly #notes: NoteRepository;

  constructor(notes: NoteRepository) {
    this.#notes = notes;
  }

  resolveRouteBinding(slug: string) {
    return this.#notes.query().selectAll().where('slug', '=', slug).where('published_at', 'is not', null).executeTakeFirst();
  }
}
```

```ts title="modules/notes/routes.ts"
import { defineRoutes, everyone } from '@marmeon/http';
import { ShowPublishedNoteController } from './controllers/ShowPublishedNoteController.ts';
import { PublishedNotes } from './PublishedNotes.ts';

export default defineRoutes((Route) => {
  // PublishedNotes finds published notes only, so every visitor may read what it finds.
  Route.authorize(everyone).bind('note', PublishedNotes, { public: true }).get('/p/:note', ShowPublishedNoteController).name('notes.published');
});
```

The second argument of `resolveRouteBinding` carries the request's context, for a scoped binding the parent, and in `with` the names
the route asks to load. `bind()` accepts `with` for a binder that declares what it loads in a `routeBindingWith` property, as a
repository does; for any other binder it is a compile error.

A binder you use with `scopedBy` must look the record up within its parent, so it says so: `static readonly routeBindingScoped = true`
and it reads `binding.scope`. A binder without the mark is a compile error with `scopedBy`, and an app that gets past the types stops
at start with `H11`, because a binder that ignores the scope would hand out a record of another parent. A repository carries the mark, and so does every subclass: one that overrides `resolveRouteBinding` passes `binding` on
(`super.resolveRouteBinding(value, binding)`) or reads `binding.scope` itself.
When the parent is missing from the request the router answers 404 and does not call the binder.

```ts title="modules/notes/NoteAttachments.ts"
import type { Row } from '@marmeon/database';
import type { RouteBinder, RouteBindingContext } from '@marmeon/http';
import { AttachmentRepository } from './AttachmentRepository.ts';

/** `/notes/:note/:attachment` — an attachment of the note bound before, or a 404. */
export class NoteAttachments implements RouteBinder<Row<'attachments'>> {
  static readonly routeBindingScoped = true;

  readonly #attachments: AttachmentRepository;

  constructor(attachments: AttachmentRepository) {
    this.#attachments = attachments;
  }

  resolveRouteBinding(id: string, binding: RouteBindingContext) {
    const note = binding.scope?.parent as Row<'notes'> | undefined;
    if (!note) return undefined;
    if (!/^\d{1,15}$/.test(id)) return undefined;
    return this.#attachments.query().selectAll().where('id', '=', Number(id)).where('note_id', '=', note.id).executeTakeFirst();
  }
}
```

```ts
Route.authorize(can(NotePolicy, 'view', 'note')).bind('note', NoteRepository).bind('attachment', NoteAttachments, { scopedBy: 'note' });
```

A binder's `ctx` is typed by the state its route has. Without an annotation `binding.ctx` has none, so reading `ctx.user` is a compile
error. A binder that looks a record up by the signed-in person says so with `RouteBindingContext<Authenticated>`, and `bind()` then
accepts it only on a route behind `authenticate()`; on any other route it is a compile error, so a binder by person never runs for a guest.

```ts title="modules/notes/OwnNotes.ts"
import type { Authenticated } from '@marmeon/auth';
import type { Row } from '@marmeon/database';
import type { RouteBinder, RouteBindingContext } from '@marmeon/http';
import { NoteRepository } from './NoteRepository.ts';

/** `/my-notes/:note` — a note of the signed-in person, or a 404. */
export class OwnNotes implements RouteBinder<Row<'notes'>> {
  readonly #notes: NoteRepository;

  constructor(notes: NoteRepository) {
    this.#notes = notes;
  }

  async resolveRouteBinding(id: string, { ctx }: RouteBindingContext<Authenticated>) {
    const note = await this.#notes.findByRouteKey(id);
    return note?.user_id === ctx.user.id ? note : undefined;
  }
}
```

```ts
Route.middleware(authenticate()).authorize(can(NotePolicy, 'view', 'note')).bind('note', OwnNotes).get('/my-notes/:note', ShowOwnNoteController);
```

## API routes

A module's `apiRoutes` file is loaded into the `api` group, under `/api`. The group starts no session and sets no cookie, so
these routes have no CSRF check either. Clients authenticate with a token instead:

```ts title="modules/notes/api-routes.ts"
import { abilities, authenticate } from '@marmeon/auth';
import { defineRoutes, everyone } from '@marmeon/http';
import { ListNotesApiController } from './controllers/ListNotesApiController.ts';

export default defineRoutes((Route) => {
  // `abilities()` limits which tokens get in; it does not say who may call, so the route still decides.
  Route.middleware(authenticate('api')).middleware(abilities('notes:read')).authorize(everyone).get('/notes', ListNotesApiController).name('api.notes.index');
});
```

This route answers `GET /api/notes`. The [API tokens](api-tokens.md) page explains how tokens and abilities work.

## One request at a time

Some routes read the session, decide on it and write it back. Two such requests at once could overwrite each other.
`.block()` runs the requests of one session on this route one after another:

```ts title="modules/auth/routes.ts"
import { authenticate } from '@marmeon/auth';
import { defineRoutes, everyone } from '@marmeon/http';
import { UpdatePasswordController } from './controllers/UpdatePasswordController.ts';

export default defineRoutes((Route) => {
  Route.middleware(authenticate()).authorize(everyone).put('/settings/password', UpdatePasswordController).name('auth.password.update').block();
});
```

A second request waits up to 10 seconds for the first one, then answers `423`. The first request keeps the lock while it runs.
`lock` only sets how long the lock of a request that crashed stays.

`.block({ lock, wait })` changes both times. Each is seconds, or a [`Duration`](time.md#spans-of-time) such as `{ seconds: 5 }`.
The lock needs the cache's atomic locks. The [session](session.md#requests-that-must-not-overlap) page explains when a route needs it.

## The fallback route

`Route.fallback()` answers every `GET` path that no route, package or framework path takes. It is for pages that live in data
rather than in code, such as a help center or a blog whose pages come from the database. The app mounts it in its own routes file,
at the root or under a prefix; a package exports the controller and says to mount it, nothing more:

```ts title="modules/help/routes.ts"
import { defineRoutes, everyone } from '@marmeon/http';
import { ShowHelpPageController } from './controllers/ShowHelpPageController.ts';

export default defineRoutes((Route) => {
  Route.authorize(everyone).prefix('/help').name('help.').fallback(ShowHelpPageController).name('page').sitemap();
});
```

The rest of the path reaches the controller as `ctx.params.path`, exactly as for [`:path*`](#the-rest-of-the-path): `/help` gives
`''`, `/help/accounts/passkeys` gives `'accounts/passkeys'`. Its rules apply unchanged, so a path with an empty segment, an
encoded slash or a control character ends in a 404 before the `web` group and the controller run, and a trailing slash is a 301
to the path without it. The controller looks the path up and calls `abort(404)` when it has no such page.

A fallback is a route like any other: it needs [`authorize`](authorization.md#every-route-decides), takes `middleware()` and
`name()` from its registrar, and may carry `.sitemap()` when its controller has a `sitemap()` method. It answers `GET` and `HEAD`
only, takes a `query` schema but no body, and lives in the `web` group. A prefix with a parameter
(`Route.prefix('/:tenant').fallback()`) is refused at start with [H15](errors.md#server-error-codes); the one parameter a
prefix may have is the locale of [`Route.localized()`](#under-a-locale).

A route for `HEAD` alone whose path matches a path of the fallback (`/:page{.+}`) takes the `HEAD` requests of that path before
the fallback; the start does not check this.

### Which request reaches it

The server registers every fallback after all other routes: the routes of every module, the routes a package adds while booting,
the sitemap and the addresses without a locale of [localized](#routes-under-a-locale) routes (those of a localized fallback sit among the fallbacks). The order the modules load in does
not matter, so a route in a later module still beats a fallback in an earlier one. Of two fallbacks, the one under the longer
prefix is asked first, so `/help` takes `/help/a` and the fallback at the root takes `/helpx`.

These paths never reach a fallback:

- `/_marmeon/…`, which belongs to [the framework](#the-frameworks-paths);
- `/assets` and `/assets/…`: a file of the build that is missing is a plain 404, not a page a cache would keep. The guard exists
  only when the app has a fallback; without one, a wildcard route of yours still sees these paths;
- `/sitemap.xml` and `/robots.txt` once a route is [in the sitemap](#routes-in-the-sitemap). Without one, a fallback at the root
  answers `/robots.txt`, which is useful when it writes the file itself;
- the files of a public [storage disk](storage.md), whose routes load while the app boots and so come first. A file the disk
  does not have is the disk's 404. Only paths under the disk's prefix are the disk's, and the prefix is case-sensitive: `/storage`
  itself and `/STORAGE/a.txt` reach the fallback;
- every method but `GET` and `HEAD`.

### Under a locale

An app with several languages mounts the fallback under `Route.localized()`, so the pages of each language have their own URL:

```ts title="modules/help/routes.ts"
import { defineRoutes, everyone } from '@marmeon/http';
import { ShowHelpPageController } from './controllers/ShowHelpPageController.ts';

export default defineRoutes((Route) => {
  Route.localized().authorize(everyone).prefix('/help').name('help.').fallback(ShowHelpPageController).name('page').sitemap();
});
```

This is one route, `/:locale/help/:path*`, limited to the locales of the app like any [localized route](#routes-under-a-locale).
The controller gets `ctx.params.locale`, one of the supported locales, and `ctx.params.path` relative to the prefix after the
locale: `/de/help` gives `''` and `/en/help/accounts/passkeys` gives `'accounts/passkeys'`. `SetLocale` has already set the
language of the request, and a link built with `<Link route="help.page" params={{ path: 'accounts/passkeys' }}>` takes the
locale of the current screen. Every rule of the path (empty segments, encoded slashes, the trailing slash) applies as above.

Without the mode, the address without a locale, `/help/accounts/passkeys`, answers as it does for every localized route: a `302` to the
visitor's preferred language, `/de/help/accounts/passkeys`, with `Cache-Control: private, no-store` and
`Vary: accept-language, cookie`. It is part of the fallback, so it is asked after every other route. The server builds the
target from the pattern and the path it has already checked, one encoded segment at a time, never from the request path:
`//evil.example/x`, `/a//b` and `/a%2Fb` are a 404 before any redirect, and a trailing slash is a `301` first. Because the
redirect keeps the path, an unknown page takes two hops to a 404: `/help/no-such-page` leads to `/de/help/no-such-page`, and
the controller answers 404 there.

With [the default locale without a prefix](#the-default-locale-without-a-prefix) the address without a locale is the fallback of the
default locale: `/help/accounts/passkeys` is the page, with `ctx.params.locale` set to that locale, and `/en/help/accounts/passkeys`
leads to it with a `301`. An unknown page is a 404 at once. At the root, `Route.localized().fallback()` takes every path no route takes
and that does not start with a locale of the app: `/de/unknown` goes to the fallback of `de`, and `/fr/unknown` is the default locale's
page `fr/unknown`. Like every fallback, its address is registered after all routes, so the order of the route files does not matter for it.

- **Translated paths.** Without the mode, the redirect keeps the path as it came. When the pages have another path per language
  (`/de/help/erste-schritte`, `/en/help/getting-started`), `/help/getting-started` leads a German visitor to
  `/de/help/getting-started`, which is a 404. The controller can recognise the other language's path and
  redirect to the page in the visitor's language. The automatic language versions (the `hreflang` links of the page and of the
  sitemap) assume the same path in every language, so with translated paths the controller names them itself with
  `PageAlternates.replace()` and the sitemap's entries carry their own `locale` and `alternates`; give `x-default` a `locale`.
  See [Translated paths](localization.md#translated-paths).
- **One fallback fits each prefix, with or without a locale.** The localized fallback also takes the address without a locale,
  so a fallback that is not localized on the same prefix (`/help` and `Route.localized().prefix('/help')`) stops the app at start
  with [H15](errors.md#server-error-codes), naming both places, in whatever order they load. Different prefixes sit side by side:
  a fallback at the root without a locale and a localized one under `/blog`, or a localized one at the root and `/legacy`
  without. The one under the longer prefix is asked first, and at equal length the one without a locale.
- **A prefix may not be a locale of the app.** `Route.localized().prefix('/en').fallback()` would have the address without a
  locale `/en/…`, which sits where the English pages are, so the app stops at start with [H9](errors.md#server-error-codes). A
  prefix under `/_marmeon` or `/assets` is refused with H15.
- **A fallback without a locale does not answer a locale.** A fallback at the root that is not localized takes `/de/unknown` as
  the path `'de/unknown'`. An app with pages per language mounts the localized one instead.
- **It claims nothing.** Like any fallback, the localized one and its address without a locale are not asked by
  [`claimedBy()`](#asking-whether-a-path-is-taken); check a slug with its locale, `/de/help/${slug}`.

### What to keep in mind

- **Every unknown URL reaches the controller.** Crawlers and scanners ask for `/wp-login.php` and `/.env`, and each such
  request runs the `web` group and your lookup. Keep the controller cheap, one query on an indexed column, and put
  [`throttle()`](rate-limiting.md) in front of the fallback when it is open to everyone. A path the rules above refuse never gets
  that far. A visitor with a session cookie costs one read of the session store, as on every page.
- **A typo in the path of an app route leads to the fallback.** `/dashbord` is no longer a 404 of the router: the controller
  answers it, so its own 404 is the page of an unknown URL, and an app that shows a page for the fallback must show a 404 for a
  path it does not know.
- **A removed route frees its path.** The page that lived at `/help/contact` now belongs to the fallback, and a page of the same
  name in the database starts to answer there. Check a name before saving it with [`claimedBy()`](#asking-whether-a-path-is-taken).
- **One fallback fits each prefix.** A second one for the same prefix, a route with the form of the fallback (`/help/:x*` next to
  `Route.prefix('/help').fallback()`) and a route that takes the rest of the path from a shorter prefix (`/:page*` before a fallback
  at `/help`) stop the app at start with [H15](errors.md#server-error-codes); the message names both places. A parameter counts as a rest of the path
  only when its constraint is written as one of the forms that take any value: `.*`, `.+`, `[\s\S]*`, `[\s\S]+`, `[^]*`
  or `[^]+`, each also inside one `(?:…)` (`/:page{.+}`, `/help/:x{.*}`). Any other constraint leaves the fallback the paths it
  does not match, so `/:slug{[a-z0-9-]+/[a-z0-9-]+}`, `/help/:p{a/.*}` and `/:page{[^!]+}` start fine; a pattern that takes any
  value in another spelling hides the fallback without a message. The address without a locale of a [localized](#routes-under-a-locale) rest route counts too: it answers (or redirects, without the mode)
  everything below its prefix, so it covers a fallback, localized or not, that sits there. A fallback also has to be in the `web` group: a package that loads routes
  while booting loads its fallback with `{ group: 'web' }`. A fallback under `/assets` or `/_marmeon` stops the app at start too, since the server answers those paths with a 404 first.

### Asking whether a path is taken

`router.claimedBy(path)` says who already answers a path, so a page's name can be refused before it is saved. It takes the
decoded path with its leading `/`, the form of `'/' + ctx.params.path`, and returns `undefined` for a free path:

```ts
const claim = router.claimedBy(`/help/${slug}`);
if (claim) throw new Error(claim.by === 'route' ? `${slug} is the address of ${claim.route.path}` : `${slug} is taken`);
```

| `by` | The path is |
| --- | --- |
| `'route'` | answered by a `GET` route of the app or a package (`claim.route`), the address without a locale of a [localized](#routes-under-a-locale) route included. A route that answers only `POST` or another method takes nothing, and neither does a fallback. |
| `'framework'` | `reason: 'reserved'` (`/_marmeon`), `'assets'` (`/assets`), `'sitemap'` (`/sitemap.xml` and `/robots.txt` while a route carries `.sitemap()`) or `'health'` (`/up` and `/up/ready`, or where `SERVER_HEALTH_PATH` moved them; free when it is `off`). |
| `'invalid'` | one no fallback would ever get: an empty or dot segment, a trailing `/`, a `\`, a control character or a path that does not begin with `/`. Treat it as taken. |

A character such as `@` or `+` can stand in a URL as it is or percent-encoded, and a route's constraint may fit only one of the two.
`claimedBy()` asks for the address as typed and as `url()` writes it, and names the route of the typed one first. It does not ask for a
URL that mixes the two in its parameter values, between two or inside one, nor for an escape in lower case (`%3a`).

A localized route answers one path per locale of the app: with `de` and `en`, `/de/about` and `/en/about` are taken and `/fr/about` is
not. `@marmeon/i18n` tells the router the locales and `@marmeon/server` the health paths of `SERVER_HEALTH_PATH` while the app boots, so a
command gets the same answer as a request. A `health` you pass to `createHttpKernel()` counts only once the kernel exists. Without
`@marmeon/i18n`, every first segment counts as a locale. Without `@marmeon/server`, `/up` and `/up/ready` count. The locales, the health
paths and a route a package adds in `boot()` are only known once their provider has booted, so ask after the app started, not from another
provider's `boot()`.

With [the default locale without a prefix](#the-default-locale-without-a-prefix), `/about` is the page of the default locale and
`/de/about`, where `de` is that locale, is taken too: it answers with a `301`. A path that starts with another locale of the app is that
locale's. So a page of the default locale is checked with its address, `/${slug}`, and a slug whose first segment is a locale of the app
is refused, because its address would be a page of that locale:

```ts
const taken = router.claimedBy(`/${slug}`) !== undefined || locales.find(slug.split('/')[0]) !== undefined;
```

`locales` is `Locales` of `@marmeon/i18n`, and `locales.unprefixed` is the locale whose pages have no prefix, or `undefined` while all
have one. A page of another locale is checked with its prefix, `/de/${slug}`, as before.

### Moving from a wildcard route

A route such as `Route.get('/:page{.+}', …)` answers whichever module loaded first and takes `/assets/…`. Change it to
`Route.fallback(…)` at the root and read `ctx.params.path` instead of `page`. The value is the decoded path without a leading
`/`, and `/` gives `''`. Keep a `{.+}` route where it is wanted as one value, such as a slug that may hold `/` and is built
with `route()` (which writes the `/` as `%2F` for it).

## When no route matches

A request that matches no route still passes the global middleware, so it gets the security headers like any other response. It
then ends in a 404. A browser gets the app's error page, `system/errors/Error`, and every other client gets JSON with the status text:

```json
{ "message": "Not Found" }
```

The answer speaks `APP_LOCALE`, not the visitor's language: no route matched, so no group's middleware ran, and the `SetLocale`
that reads `Accept-Language` belongs to the `web` group. A route of the `web` group answers in the visitor's language.
To answer an unknown URL in another language, change `APP_LOCALE`.

To answer such a request with a page of your own, mount a [fallback route](#the-fallback-route). Without one, a controller
answers 404 itself with `abort(404)`, and a binding does when it finds nothing. The
[error handling](errors.md#your-own-error-page) page shows how to change the error page.

## The framework's paths

Every path under `/_marmeon/` belongs to the framework. `/_marmeon/session` (how open tabs learn that the session changed)
is always there. The packages add theirs: `/_marmeon/live` with `@marmeon/live`, `/_marmeon/uploads` and `/_marmeon/storage`
with `@marmeon/storage` (uploads only once configured); in development there are also `/_marmeon/devtools` and
`/_marmeon/mail`. These paths take precedence over a wildcard or parameter route of your app, such as `/:page{.+}`, and a path under the prefix that no framework route answers ends in a 404 before any route, controller or
middleware group of your app runs (only the global middleware does), whatever the case of its letters and with its letters percent-encoded (`%5F`). A wildcard of your app that answered such a path before now gets a 404 there. A [fallback](#the-fallback-route) never gets such a path, and `/assets/…` neither. A route of your app or of a package that lies under that prefix, whether you write
the path out or build it with a `prefix`, would inherit the framework's special treatment or take a path the framework may need. So the app does not
start: the error names the method and the path. Give your routes a prefix of your own, such as `/_playground` below.

## Development-only routes

Some routes are for your own browser while you develop: the devtools at `/_marmeon/devtools` and the mail previews at
`/_marmeon/mail`. The framework registers them only in development. In addition, each one sits behind a guard,
`devOnly()`, that you can put in front of a route of your own. It takes the hosts to answer, and `devHosts()` builds them from
`APP_URL`. Read `APP_URL` from the app's configuration, which a middleware gets injected:

```ts title="modules/playground/DevelopmentOnly.ts"
import { devHosts, devOnly } from '@marmeon/core/dev';
import type { EmptyObject, HttpContext, Next } from '@marmeon/http';
import { AppConfig } from '../../config/app.ts';

export class DevelopmentOnly {
  readonly #guard: (ctx: HttpContext, next: Next<EmptyObject>) => Promise<Response>;

  constructor(app: AppConfig) {
    // localhost, 127.0.0.1 and [::1], and the host of APP_URL.
    this.#guard = devOnly(devHosts(app.url), (_ctx: HttpContext, next: Next<EmptyObject>) => next());
  }

  handle(ctx: HttpContext, next: Next<EmptyObject>): Promise<Response> {
    return this.#guard(ctx, next);
  }
}
```

```ts title="modules/playground/routes.ts"
import { defineRoutes, everyone } from '@marmeon/http';
import { ShowPlaygroundController } from './controllers/ShowPlaygroundController.ts';
import { DevelopmentOnly } from './DevelopmentOnly.ts';

export default defineRoutes((Route) => {
  Route.middleware(DevelopmentOnly).authorize(everyone).get('/_playground', ShowPlaygroundController);
});
```

Register such a route always and let the guard shut it. A route that is registered only in some environments
(`if (environment.isDevelopment()) Route.get(…)`) makes the file `bootstrap/routes.ts`, which `marmeon route:types` writes, depend on
the environment of whoever ran the command: `marmeon build` writes it for production, `marmeon check` finds it out of date in
development, and the two disagree about a committed file.

The guard asks on every request. Unless `NODE_ENV` is `development` or `test`, it answers 404, so the route stays shut on a
staging or production server even though it is registered there. In development it answers only requests for the loopback
names and the hosts you pass, and gives every other host a 403. Its answers are never cached and never shared with another
origin. A page that your route answers keeps its Content-Security-Policy, and a page without one is left to the
[global policy](csp.md#which-responses-get-the-policy); the guard adds `X-Frame-Options: SAMEORIGIN` unless the answer has one, and a `frame-ancestors` in your policy takes precedence. Its own 403 and 404 carry
`frame-ancestors 'self'`.

The host check stops DNS rebinding. A page on another site can point its own domain at `127.0.0.1` and then read your
development server as if it were its own. A request for a host the guard does not know never reaches the handler.

To apply the same rule to a bare `Host` value outside `devOnly()`, ask `hostNameAllowed(host, devHosts(app.url))` from
`@marmeon/core/dev`: it ignores the port and rejects look-alike names, userinfo and a smuggled path.

> [!NOTE]
> Apart from `NODE_ENV`, values from `.env` reach the app's configuration, not `process.env`. A guard built in a route file from
> `process.env.APP_URL` misses an `APP_URL` of `.env` and answers the loopback names alone.

`devOnly()` also wraps a closure directly, with the hosts it should answer: `devOnly(devHosts(undefined), () => new Response('pong'))`
answers the loopback names. The
[security](security.md#the-environment-decides-and-fails-closed) page lists every protection that depends on `NODE_ENV`.

## Listing routes

`marmeon route:list` prints every registered route in a table:

```sh
pnpm marmeon route:list
```

It shows each route's method, path, name, group, the middleware in the order it runs, who may call it, and the controller, or
`Closure`. A controller that answers an [island's](deferred-props.md#the-islands-route) request, one that calls `this.island()` or `island()` imported from `@marmeon/http` (not re-exported through a module of the app),
carries `(island)` after its name; a closure never does. A [fallback](#the-fallback-route) carries `(fallback)` and is listed after every other route, the longest prefix first, the order the server registers them in. The `ACCESS` column lists the checks a request passes, joined by `+`: `everyone`, `can ProfilePolicy.update(user)`
for a policy (the parameter it asks about in brackets, `(…)` for a function, none for an ability without a resource), and
`check` for a function of your own. `none` marks a route that does not say who may call it; `framework` marks the framework's
own routes, which guard themselves. A route that binds a record with `{ public: true }` names the parameter after its checks:
`everyone (public: user)`. The last line counts the routes. The list includes the
framework's own routes, so it also answers which middleware a request really passes.

`--json` prints the same as a [machine-readable document](console.md#machine-readable-output): `format`, `routes` (each with
`methods`, `path`, `name`, `group`, `middleware`, `access`, `publicBindings`, `action`, `island` and `fallback`; `access` is a list of checks, or
`"framework"` or `"none"`; `publicBindings` lists the parameters bound with `{ public: true }`, `[]` for none; `island` is `true` for a route whose controller
calls `this.island()` or `island()` imported from `@marmeon/http`, see [the island's route](deferred-props.md#the-islands-route); `fallback` is `true` for a route made by `Route.fallback()`) and `warnings`.

## Testing

`createTestApp` sends requests through the whole app, with its middleware and bindings:

```ts title="modules/notes/notes.test.ts"
import { createTestApp, type TestApp } from '@marmeon/testing';
import { beforeEach, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '#modules/auth';

let app: TestApp;
beforeEach(async () => {
  app = await createTestApp(application, { database: 'refresh' });
});

it('answers 404 for a note that does not exist', async () => {
  const ada = await app.factory(UserFactory).create();
  await app.actingAs(ada).get('/notes/999').assertNotFound();
});
```

The [HTTP tests](http-tests.md) page covers requests, sessions and every assertion.
