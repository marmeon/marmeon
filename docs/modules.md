# Modules & Discovery

## Introduction

A Marmeon app is one program made of modules. A module is a feature in a folder of its own, `modules/<name>/`, and its
`index.ts` says what the feature brings: its routes, its service providers, its configuration, its event listeners, its jobs, its
migrations and its schedule. The framework packages your app lists join it on their own, through discovery.

```ts title="modules/notes/index.ts"
import { SignedIn } from '@marmeon/auth';
import { defineModule, listen } from '@marmeon/core';
import apiRoutes from './api-routes.ts';
import { NotesConfig } from './config.ts';
import { PruneTrashJob } from './jobs/PruneTrashJob.ts';
import { RecordLastVisit } from './listeners/RecordLastVisit.ts';
import { NotesServiceProvider } from './NotesServiceProvider.ts';
import routes from './routes.ts';
import { schedule } from './schedule.ts';

export { NoteRepository } from './NoteRepository.ts';

export default defineModule({
  name: 'notes',
  providers: [NotesServiceProvider],
  config: [NotesConfig],
  listeners: [listen(SignedIn, RecordLastVisit)],
  jobs: [PruneTrashJob],
  migrations: new URL('./migrations/', import.meta.url),
  routes,
  apiRoutes,
  schedule,
});
```

The app lists its modules in `bootstrap/app.ts`. A module that is not listed is not loaded, however complete its folder is.

### Why the list is explicit

The list is the one place that says what the app is made of, and it has three reasons to be a list:

