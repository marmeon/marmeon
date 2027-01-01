# Service Providers

## Introduction

A service provider sets up the services of a module or a package when the app starts. It binds them into the
[service container](container.md), and it runs the code that needs every other service in place, such as adding a middleware or
defining a rate limit. Each framework package brings its own provider, and a module adds one when it has something to set up.

```ts title="modules/notes/NotesServiceProvider.ts"
import { clientKey, Limit, RateLimiter } from '@marmeon/cache';
import type { Application, Container, ServiceProvider } from '@marmeon/core';
import { NoteRepository } from './NoteRepository.ts';
import { DatabaseNoteSearch } from './DatabaseNoteSearch.ts';
import { NoteSearch } from './NoteSearch.ts';

export class NotesServiceProvider implements ServiceProvider {
  register(container: Container): void {
    container.singleton(NoteRepository);
    container.singleton(NoteSearch, DatabaseNoteSearch);
  }

  boot(app: Application): void {
    // Sharing a note: 30 a minute per signed-in user.
    app.container.make(RateLimiter).for('notes-share', (ctx) => Limit.perMinute(30).by(String(ctx.user?.id ?? clientKey(ctx.ip))));
  }
}
```

The module lists its provider in its definition:

```ts title="modules/notes/index.ts"
import { defineModule } from '@marmeon/core';
import { NotesServiceProvider } from './NotesServiceProvider.ts';
import routes from './routes.ts';

export default defineModule({
  name: 'notes',
  providers: [NotesServiceProvider],
  routes,
});
```

## Register and boot

A provider has up to three methods, and the app calls them in two phases:

| Method | When | What belongs there |
| --- | --- | --- |
| `register(container)` | First, for every provider. | Bindings only: `singleton()`, `scoped()`, `bind()`, `instance()`. |
| `boot(app)` | Once every provider has registered. | Code that resolves services: middleware, rate limits, event hooks, checks. |
| `shutdown(app)` | When the app stops. | Releasing what the provider holds: pools, file handles, subscriptions. |

Every provider registers before any provider boots. So `boot()` may resolve any service, also one that a later provider binds.
`register()` must not resolve anything: another provider may not have bound it yet.

