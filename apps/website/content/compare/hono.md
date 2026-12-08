# Marmeon vs Hono

Marmeon is a TypeScript framework with [React pages](../../../../docs/pages.md#introduction) that brings the pieces of a backend as one set: [routes and controllers](../../../../docs/controllers.md#introduction), [validation](../../../../docs/validation.md#introduction), [policies](../../../../docs/authorization.md#introduction), [sign-in](../../../../docs/authentication.md#introduction), a [database](../../../../docs/database.md#introduction), [jobs](../../../../docs/queues.md#introduction), [a scheduler](../../../../docs/scheduling.md#introduction) and [mail](../../../../docs/mail.md#introduction), in one codebase. Hono is a small web framework built on Web Standards that runs on many JavaScript runtimes, with routing, middleware and helpers, and the rest of a backend left to libraries you choose. The difference that matters most is the scope: Hono is a router and a toolbox for any runtime, and Marmeon is the backend itself, with its pages, on Node.js.

## What each is

Marmeon is a framework for web apps and APIs. Your routes, controllers, policies and views are TypeScript that runs [directly on Node.js 26.10 or newer](../../../../docs/installation.md#requirements), and [types run from the database column to the form error](../../../../docs/why-marmeon.md#what-it-stands-for). A module keeps its [routes in a routes file](../../../../docs/routing.md#route-files), and the app runs as [a Node process](../../../../docs/deployment.md#roles-and-processes). Marmeon's own server uses Hono internally as its HTTP layer, but in a Marmeon app you write Marmeon's routes, controllers and middleware, never Hono code.

Hono calls itself a small, simple web framework built on Web Standards, and says it works on any JavaScript runtime: Cloudflare Workers, Fastly Compute, Deno, Bun, Vercel, Netlify, AWS Lambda, Lambda@Edge and Node.js. It describes itself as similar to Express, without a frontend, and its documentation lists built-in middleware, third-party middleware and helpers. This page compares Hono 5.0.0, released in December 2026.

## At a glance

| | Marmeon | Hono |
| --- | --- | --- |
| What it is | [One framework, upgraded with one command](../../../../docs/releases.md#how-to-upgrade) | A small framework on Web Standards, with middleware and helpers |
| Runtime | [Node.js 26.10 or newer](../../../../docs/installation.md#requirements), as [a Node process](../../../../docs/deployment.md#roles-and-processes) | Cloudflare Workers, Fastly Compute, Deno, Bun, Vercel, Netlify, AWS Lambda, Lambda@Edge and Node.js |
| Routing | [Routes declared in each module's routes file](../../../../docs/routing.md#route-files) | Routing on the app, built in |
| Pages | [React components, rendered on the server and hydrated](../../../../docs/pages.md#server-rendering) | Server-side JSX through its own renderer, not React |
| Validation | [Validation rules on a route's request](../../../../docs/validation.md#introduction) | A thin validator, and experimental request checks in handlers; rules come from a schema library you choose |
| Sign-in | [Passwords](../../../../docs/authentication.md#signing-in), [passkeys](../../../../docs/passkeys.md#introduction) and [two-factor](../../../../docs/two-factor-authentication.md#introduction) | Middleware that checks Basic, bearer and JWT credentials; sessions are third-party |
| Authorization | [Policies in TypeScript](../../../../docs/authorization.md#writing-policies), and [every route decides](../../../../docs/authorization.md#every-route-decides) | Middleware you write after the token check |
| Database | [Kysely](../../../../docs/database.md#introduction), with SQLite, Postgres or [MySQL 8.4 or newer](../../../../docs/database.md#mysql), and [migrations](../../../../docs/migrations.md#introduction) | Not covered by the Hono documentation |
| Jobs, schedules and mail | [Queues](../../../../docs/queues.md#introduction), [a scheduler](../../../../docs/scheduling.md#introduction) and [mail](../../../../docs/mail.md#introduction) | Not covered by the Hono documentation |
| Real-time | [Hints over Server-Sent Events](../../../../docs/realtime.md#introduction) | Helpers for Server-Sent Events and WebSockets |
| Files | [Disks](../../../../docs/storage.md#introduction) and [uploads](../../../../docs/storage.md#uploads) | Uploads arrive as File objects; storing them is yours |
| Test fakes | [Fakes](../../../../docs/fakes.md#introduction) for mail, jobs and files, and [a clock you can move](../../../../docs/time.md#moving-the-clock) | Requests sent to the app and a typed test client |

## How they differ

### A toolbox for any runtime

Hono's documentation says it has built-in middleware, custom middleware, third-party middleware and helpers. Built-in middleware does not depend on external modules, while third-party middleware is, in its words, not bundled within the Hono package. Several packages kept under the Hono organization, such as its Zod validator, appear on the third-party list. The documentation lists use cases that include web APIs, a proxy of backend servers, an edge application, a base server for a library and a full-stack application.

Marmeon is one set of packages for a long-running backend. [One command moves every Marmeon package](../../../../docs/releases.md#how-to-upgrade), prints what changed and regenerates the types.

### Pages

Hono's documentation describes its JSX as working on the client, though you will probably use it most often to render content on the server. It is Hono's own JSX runtime, and its layouts come from a built-in JSX renderer middleware.

Marmeon's pages are [React components in a module's views folder](../../../../docs/pages.md#introduction), where each file is a page. They are [rendered on the server and hydrated](../../../../docs/pages.md#server-rendering), and [the page takes its prop types from the controller](../../../../docs/pages.md#props).

### Validation

Hono's validation guide says Hono provides only a very thin validator, and points to combining it with a third-party validator. Hono 5 adds the Handler helper `defineHandler()`, which is experimental. It checks a request against a Standard Schema such as Zod and answers a failed check with 400 and a list of the issues of each failed part. The rules and messages come from that schema library.

Marmeon [validates a route's request](../../../../docs/validation.md#introduction), with [messages](../../../../docs/validation.md#messages), and [forms take their fields from the route's validation schema](../../../../docs/forms.md#fields-and-errors). A schema from another library works wherever a rule does, and [the messages are that library's own](../../../../docs/validation.md#other-libraries).

### Sign-in and access rules

Hono ships middleware for Basic, bearer, JWK and JWT checks, and helpers for JWT and cookies. Session and Auth.js middleware are on its third-party list. For access rules beyond the token check, its JWK page tells you to add your own middleware after it.

Marmeon brings [sign-in](../../../../docs/authentication.md#introduction), [sessions](../../../../docs/session.md#introduction), [passkeys](../../../../docs/passkeys.md#introduction) and [two-factor authentication](../../../../docs/two-factor-authentication.md#introduction) in the framework, and [API tokens](../../../../docs/api-tokens.md#authenticating-requests) for JSON clients. Access rules are [policies](../../../../docs/authorization.md#writing-policies), and [every route decides who may call it](../../../../docs/authorization.md#every-route-decides).

### Data, jobs, mail and files

The Hono documentation has no guide for a database layer, migrations, queues, a scheduler or mail, beyond its list of third-party middleware. Its examples pass a database client through the app's bindings, and its documentation for one platform shows that platform's scheduled handler running next to the app. Its request documentation shows an uploaded file arriving as a File object, and where it is stored is up to you.

Marmeon has [a database layer](../../../../docs/database.md#introduction) with [migrations](../../../../docs/migrations.md#introduction), [queues](../../../../docs/queues.md#introduction), [a scheduler](../../../../docs/scheduling.md#introduction), [mail](../../../../docs/mail.md#introduction) and [storage](../../../../docs/storage.md#uploads) as packages of the same framework.

### Typed responses

Hono's RPC feature shares the API specifications between the server and the client. In Marmeon, [a JSON response carries its type to the browser](../../../../docs/responses.md#json), and [route names are typed](../../../../docs/routing.md#typed-route-names).

### Real-time and tests

Hono has a helper that streams Server-Sent Events and a WebSocket helper for server-side WebSockets. Marmeon pushes [hints over Server-Sent Events](../../../../docs/realtime.md#introduction) to followers of a channel. Hono's testing guide sends requests to the app and passes platform bindings as a parameter, its testing helper offers a typed client, and the Hono CLI can run a batch of requests against the app with expected results. Marmeon has [fakes for mail, jobs and files](../../../../docs/fakes.md#introduction), [a clock you can move](../../../../docs/time.md#moving-the-clock) and [HTTP tests](../../../../docs/http-tests.md#introduction).

## When Marmeon is the better choice

- You want sign-in in the framework. Hono's middleware checks Basic, bearer and JWT credentials, its session middleware is third-party, and Marmeon documents [sign-in](../../../../docs/authentication.md#introduction), [sessions](../../../../docs/session.md#introduction), [passkeys](../../../../docs/passkeys.md#introduction) and [two-factor authentication](../../../../docs/two-factor-authentication.md#introduction).
- You want access rules in one place. Hono's documentation sends you to middleware you write, and Marmeon has [policies](../../../../docs/authorization.md#writing-policies) and [a check that every route decides](../../../../docs/authorization.md#every-route-decides).
- You want validation rules with messages on a route, and forms that take their fields from them. Hono's handler checks use the rules and messages of a schema library, and Marmeon has [validation](../../../../docs/validation.md#introduction) with [messages](../../../../docs/validation.md#messages) and [forms that take their fields from the route's validation schema](../../../../docs/forms.md#fields-and-errors).
- You want a database layer with migrations in the framework. The Hono documentation has no database or migrations guide, and Marmeon has [a database layer](../../../../docs/database.md#introduction) with [migrations](../../../../docs/migrations.md#introduction).
- You want jobs, schedules and mail in the framework. The Hono documentation has no queue, scheduler or mail guide, and Marmeon has [queues](../../../../docs/queues.md#introduction) that retry a job that sets `tries`, [a scheduler](../../../../docs/scheduling.md#introduction) and [mail](../../../../docs/mail.md#introduction) with [previews](../../../../docs/mail.md#previews).
- You want uploads checked and stored in the framework. Hono hands you a File object, and Marmeon has [upload validation](../../../../docs/validation.md#uploads) and [storage on disks](../../../../docs/storage.md#uploads).
- You want tests that assert on mail, jobs, files and the clock. Hono's testing pages and its CLI cover requests and a typed client, and Marmeon has [fakes](../../../../docs/fakes.md#introduction) and [a clock you can move](../../../../docs/time.md#moving-the-clock).
- You want React pages rendered on the server. Hono renders its own JSX, and Marmeon has [React pages rendered on the server](../../../../docs/pages.md#server-rendering).

## When Hono is the better choice

- Your code must run on an edge or serverless runtime. Hono's documentation lists Cloudflare Workers, Fastly Compute, Deno, Bun, Lambda and Lambda@Edge, while Marmeon [runs each role as a Node process](../../../../docs/deployment.md#roles-and-processes).
- You need a tiny router or proxy inside something else. Hono's documentation names a base server for a library and a proxy of backend servers, while Marmeon is an app with its own processes.
- Your app is already built on a platform's bindings. Hono's documentation builds its examples on them, and Marmeon has no runtime for such a platform.
- You want a static site generated from your routes. Hono has a helper for that, and the Marmeon documentation shows no counterpart.

## Using Marmeon with Hono

A Hono app can sit in front of a Marmeon backend. Hono's documentation lists a proxy of backend servers as a use case and has a proxy helper. Marmeon [reads a bearer token from the Authorization header](../../../../docs/api-tokens.md#authenticating-requests) on its [API routes](../../../../docs/routing.md#api-routes), with [abilities](../../../../docs/api-tokens.md#abilities) that limit what a token may do, and answers with [JSON](../../../../docs/responses.md#json). Behind a proxy, [Marmeon trusts the proxies you list](../../../../docs/deployment.md#proxies-and-http2).

## Moving from Hono

- **Routes.** They become [routes with parameters](../../../../docs/routing.md#route-parameters) in a module's routes file, starting from [basic routes](../../../../docs/routing.md#basic-routes).
- **Middleware.** It becomes [middleware classes](../../../../docs/middleware.md#defining-middleware), [registered](../../../../docs/middleware.md#registering-middleware) on routes or groups, and values set for later handlers go [into the context](../../../../docs/middleware.md#adding-to-the-context).
- **Validators.** They become [validation rules](../../../../docs/validation.md#introduction) on the route's request, and a Zod schema keeps working with [the messages of that library](../../../../docs/validation.md#other-libraries).
- **Bearer and JWT checks.** They move to [API tokens](../../../../docs/api-tokens.md#authenticating-requests), and cookie checks to [sessions](../../../../docs/session.md#introduction).
- **JSON and JSX responses.** JSON becomes [a JSON response](../../../../docs/responses.md#json) and JSX pages become [React pages](../../../../docs/pages.md#writing-pages).
- **Server-Sent Events.** A stream that tells clients to refresh becomes [channels and hints](../../../../docs/realtime.md#introduction). The Marmeon documentation says it has no WebSocket server or client.
- **Tests of requests.** They become [HTTP tests](../../../../docs/http-tests.md#making-requests).
- **The runtime.** An edge deployment becomes [a Node server process](../../../../docs/deployment.md#the-short-version).

## Sources

- [Hono documentation](https://hono.dev/docs/)
- [Hono: Routing](https://hono.dev/docs/api/routing)
- [Hono: JSX](https://hono.dev/docs/guides/jsx)
- [Hono: JSX Renderer middleware](https://hono.dev/docs/middleware/builtin/jsx-renderer)
- [Hono: Validation](https://hono.dev/docs/guides/validation)
- [Hono: Handler helper](https://hono.dev/docs/helpers/handler)
- [Hono: RPC](https://hono.dev/docs/guides/rpc)
- [Hono: Middleware](https://hono.dev/docs/guides/middleware)
- [Hono: Third-party middleware](https://hono.dev/docs/middleware/third-party)
- [Hono: Basic Auth middleware](https://hono.dev/docs/middleware/builtin/basic-auth)
- [Hono: JWT middleware](https://hono.dev/docs/middleware/builtin/jwt)
- [Hono: JWT helper](https://hono.dev/docs/helpers/jwt)
- [Hono: Cookie helper](https://hono.dev/docs/helpers/cookie)
- [Hono: Bearer Auth middleware](https://hono.dev/docs/middleware/builtin/bearer-auth)
- [Hono: JWK Auth middleware](https://hono.dev/docs/middleware/builtin/jwk)
- [Hono: Factory helper](https://hono.dev/docs/helpers/factory)
- [Hono: Cloudflare Workers](https://hono.dev/docs/getting-started/cloudflare-workers)
- [Hono: HonoRequest](https://hono.dev/docs/api/request)
- [Hono: Streaming helper](https://hono.dev/docs/helpers/streaming)
- [Hono: WebSocket helper](https://hono.dev/docs/helpers/websocket)
- [Hono: Testing](https://hono.dev/docs/guides/testing)
- [Hono: Testing helper](https://hono.dev/docs/helpers/testing)
- [Hono: CLI](https://hono.dev/docs/agents/cli)
- [Hono: Proxy helper](https://hono.dev/docs/helpers/proxy)
- [Hono: SSG helper](https://hono.dev/docs/helpers/ssg)
- [Hono: Migrating to v5](https://hono.dev/docs/guides/migrating-to-v5)
- [Hono on npm](https://www.npmjs.com/package/hono)
- [Hono 5.0.0 release](https://github.com/honojs/hono/releases/tag/v5.0.0)
