# Getting Started

## Introduction

A feature test boots your real application and sends requests through its real HTTP kernel: the middleware, the session, the
controller and the page all run as they do for a browser, without a server and without a port. `@marmeon/testing` builds that test
app, gives it a fresh database for every test that asks for one, puts fakes in place of mail, the queue, notifications, chat
messages, search, outgoing requests and storage, and adds assertions for pages, redirects, validation and flash messages. The tests run under
[Vitest](https://vitest.dev).

```ts title="modules/notes/notes.test.ts"
import { createTestApp } from '@marmeon/testing';
import { it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '#modules/auth';

it('shows the notes to a signed-in user', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const ada = await app.factory(UserFactory).create();
  await app.actingAs(ada).navigating().get('/notes').assertOk().assertPage('notes/Index');
  await app.get('/notes').assertRedirect('/login');
});
```

`application` is the default export of `bootstrap/app.ts`, the same definition `marmeon dev` and `marmeon start` boot.
`createTestApp()` boots a new app from it for every call, so tests never share state.

## Running tests

A new app comes with its test setup. `@marmeon/testing` and `vitest` are dev dependencies, and `vitest.config.ts` uses the app's
Vite plugin in its test mode:

```ts title="vitest.config.ts"
import { marmeon } from '@marmeon/vite';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [marmeon({ test: true })],
  test: { include: ['modules/**/*.test.ts'] },
});
```

`pnpm test` runs every `*.test.ts` file under `modules/`, once. Pass a path to run some of them, and run Vitest itself to keep it
watching:

```sh
pnpm test                 # every test, once
pnpm test modules/notes   # the tests of one module
pnpm vitest               # watch mode: runs the tests again when a file changes
```

Vitest sets `NODE_ENV=test`. The [asset bundling](vite.md#tests) page explains what the plugin does in its test mode.

## The test environment

A test app reads its environment in this order, each source over the one before:

1. `.env`, the app's own file.
2. `.env.test`, the file for `NODE_ENV=test`. A `NODE_ENV` line in it is ignored.
3. The process environment.
4. The `env` option of `createTestApp()`.
5. With `database: 'refresh'`, the connection of the test's own database.

A new app's `.env.test` holds what tests need, and nothing secret:

```sh title=".env.test"
# Loaded on top of .env when NODE_ENV=test (Vitest sets it).
APP_NAME="Notes (test)"
APP_URL=http://localhost
# A fixed key for tests only — never use it anywhere else.
APP_KEY=base64:…
SESSION_DRIVER=memory
CACHE_DRIVER=memory
# SQLite's in-memory database. With DB_DRIVER=pgsql, put the test database's name here instead.
DB_DATABASE=:memory:
LOG_LEVEL=silent
HASH_ARGON_MEMORY_KB=1024
HASH_ARGON_TIME=1
MAIL_DRIVER=array
```

`create-marmeon` writes a key of its own into this file, for tests only. Sessions and the cache live in memory, and nothing is
logged. Password hashing runs at a tiny cost, because tests check behaviour and not strength. A test that does not ask for a
refreshed database gets an empty in-memory SQLite database without tables.

### Which environment a test runs in

Every test app runs as `NODE_ENV=test` unless its environment names another value. Under Vitest the process's `NODE_ENV=test` wins
over a `NODE_ENV=development` in `.env`. A script that calls `createTestApp()` outside Vitest takes the value of `.env`. Pass
another value to test behaviour that depends on it:

```ts title="modules/notes/environment.test.ts"
import { createTestApp } from '@marmeon/testing';
import { it } from 'vitest';
import application from '../../bootstrap/app.ts';

it('has the mail previews in development only', async () => {
  const test = await createTestApp(application);
  await test.get('/_marmeon/mail').assertNotFound();
  const development = await createTestApp(application, { env: { NODE_ENV: 'development' } });
  await development.get('/_marmeon/mail').assertOk();
});
```

The `env` option reaches the definitions of the app's configuration, such as the mail previews' `previews` value, and the test
app's own choice of CSRF: under a protected `NODE_ENV` it keeps the check on. Code that asks `environment.isProtected()` without an argument, and the `devOnly()` guard, read `process.env`, which the
option does not set: a test of such code with `{ env: { NODE_ENV: 'production' } }` still runs as `test`, and a development route
it guards answers 200 although the test claims production. (A route gated on `environment.isDevelopment()` is off in every test
instead and answers 404.) Test a route of your own in one of two ways:

- Put the question into a configuration definition, passing its argument on (`environment.isProtected(e)` in `resolve`, as
  [configuration](configuration.md#the-environment-node_env) shows; `MailConfig.previews` does it for the mail previews), and
  inject the config where the code decides. The `env` option reaches it. This comes in addition to `devOnly()`, never instead of
  it: the guard's host check defends against DNS rebinding, and the guard ignores the `env` option.
- Stub `NODE_ENV` for the process with `vi.stubEnv()`, and undo it after every test. A guard that asks on every request, such as
  [`devOnly()`](routing.md#development-only-routes), sees the stub at once. A route that is registered only in some environments
  decides when the app boots: stub before `createTestApp()` for it. With `virtual:marmeon/test-packages`, discovery loads the real providers of
  your workspace packages in a boot under that stub: what your app imports itself stays mocked, and so can an injected class.

```ts title="modules/playground/playground.test.ts"
import { createTestApp } from '@marmeon/testing';
import { afterEach, it, vi } from 'vitest';
import application from '../../bootstrap/app.ts';

afterEach(() => {
  vi.unstubAllEnvs();
});

it('answers outside production', async () => {
  const test = await createTestApp(application);
  await test.get('/_playground').assertOk();
});

it('is gone in production', async () => {
  const test = await createTestApp(application);
  vi.stubEnv('NODE_ENV', 'production');
  await test.get('/_playground').assertNotFound();
});
```

Keep both tests: the first proves the route exists, so the second cannot pass because the route was never there, and the second
proves the gate, which a route that is open in production fails. With `virtual:marmeon/test-packages`, an injected class can also keep
what the first boot of the file gave it ([one variant per test file](vite.md#packages-of-your-workspace)): give each of the two tests a
file of its own.

With `NODE_ENV=development` the app turns on what only development has, such as the mail previews and the `Server-Timing`
header. With `NODE_ENV=production` it applies every protection, as it does on a server. The devtools stay off in every test that
does not pass `devtools: true`, also in one that runs as development. The
[configuration](configuration.md#the-environment-node_env) page explains the two rules behind `NODE_ENV`.

## Creating the test app

`createTestApp(application, options)` takes these options:

| Option | Default | Effect |
| --- | --- | --- |
| `env` | none | Variables on top of the app's environment. `undefined` removes one: `{ APP_URL: undefined }`. |
| `override` | none | `(container) => …` replaces or removes bindings before the app boots. Even singletons see the change. A fake whose binding it replaces or removes is not in place any more: its getter throws and says why. |
| `database` | none | `'refresh'`: a migrated database for each test worker, and each test in a transaction that is rolled back. `'isolated'`: the same database on the app's real pool, with every table emptied before and after, for [testing a lock](database-testing.md#testing-a-lock). |
| `seed` | `false` | With a `database`, runs the modules' seeders for every test. |
| `csrf` | `false` | `true` checks requests for CSRF as the app does. |
| `mail` | `'fake'` | `'real'` keeps the configured mailer instead of the fake. |
| `queue` | `'fake'` | `'real'` keeps the configured queue connection instead of the fake. |
| `notifications` | `'fake'` | `'real'` keeps the real notification service instead of the fake. |
| `storage` | `'fake'` | `'real'` keeps the configured disks instead of disks in memory. |
| `events` | `'real'` | Every event is recorded. `'fake'` runs no listener, and a list of event classes holds back only theirs. |
| `ssr` | `false` | `true` renders pages on the server through the app's Vite setup. `'stream'` streams them as for a browser. |
| `ssrServer` | none | A Vite server from `startSsrServer()`, shared by the test apps of a file ([one Vite server per file](testing-pages.md#one-vite-server-per-file)). Needs `ssr`. |
| `debug` | `false` | `true` turns on the development error handling for this test app. |
| `devtools` | `false` | `true` records what the app does into memory, readable as `app.devtools`. |

`marmeon make:test checkout --module=shop --path=/shop` writes `modules/shop/checkout.test.ts`: a test with this setup that expects `/shop` to answer 200. It fails until the route does, so change it to what you test. It needs `@marmeon/testing` and `vitest` in the app.

A fake is put in place only when the app has its package. An installed package that does not load (a missing dependency, a version that does not match the other Marmeon packages) stops the test with its error instead of running without the fake. `seed: true` without a `database` stops the test:

```text
createTestApp(…, { seed: true }) seeds a test database: add database: 'refresh' or database: 'isolated'.
```

The [database testing](database-testing.md) page covers the database, the [fakes](fakes.md) page the fakes, and the
[testing pages](testing-pages.md) page server rendering.

A test app checks its routes as the real app does. A route that a test registers for itself has to say who may call it as well,
most simply with `Route.authorize(everyone)`; a route without a decision stops `createTestApp()` with the report that names the
file and line. See [every route decides](authorization.md#every-route-decides).

### What every test app has

Besides what the options add, every test app has:

- a test clock as the app's `Clock`, which `app.travel()` and `app.freeze()` move, as the [time](time.md) page shows;
- `app.events`, which records every event the app dispatches;
- `app.broadcast`, which records every live hint, when the app has `@marmeon/live`.

`app.application` is the booted application, `app.container` its container, and `app.make(Service)` resolves a service from it.
`app.make(NoteRepository)` hands you the same repository the controllers use.

A class from a package of your own workspace is the one the app booted only once your setup file imports `virtual:marmeon/test-packages` ([packages of your workspace](vite.md#packages-of-your-workspace)).

### Your own kernel

The requests of the test app (`app.get()`, `app.post()`, …) wait for the work scheduled after a response. A test that sends requests
itself, such as a fake browser over `fetch(request)`, builds a kernel of its own from the booted application:

```ts
import { createHttpKernel } from '@marmeon/server';

const kernel = createHttpKernel(app.application);
const response = await kernel.request('/whoami');
```

For the usual case, a request from a given client address, use [`app.withIp()`](http-tests.md#request-defaults) instead.

`HttpKernel` is given to your code, not meant to be implemented: a later release may add a member.

`createHttpKernel(application, options)` takes `KernelOptions`, among them `maxBodyBytes` for a request body under 1 MB (the
[requests](requests.md) page has `SERVER_MAX_BODY_MB` for everything above) and `maxFormFields` for the limit on a form body's
fields and groups. `createHttpKernel()` throws a `TypeError` for a `maxBodyBytes` that does not convert to a number, such as `NaN`
or `'8mb'`. `Infinity` is no limit. The kernel builds on the application's container, so it sees the test app's fakes. A request
has no peer address unless you give one as the last argument, which then goes through `SERVER_TRUSTED_PROXIES` like a real
socket's:

```ts
const response = await kernel.request('/whoami', { headers: { 'x-forwarded-for': '198.51.100.7' } }, { remoteAddress: '10.1.2.3' });
```

## Closing the app

A test app made inside a Vitest test, or in its `beforeEach`, closes by itself when the test ends. Its database transaction is
rolled back and its connections are closed. This is the usual way:

```ts title="modules/notes/list.test.ts"
import { createTestApp, type TestApp } from '@marmeon/testing';
import { beforeEach, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '#modules/auth';

let app: TestApp;
beforeEach(async () => {
  app = await createTestApp(application, { database: 'refresh' });
});

it('lists no notes for a new user', async () => {
  const ada = await app.factory(UserFactory).create();
  await app.actingAs(ada).navigating().get('/notes').assertOk().assertPage('notes/Index');
});
```

An app made anywhere else stays open until you close it: in `beforeAll`, call `await app.close()` in `afterAll`, and in a plain
function write `await using app = await createTestApp(application)`. Closing waits for the work the app still does after its
responses, then shuts the app down.

## Replacing services

`override` binds your own service in place of the app's, before any provider boots. It is an option of `createTestApp()`, not
of `defineApplication()`: the app's definition cannot carry test doubles, so none can reach production.

```ts title="modules/notes/search.test.ts"
import { createTestApp } from '@marmeon/testing';
import { it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '#modules/auth';
import { NoteSearch } from './NoteSearch.ts';

it('shows an empty search', async () => {
  const app = await createTestApp(application, {
    database: 'refresh',
    override: (container) => container.instance(NoteSearch, { search: async () => [] }),
  });
  const ada = await app.factory(UserFactory).create();
  await app.actingAs(ada).navigating().get('/notes/search?q=milk').assertOk().assertPage('notes/Search', { results: [] });
});
```

A fake that `createTestApp()` puts in place stops being in place when your `override` binds your own service where the fake stands, or removes the binding with `unbind()`: `Mailer` for `app.mail`, `Queue` for `app.queue`, `Broadcaster` or `BroadcastTester` for `app.broadcast`, `EventDispatcher` or `EventFake` for `app.events`, and so on. Its getter then throws and says why, because nothing writes to the fake any more. The exception is a removed `HttpClient`, `SearchDriver` or `Storage`: the app does not start without them. Assert on your own stand-in instead. The [fakes](fakes.md#introduction) page lists the getters.

To test the app without a service, remove its binding. The app starts without a mailer, and code that checks `container.has(Mailer)` finds none:

```ts title="modules/notifications/without-mail.test.ts"
import { Mailer } from '@marmeon/mail';
import { createTestApp } from '@marmeon/testing';
import { expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';

it('starts without a mailer', async () => {
  await using app = await createTestApp(application, { override: (container) => container.unbind(Mailer) });

  expect(app.container.has(Mailer)).toBe(false);
});
```

A class that injects the removed service then fails with K1 when it is built, and `app.mail` throws and says the `Mailer` is no longer bound. The providers of `HttpClient`, `SearchDriver` and `Storage` resolve them while they boot, so an app without one of these does not start: `createTestApp()` rejects with K1, and no getter is left to read.

The [service providers](providers.md#testing) page explains when a replacement takes effect.

## Running commands

`app.command(name, { args, options })` runs a [console command](console.md) by its name against the test app's own container, config
and database. The lookup, the flag parsing and the exit codes are those of `marmeon <name>`; nothing is asked, as with `--no-interaction`.
It needs the `marmeon` package in the app and its `CliServiceProvider` (add `marmeon` to your app's dependencies), and resolves with the exit code and the lines the command printed:

```ts title="modules/auth/prune.test.ts"
const run = await app.command('cache:clear');
expect(run.code).toBe(0);
expect(run.lines[0]).toContain('Cleared the cache');

await app.command('queue:retry', { args: ['all'] });
await app.command('uploads:prune', { options: { hours: 2, force: true } });
```

`options` are the command's flags by name: `true` is a bare `--force`, a string or number is `--hours=2`, an array repeats the flag,
`false` leaves it out, `help: true` prints the command's help and exits with 0. An argument that starts with a dash stays a positional.
`lines` holds everything the command printed, errors included, without colours; a success line starts with `✓ `, a warning
with `! ` and an error with `✗ `. A non-zero exit does not throw: an unknown command or a flag the command does not declare ends with 2 (`list` and `help` belong to the CLI itself and are not commands here: they end with 2 too),
a command that returns 1 or throws ends with 1, and for a throw the error and up to five stack frames are in `lines`.

A command that starts another `marmeon` (`make:auth` runs `route:types`, `build` runs several) cannot do so in the app's own
directory from a test: it is refused with an error line, and the command ends as it does when the child fails. Pass
a temporary directory as `root` (`mkdtempSync(join(tmpdir(), 'notes-'))`) and the child runs there, its output in `lines`. Generators and `publish` write into the app's source unless that
`root` is given, so give it to every test that runs one.

## Errors in tests

A test app answers errors as production does: a page request that fails gets the plain error page, and a JSON request gets the
short message. `debug: true` turns on the development error handling for one test app: the development error page for a page
request that fails with a 5xx, and the exception and a solution in JSON errors. It shows what went wrong when a test fails with a
500 you did not expect. The [error handling](errors.md#the-development-error-page) page shows what the development error page
contains. It also lets `/up/ready` say which check fails and why: without it, a red readiness answers `{"status":"failing"}` only
(see [testing health checks](health.md#testing)).

## Testing in a browser

The tests above never run a browser. A few things only show in one: whether a page hydrates and its islands answer a click, whether
the [Content Security Policy](csp.md) lets the page's scripts and styles run, a [live stream](realtime.md) that delivers into an
open page, and images that load. Write those as a few browser tests next to the fast ones, not instead of them. A controller test
is quicker and sees the same props.

A browser test talks to the built app, as production runs it. Build it, point it at a database of its own and start it:

```sh
pnpm build
DB_DATABASE=notes_browser_test APP_URL=http://localhost:3100 PORT=3100 pnpm start
```

Migrate and seed that database first with the app's own commands, and never aim the run at the development or the production
database. `marmeon start` runs in production, so it reads `.env` and the process environment, not `.env.test`.

### Where a browser test writes

A driver writes traces, screenshots and videos while it runs. Keep that directory outside the app's folder. This page
recommends the built app, but the `webServer` of a Playwright config usually starts `pnpm dev`, and there it matters: Vite
watches the whole app folder and reloads the open page for every `.html` file that changes in it. A Playwright trace
(`trace: 'on'`) writes such files under its `outputDir`, so with that directory inside the app the page reloads again and
again, never becomes interactive, and the wait for `marmeon:hydrated` below times out. With `outputDir` outside the app, or
with tracing off, the page loads and hydrates normally.

Point `outputDir` at the temp directory:

```ts title="playwright.config.ts"
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'browser',
  outputDir: join(tmpdir(), 'notes-e2e'),
  use: { trace: 'retain-on-failure' },
  webServer: {
    command: 'pnpm build && DB_DATABASE=notes_browser_test APP_URL=http://localhost:3100 PORT=3100 pnpm start',
    url: 'http://localhost:3100',
    reuseExistingServer: false,
  },
});
```

If the driver has to write inside the app, have Vite leave that directory alone in the app's `vite.config.ts`:

```ts title="vite.config.ts"
import { marmeon } from '@marmeon/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [marmeon(), react()],
  server: { watch: { ignored: ['**/e2e-results/**'] } },
});
```

Vite already ignores `.git`, `node_modules` and `test-results`, which is Playwright's default `outputDir`.

### Waiting for the page

A page the server rendered is visible long before its scripts have run, so a test that clicks at once can hit a button nothing
listens to yet. Do not sleep. The browser app sets a [performance mark](https://developer.mozilla.org/en-US/docs/Web/API/Performance/mark)
named `marmeon:hydrated` when the first page is interactive: after it hydrated, or after it rendered, when the server sent no
markup. The mark is not an attribute or an element. It is in the browser's performance timeline, and it is there in the production
build too. It is set once per document load. A client-side visit to another page does not set it again, so wait for the next
page's content instead.

Make the browser driver wait until this holds in the page:

```ts
performance.getEntriesByName('marmeon:hydrated').length > 0;
```

Every driver can wait on a function that runs in the page. In Playwright it is `page.waitForFunction()`:

```ts title="browser/notes.test.ts"
import { expect, test } from '@playwright/test';

test('a note is created from the form', async ({ page }) => {
  await page.goto('http://localhost:3100/notes/create');
  await page.waitForFunction(() => performance.getEntriesByName('marmeon:hydrated').length > 0);

  await page.getByLabel('Title').fill('Groceries');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('heading', { name: 'Groceries' })).toBeVisible();
});
```

Marmeon does not depend on a browser driver; your app adds the one it uses. Put a helper around the wait, so that every test
calls it right after `goto()`.

## Next steps

- [HTTP tests](http-tests.md): requests, sessions, signing in and every assertion.
- [Database testing](database-testing.md): the refreshed database, factories and database assertions.
- [Fakes](fakes.md): mail, the queue, notifications, chat messages, search, outgoing requests, storage, events, live hints and the schedule.
- [Time](time.md): moving the app's clock.
- [Testing pages](testing-pages.md): pages, islands, layers, server rendering and components.
