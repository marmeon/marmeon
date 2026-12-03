# Marmeon vs Express and Fastify

Marmeon is a TypeScript framework with [React pages](../../../../docs/pages.md#introduction) that brings the pieces of a backend as one set: [routes and controllers](../../../../docs/controllers.md#introduction), [validation](../../../../docs/validation.md#introduction), [policies](../../../../docs/authorization.md#introduction), [sign-in](../../../../docs/authentication.md#introduction), a [database](../../../../docs/database.md#introduction), [jobs](../../../../docs/queues.md#introduction), [a scheduler](../../../../docs/scheduling.md#introduction) and [mail](../../../../docs/mail.md#introduction), in one codebase. Express and Fastify are minimal web frameworks for Node.js: routing, middleware or plugins, and little else, with the rest of a backend coming from packages you choose. The difference that matters most is who assembles the stack: with Express or Fastify you pick and wire each piece yourself, and Marmeon ships them as one set with one upgrade path.

## What each is

Marmeon is a framework for web apps and APIs. Your routes, controllers, policies and views are TypeScript that runs [directly on Node.js 26.10 or newer](../../../../docs/installation.md#requirements), and [types run from the database column to the form error](../../../../docs/why-marmeon.md#what-it-stands-for). A module keeps its [routes in a routes file](../../../../docs/routing.md#route-files), and the app runs as [a Node process](../../../../docs/deployment.md#roles-and-processes).

Express calls itself a fast, unopinionated, minimalist web framework for Node.js, and describes itself as a lightweight and flexible routing framework with minimal core features, meant to be extended with middleware modules; an application is a series of middleware function calls. Fastify calls itself a fast and low overhead web framework for Node.js, and is extended with plugins that can be a set of routes, a server decorator or other functionality. This page compares Express 5.3.0 and Fastify 5.12.8.

## At a glance

| | Marmeon | Express and Fastify |
| --- | --- | --- |
| What they are | [One framework, upgraded with one command](../../../../docs/releases.md#how-to-upgrade) | Minimal frameworks you build a stack on |
| Routing | [Routes declared in each module's routes file](../../../../docs/routing.md#route-files) | Routers and route handlers in both |
| Pages | [React components, rendered on the server and hydrated](../../../../docs/pages.md#server-rendering) | Express renders templates of an engine you pick; Fastify leaves rendering to a plugin |
| Validation | [Validation rules on a route's request](../../../../docs/validation.md#introduction) | Fastify validates against JSON Schema; Express leaves input checks to you |
| Sign-in | [Passwords](../../../../docs/authentication.md#signing-in), [passkeys](../../../../docs/passkeys.md#introduction) and [two-factor](../../../../docs/two-factor-authentication.md#introduction) | Express documents session middleware, with sign-in left to you; Fastify's documentation leaves it to plugins |
| Authorization | [Policies in TypeScript](../../../../docs/authorization.md#writing-policies), and [every route decides](../../../../docs/authorization.md#every-route-decides) | Not covered by either documentation |
| Database | [Kysely](../../../../docs/database.md#introduction), with SQLite, Postgres or [MySQL 8.4 or newer](../../../../docs/database.md#mysql), and [migrations](../../../../docs/migrations.md#introduction) | A driver or ORM you choose |
| Jobs, schedules and mail | [Queues](../../../../docs/queues.md#introduction), [a scheduler](../../../../docs/scheduling.md#introduction) and [mail](../../../../docs/mail.md#introduction) | Not covered by either documentation for jobs and mail; Fastify has an official plugin for periodic jobs, Express has none |
| Real-time | [Hints over Server-Sent Events](../../../../docs/realtime.md#introduction) | Fastify lists official plugins for Server-Sent Events and WebSockets; Express has none |
| Files | [Disks](../../../../docs/storage.md#introduction) and [uploads](../../../../docs/storage.md#uploads) | Express documents an upload middleware; Fastify points to a multipart plugin |
| Test fakes | [Fakes](../../../../docs/fakes.md#introduction) for mail, jobs and files, and [a clock you can move](../../../../docs/time.md#moving-the-clock) | Fastify fakes HTTP requests; fakes for the rest are yours |

## How they differ

### A stack you assemble

The Express documentation calls Express a routing framework with minimal core features, augmented through middleware. Fastify's documentation describes plugins as the way to extend it, and its ecosystem page lists core plugins maintained by the Fastify team next to community ones. Both leave most of a backend to packages you choose, and each of those packages has its own documentation and releases.

Marmeon is one set of packages. [One command moves every Marmeon package](../../../../docs/releases.md#how-to-upgrade), prints what changed and regenerates the types.

### Validation

Fastify's documentation recommends JSON Schema to validate the body, query string, parameters and headers of a route. A failed check answers with status 400 and the validator's message, which by default is one message, not one per field. The Express security guide says that validating and handling the types of user input is your responsibility, and names no validation middleware.

Marmeon [validates a route's request](../../../../docs/validation.md#introduction), with [messages](../../../../docs/validation.md#messages), and [forms take their fields from the route's validation schema](../../../../docs/forms.md#fields-and-errors). With a schema from another library, [the messages are that library's own](../../../../docs/validation.md#other-libraries).

### Sign-in and access rules

Express documents session middleware, and its example accepts any credentials: the check of a user is left to you. The default session store is, in its documentation's words, not designed for a production environment. Fastify's documentation has no sign-in page, and session and token plugins appear on its ecosystem list. Neither documentation has a place for access rules.

Marmeon brings [sign-in](../../../../docs/authentication.md#introduction), [sessions](../../../../docs/session.md#introduction), [passkeys](../../../../docs/passkeys.md#introduction) and [two-factor authentication](../../../../docs/two-factor-authentication.md#introduction) in the framework. Access rules are [policies](../../../../docs/authorization.md#writing-policies), and [every route decides who may call it](../../../../docs/authorization.md#every-route-decides).

### Data, jobs, mail and files

For a database, the Express guide tells you to load the driver or ORM you want, and Fastify's guide says it is database agnostic, with connection plugins and a recommended migration tool from a third party. Neither documentation covers background jobs or sending mail. For recurring tasks, Fastify's ecosystem page lists an official plugin for periodic jobs, and Express has no counterpart. For uploads, Express documents the multer middleware and Fastify's documentation points to a multipart plugin; storing the files is yours.

Marmeon has [a database layer](../../../../docs/database.md#introduction) with [migrations](../../../../docs/migrations.md#introduction), [queues](../../../../docs/queues.md#introduction), [a scheduler](../../../../docs/scheduling.md#introduction), [mail](../../../../docs/mail.md#introduction) and [storage](../../../../docs/storage.md#uploads) as packages of the same framework.

### Real-time and tests

Fastify's ecosystem page lists official plugins for Server-Sent Events and WebSockets, and Express has no counterpart. Marmeon pushes [hints over Server-Sent Events](../../../../docs/realtime.md#introduction) to followers of a channel. Fastify's testing guide describes fake HTTP requests built in, and Express has no testing page. Marmeon has [fakes for mail, jobs and files](../../../../docs/fakes.md#introduction), [a clock you can move](../../../../docs/time.md#moving-the-clock) and [HTTP tests](../../../../docs/http-tests.md#introduction).

## When Marmeon is the better choice

- You want sign-in in the framework. Express documents session middleware and leaves the sign-in check to you, Fastify's documentation leaves it to plugins, and Marmeon documents [sign-in](../../../../docs/authentication.md#introduction), [sessions](../../../../docs/session.md#introduction), [passkeys](../../../../docs/passkeys.md#introduction) and [two-factor authentication](../../../../docs/two-factor-authentication.md#introduction).
- You want access rules in one place. Neither documentation covers them, and Marmeon has [policies](../../../../docs/authorization.md#writing-policies) and [a check that every route decides](../../../../docs/authorization.md#every-route-decides).
- You want validation rules with messages on a route. Fastify answers a failed JSON Schema check with one message, Express leaves input checks to you, and Marmeon has [validation](../../../../docs/validation.md#introduction) with [messages](../../../../docs/validation.md#messages).
- You want a database layer with migrations in the framework. Both documentations send you to a driver or ORM you choose, and Marmeon has [a database layer](../../../../docs/database.md#introduction) with [migrations](../../../../docs/migrations.md#introduction).
- You want jobs, schedules and mail in the framework. Neither documentation covers jobs or mail, Fastify lists an official plugin for periodic jobs and Express has none, and Marmeon has [queues](../../../../docs/queues.md#introduction) that retry a job that sets `tries`, [a scheduler](../../../../docs/scheduling.md#introduction) and [mail](../../../../docs/mail.md#introduction) with [previews](../../../../docs/mail.md#previews).
- You want live updates in the framework. Fastify lists official plugins for Server-Sent Events and WebSockets, Express has none, and Marmeon pushes [hints over Server-Sent Events](../../../../docs/realtime.md#introduction).
- You want tests that assert on mail, jobs, files and the clock. Fastify's testing guide covers fake HTTP requests, and Marmeon has [fakes](../../../../docs/fakes.md#introduction) and [a clock you can move](../../../../docs/time.md#moving-the-clock).
- You want pages in the same app. Express renders templates of an engine you pick and Fastify leaves rendering to a plugin, and Marmeon has [React pages rendered on the server](../../../../docs/pages.md#server-rendering).

## When Express and Fastify are the better choice

- You run your app as cloud functions. Fastify's documentation has a guide for serverless providers, while Marmeon [runs each role as a Node process](../../../../docs/deployment.md#roles-and-processes).
- You have an existing Express or Fastify codebase. Fastify's documentation shows how to run Express middleware, and Marmeon has [its own middleware classes](../../../../docs/middleware.md#defining-middleware) and no adapter for either framework's middleware.

## Moving from Express and Fastify

- **Routes and routers.** They become [routes and groups](../../../../docs/routing.md#route-groups) in a module's routes file, and JSON endpoints become [API routes](../../../../docs/routing.md#api-routes).
- **Middleware and hooks.** They become [middleware classes](../../../../docs/middleware.md#defining-middleware), [registered](../../../../docs/middleware.md#registering-middleware) on routes or groups.
- **JSON Schema on a route.** Request checks become [validation rules](../../../../docs/validation.md#introduction) on the route's request.
- **Sessions and sign-in.** They move to [sessions](../../../../docs/session.md#introduction) and [authentication](../../../../docs/authentication.md#introduction), and token checks to [API tokens](../../../../docs/api-tokens.md#introduction).
- **Upload handling.** It becomes [uploads and storage](../../../../docs/storage.md#uploads).
- **Plugins and decorators.** Shared services become [providers](../../../../docs/providers.md#introduction) in [the container](../../../../docs/container.md#introduction).
- **A driver or ORM.** The schema becomes [migrations](../../../../docs/migrations.md#introduction) and queries go through [the database layer](../../../../docs/database.md#introduction).
- **Tests of requests.** They become [HTTP tests](../../../../docs/http-tests.md#introduction).

## Sources

- [Express home](https://expressjs.com/)
- [Express: Routing](https://expressjs.com/en/guide/routing.html)
- [Express: Using middleware](https://expressjs.com/en/guide/using-middleware.html)
- [Express: Using template engines](https://expressjs.com/en/guide/using-template-engines.html)
- [Express: Database integration](https://expressjs.com/en/guide/database-integration.html)
- [Express: Security best practices](https://expressjs.com/en/advanced/best-practice-security.html)
- [Express: Middleware](https://expressjs.com/en/resources/middleware.html)
- [Express: session middleware](https://expressjs.com/en/resources/middleware/session.html)
- [Express 5.3.0 release](https://github.com/expressjs/express/releases/tag/v5.3.0)
- [Fastify documentation](https://fastify.dev/docs/latest/)
- [Fastify: Routes](https://fastify.dev/docs/latest/Reference/Routes/)
- [Fastify: Validation and Serialization](https://fastify.dev/docs/latest/Reference/Validation-and-Serialization/)
- [Fastify: Plugins](https://fastify.dev/docs/latest/Reference/Plugins/)
- [Fastify: Database](https://fastify.dev/docs/latest/Guides/Database/)
- [Fastify: Testing](https://fastify.dev/docs/latest/Guides/Testing/)
- [Fastify: Content-Type Parser](https://fastify.dev/docs/latest/Reference/ContentTypeParser/)
- [Fastify: Middleware](https://fastify.dev/docs/latest/Reference/Middleware/)
- [Fastify: Serverless](https://fastify.dev/docs/latest/Guides/Serverless/)
- [Fastify ecosystem](https://fastify.dev/ecosystem/)
- [Fastify 5.12.8 release](https://github.com/fastify/fastify/releases/tag/v5.12.8)
