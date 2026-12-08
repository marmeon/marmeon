# Marmeon vs NestJS

Marmeon is a TypeScript framework with [React pages](../../../../docs/pages.md#introduction) that brings the pieces of a backend as one set: [routes and controllers](../../../../docs/controllers.md#introduction), [validation](../../../../docs/validation.md#introduction), [policies](../../../../docs/authorization.md#introduction), [sign-in](../../../../docs/authentication.md#introduction), a [database](../../../../docs/database.md#introduction), [jobs](../../../../docs/queues.md#introduction), [a scheduler](../../../../docs/scheduling.md#introduction) and [mail](../../../../docs/mail.md#introduction), in one codebase. NestJS is a Node.js server framework that calls itself batteries-included, with first-party packages for most of the same pieces. The difference that matters most is how the code is wired and what faces the browser: NestJS uses decorators and modules for a backend that usually pairs with a separate front end, and Marmeon injects constructor arguments from generated lists, with no decorators, and includes the pages.

## What each is

Marmeon is a framework for web apps and APIs. Your routes, controllers, policies and views are TypeScript that runs [directly on Node.js 26.10 or newer](../../../../docs/installation.md#requirements), and [types run from the database column to the form error](../../../../docs/why-marmeon.md#what-it-stands-for). A module keeps its [routes in a routes file](../../../../docs/routing.md#route-files), and the app runs as [a Node process](../../../../docs/deployment.md#roles-and-processes).

NestJS describes itself as a framework for building efficient, scalable Node.js server-side applications, with an architecture heavily inspired by Angular. It runs on Express by default and can be configured to use Fastify or Node's own HTTP module. Its documentation says that each battery is its own package, so a project installs only what it uses, and that the packages plug in the same way: a module you import, providers you inject, and decorators on your classes. It also calls Nest a backend framework that can render server-side pages, though most applications pair it with a separate front end.

## At a glance

| | Marmeon | NestJS |
| --- | --- | --- |
| What you run | [A Node process or a Docker image](../../../../docs/deployment.md#the-docker-image) | A Node.js server on Express, Fastify or Node's own HTTP module |
| Runtime | [Node.js 26.10 or newer](../../../../docs/installation.md#requirements) | Node.js 20.19 or later, or 22.12 or later on the 22.x line, as of 12.6.3 |
| Structure | [Modules that your app lists explicitly](../../../../docs/modules.md#introduction) | Modules, which are classes with a module decorator |
| Dependencies | [Constructor injection from generated lists, without decorators](../../../../docs/container.md#introduction) | Providers that are plain classes listed in a module and injected |
| Routing | [Routes declared in each module's routes file](../../../../docs/routing.md#route-files) | Controllers: classes with decorators that Nest turns into a routing map |
| Pages | [React components, rendered on the server and hydrated](../../../../docs/pages.md#server-rendering) | Model-View-Controller with a template engine you install |
| Validation | [Validation rules on a route's request](../../../../docs/validation.md#introduction) | Pipes that validate incoming requests |
| Database | [Kysely](../../../../docs/database.md#introduction), with SQLite, Postgres or [MySQL 8.4 or newer](../../../../docs/database.md#mysql) | First-party modules for Drizzle, TypeORM, Sequelize and Mongoose |
| Sign-in | [Passwords](../../../../docs/authentication.md#signing-in), [remember me](../../../../docs/authentication.md#remember-me), [passkeys](../../../../docs/passkeys.md#passwordless-sign-in) and [two-factor](../../../../docs/two-factor-authentication.md#introduction) | A first-party authentication package |
| Authorization | [Policies in TypeScript](../../../../docs/authorization.md#writing-policies), and [every route decides](../../../../docs/authorization.md#every-route-decides) | A first-party authorization package with policies |
| Jobs | [Queues with a database or Redis driver](../../../../docs/queues.md#drivers) | BullMQ through a first-party package |

## How they differ

### Decorators and modules

In NestJS, a module is a class annotated with a module decorator, providers are plain classes listed in a module's providers array, and a controller is a class with decorators. The NestJS documentation says that decorators associate classes with the metadata Nest uses to build a routing map.

Marmeon uses no decorators. A class [asks for its dependencies in its constructor](../../../../docs/container.md#introduction), and [a loader writes the injection lists](../../../../docs/container.md#where-the-lists-come-from) from the constructor's types while the code runs, and in advance when you build. A module is a value that [lists its routes, providers, jobs, migrations and schedule](../../../../docs/modules.md#introduction), and the app lists its modules in one file.

### Pages and the front end

The NestJS documentation describes Model-View-Controller rendering with a template engine that you install, and its batteries-included page says that most applications pair Nest with a separate front end. Its comparison page names a shared package for the schemas and types between the two.

Marmeon includes the front end. A page is [a React component in a module's views folder](../../../../docs/pages.md#introduction), a controller hands it its props, and [the page takes their types from the controller](../../../../docs/pages.md#props). [Forms](../../../../docs/forms.md#fields-and-errors) take their fields from the route's validation schema, so one set of types runs from the database column to the form error.

### What ships with each

NestJS documents first-party packages for sign-in, policies, mail, file storage and Drizzle. On npm, the authentication, authorization, mail, storage and Drizzle packages are at versions 0.1.8, 0.1.4, 0.0.2, 0.0.5 and 0.0.2 on 2 December 2026, while the core is at 12.6.3. The documentation does not call them beta.

Marmeon brings [sign-in](../../../../docs/authentication.md#introduction), [policies](../../../../docs/authorization.md#introduction), [mail](../../../../docs/mail.md#introduction), [file storage](../../../../docs/storage.md#introduction), [a database layer](../../../../docs/database.md#introduction), [queues](../../../../docs/queues.md#introduction) and [a scheduler](../../../../docs/scheduling.md#introduction) as one set in one codebase, behind [fakes for tests](../../../../docs/fakes.md#introduction).

### Jobs

NestJS integrates BullMQ for queues. BullMQ uses Redis by default; the documentation also describes a pluggable PostgreSQL backend.

Marmeon's queue has [a database driver, a Redis driver and a synchronous driver](../../../../docs/queues.md#drivers). With the database driver, [a job dispatched inside a transaction on the same database connection is a row written in that transaction](../../../../docs/queues.md#inside-a-transaction): it is there with the commit and gone with a rollback.

### Real-time

NestJS supports two WebSocket platforms out of the box, Socket.IO and ws, in gateways, and it can also send Server-Sent Events from a route handler.

Marmeon pushes [hints over Server-Sent Events](../../../../docs/realtime.md#introduction): a stream carries no data, and the tab reloads through its route. [It has no WebSocket server](../../../../docs/realtime.md#what-there-is-not).

## When Marmeon is the better choice

- You want constructor injection without decorators. Marmeon [injects what a constructor asks for](../../../../docs/container.md#introduction) from [lists that a loader generates](../../../../docs/container.md#where-the-lists-come-from), where NestJS puts decorators on its modules, providers and controllers.
- You want the pages in the same codebase as the backend. Marmeon has [React pages typed from their controller](../../../../docs/pages.md#introduction), [forms that take their fields from the validation schema](../../../../docs/forms.md#fields-and-errors) and [validation](../../../../docs/validation.md#introduction) in the same set, where the NestJS documentation says that most applications pair Nest with a separate front end.
- You want to test jobs, the schedule, events and live updates with fakes and to move the clock. Marmeon has [a fake queue](../../../../docs/fakes.md#queue), [a schedule tester](../../../../docs/fakes.md#the-schedule), [recorded events](../../../../docs/fakes.md#events), [recorded live hints](../../../../docs/fakes.md#live-updates) and [a clock you can move](../../../../docs/time.md#moving-the-clock).
- You want every route to decide who may call it. Marmeon [refuses to start when a route does not decide](../../../../docs/authorization.md#every-route-decides).
- You want a module to carry its own routes, migrations, views and tests. A Marmeon module [lists them in one place](../../../../docs/modules.md#introduction), and [installed packages join the app on their own](../../../../docs/why-marmeon.md#what-it-stands-for).

## When NestJS is the better choice

- You need WebSockets, where the browser and the server send each other messages over one connection. NestJS has gateways with handlers for client messages, where Marmeon has [no WebSocket server](../../../../docs/realtime.md#what-there-is-not) and pushes hints over Server-Sent Events.
- You connect services through message transports. NestJS has a first-party package for microservice transports, and Marmeon's documentation describes no such transport.
- You build a GraphQL API. NestJS has a first-party GraphQL package, and Marmeon's documentation describes none.
- You need OpenAPI documents generated from your code. NestJS has a first-party package for them, and Marmeon's documentation describes none.

## Moving from NestJS

- **Modules and providers.** A module becomes [a module in your app's list](../../../../docs/modules.md#introduction), and providers become [classes that the container builds](../../../../docs/container.md#constructor-injection) and [services you bind](../../../../docs/container.md#binding-services).
- **Controllers.** A controller class with route decorators becomes [a route in a routes file](../../../../docs/routing.md#route-files) and [a controller with `handle()`](../../../../docs/controllers.md#introduction).
- **Pipes.** Validation pipes become [validation rules](../../../../docs/validation.md#introduction) on the route's request.
- **Sign-in and policies.** The authentication and authorization packages become [sign-in](../../../../docs/authentication.md#introduction) and [policies](../../../../docs/authorization.md#writing-policies).
- **Queues.** BullMQ processors become [job classes](../../../../docs/queues.md#writing-jobs).
- **Schedules.** Scheduled tasks become [tasks in a schedule](../../../../docs/scheduling.md#introduction).
- **Mail and files.** The mail and storage packages become [mail classes](../../../../docs/mail.md#introduction) and [disks](../../../../docs/storage.md#introduction).
- **Real-time.** Server-Sent Events become [channels and hints](../../../../docs/realtime.md#introduction). WebSocket gateways have no counterpart.
- **Tests.** Overriding a provider becomes [replacing a binding before the app boots](../../../../docs/container.md#testing), and the mail and file fakes become [Marmeon's fakes](../../../../docs/fakes.md#introduction).
- **Data.** ORM entities become [Kysely tables](../../../../docs/database.md#introduction), and your schema changes become [migrations](../../../../docs/migrations.md#introduction).
- **Pages.** Templates, or a separate front end, become [React pages](../../../../docs/pages.md#introduction).

## Sources

- [Introduction](https://docs.nestjs.com/)
- [Batteries included](https://docs.nestjs.com/faq/batteries-included)
- [Nest vs Fastify, Express and Hono](https://docs.nestjs.com/faq/nest-vs-fastify-express-hono)
- [First steps](https://docs.nestjs.com/first-steps)
- [Controllers](https://docs.nestjs.com/controllers)
- [Providers](https://docs.nestjs.com/providers)
- [Modules](https://docs.nestjs.com/modules)
- [Model-View-Controller](https://docs.nestjs.com/http/mvc)
- [Validation](https://docs.nestjs.com/application/validation)
- [Authentication](https://docs.nestjs.com/security/authentication)
- [Authorization](https://docs.nestjs.com/security/authorization)
- [Data overview](https://docs.nestjs.com/data/overview)
- [Queues](https://docs.nestjs.com/application/queues)
- [Task scheduling](https://docs.nestjs.com/application/task-scheduling)
- [Mail](https://docs.nestjs.com/application/mail)
- [Gateways](https://docs.nestjs.com/websockets/gateways)
- [Server-Sent Events](https://docs.nestjs.com/http/server-sent-events)
- [File storage](https://docs.nestjs.com/application/file-storage)
- [Testing](https://docs.nestjs.com/fundamentals/testing)
- [GitHub release v12.6.3](https://github.com/nestjs/nest/releases/tag/v12.6.3)
- [@nestjs/core on npm](https://www.npmjs.com/package/@nestjs/core)
- [@nestjs/authentication on npm](https://www.npmjs.com/package/@nestjs/authentication)
- [@nestjs/authorization on npm](https://www.npmjs.com/package/@nestjs/authorization)
- [@nestjs/mail on npm](https://www.npmjs.com/package/@nestjs/mail)
- [@nestjs/storage on npm](https://www.npmjs.com/package/@nestjs/storage)
- [@nestjs/drizzle on npm](https://www.npmjs.com/package/@nestjs/drizzle)