- **The order.** A scan of the folder could only give alphabetical order, and a module carries no dependency information to
  sort by. The list gives [the order of modules](#the-order-of-modules) explicitly.
- **Nothing runs by accident.** The list holds static imports. A file that sits in `modules/` runs no code until something
  imports it, so a half-finished folder or a leftover from another branch cannot add routes or providers to the app.
- **The list is a value.** A test composes its own application from it, such as `{ ...application, modules:
  [...application.modules!, fixtures] }` to add a module of fixtures, or a shorter list to boot a part of the app.

The packages your app lists are different: they are discovered (see [Discovery](#discovery)), because a package opts in with a
`"marmeon"` field in its `package.json` and its dependencies give it a place in the order. `make:module` keeps the cost of
the explicit list low: it adds the new module to `bootstrap/app.ts` for you (see [Creating a module](#creating-a-module)).

## The application

`bootstrap/app.ts` exports the app's definition, made with `defineApplication()`. It describes the app and boots nothing: the
`marmeon` command boots it for the server or a command, and each test boots a fresh instance. The
[directory structure](structure.md#bootstrap) page shows a new app's file. The options:

| Option | What it is |
| --- | --- |
| `root` | The app's root folder, with `package.json`, `.env` and `index.html`. A new app sets it from `import.meta.dirname`. |
| `modules` | The feature modules, in the order they register and boot. |
| `config` | App-level config definitions. See [configuration](configuration.md). |
| `middleware` | The app's middleware: `global` for every request, `web` and `api` for the routes of each group. See [middleware](middleware.md#registering-middleware). |
| `clientRoutes` | Which named routes the browser may learn: `include` and `except`, by pattern. See [URL generation](urls.md#which-routes-the-browser-knows). |
| `providers` | App-level service providers. They boot after the packages' and before the modules'. |
| `listeners` | App-level event listeners: `listen(Event, Listener)`. |
| `health` | App-level checks for `/up/ready`. See [health checks](health.md). |
| `discover` | `false` registers none of the packages your app lists. Default: `true`. |
| `redact` | Key names and value patterns every redactor of the app masks besides the core's lists: `{ keys: ['iban'], patterns: [/\bacme_live_[A-Za-z0-9]{32}\b/] }`. See [patterns of your own](logging.md#patterns-of-your-own). |

The definition is what ships. What only one boot decides is not part of it: `defineApplication({ root, env: {} })` and
`defineApplication({ root, override: … })` are type errors, so a test double or a foreign environment cannot end up in the
app that runs in production. A definition that carries one anyway, through a variable or a spread the types cannot see, is refused
when `createApplication()` boots it. A package that adds an option to the definition declares it on `ApplicationDefinition` (see [extending
the app's types](package-pages.md#extending-the-apps-types)).

`createApplication(definition, options)` boots an app from its definition and returns it. The `marmeon` command and
`createTestApp()` call it for you. The options are the ones a boot decides:

| Option | What it is |
| --- | --- |
| `env` | The environment to check the configuration against, instead of `.env` and the real environment. For tests and scripts. |
| `phase` | `'build'` registers the providers and boots none (what `marmeon build` needs). Default: `'run'`. |
| `override` | A function that replaces or removes bindings after every provider registered and before any boots. For tests. |

 `app.shutdown()` stops the app again: every provider's `shutdown()` runs and closes its pools and connections. Code
that needs the booted app outside of a request, such as a maintenance script, belongs in a [console
command](console.md#writing-commands): `marmeon` boots the app for it and shuts it down afterwards.

## Defining a module

`defineModule()` takes the module's name and whatever the module contributes. The core knows a few keys, and each package adds
its own:

| Key | What it is | From |
| --- | --- | --- |
| `name` | The module's name, in kebab case. | core |
| `providers` | Its [service providers](providers.md). | core |
| `config` | Its [config definitions](configuration.md). | core |
| `listeners` | Its [event listeners](events.md): `listen(Event, Listener)`. | core |
| `health` | Its [health checks](health.md). | core |
| `routes` | Its route file, loaded into the `web` group. See [routing](routing.md#route-files). | `@marmeon/http` |
| `apiRoutes` | Its route file for the `api` group, under `/api`. | `@marmeon/http` |
| `commands` | Its [console commands](console.md). | `marmeon` |
| `checks` | Its [checks for `marmeon check`](package-commands.md#checks). | `marmeon` |
| `migrations` | The folder of its [migrations](migrations.md): `new URL('./migrations/', import.meta.url)`. | `@marmeon/database` |
| `seeders` | Its [seeders](seeding.md). | `@marmeon/database` |
| `exposes` | The tables other modules may read and join. See [repositories](queries.md#module-boundaries). | `@marmeon/database` |
| `jobs` | Its [queued jobs](queues.md). A worker runs only registered jobs: a module's `jobs` or a provider's `static [providerJobs]`. | `@marmeon/queue` |
| `notifications`, `recipients` | Its [notifications](notifications.md) and who may receive them. | `@marmeon/notifications` |
| `liveAuthorizers` | Who may follow its [live channels](realtime.md#who-may-follow-a-channel). | `@marmeon/live` |
| `schedule` | Its [scheduled work](scheduling.md). | `@marmeon/scheduler` |
| `csrfExcept` | Paths that skip the [CSRF check](csrf.md#excluding-paths). | `@marmeon/session` |
| `searchIndexes` | Its [search indexes](full-text-search.md#defining-an-index). | `@marmeon/search` |

Controllers, views and other classes need no list: a route names its controller, and the container builds it when a request
needs it.

### Creating a module

`make:module` writes a module with an empty route file:

```sh
pnpm marmeon make:module billing
```

It writes `modules/billing/index.ts` and `modules/billing/routes.ts` (`--no-routes` writes `index.ts` without `routes`, for a module that serves no pages), and adds the module last in `modules` of
`bootstrap/app.ts` (routes match in module order). When that file has another shape, or with `--no-register`, it prints the two
lines to add instead. In an app with `@marmeon/database` it then runs `marmeon db:types`, so `Database<'billing'>` compiles at once; a module you create or register by hand needs that command too. The [directory structure](structure.md#your-first-module) page walks through a first module from there.

### The order of modules

The modules register and boot in the order of `modules: [...]`, and their routes load in that order too. When two routes match
the same path, the one loaded first answers. The order rarely matters otherwise: every provider registers before any boots, so
a module can use what a later module binds once the app has booted.

## A module's public API

A module's `index.ts` is also its public face. What it exports is what the rest of the app may use, and other modules import it
from `#modules/<name>`:

```ts title="modules/dashboard/controllers/ShowDashboardController.ts"
import { Controller } from '@marmeon/http';
import { NoteRepository } from '#modules/notes';

export class ShowDashboardController extends Controller {
  readonly #notes: NoteRepository;

  constructor(notes: NoteRepository) {
    super();
    this.#notes = notes;
  }

  async handle() {
    return this.view('dashboard/Show', { notes: await this.#notes.query().selectAll().limit(5).execute() });
  }
}
```

`#modules/<name>` is an import map entry of the app's `package.json`: `"#modules/*": "./modules/*/index.ts"`. Node, Vite and
TypeScript all resolve it.

Nothing stops a module from importing a file inside another module, until you ask for it. `marmeon make:lint-config
--boundaries` writes the lint preset with one more rule: a module imports another module only through its entry. The lint then
refuses `import { NoteRepository } from '../../notes/NoteRepository.ts'`.

The preset also forbids `@marmeon/<package>/internal` in every file of the app, tests included. Those subpaths are the
framework's own code, not API, and can change in any release. Use the package's entry; if you need something only an internal
subpath has, open an issue. To add the rule to an existing preset, run `marmeon make:lint-config --force` (with `--boundaries` if you use it; it rewrites
the file, so carry your own changes over) or add the pattern by hand.

Two modules must not import each other's classes. If they do, one class is not defined yet when the other is, and the
container reports a constructor parameter that is `undefined` (K16, naming the class and the parameter). Under Node
(`marmeon dev`, `start`, commands) the import itself fails with "Cannot access 'X' before initialization"; in tests (Vite's
module runner) the container reports K16 instead. Break the cycle by letting one module read what the other
[exposes](queries.md#module-boundaries) (its table), or by depending on an abstract class that lives in a third place.

## Listing the modules

`marmeon modules:list` shows what the app defines: the packages it found, the providers of the app, and for each module its
providers, commands, jobs, notifications, seeders and migrations folder. The jobs are the module's own; below the modules come the jobs of providers (`static [providerJobs]`), each with its provider, and then the events with the listeners of each
one. A part a module does not have is left out. The document of `--json` also names the environment variables the configuration reads and has the jobs of providers as `providerJobs`, empty when no provider lists any.

```sh
pnpm marmeon modules:list
```

```text
Packages: @marmeon/http, @marmeon/database
App providers: AppServiceProvider

notes
  providers: NotesServiceProvider
  commands: notes:prune
  jobs: ExportNotes (notes.export)
  notifications: NoteShared (notes.shared)
  seeders: NoteSeeder
  migrations: modules/notes/migrations

Provider jobs
  MediaProvider: ProcessMediaJob (media.process)

Events
  NoteCreated → IndexNote (queued)
```

The command registers the providers and boots none of them: it needs no `.env`, no database connection and runs no `boot()` of
yours. It reads only the fields it prints. A configuration value, a default, a value of `.env` and everything else a module carries are never read out; of an environment variable only the name and whether it is set are.

`--json` prints the same as a document, always with the `format` first (see [machine-readable output](console.md#machine-readable-output)):

```json
{
  "format": 1,
  "packages": ["@marmeon/http", "@marmeon/database"],
  "app": { "providers": ["AppServiceProvider"] },
  "modules": [
    {
      "name": "notes",
      "providers": ["NotesServiceProvider"],
      "commands": ["notes:prune"],
      "jobs": [{ "class": "ExportNotes", "job": "notes.export" }],
      "notifications": [{ "class": "NoteShared", "notification": "notes.shared" }],
      "seeders": ["NoteSeeder"],
      "migrations": "modules/notes/migrations"
    }
  ],
  "providerJobs": [
    {
      "provider": "MediaProvider",
      "modules": [],
      "jobs": [{ "class": "ProcessMediaJob", "job": "media.process" }]
    }
  ],
  "events": [
    {
      "event": "NoteCreated",
      "name": "notes.created",
      "listeners": [{ "listener": "IndexNote", "queued": true, "defined": "module", "module": "notes" }]
    }
  ],
  "environment": [
    { "name": "NOTES_API_KEY", "config": "notes", "modules": ["notes"], "set": true, "required": true, "hasDefault": false }
  ],
  "warnings": []
}
```

- `packages` are the packages of the manifest whose providers were discovered, in the order they register. Their providers are not
  listed one by one.
- `modules` keep the order of `modules: [...]`. Every list is there, empty when the module has nothing. `migrations` is the
  folder relative to the app root, or `null`. With a warning in `warnings`, the folder is elsewhere, in a monorepo for one, and `null` stands for it: `<module>: its migrations
  folder lies outside the app root` (also when a link inside the app leads out of it), or `<module>: its migrations folder is not a
  path on this machine` (a URL that is no `file:` URL). Without a warning, the module has no folder.
- `providerJobs` has one entry per provider class that lists jobs in its `static [providerJobs]`, the ones discovery adds included, in registration order. `jobs` are its classes; a `job` is `null` without a string `static job`. `modules` names the modules that list the provider in their `providers`, empty for one only the app or discovery lists. The array is empty when no provider lists jobs.
- `events` are sorted by `event`, the class name; `name` is its `static event` when that is a string, else `null`. The listeners
  keep the order they were registered in. `defined` says where a listener comes from: `app` (the `listeners` of
  `defineApplication`), `module` (the `listeners` of a module, `module` names it) or `provider` (a provider registered it in
  `register()`, `module` is `null`).
- A class without a name is `(anonymous)`, a `static job`, `static notification` or `static event` that is no string is `null`,
  and no string from your code is longer than 200 characters.

- `environment` has an entry per variable of every configuration the app validates (the framework's, the app's, its modules' and its providers'), sorted by `name`. `config` is the name of the configuration, `modules` the names of the modules whose `config` lists it (several when they share the definition), empty for the app's, a provider's and the framework's. `set` is `true` when the variable is in the environment or in `.env` and is not empty. `required` is `true` for a variable without a default that must be set, `hasDefault` for one that has a default; a variable that is neither is optional. The value, and the value of a default, is never read into the document. A configuration whose `env` is not made by `env({ … })` has its own schema: its variables are not listed, and `config <name> validates its environment with its own schema; its variables are not listed` is in `warnings`. The text output does not list them.

A listener a provider adds in `boot()` is not in the list, because nothing boots.

## Discovery

The framework's packages register themselves. A package that opts in with a `"marmeon"` field in its `package.json` has its
service providers registered by every app that lists it in its `package.json`, under any of `dependencies`, `optionalDependencies`,
`peerDependencies` and `devDependencies`. An app has no list of providers to maintain. This is the field
in the `package.json` of `@marmeon/http`:

```json
{
  "name": "@marmeon/http",
  "marmeon": {
    "providers": ["HttpServiceProvider"],
    "browser": ["src/client/**", "src/page.ts", "src/protocol.ts", "src/upload-header.ts", "src/live-protocol.ts", "src/tab-sync-protocol.ts"]
  }
}
```

A package that is installed only because another package depends on it registers nothing. Discovery only looks whether its `"marmeon"` field lists providers, for the warning below, and reads nothing else of it. Discovery
imports its code only where a package you list injects one of its classes or tokens and names that package in `dependencies`, `peerDependencies` or `optionalDependencies`. To get its providers, pages and texts, list it in your app, for example with `pnpm marmeon add encryption`. Each listed name means the copy your app
resolves; a copy of the package below another package is not added.

When a package you list brings a package that has service providers through its `dependencies` or `optionalDependencies`, at any depth, and your app does not list that package, the app says so in a warning when it starts, once per process. Every command that registers the app without booting it, such as `route:types`, `schema:project`, `modules:check`, `modules:list`, `make:command`, `check` and `doctor`, says it too, because without the provider of that package its routes and views are missing; `marmeon build` says it once, in its first step that registers the app. If the start fails after discovery (invalid configuration, an unknown `NODE_ENV`, a provider that throws while it registers or boots), the warning is said before the error leaves, on the console. A package gets one line, from the first package you list that depends on it directly with a plain version (failing that, the first that brings it at any depth), in one of three forms:

- `@marmeon/auth depends on @marmeon/session, which has service providers, but the app does not list it, so they are not registered. To register them, add @marmeon/session to the app's dependencies.` This form is for a package your listed package depends on directly, by its own name and with a plain version, range or tag in every list that names it, and does not bundle. Add the package it names.
- `@acme/shield has service providers but is not registered: the app does not list it (it comes with @acme/kit).` This form is for every other way a package comes along: a `workspace:`, `file:`, `link:`, git or alias spec, a package that is bundled, or one that a package you do not list depends on. It gives no install command, because the registry package of that name may not be the one your listed package uses. Look at the package that brings it and decide.
- `@acme/extra is listed under devDependencies but not installed here; @acme/kit depends on it, so its providers are not registered — move it to dependencies.` This form is for an install without dev dependencies, when your listed package depends on it directly in the form above; when it comes any other way, the line says `@acme/extra is listed under devDependencies but not installed here, and comes with @acme/kit, so its providers are not registered.` and gives no advice. A name you list under `dependencies`, `optionalDependencies` or `peerDependencies` gets no line at all.

A package that a listed package asks for only as a peer gives no line: providing a peer is your choice. The exception: the app derives the injection list of a workspace package's class at start, and Node loads another copy of an injected peer for that package. The app then names both folders in a warning ([one copy of a framework package](package-publishing.md#one-copy-of-a-framework-package)). A second copy of a package you list, below another package, gives none either.

`providers` names classes the package's entry exports. They register in the order of the dependencies: a package after the
packages it depends on, also when a package between them is not one your app lists. `browser` names the package's files that run only in the browser. The constructor injection leaves them
alone, so no injection code reaches a client bundle.

### `marmeon discover`

`marmeon discover` reads the packages your app lists, the declarations their constructors point to, and the `package.json` files of their dependencies for the order, and writes what it found to `.marmeon/manifest.json`: the providers of each
package, and the injection lists of the classes the packages export. You rarely run it yourself. The app writes the file again
by itself when `package.json`, the lockfile or the resolution conditions change, so `pnpm marmeon add redis`
(or `pnpm add -E @marmeon/redis@<version of your app>`) needs no extra step. It also does so when the `package.json` of a package in your workspace changes. It also writes it again when a `package.json` below the root of such a package that the lookup for a class's package-name imports read (such as `dist/esm/package.json`) changes, or when one appears in a folder where that lookup found none. It also writes it again when a folder `node_modules/<name>` that a package lookup looked at in your app, your workspace's root or a package of your workspace appears, leads to another folder (a copy you put there by hand, `npm link` or `yarn link`), gains or loses its `package.json`, or becomes unreadable or readable again, though neither `package.json` nor the lockfile changed. A folder that held a package and is gone does not do this, because a production install removes such folders. It does when a class of the manifest is bound to a package in it through an injected class, when it holds a mail-view folder or a watched package, or when Node now finds another copy further out. The app also writes it again when a folder from your app up to your workspace, or a folder the search for a package passed or stopped at, starts or stops being trusted, and when a folder from your app up to your workspace gains or loses a workspace marker or a lockfile. The app checks the folders of the search at every start, so a package behind a folder that stops being trusted is no longer found at the next start. An app without a workspace counts the folders above it up to the first untrusted one. Your workspace is the first folder, from your app upwards, that has a `pnpm-workspace.yaml` (or a `package.json` with `workspaces`) or a
lockfile, else your app's folder. An app with a lockfile of its own is therefore its own workspace: a pnpm workspace with one lockfile per
project does not watch the packages beside the app. The search for your workspace stops below the first folder above your app that everyone can
write to or that a user other than you, root or the owner of your app owns; on a mount where every folder is writable by everyone (WSL
`/mnt/c`, some bind mounts), discovery then sees only what your app's `node_modules` and the install trees of the packages linked there hold. There, run `marmeon discover` after an install. That check does not run on Windows, and it lets
a folder pass that only a group can write to. A package your app lists with a `marmeon` field that lies outside your app's folder on such a mount stops the start, because everyone can write to its folder. Move the workspace onto the Linux file system, or mount the drive with `options = "metadata,umask=22,fmask=11"` under `[automount]` in `/etc/wsl.conf` and run `chmod o-w` on the folders. A checkout made with umask `0000`, as some CI runners do, leaves every folder writable by everyone in the same way. Run `chmod -R o-w` on the checkout before the app starts. Discovery looks for a package in the `node_modules` of the package that needs it and of each
folder above it, up to your workspace. Like Node, it stops at the first folder `node_modules/<name>`, whatever that folder holds. When that folder has no package.json, or discovery cannot read it, the package is not found, and discovery takes no copy further out in its place. Node may pass over a folder it cannot read and load a copy further out; discovery does not guess which copy that is. Discovery decides this when it runs. The app does not watch the folders inside installed packages: after you fix such a folder, or after an install that changes neither your `package.json` nor your lockfile, run `marmeon discover`. A package linked from outside your workspace is looked up only in its own install tree and is not
watched, and the app does not watch the folders `node_modules/<name>` there either; a name that is not installed there stays absent. A package in a `dependencies` list that is installed but out of that reach is named in a warning when the app starts, once per
process. A warning that names where the search stopped says why. The folder is writable by everyone, or another user owns it (the warning gives the user id), or its owner and permissions cannot be read (the warning gives the error code). The `K7` message "Cannot inject …" names the same reasons. After you fix the folder, the next start finds the package again. A warning can also name the folder `node_modules/<name>` where the search ended: Node uses it though it has no package.json, or it cannot be read (the warning gives the error code). After you fix that folder in an installed package, run `marmeon discover`, as above; the app notices it itself in your app, your workspace's root and a package of your workspace. Discovery also judges the folder of each package it loads, and the folders above it: a package your app lists with a `marmeon` field, and the package a class is injected from. For a package in your workspace it judges the folders up to your workspace; for one outside it, up to the root of its install tree, or only its own folder when it lies in no `node_modules`. The folder above such a package is not judged. When one of them is writable by everyone, owned by another user, or cannot be judged, the start stops with `K7` naming the folder and the reason, and a class injected from such a package is unresolvable (`K3` when built). This keeps discovery from importing the package, registering its providers, pages and texts, and binding a class to it. It is a help, not a guarantee: Node loads what a loaded package or your own code imports without this check, and a package your code imports loads before discovery runs. Not judged are a package in your app's folder, a package in the `node_modules` of your workspace, a package your app lists without a `marmeon` field, and the folders above the root of the install tree. The folder that holds the outermost `node_modules` of a package outside your workspace is judged too. It passes although everyone can write to it when it carries the sticky bit and you, root or the owner of your app own it, as with `/tmp`, which root owns. Nobody else can then rename or delete the `node_modules` in it. A package linked from `/tmp/node_modules` therefore loads. Discovery still does not look up its dependencies in that `node_modules`: the search stops at the folder that holds it. A dependency nested in the package's own `node_modules` is found. The `node_modules` in the sticky folder is protected only while it exists. Once a cleanup removes it, anyone can create the name. Discovery judges it again only at your next start. Anyone can also add files beside it, such as an `.npmrc`. Your package manager reads such a file at your next install there. Discovery does not see that. Every other folder discovery judges is refused when everyone can write to it, also with the sticky bit. A folder that only a group can write to passes. The check does not run on Windows. The app judges these folders again at every start. For a package in a `dependencies` list, the warning above names the folder when its path is short and path-shaped, and so does the `K7` message that names such a folder. Keep the stores your app links packages from and the parent folders of the packages in your workspace writable only by you, and owned by you, root or the owner of your app. The app also writes the file again when a package of the manifest is gone,
such as after a production install without the dev dependencies.
It also writes it again when Node no longer answers as it did for a file that discovery took after asking Node, on its word or as written under a config file ([exports](package-development.md#injected-classes)). It does the same for a file taken as written when the app starts without the config file.
It also writes it once more when a provider of the manifest is no longer a class, which can mean the list is out of date; only if the fresh list still names it does the app stop with `K7`.
`marmeon build` writes the production list.

The file also [serves a start under `--no-require-module`, `--no-addons` or `--permission`](package-development.md#injected-classes). Under these
flags the app cannot write the file again. Run `marmeon build` (or `marmeon discover`) without them, with the packages the start has. When you remove
a package after the build, such as a development dependency, run `marmeon discover` again without the flag. `--permission` also needs its grants, such
as `--allow-fs-read` and `--allow-net`.

The file is data and is never imported, so rewriting it restarts no development server. Git ignores `.marmeon/`.

### A read-only `.marmeon/`

On a server whose app folder is read-only, the app cannot rewrite an outdated list. It discovers the packages in memory instead,
logs one warning and starts (the commands that register the app without booting it log it too). Run `marmeon build` or `marmeon discover` where the folder is writable, such as in the build stage
of an image, and the warning goes away.

### Without discovery

`defineApplication({ discover: false })` registers none of the packages your app lists. The app then lists every provider it needs
in `providers`, in the right order. This is for tests and special setups. A normal app keeps discovery on. The
[package development](package-development.md#the-marmeon-field) page explains how a package of your own opts in.

## Testing

`createTestApp()` boots the app from the same definition, with its modules and the discovered packages:

```ts title="modules/notes/notes.test.ts"
import { createTestApp } from '@marmeon/testing';
import { expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';

it('loads the notes module', async () => {
  await using app = await createTestApp(application);
  expect(app.application.modules.map((module) => module.name)).toContain('notes');
});
```

The [testing](testing.md#creating-the-test-app) page explains how a test boots the app.