`register()` is also the only phase that `marmeon build` runs. The build loads the app to write the route types, registers every
provider and boots none, without `.env` and without a key. A configuration that needs a secret is not available there, and
reading it throws an error that names the variables. Read configuration in `boot()`, or in the services themselves. The
[configuration](configuration.md#configuration-and-the-build) page explains why.

The app builds each provider through the container, and every method is optional. A class listed as a provider without any of
them, and without `static config`, `static health`, `static errorReporters`, `static solutions`, `static commands`, `static queueDrivers`, `static failedJobDrivers`, `static diskDrivers`, `static cacheDrivers`, `static mailDrivers`, `static mailPreviews`, `static fetchDrivers`, `static oauthProviders`, `static chatDrivers`, `static searchDrivers`, `static searchIndexes`, `static checks`, `static migrations`, `static publishes` or `static [providerJobs]` from the list below, stops the start:

```text
[marmeon:K9] NotesServiceProvider is listed as a service provider but has no register(), boot(), shutdown(), static config, static health, static errorReporters, static solutions, static commands, static queueDrivers, static failedJobDrivers, static diskDrivers, static cacheDrivers, static mailDrivers, static mailPreviews, static fetchDrivers, static oauthProviders, static chatDrivers, static searchDrivers, static searchIndexes, static checks, static migrations, static publishes or static [providerJobs].
```

## The order

The providers run in this order:

1. The providers of the packages your app lists, each after the packages it depends on. [Discovery](modules.md#discovery) finds them.
2. The app's own, from `providers` in `bootstrap/app.ts`.
3. Each module's, in the order of `modules`.

`app.providers` lists the provider classes in this order, already while the first one registers, so a provider may read the others' static lists.

`register()` runs for all of them in this order, then `boot()` in the same order. `shutdown()` runs in reverse order, so a
provider stops before the providers it was booted after, and still has everything it depends on.

## Shutting down

`app.shutdown()` runs every provider's `shutdown()` once. The server calls it after the drain on `SIGTERM`, the `marmeon` command
after a command, and a test when its app is disposed. Each provider gets its turn even if an earlier one fails, and the errors
are thrown together at the end.

Each `shutdown()` has a time limit: `APP_SHUTDOWN_TIMEOUT_SECONDS`, 10 by default. One that is still pending then is
logged as a warning naming the provider class, and `app.shutdown()` goes on with the next provider — in the same reverse
order — so a provider that waits forever (a statement stuck behind a lock) does not keep the database pool or the queue
from closing. The promise of the provider is not cancelled and the timeout is not an error: `app.shutdown()` does not throw for it.
The limit applies to each provider, so several stuck ones add up; keep the sum below your supervisor's grace period. A
`marmeon` command forces the exit two seconds after it ended if a provider timed out, since what it left open could keep
the process alive; the exit code is the command's, or 1 when that was 0, so cron, CI or a supervisor notices that work was left behind. `marmeon check` and `marmeon doctor` say it in their report and end with `3` instead, unless a check found an error ([exit codes](check.md#exit-codes)). Bound the waits of your own `shutdown()` as well (a statement timeout, an abort signal): the limit is a backstop, and the work of a
provider that was left behind is lost when the process ends.

```ts title="modules/search/SearchServiceProvider.ts"
import type { Application, Container, ServiceProvider } from '@marmeon/core';
import { SearchIndex } from './SearchIndex.ts';

export class SearchServiceProvider implements ServiceProvider {
  readonly #index = new SearchIndex();

  register(container: Container): void {
    container.instance(SearchIndex, this.#index);
  }

  async boot(app: Application): Promise<void> {
    await this.#index.open(app.root);
  }

  async shutdown(): Promise<void> {
    await this.#index.close();
  }
}
```

An app in the build phase never booted, so no provider's `shutdown()` runs there.

## What a provider brings besides code

A provider class can carry these statics. The app reads the first three before any provider registers; the CLI reads `static commands` while it registers, `@marmeon/queue` registers `static [providerJobs]` when the app boots (the CLI reads it as well, for its warning about unlisted jobs, for tinker and to list them in `modules:list`), and `marmeon publish` reads `static migrations`:

| Static | What it is |
| --- | --- |
| `static config = [NotesConfig]` | The [config definitions](configuration.md#defining-configuration) the provider needs. They are checked with the app's own. |
| `static health = [SearchIndexReady]` | Checks for `/up/ready`. See [health checks](health.md). |
| `static solutions = defineSolutions([…])` | Solutions for the provider's errors, shown on the development error page. See [error handling](errors.md#solutions). |
| `static errorReporters = [SentryReporter]` | Classes that receive the app's server errors, masked, to send them to a service. Built when the app boots. See [reporting](errors.md#reporting). |
| `static commands = [PruneNotesCommand]` | Console commands for `marmeon`. Collected while the app registers, so `marmeon build` sees them. See [package development](package-commands.md#commands). |
| `static [providerJobs] = [ProcessMediaJob]` | The [jobs](queues.md#the-job-class) a worker runs, like a module's `jobs`. Registered when the app boots, and only with `@marmeon/queue` installed. See [jobs in package development](package-commands.md#jobs). |
| `static migrations = { from: new URL('../stubs/migrations', import.meta.url), module: 'notes' }` | The directory of the migrations the package ships, for `marmeon publish`. See [declaring the migrations a package ships](package-tables.md#declaring-the-migrations-a-package-ships). |

A package uses these lists, because it has no module definition of its own. In an app, a module lists its configuration, its
health checks and its jobs in its definition instead.

## Providers of packages

A package registers its provider through discovery: the `"marmeon"` field of its `package.json` names the provider class, and
every app that lists the package registers it. The [package development](package-development.md) page explains how to write
one.

## Testing

A test app runs every provider, like the real app. `override` replaces or removes a binding after every provider registered and before any
boots, so even a provider's `boot()` sees the change. A replacement looks like this:

```ts title="modules/notes/notes.test.ts"
import { createTestApp } from '@marmeon/testing';
import { it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { NoteSearch } from './NoteSearch.ts';

it('uses the fake search', async () => {
  await using app = await createTestApp(application, {
    override: (c) => c.instance(NoteSearch, { search: async () => [] }),
  });
  // …
});
```

The [service container](container.md#testing) page has more on replacing services, and [testing](testing.md#replacing-services) shows how to remove one.
