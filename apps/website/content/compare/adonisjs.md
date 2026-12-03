# Marmeon vs AdonisJS

Marmeon is a TypeScript framework with [React pages](../../../../docs/pages.md#introduction) that brings the pieces of a backend as one set: [routes and controllers](../../../../docs/controllers.md#introduction), [validation](../../../../docs/validation.md#introduction), [policies](../../../../docs/authorization.md#introduction), [sign-in](../../../../docs/authentication.md#introduction), a [database](../../../../docs/database.md#introduction), [jobs](../../../../docs/queues.md#introduction), [a scheduler](../../../../docs/scheduling.md#introduction) and [mail](../../../../docs/mail.md#introduction), in one codebase. AdonisJS is its closest relative: a backend-first TypeScript framework whose first-party packages cover the same pieces. The differences that matter most are the data layer, the front end and what ships in the open-source guides: AdonisJS pairs the Lucid ORM with Edge templates or Inertia pages, and Marmeon pairs Kysely with React pages that take their types from the controller, with no decorators.

## What each is

Marmeon is a framework for web apps and APIs. Your routes, controllers, policies and views are TypeScript that runs [directly on Node.js 26.10 or newer](../../../../docs/installation.md#requirements), and [types run from the database column to the form error](../../../../docs/why-marmeon.md#what-it-stands-for). A module keeps its [routes in a routes file](../../../../docs/routing.md#route-files), and the app runs as [a Node process](../../../../docs/deployment.md#roles-and-processes).

AdonisJS describes itself as a backend-first, type-safe framework for building web applications with Node.js and TypeScript. Each application is written in TypeScript, runs in ESM mode and, according to its introduction, offers end-to-end type safety across the entire stack. It has been in active development since 2015 and is maintained by its creator full-time, with support from the core team. Its documentation calls it deeply opinionated about the backend and deliberately flexible about the front end: you can use its Edge templating engine, Inertia with React or Vue, or no view layer at all.

## At a glance

| | Marmeon | AdonisJS |
| --- | --- | --- |
| Runtime | [Node.js 26.10 or newer](../../../../docs/installation.md#requirements) | Node.js 24 or newer, as of 7.7.2 |
| Dependencies | [Constructor injection from generated lists, without decorators](../../../../docs/container.md#introduction) | An IoC container, with TypeScript decorators for dependency injection |
| Routing | [Routes declared in each module's routes file](../../../../docs/routing.md#route-files) | Routes defined in one routes file with the router service |
| Pages | [React components, rendered on the server and hydrated](../../../../docs/pages.md#server-rendering) | Edge templates, or Inertia with React or Vue and optional server rendering |
| Validation | [Validation rules on a route's request](../../../../docs/validation.md#introduction) | VineJS validation at the controller level |
| Database | [Kysely](../../../../docs/database.md#introduction), with SQLite, Postgres or [MySQL 8.4 or newer](../../../../docs/database.md#mysql) | Lucid, an Active Record ORM built on Knex, with MySQL, PostgreSQL, SQLite, MSSQL and Turso |
| Sign-in | [Passwords](../../../../docs/authentication.md#signing-in), [passkeys](../../../../docs/passkeys.md#passwordless-sign-in) and [two-factor](../../../../docs/two-factor-authentication.md#introduction) | Session and access-token guards; registration and password recovery are outside its scope |
| Authorization | [Policies in TypeScript](../../../../docs/authorization.md#writing-policies), and [every route decides](../../../../docs/authorization.md#every-route-decides) | Bouncer abilities and policies |
| Jobs | [Queues with a database or Redis driver](../../../../docs/queues.md#drivers) | An experimental queue package with Redis, database and sync adapters |
| Mail | [Mail classes over SMTP, Postmark or Resend, queued to a worker](../../../../docs/mail.md#sending-mails) | Mail classes over several transports, with queued mail on an in-memory queue by default |

## How they differ

### The data layer

AdonisJS ships Lucid, an Active Record ORM built on Knex, with models, migrations, seeders and factories, and with support for MySQL, PostgreSQL, Turso, SQLite and MSSQL.

Marmeon talks to the database through [Kysely, a query builder that knows every table and column of your app as a type](../../../../docs/database.md#introduction), and reads and writes rows through [repositories](../../../../docs/queries.md#repositories). [Migrations](../../../../docs/migrations.md#introduction) are the history of the schema, and your table types are generated from them. A new app runs on SQLite, and Postgres works once you install its driver. [MySQL 8.4 or newer](../../../../docs/database.md#mysql) works with the mysql2 driver, and its [migrations](../../../../docs/migrations.md#mysql) and [row writes](../../../../docs/queries.md#writing-on-mysql) differ.

### Pages and the front end

AdonisJS leaves the front end open. Its Hypermedia stack renders HTML with Edge, its Inertia stack uses React or Vue, and server rendering for Inertia pages is optional. Its documentation says that Inertia props are typed through transformers, and it offers a type-safe HTTP client for calls from the front end to the backend.

Marmeon has one page model. A page is [a React component in a module's views folder](../../../../docs/pages.md#introduction), a controller hands it its props, and [the page takes their types from the controller](../../../../docs/pages.md#props). [Every page renders on the server first](../../../../docs/pages.md#server-rendering), and [forms take their fields from the route's validation schema](../../../../docs/forms.md#fields-and-errors), so one set of types runs from the database column to the form error.

### Decorators

AdonisJS documents that it uses TypeScript's experimentalDecorators and emitDecoratorMetadata options to enable dependency injection.

Marmeon uses no decorators. A class [asks for its dependencies in its constructor](../../../../docs/container.md#constructor-injection), and [a loader writes the injection lists](../../../../docs/container.md#where-the-lists-come-from) from the constructor's types.

### Accounts and sign-in

The AdonisJS authentication guide covers authenticating HTTP requests, with a session guard and an access-token guard. It lists user registration, email verification, account activation, password recovery and email updates as outside its scope, and a tip on the same page points to AdonisJS Kit for flows for registration, email verification, password recovery and profile management. The Kit's feature packs, which come with the paid AdonisJS Plus membership, list two-factor authentication and passkeys.

Marmeon brings these flows in the framework. [Email verification](../../../../docs/verification.md#introduction), [password reset](../../../../docs/passwords.md#introduction), [passkeys](../../../../docs/passkeys.md#introduction) and [two-factor authentication](../../../../docs/two-factor-authentication.md#introduction) are documented pages of the framework, and [the starter kit](../../../../docs/starter-kit.md#introduction) writes registration, password reset, address confirmation, two-factor authentication, passkeys and API tokens into a new app as source code.

### Jobs, schedules and mail

AdonisJS has a first-party queue package with jobs as classes, a separate worker, retries with backoff and recurring schedules. Its documentation marks the package as experimental: its API may change between minor releases until it reaches a stable version. Its mail guide says that, by default, the mail messenger uses an in-memory queue, so queued emails are lost if the process ends before they are sent, and it advises a persistent queue for production.

Marmeon's queue has [a database driver, a Redis driver and a synchronous driver](../../../../docs/queues.md#drivers), and [says what it promises](../../../../docs/queues.md#what-the-queue-promises): a job runs at least once, and a job that sets its `tries` is [retried after its `backoff`](../../../../docs/queues.md#retries-and-failures). [A scheduler](../../../../docs/scheduling.md#introduction) runs tasks on a clock and [catches up a run it missed](../../../../docs/scheduling.md#missed-runs). A mail that a request queues [is sent by a worker](../../../../docs/mail.md#sending-mails) through the same queue.

### Real-time

AdonisJS has Transmit, a Server-Sent Events module with channels that you can protect with authorization callbacks. Marmeon pushes [hints over Server-Sent Events](../../../../docs/realtime.md#introduction) to followers of a channel, with [authorization of who may follow](../../../../docs/realtime.md#who-may-follow-a-channel).

## When Marmeon is the better choice

- You want registration, email verification and password reset in the framework. The AdonisJS authentication guide lists them as outside its scope, and Marmeon documents [email verification](../../../../docs/verification.md#introduction) and [password reset](../../../../docs/passwords.md#introduction), with [a starter kit](../../../../docs/starter-kit.md#introduction) that writes the pages.
- You want passkeys and two-factor sign-in without a paid membership. AdonisJS offers them in its Plus membership, and Marmeon ships [passkeys](../../../../docs/passkeys.md#introduction) and [two-factor authentication](../../../../docs/two-factor-authentication.md#introduction) in the framework.
- You want a queue that does not mark itself experimental and a scheduler to go with it. Marmeon documents [what the queue promises](../../../../docs/queues.md#what-the-queue-promises), [retries and failures](../../../../docs/queues.md#retries-and-failures), [unique jobs](../../../../docs/queues.md#unique-jobs) and [missed runs of a schedule](../../../../docs/scheduling.md#missed-runs).
- You want queued mail to survive a restart. AdonisJS sends queued mail through an in-memory queue by default, while Marmeon's [mailer queues the mail on a job queue that a worker runs](../../../../docs/mail.md#sending-mails), with [a database or Redis driver](../../../../docs/queues.md#drivers).
- You want no decorators. AdonisJS uses decorators for dependency injection, and Marmeon [injects constructor arguments from generated lists](../../../../docs/container.md#constructor-injection).
- You want one type from the table column to the form error. Marmeon's [table types](../../../../docs/queries.md#table-types), [route validation](../../../../docs/validation.md#from-schema-to-handler), [page props](../../../../docs/pages.md#props) and [form fields](../../../../docs/forms.md#fields-and-errors) share one set of types, and every page [renders on the server first](../../../../docs/pages.md#server-rendering).
- You want more in the same set. Marmeon ships [notifications across mail, the app, live updates and chat](../../../../docs/notifications.md#introduction), [full-text search](../../../../docs/full-text-search.md#introduction) and [verified webhooks](../../../../docs/webhooks.md#introduction).

## When AdonisJS is the better choice

- You need SQL Server or libSQL as your app's database. Lucid supports both, and Marmeon's [database layer](../../../../docs/database.md#configuration) does not.
- You need an OAuth 2.1 authorization server for other apps, command-line tools or AI agents. AdonisJS has a package for it, and Marmeon's [OAuth package](../../../../docs/oauth.md#introduction) is the client side, for signing users in with a provider.
- You already have a front end in Edge templates or in Inertia pages of another UI library. AdonisJS supports both, and Marmeon's pages are [React components](../../../../docs/pages.md#introduction).

## Moving from AdonisJS

- **Routes and controllers.** The routes file becomes [routes in each module's routes file](../../../../docs/routing.md#route-files), and controllers become [classes with `handle()`](../../../../docs/controllers.md#introduction).
- **Models and migrations.** Lucid models become [Kysely tables and repositories](../../../../docs/queries.md#repositories), migrations become [Marmeon migrations](../../../../docs/migrations.md#introduction), and seeders and factories become [seeders and factories](../../../../docs/seeding.md#introduction). A MySQL database can stay, and [migrations run on it](../../../../docs/migrations.md#mysql). A SQL Server or libSQL database has no counterpart.
- **Validators.** VineJS validators become [validation rules](../../../../docs/validation.md#introduction) on the route's request.
- **Auth.** The session and access-token guards become [sign-in](../../../../docs/authentication.md#introduction) and [API tokens](../../../../docs/api-tokens.md#introduction), and social sign-in becomes [OAuth providers](../../../../docs/oauth.md#the-built-in-providers).
- **Bouncer.** Abilities and policies become [policies](../../../../docs/authorization.md#writing-policies).
- **Templates and Inertia pages.** Edge templates and Inertia pages become [React pages](../../../../docs/pages.md#introduction).
- **Mail and files.** Mail classes become [Marmeon mail classes](../../../../docs/mail.md#writing-mails), and Drive disks become [disks](../../../../docs/storage.md#introduction).
- **Queues and schedules.** Jobs become [job classes](../../../../docs/queues.md#writing-jobs), and recurring jobs become [tasks in a schedule](../../../../docs/scheduling.md#defining-tasks).
- **Real-time.** Transmit channels become [channels and hints](../../../../docs/realtime.md#introduction).
- **Tests.** The test doubles for mail, files, events and time become [Marmeon's fakes](../../../../docs/fakes.md#introduction) and [a clock you can move](../../../../docs/time.md#moving-the-clock).

## Sources

- [Introduction](https://docs.adonisjs.com/introduction)
- [Pick your path](https://docs.adonisjs.com/stacks-and-starter-kits)
- [Installation](https://docs.adonisjs.com/installation)
- [Folder structure](https://docs.adonisjs.com/folder-structure)
- [Routing](https://docs.adonisjs.com/guides/basics/routing)
- [Validation](https://docs.adonisjs.com/guides/basics/validation)
- [EdgeJS](https://docs.adonisjs.com/guides/frontend/edgejs)
- [Inertia](https://docs.adonisjs.com/guides/frontend/inertia)
- [Type-safe API client](https://docs.adonisjs.com/guides/frontend/api-client)
- [SQL ORM (Lucid)](https://docs.adonisjs.com/guides/database/lucid)
- [Authentication](https://docs.adonisjs.com/guides/auth/introduction)
- [Authorization](https://docs.adonisjs.com/guides/auth/authorization)
- [Social authentication](https://docs.adonisjs.com/guides/auth/social-authentication)
- [OAuth server](https://docs.adonisjs.com/guides/oauth-server/introduction)
- [Mail](https://docs.adonisjs.com/guides/digging-deeper/mail)
- [Drive](https://docs.adonisjs.com/guides/digging-deeper/drive)
- [Dependency injection](https://docs.adonisjs.com/guides/concepts/dependency-injection)
- [Queues](https://docs.adonisjs.com/guides/digging-deeper/queues)
- [Transmit (Server-Sent Events)](https://docs.adonisjs.com/guides/digging-deeper/server-sent-events)
- [Test doubles](https://docs.adonisjs.com/guides/testing/test-doubles)
- [AdonisJS Plus feature packs](https://plus.adonisjs.com/kit)
- [GitHub release v7.7.2](https://github.com/adonisjs/core/releases/tag/v7.7.2)
- [@adonisjs/core on npm](https://www.npmjs.com/package/@adonisjs/core)
- [@adonisjs/queue on npm](https://www.npmjs.com/package/@adonisjs/queue)
