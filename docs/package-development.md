# Package Development: Getting Started

## Introduction

A package brings services, configuration, commands, middleware and routes into every app that lists it, and the app registers
nothing by hand. The framework's own packages work this way, and a package of yours does the same. It opts in with a `"marmeon"` field
in its `package.json` that names its service provider:

```json title="package.json"
{
  "name": "@acme/marmeon-request-log",
  "version": "1.0.0",
  "type": "module",
  "exports": {
    ".": { "types": "./dist/index.d.ts", "default": "./dist/index.js" }
  },
  "files": ["dist"],
  "marmeon": {
    "providers": ["RequestLogServiceProvider"]
  },
  "dependencies": {
    "@marmeon/core": "^0.1.0",
    "@marmeon/http": "^0.1.0",
    "@marmeon/router": "^0.1.0",
    "@marmeon/validation": "^0.1.0"
  },
  "peerDependencies": {
    "marmeon": "^0.1.0"
  }
}
```

After `pnpm add @acme/marmeon-request-log`, the app registers `RequestLogServiceProvider` at its next start, with no extra step. This section
builds that package: a request log with its configuration, a middleware, a command and a route. Its `RequestLog` buffers an entry
for every request and writes the buffer when it is flushed, so it is not an audit trail: an entry written later and outside the
transaction of a change can be missing for a change that was kept. A trail that must commit with its change is a listener that
writes in the change's transaction, see [an audit trail](events.md#an-audit-trail).

This page covers the package protocol and the service provider. The other pages of the section go deeper on one topic each, and the first three of them continue the request log:

- [Commands, Checks & Jobs](package-commands.md) adds a command, a check and a job.
- [Tables & Migrations](package-tables.md) ships tables, migrations and files.
- [Routes & Middleware](package-routes.md) adds a middleware and a route.
- [Pages & Components](package-pages.md) brings pages, components, types and a UI adapter.
- [An Area of Its Own](package-areas.md) ties routes, pages and texts into an area.
- [Packages with Users](package-users.md) gives a package its own guard and table of users.
- [Building & Publishing](package-publishing.md) builds, publishes and deprecates.
- [Workspace Packages](package-workspace.md) runs a package from its sources inside your app.

## The package protocol

Everything in this section that an app or the framework reads from a package is the *package protocol*. A package may rely on what
this section lists, and on nothing else: not on the order in which the framework reads a list, and not on a static it does not name here.

**The version of the protocol is the major version of `@marmeon/core`**, the one your package's range for `@marmeon/core` (or for
`marmeon`, which has the same version) accepts. There is no second version field in `package.json`, since it could only contradict
the range.

The rule for change is the one of the public API:

