# Releases and Support

## Introduction

This page says how Marmeon is versioned, what a version number promises, which versions get fixes and security fixes, which platforms
are supported, what is public API, what a release candidate is, and how you upgrade. Every package of the framework
carries the same version, so one number describes the whole framework:

```sh
pnpm up --latest "@marmeon/*" marmeon
```

That command moves every framework package of an app to the newest version at once. The changes of each version are in the
[upgrade guide](../UPGRADING.md), and each release adds the merged pull requests that change something for users to the packages' `CHANGELOG.md` files and to the GitHub Release.

## One version for the whole framework

Every `@marmeon/*` package, the command `marmeon` and `create-marmeon` are released together, always with the same version. The
packages name each other at exactly that version. A new app gets them that way, and you keep it so: upgrade them together, never
one alone. Two versions of a framework package in one app would bring two containers and two sets of tokens that do not know each
other.

Pin each framework package exactly, also one that only a package of someone else needs. A range such as `^1.4.0` lets an install
pick a newer version. That version pins the other framework packages exactly, so a second `@marmeon/core` comes in next to yours.
Packages you install often give their framework packages a range, and your exact versions decide what it resolves to ([ranges on
framework packages](package-publishing.md#ranges-on-framework-packages)).

## What a version promises

### From 1.0 on

Breaking changes come only in a major version, except for a [security hardening](#what-is-public-api). A feature to be
removed is [deprecated](#deprecations) first, in a minor version, and goes in the next major version, with its entry in the
upgrade guide. A minor version adds, a patch fixes; neither breaks. What is outside the [public API](#what-is-public-api) is outside
this promise, apart from one [type exception](#libraries-the-framework-builds-on) for Kysely. [Which versions get fixes](#which-versions-get-fixes) is a separate question.

Pin the exact version, as `create-marmeon` does.

A fix for an older line is published under the npm dist-tag `latest-<major>` (`latest-1`) and never moves `latest`. An app that
stays on that line gets it through `pnpm up "@marmeon/*" marmeon` when its range allows the version (`^1.0.0`), or installs it by
name (`pnpm add @marmeon/core@latest-1`, then the same for the other packages); an exact pin changes by hand.

### Before 1.0

Up to 0.4, Marmeon was at 0.x. A minor version, such as 0.3 to 0.4, could break, and every break has an entry in the
[upgrade guide](../UPGRADING.md); a patch never broke, except for a security hardening. 0.x gets no fixes any more: the way forward
is [Upgrading to 1.0.0 from 0.4.0](../UPGRADING.md#upgrading-to-100-from-040).

## Release candidates

A release candidate, `x.y.z-rc.N`, is a preview of the release `x.y.z`. It comes under the npm dist-tag `next` and never moves `latest`,
so an app only gets one when it asks: `pnpm add -E @marmeon/core@next`, and the same for every other framework package, all in the same version.
To start an app from a candidate, run `pnpm create marmeon@next my-app`; on the day a candidate appears, [pnpm installs an older version](installation.md#the-first-day-after-a-release) unless you let the framework through. A package added later takes the version of the app (`marmeon add redis`, or `pnpm add -E @marmeon/redis@<version of your app>`), not `next`, which may be newer than the app's.
[`marmeon check`](check.md#the-packages-check) finds a package that is not.

From the first candidate to its release, only bug fixes, documentation and internals change; the public API is the one the release
will have. The exception is a security hardening: it may come all the same and brings the next candidate. A hardening
leaves the version of the release as it is, and its entry in the [upgrade guide](../UPGRADING.md) comes with the release; one that
breaks an app carries the label `hardening`, not `breaking`. A candidate gets no fixes once its release has appeared: move to the
release with `latest`, because `next` may still point at the last candidate. Report a bug in the issues, and a vulnerability as the
[security policy](../SECURITY.md) describes.

## Which versions get fixes

The current major version gets fixes in its latest minor version. The previous major version still gets
**security fixes for 12 months** after the next major version is released, as patches on its last minor version, published under
the dist-tag `latest-<major>` like [any older line](#from-10-on).

0.x gets no fixes at all. It never had a support window, and the way forward is
[Upgrading to 1.0.0 from 0.4.0](../UPGRADING.md#upgrading-to-100-from-040).

| Version | Fixes | Security fixes |
|---|---|---|
| Current major | latest minor version | latest minor version |
| Previous major | no | 12 months after the next major is released |
| Older majors | no | no |
| 0.x | no | no |

The docs of every release line from 1.0 on stay at `https://marmeon.com/docs/<line>/` (`/docs/1.x/`), and the docs of the version you have installed
are in `node_modules/marmeon/docs/`.

The [security policy](../SECURITY.md) explains how to report a vulnerability.

## Supported platforms

A "major version" in this section means the next breaking release: a major version from 1.0 on, a minor version before.

### Node

Marmeon supports the LTS lines of Node from 26 on. Today that means Node 26.10 or newer (`engines` in every package). The rules
for changing it:

- A line is dropped only after its end of life, and only in a major version.
- Within a line, the minimum version rises in a minor version only for a security fix in Node.
- Supporting a new LTS line is a minor change.

### Operating systems

Linux and macOS. On Windows, use WSL 2. Supporting one more operating system is a minor change.

### TypeScript and ES modules

An app needs TypeScript 7 and the options of the starter's `tsconfig.json`: `erasableSyntaxOnly`, `verbatimModuleSyntax` and a
`lib` with `ESNext.Temporal`. The packages are ES modules only; there is no CommonJS build.

### Libraries the framework builds on

- **Peers**: React, React DOM, Vite, Vitest, the OpenTelemetry API, TanStack Table, and the drivers an app picks (`pg`, `mjml`, the
  AWS SDK). Supporting one more major version of a peer is a minor change; dropping a major version is a major change.
- **Kysely**: you write Kysely's builder through `@marmeon/database` and never import the `kysely` package. It is an exact
  dependency of the framework, not a peer. The shape of the builder (methods, `eb`, result types) is public API: a Kysely update
  that changes it comes only in a Marmeon major version, with an entry in the [upgrade guide](../UPGRADING.md). An update an app
  does not notice comes in a minor version, with a `Low` entry there. One exception: a type that Kysely corrects or
  tightens, while the query it builds stays the same, may change in a minor version, never in a patch. A column can become nullable
  where the database returns `null`, or a parameter can refuse a value it took before. Your app then runs as before, but `tsc` can report
  a new error. The [upgrade guide](../UPGRADING.md) lists each such type and what to write instead. Security fixes of Kysely are taken into every supported
  line. Which version that is: [database](database.md#kysely-and-its-version).
- **`@faire/mjml-react`**: the components of `@marmeon/react/mail` stand on it, in an exact version that is a dependency of
  `@marmeon/react`. You never install or import it. The promise covers the API of `@marmeon/react/mail`: the names of its components,
  their prop types, their checks and what `toMjml` returns. The library under them may be updated, forked or replaced in a minor
  version when an app notices nothing. See [mail](mail.md#the-library-under-the-components).

## What is public API

The promise of a version covers the public API. These are part of it:

- The exports of each package's entry points, `.` and the documented subpaths, types included.
- The contracts an app implements for authentication ([listed here](authentication.md#what-your-app-implements)): `SignInStore`,
  `PasswordResetTokenStore`, `AccessTokenStore` and `TwoFactorState` of `@marmeon/auth`, and `SessionStore` of `@marmeon/session`, are
  abstract classes your store extends. A member added later has a default, unless it is
  [security-relevant](authentication.md#security-relevant-members): that comes only as a security hardening or in a major
  version and never has a default. `UserProvider` and `Hasher` are interfaces: a security-relevant member is added the same way; any
  other member is optional.
- Other interfaces an app implements itself, such as the drivers of cache, queue and storage: a new required member is a break. An
  extension arrives as an optional member, or as an optional argument a driver may ignore.
- Interfaces your code is given but does not implement: `Disk`, `Storage`, `Broadcaster`, `HttpKernel`, `Prompt`, `Output`,
  `CommandInput`, `DevtoolsStore`, `JobContext`, `JobMiddlewareContext`, `GuardDefinition`, `GuardTwoFactorDefinition`,
  `GuardPasskeysDefinition`, `GuardAccessTokensDefinition`, `EffectiveGuardSettings`, `GuardSlot` and `TwoFactorGuardSlot`. A later
  release may add a member to them. A disk of your own implements `DiskDriver`.
  A later release may also add a member to an object that a service of the framework returns to your code, such as `SignIn` or
  `PasskeySummary`, or that the framework passes to a callback or a method of yours, such as `QueryEvent` or `MailMessage`. This does
  not hold for a type your own code builds for the framework, even when the framework returns or passes that type too: what you pass
  to it, and what a callback or a method of yours returns, such as `SignInRecord` (from a `SignInStore`), `Credentials` (from a
  `UserProvider`) or `OpenedFile` (from a `DiskDriver`). There a new required member is a break. Where another point of this list
  fixes a format or a shape, that point decides.
- A class you extend (`Repository`, `Controller` …) may gain members in a minor release. A member of your subclass
  with the same name may then need another name; the [upgrade guide](../UPGRADING.md) lists each such member with a `Low` line.
- The names and defaults of environment variables.
- The export condition `@marmeon/source`: its name and its meaning, as [a package in your app's workspace](package-workspace.md#a-package-in-your-apps-workspace)
  uses it. `@marmeon/vite` applies it to what it resolves in development and in tests, and in a build whose `NODE_OPTIONS` sets it. An
  installed `marmeon build` and `marmeon start` never add it themselves.
- The commands of `marmeon`, their flags and exit codes. A minor version may add a command. A command of your own with the same
  name then stops `marmeon build` and the start with K8 and needs another name; the [upgrade guide](../UPGRADING.md) lists each new
  command with a `Low` line. A name in your module's group, such as `notes:prune` (the default of `make:command`), does not meet one.
- The built-in driver names (`MAIL_DRIVER=smtp`, `CACHE_DRIVER=redis` …). A minor version may add one. A driver of your own provider
  with the same name then stops the start and needs another name; the [upgrade guide](../UPGRADING.md) lists each new built-in
  driver name with a `Low` line.
- The flags and exit codes of `create-marmeon` ([listed here](installation.md#options)). The files it writes are not: they follow the
  starter kit of its version, `marmeon-stubs.json` records where they came from, and the release notes name changes.
- The JSON body of an error: the keys `message` and `errors` (a field's dotted path, a list index as a number, to a list of
  messages); the status code of each error class (`ValidationError` 422, `HttpError` its status); and the error codes, the
  [server's](errors.md#server-error-codes) and the [browser's](errors.md#error-codes) `C` and `R` alike: a code keeps its meaning and
  never moves to another error, and an error may get a code later. The text of a message is not API.
- The documents `--json` prints, by their `format`.
- The place of the documentation of an installed version, `node_modules/marmeon/docs/`, and `docs/index.json` there (`format` 1: `version` and `sections` with each page's `slug`, `label`, `title` and `file`, relative to the package).
- The table schemas of the migrations the framework ships, the stubs and the `make:*` tables. The migrations the framework's packages ship, the starter kit's among them, are append-only: a released file never changes, and a change of a table is a new file ([tables](package-tables.md#tables)).
- `defineMigration`, `up(schema)` and the schema builder, including which plans they accept and what they create: a migration that ran keeps its meaning.
- The protocol between client and server: headers ([listed here](navigation.md#the-headers-of-the-protocol)) and the page object.
- Stored and wire formats: queue payloads, sessions, encrypted values, tokens, cookies, the record of migrations and the generated files, as
  [listed below](#stored-and-wire-formats).
- Translation keys, `@marmeon/react/styles.css` (its classes and custom properties) and the names of diagnostics channels and the
  shape of their messages.
- The span names and the attribute names `@marmeon/otel` records ([listed here](observability.md#what-it-records)): the
  `{method} {route}`, `send <job>`, `process <job>`, `schedule <task>`, `mail <Mailable>`, `notify <notification>`, `live refresh`
  and `render <View>` names (`<task>` is the [display name](scheduling.md#names)), the attributes under `marmeon.`, and the ones of OpenTelemetry's semantic conventions the framework sets
  (`http.*`, `url.*`, `db.*`, `messaging.*`, `error.type`, `deployment.environment.name`). Dashboards and alerts are built on them, so
  a rename or a removal is a break. A new attribute or a new value of one is not.
- The keys of a table's state in the URL ([listed here](tables.md#the-url-is-strict)): `sort` (a column alias, `-` for descending),
  `page` or `cursor`, `per_page`, `search` and `filter[<name>]` (a day range as `YYYY-MM-DD..YYYY-MM-DD`), each with the table's
  prefix (`members_sort`). People bookmark and share these URLs. A key does not change its name or its meaning, and a value that
  was valid stays valid.
- The field names of the JSON log line ([listed here](logging.md#the-fields-of-a-json-line)): `level`, `time`, `msg`, `appEnv`,
  `requestId`, `job`, `jobId`, `attempt`, `task`, `trace_id`, `span_id`, `trace_flags` and `err` with its `type`, `message` and `stack`, for an error the app logs as `{ err: error }`. The fields the framework writes for its own errors (`exception`, `stack` and sometimes `message`) are not part of this set yet. Log
  shippers parse them, so the name and the meaning of a field stay; a new field is not a break. The text of a message is not part of it.
- The health endpoints ([health.md](health.md#liveness-and-readiness)): the path `SERVER_HEALTH_PATH` names and `/ready` below it,
  their status codes (`200`, `503`), and the `status` of `/up/ready`: `ok`, `failing` or `draining`. The details a check adds
  in development are not part of it.
- The framework's data attributes that [Styling state](styling.md#styling-state) lists, plus `data-marmeon-failure` and the progress
  bar's `data-marmeon-progress`, and the custom properties an app sets on `:root`: the three `--marmeon-progress-*` and the four
  `--marmeon-failure-*` ([the framework's look](styling.md#the-frameworks-look)). A stylesheet selects on them. A new attribute or a
  new value of one is not a break. Any other `data-marmeon-*` attribute the components render is internal.
- The entry types of `@marmeon/devtools`: a field may come to an entry, and in 1.x none is renamed or removed.

Not part of it are `./internal` subpaths, anything marked `@internal` or [experimental](#experimental), a command marked `static hidden` (the snapshot lists those apart as "Hidden commands (not API)") except `serve`, which `marmeon start` runs, and the wording of messages and logs.
The JSON API of the [devtools](devtools.md#for-other-tools) is covered through its `version`: the answer of
`/_marmeon/devtools/api` names the version of the API, and a tool reads the other answers by it. The routes and the envelopes of the
answers change only together with a new `version`; the entries inside them follow the rule of their types above. The devtools exist only in development.

The same list decides, already in 0.x, whether a pull request is a `breaking` one, or a `hardening` one when it is a security hardening.

> [!WARNING]
> **Security hardening.** A security hardening may break in a minor or a patch version. It then has an entry of its own in the
> [upgrade guide](../UPGRADING.md). The release notes list it under "Security hardening", and its entry stands under "Security
> hardening" in that release's section of the upgrade guide. A vulnerability fix that changes nothing an app relies on is a
> plain fix. Leaving a vulnerability open to keep an API protects nobody.

### Stored and wire formats

Anything that outlives a process or travels between two of them is a format: a record in a queue, a session in its store, a cookie,
a header between a tab and a server, a file the framework generates. Each carries a mark in a fixed place, and the meaning of that
mark never changes. A reader knows a set of versions, today one per format, and treats data by that set:

- **Newer than it knows:** it leaves the data alone. A newer process may be running, and what it wrote is not for an older one to
  overwrite, delete or guess at. The reader refuses, or treats the request as one without the data. Two things end such data
  all the same: a worker lets a record it cannot read fail after six hours, which takes it out of the queue, and a sign-in or sign-out
  on an older node ends the newer session of that request.
- **Older than it supports, or without a mark:** it never interprets the data. What a migration can carry over, `marmeon migrate` carries
  over (the framework's tables). Everything else counts as missing: a session starts anew, a cookie is not
  read, a job fails with its reason and stays readable in the failed jobs.

A reader never guesses and never falls back to a default.

| Format | Mark | A newer version is | An older one, or none, is |
| --- | --- | --- | --- |
| [Page protocol](navigation.md#a-tab-of-another-protocol-version) | the header `x-marmeon: 1` on every request of the client | answered with `409` before routing, whatever the method | the same: an old tab sends `true`, or nothing |
| Page object and region object (JSON) | none; new fields are optional | carried along; without `component`, `props` and `url` it is no page | read as they are |
| [Live stream](realtime.md#a-stream-of-another-version) | `v=1` in the query of `GET /_marmeon/live`; the frames are frozen with it; the message between nodes (over Redis, and in the `live_hints` table) carries `"v":1` | answered with `204` and no stream, so the browser stops reconnecting; the tab asks again every 30 s until its next visit reloads it | the same: a tab of the release before sends no `v` |
| [Job record](queues.md#deploying-while-jobs-wait) | `v` in the payload (1; 2 for a record of a batch or a flow and every record of a chain that holds one) | put back untouched until a worker reads it; after six hours it fails and leaves the queue | failed at once with the reason, never run |
| [Batch](queues.md#drivers) | `v` (1): in `job_batches.options` for the `database` queue; for Redis, the hash `queues-batch:<id>` carries the field `v` | a reader refuses it and writes nothing, and a prune leaves the batch alone; a job of it that ran is recorded in the failed jobs and counts once it is retried. The steps of the worker (the read of the state, `ack` and `fail` with a settlement, `job.batch.cancelled()`) throw a `BatchRefusedError`, which is no `QueueError`; `findBatch()`, `job.batch.get()`, `cancelBatch()` and `add()` throw a `QueueError` | refused the same way, also when `v` is missing |
| [Job result](queues.md#job-results) | `v` in the envelope the queue's store keeps | not read: `queue.result()` resolves with `undefined` | not read: the same |
| [Queued listener](events.md#queued-listeners) | the listener's `static listener` name, within its event | put back like an unknown job | failed like any record without a version |
| [Session](session.md#what-a-session-stores) | `_v` in the payload | the request is a guest's; the stored session stays as it is | dropped, a new session starts |
| [Session and remember-me cookies](session.md#the-__host--prefix) | the name, with `__Host-` when cookies are `Secure` | n/a | a cookie under another name is never read |
| [`XSRF-TOKEN` cookie](csrf.md#the-token) | the name; the value is the session's CSRF token, unencrypted, and `xsrfToken()` of `@marmeon/http/client` reads it | n/a | a request of the client core without the cookie sends no token, and a write that needs one fails with `419`; a `<Form>` without JavaScript sends `_token` from the page data |
| [Record of migrations](migrations.md#how-the-migrator-keeps-track) | the columns of `migrations` (and of `migration_lock`, and on MySQL of `migration_interruption`) | `migrate` refuses; every query on the connection fails and `/up/ready` is red | `migrate` adds `checksum` and records each file as it is then; until it ran, every query fails (D2) and `/up/ready` is red |
| [Encrypted values](encryption.md#what-the-key-protects) | a version byte, and a context per use (`cookie:<name>`, `session:<key>`, `queue:v1:<job>` for a job record of version 1, `queue:v2:<job>:<job id>` for version 2, whose payload is bound to the record's own id; `queue-result:v1:<job>:<id>` for a job result) | `DecryptError` | `DecryptError` |
| [API tokens](api-tokens.md#the-token-format) | the prefix, and a hash under its own domain | not a token: 401, like an unknown one | no longer valid: 401, like an unknown one |
| [Link tokens](urls.md#a-link-that-is-used-once) (`linkToken()`) | the hash: SHA-256, in hex, of `marmeon.link-token.v1`, a NUL character and the token | a token is found by the hash of the release that made it | a hash of another scheme is not found, like an unknown token (see [moving from a hash of your own](urls.md#moving-from-a-hash-of-your-own)) |
| [Generated types](queries.md#table-types) (`bootstrap/routes.ts`: 1, `bootstrap/database.d.ts`: 3) | `// @marmeon-format <n>` on the third line | `--check` fails with "update `@marmeon/*`"; no command overwrites it | `--check` says another version wrote it; regenerate |
| [Copied files](starter-kit.md#what-the-auth-module-holds) (`marmeon-stubs.json`) | `format` in the file | `make:auth` and `publish` stop and write nothing; a `make:*-table` command copies its migrations and leaves the file as it is, with a warning when your `package.json` lists the package; the check reports it as soon as a direct dependency declares migrations | `make:auth` and `publish` stop and write nothing; a `make:*-table` command copies its migrations and leaves the file as it is, with a warning when your `package.json` lists the package: there is no older version |
| [Schema projection](migrations.md#what-the-migrations-describe) (`.marmeon/schema.json`) | `format` in the file, and the version of `@marmeon/database` | computed again and written over: the file is a cache | computed again and written over |
| [Injection lists and island marks](container.md#where-the-lists-come-from) (`.marmeon/injections.json`: 2) | `format` in the file | every module is analysed at start, as without a build, and the start says the artifacts are missing; the file stays as it is | the same: a version 1 file is not read |
| [The block of `AGENTS.md`](agents.md#the-marks) | `<!-- marmeon:begin v1 -->` and `<!-- marmeon:end -->`, each on a line of its own | `agents:sync` refuses and writes nothing | the text between the marks is replaced; without marks the block is appended |
| [Skills of the framework](agents.md#what-the-command-owns) (`SKILL.md`) | `marmeon-skill: "1"` under `metadata:` in the front matter | `agents:install` refuses and asks you to update marmeon | `agents:install` refuses and writes nothing: the file is the app's |
| [The server in `.mcp.json`](agents.md#what-the-command-owns) | `mcpServers.marmeon`: `command` and `args` | n/a: the entry is replaced, and the command says so | n/a |
| [`--json` of a command](console.md) | `format`, the first key | n/a: the command prints its newest | n/a |
| [Results of `marmeon mcp`'s tools](mcp.md#tools) | `format`, the first key of the document; the tool names and input schemas | n/a: the server answers in its newest | n/a |
| [MCP endpoints](mcp-endpoints.md#protocol-versions) | the revision of the protocol: `MCP-Protocol-Version` and `_meta` of every request | `400` with `-32022`; `supported` lists the revision named in `_meta`, or both eras when `_meta` names none | the 2025 revisions are served without sessions; a request that names no version in `_meta` is `400` with `-32022`, unless it is `initialize` or its header names a 2025 revision |

Some formats have no version of their own and are kept stable another way:

- **Signed URLs, upload tokens and live tokens** are tied to `APP_KEY` through a key derived per purpose (`marmeon:<purpose>`, so a
  signature is never also a cookie or session key). A change of the form arrives as a new parameter or a new derivation, so an old
  link or token fails closed. Links in mails live long, so a signed URL only ever grows. An upload token starts with `tu_`, which
  serves as its version.
- **Messages between nodes** (live updates over Redis, the tab sync) carry a `kind` or a `v`. A reader drops a message it does not
  know. Such a message never carries data: it tells a tab to ask the server, which answers through the route and its authorisation.
- **The envelopes of cache entries and the values the framework stores in them** have no mark and are frozen: the file store's
  `{ value, expires }`, the rows of the `cache` and `cache_locks` tables, and the Redis value, a JSON text with a millisecond expiry
  (`PX`). So are the values the framework puts there itself, such as a rate limiter's counter (a whole number), the marker of
  `job.once` (`1`), the restart signal of `queue:restart` (`queue:restart`, epoch milliseconds, no expiry), the paused queues of `queue:pause` (`queue:paused:<connection>`, a JSON list of queue names, no expiry), and the scheduler's last tick (`schedule:last-tick` for tasks that run on one server and `schedule:last-tick:<host>` for the others, each the start of the minute in epoch milliseconds). Two nodes of a rolling deploy read each other's entries. A change of one arrives as a new key name, never as
  a new meaning under the old one.
- **Pagination cursors** carry no mark: the values of the last row as JSON, encrypted with `APP_KEY` under a context that names the
  list's order (and its `name`, when given). A cursor stays valid while the key that made it is `APP_KEY` or in `APP_PREVIOUS_KEYS`
  and the list's order stays the same; its payload is frozen, and one that no longer decrypts or fits answers 400.
- **CSV exports** of a [table](tables.md#exports) are frozen: a byte order mark, every field quoted, lines ended by CRLF. The header
  row is each column's `label`, or its name, in the order of the definition. A time the database returns as a date is written as ISO 8601 in UTC, and a time stored as text as it is stored; a boolean as
  `true` or `false`, an object as JSON, and a text that starts like a formula (`=`, `+`, `-`, `@`, a tab, a carriage return or a line feed, also behind spaces or invisible characters, or in full width) gets a `'` in front (a plain decimal such as `-12.50` is
  no formula). The file is named `<name>-YYYY-MM-DD.csv`, the day being the UTC day. A new form of a cell arrives with a new kind of column, never as a new
  meaning of an old one; `csv/v1.csv` holds the form. The table's cursor is a pagination cursor under the context `table:<name>`.
- **`history.state`** holds the URL, component, a key and the scroll position. An entry that does not match loads from the server.
- **The names of keys** in the cache and the lock store (`limiter:…`, `queue:unique:…`, `queue:once-lock:…`, `queue:rate:…`, `queue:exceptions:…`, `queue:limit:…`, `queue:pause-lock:…`, the scheduler's locks) and the names of
  [encryption contexts](encryption.md#what-the-key-protects) are format: two nodes must agree on them. A release that renames one
  does so with the same care as a renamed column.

Fixtures sit under `__fixtures__/formats/`, one per version: the page and region object, the job record, the Redis member, queued
listeners, mails, notifications, chat messages and search sync jobs, job results, the session payload, the pagination cursor, the CSV export, the record of migrations, the encrypted value, API tokens, the live stream, its query and the messages between nodes, the manifest of copied files and the `--json` documents. A test reads each
directory with the current code. A pull request that changes or deletes a fixture is a `breaking` one (a `hardening` one for a security hardening). [Changing a stored or wire format](../CONTRIBUTING.md#changing-a-stored-or-wire-format)
says how a format moves on.

From 1.0 on, every change of a format ships so that a rolling deploy works: the release that first writes version N is one whose
readers already read N, and a table is not renamed in place but created anew, written twice and dropped over two releases. The
upgrade to the first release that marks these formats is the exception, and cannot be rolling: [the upgrade that stops every
process](deployment.md#the-upgrade-that-stops-every-process) lists what to do and what it costs.

### Experimental

Experimental means: it can change or go away in any minor version, without an entry in the [upgrade guide](../UPGRADING.md). It
is still listed in the package's `api.md`, under **Experimental**, so a change shows in the pull request's diff, but the
`breaking` label is not required for it. Build on it only when you can follow the releases. In this release, these are experimental:

- `@marmeon/database/query`: the query builder with columns as values ([query builder](query-builder.md)).
- `@marmeon/react/testing`: the provider for component tests ([testing pages](testing-pages.md#components-that-use-the-router)).

### When a union grows

A new member of a union, such as a string value, a field of an event like `via`, or a message of a diagnostics channel, is a
minor change. It ships as an ordinary `feature`, and the title of its pull request names the new member (for example "Add
'magic-link' to SignInVia"), so the release notes show it.

The exception is the `err` kinds of the [results the framework returns](errors.md#results-the-framework-returns). They are
closed: a new kind comes only with a new method, so an exhaustive `switch` with `satisfies never` compiles across minor versions.

Everywhere else, handle a value you do not know in a `default` branch. Here `event` is a `SignedIn` event:

```ts
switch (event.via) {
  case 'attempt':
    return 'password';
  case 'passkey':
    return 'passkey';
  case 'remember':
    return 'cookie';
  default:
    return 'other';
}
```

### Deprecations

What is removed is deprecated first, in a minor version: marked `@deprecated` in its types, with the replacement and a link to
the docs, and warned about once per process as soon as it is used, **only** when `NODE_ENV` is `development` or `test`. On the server,
the warning is a Node `DeprecationWarning`: `node --no-deprecation` turns it off, and `node --throw-deprecation` turns it into
an error; in the browser it goes to the console. It is removed at the earliest in the next breaking release (a major version from 1.0
on, a minor before); its `@deprecated` tag says which one (from 1.0 on, `Removed in 2.0` and the like, never a minor). The removal has an entry in the [upgrade guide](../UPGRADING.md).
[Package development](package-publishing.md#deprecating-an-api) shows how a package deprecates an API.

## A broken release

A release is never taken back from npm. A broken one is deprecated there, with the version to use instead, and the next patch
fixes it. What the release workflow publishes is staged first and goes public only after a maintainer approves it with two-factor
authentication, and it carries npm provenance, so you can check where it was built. A package's very first version has to be
published by hand, before trusted publishing can be set up for it. The
[contribution guide](../CONTRIBUTING.md#pull-requests-and-releases) describes the process.

## The first day after a release

pnpm 12 holds back any package version younger than its `minimumReleaseAge`, one day by default. This protects you
from a package that is pulled again soon after it appears. For a day after a Marmeon release, `pnpm up --latest` and
`pnpm create marmeon` install the previous release without a message. A new exact version you wrote into `package.json` yourself
installs all the same under the default setting: pnpm prints that it added the package to `minimumReleaseAgeExclude` in
`pnpm-workspace.yaml` and writes it there. Only where `minimumReleaseAge` is set explicitly (the app's `pnpm-workspace.yaml`, your global config or a variable) is the install asked in a terminal, and
without one the install fails with "within the minimumReleaseAge cutoff". Check the versions in `package.json` (`marmeon` and the `@marmeon/*` packages) after an upgrade; a mix of two
releases is what [`marmeon check`](check.md#the-packages-check) reports.

Wait a day, or let only the framework through for this one command:

```sh
pnpm_config_minimum_release_age_exclude='["@marmeon/*","marmeon","create-marmeon"]' pnpm up --latest "@marmeon/*" marmeon
```

The variable changes nothing else, and only this command sees it. npm has no such delay.

[`marmeon upgrade`](#how-to-upgrade) passes exact versions (`pnpm add --save-exact --save-prod @marmeon/core@1.2.0 …`), so it installs as a version you
wrote yourself does, pnpm's note about `minimumReleaseAgeExclude` included. It never sets `minimumReleaseAge`, an exclusion or any flag that changes the
release-age delay, and it leaves standard input to pnpm, so a question about an explicit `minimumReleaseAge` reaches you at a terminal. Without a
terminal that install fails, and `upgrade` puts `package.json`, the lockfile and `pnpm-workspace.yaml` back. When the install leaves another
version than the one asked for, or the packages are not in one version, `upgrade` puts the files back and stops with what it found, before
it prints the guide or generates anything.

## How to upgrade

1. Run `pnpm marmeon upgrade` (`npx marmeon upgrade` with npm). It moves every `marmeon` and `@marmeon/*` package your app lists to the
   `latest` version at once, prints the entries of the [upgrade guide](../UPGRADING.md) between your version and the new one, and runs
   `route:types` and, when the app has `@marmeon/database`, `db:types` with the new version. Then read those entries: they are sorted
   by impact, and each says how likely it touches your app.
   - `--to=<version>` moves to that exact version, `--to=<tag>` (such as `next`) to the version a dist-tag names. `--dry-run` prints
     what it would run and changes nothing. `--json` prints [one document](console.md#machine-readable-output) and never asks a question.
     Its keys are `format`, `dryRun`, `packageManager`, `from`, `to`, `breaking`, `packages`, `commands`, `guide` (the sections of the guide
     with their entries), `generated` (the generators that ran, each with its exit code, 0) and `warnings`. `guide` and `generated` are `null`
     with `--dry-run` and when nothing needs to move; `guide` is also `null` when the guide could not be read, and `warnings` says why.
   - At a terminal, `upgrade` shows what it will move and asks once before it installs, unless you pass `--json`. A move to another major
     version (or, below 1.0, another minor) may break your app: without a terminal, and with `--json`, it stops unless you name the exact
     version with `--to=<exact version>`.
   - It saves exact versions, installs through your package manager with the arguments it checked, and never lifts
     [`minimumReleaseAge`](#the-first-day-after-a-release). It does not downgrade. Until the installed packages pass its check (they
     must all be in the version it asked for), a stop (a failed install, a failed check, Ctrl-C) puts `package.json`, the lockfile and `pnpm-workspace.yaml` back as they were, and it tells you to run
     `pnpm install` (or `npm install`) to make `node_modules` match. After that check the files keep the new version, whatever happens to
     `route:types` or `db:types`: `upgrade` then names the generator to run again and exits with 1.
     A Ctrl-C at the terminal reaches pnpm and `upgrade` together. A SIGTERM sent to `upgrade` alone while pnpm asks you a question stops pnpm only,
     and a lifecycle script it started may outlive it.
   - It stops before it changes anything when the framework packages are not in one installed version (`--to=<exact version>` repairs
     that; a tag does not), when `marmeon` is not listed, when `package.json` pins a framework package above the target, when a framework package is listed only as a peer, with a `workspace:`, `file:`,
     `link:`, `catalog:` or `npm:` spec or a git URL, or under an override or a patch, when the app is part of a workspace, has no
     lockfile or two lockfiles of different package managers, or uses yarn, bun or another package manager than pnpm or npm.
2. Run `marmeon doctor`, your tests, and `pnpm marmeon build`. Type errors point to most of what changed.
3. Deploy as usual. An entry says so when a change needs a migration or signs users out. The [deployment](deployment.md) page
   covers the rest.

Where `upgrade` stops, do it by hand: read the section of the new version in the [upgrade guide](../UPGRADING.md), move every
framework package to the new version at once ([the first day after a release](#the-first-day-after-a-release) has a catch), install,
and run `marmeon route:types` and `marmeon db:types`.