- Removing a part of the protocol or changing what it means happens only in a major version, after a [deprecation](releases.md#deprecations).
- A new key of the `"marmeon"` field, a new static or a new kind of class is added in a minor version and never changes what a
  package without it does. A package must therefore not read a static it does not know to be its own, and the framework never
  needs a package to declare one.

The tables below list every part.

### The `"marmeon"` field

| Key | What it holds |
| --- | --- |
| `providers` | The names of service provider classes that the package's entry exports, each a JavaScript identifier. These classes are server code: `marmeon build` [refuses them in the browser](vite.md#server-code-of-a-package). |
| `browser` | Globs of the package's files that run only in the browser, relative to the package, such as `["src/client/**"]`. A file of a `mailViews` folder that a glob names is browser code. A glob exempts neither a provider nor the `ssr` entry from the [check](vite.md#server-code-of-a-package). |
| `experimental` | `true`, or a list of the package's `exports` subpaths: marks the package, or those entries, as [experimental](releases.md#experimental). |
| `namespace` | The prefix of the package's pages and texts, such as `"status"`: lowercase letters, digits and single hyphens, starting with a letter, at most 32 characters, and not `app` or `marmeon`. Required with `entry`, `views` or `lang`; alone it marks a package whose code is user interface. See [Pages of a package](package-pages.md#pages-of-a-package). |
| `entry` | `{ "client": "./area/client", "ssr": "./area/ssr" }`: two subpaths of the package's `exports` that start its own document. Only with `views`. |
| `views` | The subpath of the package's pages, such as `"./views"`. Its `exports` holds the pattern `"./views/*"`. Only with `entry`. |
| `lang` | The subpath of the package's texts, such as `"./lang"`, with the pattern `"./lang/*"` in `exports`. |
| `mailViews` | Folders of the package, relative to it, that hold the package's mail views, such as `["src/mail"]`. The server compiles their `.tsx` files when the package runs from its sources: [mail views of a package](mail.md#mail-views-of-a-package). Their scripts are server code: `marmeon build` [refuses them in the browser](vite.md#server-code-of-a-package), except files a `browser` glob names. |
| `serverModules` | Only in the app's own package.json: globs of server code beyond the conventions. Ignored in a dependency. See [Server folders of your own](vite.md#server-folders-of-your-own). |

The field is an object with these keys and no others. The app reads the field of the packages it lists, the dev dependencies
included. A field that does not hold to this stops the app, because the package's `package.json`
is someone else's file and a key that is silently skipped hides a mistake. A bad field of a package the app does not list stops nothing.
A field of a package the app lists stops the app when it breaks one of these rules:

- A key that is not listed, such as `provider` for `providers`, ends discovery with `K7`: `@acme/marmeon-request-log has an unknown key
  "provider" in its "marmeon" field (known: providers, browser, experimental, serverModules, namespace, entry, views, lang, mailViews) — a misspelt key would leave its providers out.`
  The message names the package and the key, and the key only if it is a plain identifier; it never repeats a value of the field.
  The same holds for a `migrations` key, since migrations are a static of the provider (below).
- A field that is not an object (an array, a string, `null`), a `providers` that is not a list of class names, or a `browser` that
  is not a list of strings also ends discovery with `K7`.
- A `mailViews` that is not a list of 1 to 16 folders ends discovery with `K7`. Each entry is a relative path of at most 256 characters, in segments of ASCII letters, digits, `.`, `_` and `-` joined by single slashes. A segment starts with a letter, a digit or `_`, and none is `node_modules`. No entry has `..`, a leading `/` or `./`, a backslash, a glob or an empty segment.
- For a package that runs from its sources (its real folder is outside `node_modules`), a folder that does not exist is skipped, because a package may ship only its build and still name `src/mail`. A `.tsx` file there is refused as before.
- A folder that is no directory, cannot be listed, leads out of the package through a symlink, is, contains or lies inside your app, or lies in or contains the `modules` folder of your app outside `modules/<module>/mail/` ends discovery with `K7`.
- An installed package ships its views compiled, so discovery checks only the shape of its list.

- A `namespace` that is not valid, `entry`, `views` or `lang` without a `namespace`, an `entry` without exactly `client` and `ssr`, `entry`
  without `views` or the reverse, or two packages with one namespace also end discovery with `K7`, naming both packages in the last case.

A package's providers register after the providers of the packages it depends on, so list the framework packages you build on as
dependencies. A package you depend on registers only when the app lists it too, so tell the developers of the app to add it, for example in your README. A name in `providers` that the entry does not export stops the app with
`@acme/marmeon-request-log lists provider "RequestLogServiceProvider" in package.json, but its entry does not export it.`
A package whose `exports` Node ignores (none, `null`, a boolean, a number) names its entry in `main`, with the file's extension. Discovery does not try other files the way Node does (`a.js` for `"main": "a"`, `lib/index.js` for `"main": "lib"`), and a `main` that names a file that does not exist is no entry either. Where discovery needs the entry, it stops with `K7`: when the package lists providers, or when its entry exports a class (any class, not only an injected one). The message says whether the file is missing or Node would complete the name ("names no file, but Node would complete it"). Without `main`, a package that lists providers stops with `K7`, and its classes get no lists. A class that another package injects from such a package cannot be built (`K3`, with the reason). A package that lists nothing and exports no class at its entry is left alone.
A listed name that is exported but is no class at run time (for example a type-only export), or that a package resolved to its TypeScript sources lists without a matching export, stops the app with `K7`, naming the file and the export.

The app writes what it found to `.marmeon/manifest.json` and writes it again by itself when `package.json`, the lockfile or the
resolution conditions change. It also does so when the `package.json` of a package in your workspace changes. It also writes it again when a `package.json` below the root of such a package that the lookup for a class's package-name imports read (such as `dist/esm/package.json`) changes, or when one appears in a folder where that lookup found none. It also writes it again when a folder `node_modules/<name>` that a package lookup looked at in your app, your workspace's root or a package of your workspace appears, leads to another folder (a copy you put there by hand, `npm link` or `yarn link`), gains or loses its `package.json`, or becomes unreadable or readable again, though neither `package.json` nor the lockfile changed. A folder that held a package and is gone does not do this, because a production install removes such folders. It does when a class of the manifest is bound to a package in it through an injected class, when it holds a mail-view folder or a watched package, or when Node now finds another copy further out. The app also writes it again when a folder from your app up to your workspace, or a folder the search for a package passed or stopped at, starts or stops being trusted, and when a folder from your app up to your workspace gains or loses a workspace marker or a lockfile. The app checks the folders of the search at every start, so a package behind a folder that stops being trusted is no longer found at the next start. An app without a workspace counts the folders above it up to the first untrusted one. Your workspace is the first folder, from your app upwards, that has a `pnpm-workspace.yaml` (or a `package.json` with `workspaces`) or a
lockfile, else your app's folder. An app with a lockfile of its own is therefore its own workspace: a pnpm workspace with one lockfile per
project does not watch the packages beside the app. The search for your workspace stops below the first folder above your app that everyone can
write to or that a user other than you, root or the owner of your app owns; on a mount where every folder is writable by everyone (WSL
`/mnt/c`, some bind mounts), discovery then sees only what your app's `node_modules` and the install trees of the packages linked there hold. There, run `marmeon discover` after an install. That check does not run on Windows, and it lets
a folder pass that only a group can write to. A package your app lists with a `marmeon` field that lies outside your app's folder on such a mount stops the start, because everyone can write to its folder. Move the workspace onto the Linux file system, or mount the drive with `options = "metadata,umask=22,fmask=11"` under `[automount]` in `/etc/wsl.conf` and run `chmod o-w` on the folders. A checkout made with umask `0000`, as some CI runners do, leaves every folder writable by everyone in the same way. Run `chmod -R o-w` on the checkout before the app starts. Discovery looks for a package in the `node_modules` of the package that needs it and of each
folder above it, up to your workspace. Like Node, it stops at the first folder `node_modules/<name>`, whatever that folder holds. When that folder has no package.json, or discovery cannot read it, the package is not found, and discovery takes no copy further out in its place. Node may pass over a folder it cannot read and load a copy further out; discovery does not guess which copy that is. Discovery decides this when it runs. The app does not watch the folders inside installed packages: after you fix such a folder, or after an install that changes neither your `package.json` nor your lockfile, run `marmeon discover`. A package linked from outside your workspace is looked up only in its own install tree and is not
watched, and the app does not watch the folders `node_modules/<name>` there either; a name that is not installed there stays absent. A package in a `dependencies` list that is installed but out of that reach is named in a warning when the app starts, once per
process. The [modules](modules.md#discovery) page explains discovery from the app's side, and how an app turns it off.

### Provider statics

A provider class lists what it brings in these statics. All are optional, and a provider with none of them, no `register()`,
`boot()` or `shutdown()` is refused (`K9`). The first four are read by `@marmeon/core`; the others are added by the package that
reads them, and are known once that package is installed.

| Static | Type | Read by | More |
| --- | --- | --- | --- |
| `config` | `readonly ConfigDefinition[]` | the application, before any provider registers | [Configuration](#configuration) |
| `solutions` | `readonly SolutionDefinition[]` | the development error page | [Solutions](errors.md#solutions) |
| `health` | `readonly HealthCheckClass[]` | `/up/ready` | [Health checks](health.md#writing-a-health-check) |
| `errorReporters` | `readonly ErrorReporterClass[]` | the application, for every server error | [Reporting](errors.md#reporting) |
| `commands` | `readonly CommandClass[]` | `marmeon` | [Commands](package-commands.md#commands) |
| `[providerJobs]` | `readonly JobClass[]` | `@marmeon/queue`, `marmeon` | [Jobs](package-commands.md#jobs) |
| `checks` | `readonly AppCheckClass[]` | `marmeon check` | [Checks](package-commands.md#checks) |
| `migrations` | `{ from: URL, module: string }` | `marmeon publish` | [Declaring the migrations a package ships](package-tables.md#declaring-the-migrations-a-package-ships) |
| `publishes` | `{ lang: URL }` | `marmeon publish` | [Declaring the files a package publishes](package-tables.md#declaring-the-files-a-package-publishes) |
| `queueDrivers` | `Record<string, QueueDriverFactory>` | `@marmeon/queue` | [Drivers](drivers.md#bringing-a-driver) |
| `failedJobDrivers` | `Record<string, FailedJobStoreFactory>` | `@marmeon/queue` | [Drivers](drivers.md#bringing-a-driver) |
| `diskDrivers` | `Record<string, DiskDriverFactory>` | `@marmeon/storage` | [Drivers](drivers.md#bringing-a-driver) |
| `cacheDrivers` | `Record<string, CacheDriverFactory>` | `@marmeon/cache` | [Drivers](drivers.md#bringing-a-driver) |
| `mailDrivers` | `Record<string, MailDriverFactory>` | `@marmeon/mail` | [Drivers](drivers.md#bringing-a-driver) |
| `mailPreviews` | `PackageMailPreviews` | `@marmeon/mail`, in development only | [Previews of a package](mail.md#previews-of-a-package) |
| `fetchDrivers` | `Record<string, FetchDriverFactory>` | `@marmeon/fetch` | [Fetch transports](drivers.md#fetch-transports) |
| `oauthProviders` | `Record<string, OAuthProviderFactory>` | `@marmeon/oauth` | [Social login](oauth.md#your-own-provider) |
| `chatDrivers` | `Record<string, ChatDriverFactory>` | `@marmeon/chat-notifications` | [Chat drivers](drivers.md#chat-drivers) |
| `searchDrivers` | `Record<string, SearchDriverFactory>` | `@marmeon/search` | [Search drivers](drivers.md#search-drivers) |
| `searchIndexes` | `readonly SearchIndexClass[]` | `@marmeon/search` | [Defining an index](full-text-search.md#defining-an-index) |

### Statics of other classes

| Class | Static | Meaning |
| --- | --- | --- |
| any class the container builds | `inject` | The list of what the constructor needs, in the order of its parameters. Without it, the build or the app's start derives it from the `.d.ts` files ([injected classes](#injected-classes)). |
| a health check | `check`, `timeout` | The check's name, unique among the checks, and how long it may take: a number of seconds, or a [`Duration`](time.md#spans-of-time) ([health](health.md#writing-a-health-check)). |
| a check of `marmeon check` | `check`, `phase`, `timeout` | The check's name in kebab-case, `'build'` or `'run'`, and how long it may take ([checks](package-commands.md#checks)). |
| a command | `command`, `description`, `usage`, `options`, `hidden`, `experimental` | The name one types and what `marmeon list` shows ([writing commands](console.md#writing-commands)). A `hidden` command is a step of another command and no API, unlike the package's other commands. |
| a controller | `request` | The request schema that validates the route's input and types its context ([controllers](controllers.md)). |
| a repository | `table`, `connection`, `routeKey`, `routeKeyPattern` | The table, the default connection, and the column and pattern a route parameter is bound by ([repositories](queries.md#defining-a-repository)). |
| a job | `job`, `schema`, `tries`, `backoff`, `jitter`, `retryDelay`, `retryFor`, `maxExceptions`, `timeout`, `encrypted`, `middleware`, `queue`, `connection` | Its stable name, the schema of its payload, its retry, timeout, encryption and middleware settings, and the queue and connection its dispatches use ([the job class](queues.md#the-job-class)). A provider lists the class in `static [providerJobs]`. |
| a mail a provider offers in `static mailPreviews` | `preview` | Builds the mail from sample data for the development preview ([previews of a package](mail.md#previews-of-a-package)). |
| an event that queued listeners listen to | `event`, `schema` | Its stable name and the schema of what is queued ([queued listeners](events.md#queued-listeners)). |

The statics of notifications and queued listeners (`notification`, `database`, `queue` as a settings object, `listener`, and their own `schema`) are not part of the protocol: only a module registers those classes, and a package's provider does not list them. That holds for the listeners of a [guard's](authentication.md#events-of-a-guard) or a [guard slot's events](authentication.md#events-of-a-guard-slot) too: the app lists them in a module. The statics of a notification are still public API of `@marmeon/notifications`, which has the same version as `@marmeon/core` ([releases](releases.md#what-is-public-api)), so your package can export a notification that the app lists ([the mail channel](notifications.md#the-mail-channel)).

## The service provider

A package has no module definition, so its provider carries what a module would list: its configuration, its health checks, its
solutions and its jobs. The [service providers](providers.md) page explains `register()`, `boot()` and `shutdown()`; here is what matters for a
package:

```ts title="src/RequestLogServiceProvider.ts"
import type { Application, Container, ServiceProvider } from '@marmeon/core';
import { Router } from '@marmeon/http';
import { GLOBAL } from '@marmeon/router';
import { RequestLogConfig } from './RequestLogConfig.ts';
import { RequestLog } from './RequestLog.ts';
import { PruneRequestLogCommand } from './PruneRequestLogCommand.ts';
import { RecordRequest } from './RecordRequest.ts';

export class RequestLogServiceProvider implements ServiceProvider {
  static config = [RequestLogConfig];
  static commands = [PruneRequestLogCommand];

  register(container: Container): void {
    container.singleton(RequestLog);
  }

  boot(app: Application): void {
    app.container.make(Router).middleware.append(GLOBAL, RecordRequest, 50);
  }

  async shutdown(app: Application): Promise<void> {
    await app.container.make(RequestLog).flush();
  }
}
```

- **`register()`** binds only, because another package's services may not be bound yet. The one exception is the `Router`, to
  load named routes, as [routes](package-routes.md#routes) explains.
- **`boot()`** runs once every provider of the app has registered, and may resolve anything.
- **`shutdown()`** runs when the app stops, in reverse order, while the services the provider depends on still exist.
- **`static health`** lists checks for `/up/ready`, which the [health](health.md#writing-a-health-check) page covers, and
  `static solutions` lists solutions for the package's errors, shown on the [development error page](errors.md#solutions). `static errorReporters` lists error reporters that receive the
  app's server errors in a masked form; [reporting](errors.md#reporting) shows how to write one.

### Configuration

`static config` lists the package's configuration definitions. The app checks them with its own before any provider registers, so
a wrong value stops the start with the variable's name:

```ts title="src/RequestLogConfig.ts"
import { defineConfig, env, type ConfigOf } from '@marmeon/core';

export const RequestLogConfig = defineConfig('requestLog', {
  env: env({
    REQUEST_LOG_ENABLED: env.boolean().default(true),
    REQUEST_LOG_RETENTION_DAYS: env.integer().min(1).max(3650).default(90),
  }),
  resolve: (e) => ({ enabled: e.REQUEST_LOG_ENABLED, retentionDays: e.REQUEST_LOG_RETENTION_DAYS }),
});
export type RequestLogConfig = ConfigOf<typeof RequestLogConfig>;
```

The environment reader `env` comes with `@marmeon/core`, which every package depends on, so a package's configuration needs no
validation library. The [configuration](configuration.md#reading-variables) page lists its building blocks.

Prefix the variables with the package's name, so they never collide with the app's. Give every variable a default that is safe,
and document each one in a table, as these pages do. Read configuration in `boot()` or in the services themselves, never in
`register()`: `marmeon build` registers every provider without `.env` and without secrets, and reading a configuration that
needs one there throws. The [configuration](configuration.md#configuration-and-the-build) page explains it.

### Injected classes

The app builds a package's classes through the container like its own. Their constructors list what they need, and the lists of
what to inject come from the build: `marmeon package:build` writes them into the compiled files. Without it, the app derives them
at start from the `.d.ts` files, for the classes that the package's entry and its other `exports` subpaths export. The app derives
them only for packages with a [`"marmeon"` field](#the-marmeon-field), and for the classes of other packages that these inject.
An installed package without the field needs `marmeon package:build`, or `static inject` on each of its classes that the container
builds with constructor arguments, also one that only another of its classes injects.
The app imports, when it starts, the module that each injected class comes from. A class that several subpaths of `exports`, `"."` included, export comes
from the first of them in the order of `exports`, so list `"."` first when a subpath needs an optional or browser-only dependency.
The app takes the file it imports for a subpath by Node's rules inside lists and conditions, not the `types` condition and not the surfaces.
In a list, Node skips a target it refuses as written and takes the next one. A `null` after it makes the list export nothing.
Node refuses these forms only when it imports the subpath. For such a form, Discovery first asks Node which file it loads. If Node names a file of the package, Discovery takes it. Otherwise the start stops with `K7` at the entry `.` of a package your app lists with a `marmeon` field, and another subpath is skipped.
The forms are a target without a leading `./`, a target with a `.`, `..` or `node_modules` segment, and a target that ends in `/`. A list is refused when none of its targets is valid. Two more forms are an `exports` that mixes subpath keys with conditions, and a condition with a numeric key that the lookup reaches.
A Node flag can remove the condition `module-sync` or `node-addons` (`--no-require-module`, `--no-addons`, `--permission`). Discovery also works out the files for a start without these conditions, and keeps them in the manifest when they differ. One build therefore serves starts with and without the flags. When Discovery cannot list those files for one package, one of them does not load or lacks an export, or a change since the build makes only them out of date, such a start uses the files chosen without the flag for every package. It then logs one warning with the reason, which under a module hook can happen although the hook names the same file with and without the flag. Injection or `instanceof` can then fail.
A list whose last refused target is no string, or one that Node refuses only through its URL form, exports nothing. In a package without providers this does not stop the start, because Discovery loads nothing there. A package that lists providers stops with `K7` when the list is the target of `.`, because its entry does not export them.
A class whose import names such a subpath is unresolvable (`K3`). The search for the subpath of a class skips them.
Node answers with the conditions and the module hooks (`module.registerHooks`, `module.register`) of the process. A file counts only when it exists inside the real folder of the package, and a URL with a query does not count. For a package your app does not list with a `marmeon` field, Discovery asks by the `name` in its own `package.json`; without a valid one it does not ask.
When Node runs with a config file (`--experimental-config-file`, `--config-file`, `--experimental-default-config-file`), Discovery is more lenient. It refuses the form when Node answers `ERR_INVALID_PACKAGE_TARGET`, `ERR_INVALID_PACKAGE_CONFIG`, `ERR_INVALID_MODULE_SPECIFIER` or `ERR_UNSUPPORTED_DIR_IMPORT`. It takes nothing when Node answers `ERR_PACKAGE_PATH_NOT_EXPORTED`. In every other case, it takes the file Node names if that file counts, and otherwise the target as written. A target that lies outside the package still stops the start with `K7`.
Discovery asks in its own process. `marmeon build` refuses these forms when it runs without the config file or the hook your app starts with, so run both the same way. If only the build's own command line has a condition (`--conditions`), `marmeon build` does not ask. It then refuses such a form, or, under a config file, takes the target as written. A flag that only removes `module-sync` or `node-addons` is different. When the flag changes nothing in how Discovery reads the form, `marmeon build` asks. When it changes the reading, the form stays refused for a start with that flag, also under a config file.
The app asks again at every start for a file it took after asking. A start with a flag that removes `module-sync` or `node-addons` stops when Node no longer names such a file for it, because that start cannot write the manifest again. Load the module that registers the hook with `--import` in `NODE_OPTIONS`, so that every `marmeon` command has it. A subpath that was skipped without the hook stays skipped until the manifest is written again: run `marmeon discover` with the hook.
For a form that is valid without the hook or the config file, Discovery does not ask: it takes the target by Node's own conditions and the flags.
A subpath key that does not start with `./` or that ends in `/` is not searched, because Node never asks for it.
A target that Node reads as a URL (with `%`, `?`, `#`, a backslash, a tab or line break, or a space or control character at the end) stops the start with `K7` when it belongs to the entry of a package that lists providers, unless Node refuses it for every importer: a list then skips it. In any other subpath, and in the entry of a package without providers, it is skipped when the app looks for the subpath that exports a class, so a class that only that subpath exports gets no injection list, and a class that imports such a subpath cannot be resolved (`K3` when it is built). An `exports` nested deeper than 32 levels is treated the same way. Discovery does not ask Node about such a target.
A string `exports` that starts with `{` or `[` is read as JSON.
An import that the entry or a subpath exports again is followed when it is relative and inside the package. An import from another package, or
from a file without a declaration file, is not followed, so that class gets no injection list (`K3` when the class is first built). A
relative import that leads out of the package stops the start with `K7`. Every parameter
must be a class or a token, as the [service container](container.md#constructor-injection) page explains.
When the app derives the lists from the `.d.ts` files at start, a class or token from another package resolves only when your package
lists that package in `dependencies`, `peerDependencies` or `optionalDependencies`; a name your package lists only in `peerDependencies` is the copy the app provides when your package does not lie in a `node_modules` folder, and the copy installed beside it otherwise. If Node finds another copy of that name from your package's folder, such as a dev dependency in another version, your classes still get the app's copy. Your package's own imports load the other one. The app names both folders in a warning when it starts. [One copy of a framework package](package-publishing.md#one-copy-of-a-framework-package) shows how to keep one. From a package your package does not list, the class gets no injection list; building it fails with `K3` naming the reason. Discovery looks up the imports of a class from the folder of the JavaScript file that its `.d.ts` stands for: `service.d.ts` stands for `service.js`, `service.mjs` or `service.cjs`, whichever of them exists. `service.d.mts` stands for `service.mjs` and `service.d.cts` for `service.cjs`. It looks for that file first where a build with `declarationDir` puts it, with the folder of the types entry replaced by the folder of the JavaScript entry. It looks beside the `.d.ts` next. With `types` at `dist/types/index.d.ts` and the entry at `dist/esm/index.js`, `dist/types/svc/service.d.ts` stands for `dist/esm/svc/service.js`. A file that is a link counts with the folder of its target. If no such file exists, as when you bundle the JavaScript into the entry, discovery takes the folder of the JavaScript entry, and it asks the other subpaths of `exports` that export the class as well. If one of them has such a file in another folder, or cannot be followed, the folder is unknown. A class with a parameter imported by a package name is unresolvable when the folder is unknown, when the file its `.d.ts` stands for lies behind a link that dangles, loops or leads out of your package, when files its `.d.ts` stands for lie in different folders, or when a folder cannot be resolved. JavaScript that a bundler splits into chunks in other folders is looked up from the folder of the entry. Discovery resolves these imports the way Node resolves `import` in an ES module, under the `import` condition. A specifier that Node takes as one of its built-in modules, such as `buffer` or `node:events`, makes the class unresolvable, even when your package lists a package of that name: Node imports its own module. A subpath such as `buffer/index.js` is no built-in module and is looked up as a package. It does not check whether your code runs as CommonJS.

CommonJS code loads its dependencies with `require`, which can pick another file or copy, such as `node_modules/<name>.js` or the target of a `require` condition. Node loads a file as CommonJS when:

- its name ends in `.cjs`;
- its name ends in `.js` and the package.json nearest it says `"type": "commonjs"`;
- its name ends in `.js`, that package.json has no `type`, and the file has no ES module syntax, such as `import` or `export` statements, `import.meta` or a top-level `await`.

When your code runs as CommonJS, the injection list can name a class from another copy than the one your code loads, and discovery does not refuse it. Ship your package as ES modules (`"type": "module"` or `.mjs` files), as the example at the top does.

An import of your package's own name resolves to the package itself when the package.json nearest that file has an `exports` that is a string or an object, and names your package. Node compares keys as written, so only the last `name` key counts, and a key written with an escape is no `name`. Otherwise Node looks the import up through `node_modules`, starting in that file's folder, like any other, and a copy other than your package itself is used only if your package lists it. The cases that need care:

- A package.json nearer than the root, such as one a build writes into `dist/esm` with only `type`, decides instead of the root one. Discovery starts at the folder of the JavaScript file the `.d.ts` stands for, so a package.json beside a declaration file counts only when that JavaScript lies there too.
- A nearer package.json that has `exports` and names your package makes the class unresolvable: discovery does not follow a second `exports`.
- A nearer package.json that Node refuses or that cannot be read makes every class unresolvable that has a parameter imported by a package name, whichever package that is.
- A nearer package.json in a workspace package that is reached through a link which dangles or leads out of your workspace makes the class unresolvable, because discovery cannot watch it. The app looks again at every start until you fix the link. A link to a file inside your workspace is fine.
- A folder `node_modules/<name>` in your package, its root included, without a package.json makes the class unresolvable, because Node uses the first such folder it finds. A folder there that cannot be read makes the class unresolvable too. Node may pass over a folder it cannot read and load a copy further out, and discovery does not guess which copy that is. The app notices a change of such a folder itself in your app, your workspace's root and a package of your workspace, and writes the manifest again. After you fix such a folder in an installed package, run `marmeon discover`; the app does not watch the folders of installed packages. If your package does not lie in a `node_modules` folder, as in your workspace or linked from elsewhere, and lists a name only in `peerDependencies`, the root's own `node_modules` is left out for that name. Discovery looks it up from your app. Beyond your package the same holds: the first folder `node_modules/<name>` above it makes the class unresolvable when it has no package.json or cannot be read, and discovery takes no copy further out. The start warns when Node finds another copy of an injected peer from your package.
- If the root package.json has no usable `exports`, an import of your own name makes the class unresolvable, as Node would look it up through `node_modules`.

A class of another package that yours injects gets its list the same way, judged by what its own package lists, though the app does not list that package and none of its providers register. A list that `marmeon package:build` embeds names the
module's own imports, which Node resolves like any import. A class in a `browser`
glob gets no list, so no injection code reaches a client bundle. `marmeon package:build` also marks a controller that answers with an
[island](deferred-props.md#the-islands-route); a package built before that mark existed answers an island's request with a 404 until
it is built again, because the app's loader leaves `node_modules` alone.

## Mails

A package that sends mail does not know the app's frame. A service or a notification of the package injects `MailLayout` of `@marmeon/mail` and passes
it to the mail it constructs with `new`; the mail returns `layout.frame({ locale, preview, body })` from `content()`. The app's frame
then surrounds the package's mails, and an app that binds none gets a plain one. See [Mails of a package](mail.md#mails-of-a-package). A body written in React ships compiled in `dist/`, with `@marmeon/mail`, `@marmeon/react`, `react` and `react-dom` as peers: [A body in React](mail.md#a-body-in-react). To show these mails on the development preview page, your provider lists them in `static mailPreviews`: [Previews of a package](mail.md#previews-of-a-package).

## Drivers

A package can bring a driver for a service that selects its drivers by name, such as a queue driver for SQS. It lists a factory in
a static record of its provider, such as `static queueDrivers = { sqs }`, and the app selects it with an environment variable. The
[drivers](drivers.md) page lists the records, the names a driver may take and the checks at the start.
