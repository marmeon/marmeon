# Marmeon vs Next.js

Marmeon is a TypeScript framework with [React pages](../../../../docs/pages.md#introduction) that brings the pieces of a backend as one set: [routes and controllers](../../../../docs/controllers.md#introduction), [validation](../../../../docs/validation.md#introduction), [policies](../../../../docs/authorization.md#introduction), [sign-in](../../../../docs/authentication.md#introduction), a [database](../../../../docs/database.md#introduction), [jobs](../../../../docs/queues.md#introduction), [a scheduler](../../../../docs/scheduling.md#introduction) and [mail](../../../../docs/mail.md#introduction), in one codebase. Next.js is a React framework with file-system routing, Server Components and a caching model. The difference that matters most is where the backend comes from: in a Next.js app you assemble authentication and data access from separate pieces that you choose, and Marmeon brings them as one set.

## What each is

Marmeon is a framework for web apps and APIs. Your routes, controllers, policies and views are TypeScript that runs [directly on Node.js 26.10 or newer](../../../../docs/installation.md#requirements), and [types run from the database column to the form error](../../../../docs/why-marmeon.md#what-it-stands-for). A module keeps its [routes in a routes file](../../../../docs/routing.md#route-files), and the app runs as [a Node process](../../../../docs/deployment.md#roles-and-processes).

Next.js is a React framework. Its documentation describes file-system routing, where the routes of your app follow from how you structure your files. Layouts and pages are Server Components by default, so they render on the server. You can run Next.js as a Node.js server, as a Docker container, as a static export or through an adapter for a platform. Its backend-for-frontend guide says that Next.js backend capabilities are not a full backend replacement.

## At a glance

| | Marmeon | Next.js |
| --- | --- | --- |
| What you run | [A Node process or a Docker image](../../../../docs/deployment.md#the-docker-image) | A Node.js server, a Docker container, a static export with limits, or an adapter for a platform |
| Runtime | [Node.js 26.10 or newer](../../../../docs/installation.md#requirements) | Node.js 20.9 or newer |
| Operating systems | [Linux and macOS, and Windows through WSL 2](../../../../docs/installation.md#requirements) | macOS, Windows including WSL, and Linux |
| Routing | [Routes declared in each module's routes file](../../../../docs/routing.md#route-files) | File-system routing in the app folder |
| Pages | [React components, rendered on the server and hydrated](../../../../docs/pages.md#server-rendering) | Server Components by default; only Client Components hydrate |
| Handling a request | [Controllers](../../../../docs/controllers.md#introduction) | Server Actions and Route Handlers |
| Request checks | [Middleware](../../../../docs/middleware.md#introduction) | Proxy, which is optional |
| Database | [Kysely](../../../../docs/database.md#introduction), with SQLite, Postgres or [MySQL 8.4 or newer](../../../../docs/database.md#mysql) | Queries through an ORM or a database client of your choice, as the documentation shows |
| Sign-in | [Passwords](../../../../docs/authentication.md#signing-in), [remember me](../../../../docs/authentication.md#remember-me), [passkeys](../../../../docs/passkeys.md#passwordless-sign-in) and [two-factor](../../../../docs/two-factor-authentication.md#introduction) | An authentication library that you choose from the documentation's list |
| Authorization | [Policies in TypeScript](../../../../docs/authorization.md#writing-policies), and [every route decides](../../../../docs/authorization.md#every-route-decides) | Checks you write in each Server Function and Route Handler |
| Caching | [A cache you read and write by key](../../../../docs/cache.md#using-the-cache) | Cache Components, on in new apps from create-next-app's recommended defaults |
| Bundling | [Vite](../../../../docs/vite.md#introduction) | Turbopack |

## How they differ

### Where the backend comes from

In a Next.js app, the backend is assembled from separate pieces. The authentication guide recommends an authentication library and lists twelve of them, among them Better Auth, Clerk, NextAuth.js and Supabase, and it names iron-session and Jose for session management. For data, the documentation shows queries with an ORM or a database client of your choice. Next.js's own backend-for-frontend guide says that its backend capabilities are not a full backend replacement.

Marmeon brings these pieces as one set in one codebase: [routes and controllers](../../../../docs/controllers.md#introduction), [validation](../../../../docs/validation.md#introduction), [policies](../../../../docs/authorization.md#writing-policies), [sign-in](../../../../docs/authentication.md#introduction), [a database layer](../../../../docs/database.md#introduction), [queues](../../../../docs/queues.md#introduction), [a scheduler](../../../../docs/scheduling.md#introduction) and [mail](../../../../docs/mail.md#introduction). [Types run from the database column to the form error](../../../../docs/why-marmeon.md#what-it-stands-for), and you test it all with [fakes for mail, the queue, storage and the schedule](../../../../docs/fakes.md#introduction).

### Who may call a route

Next.js's authentication guide says to treat Server Actions and Route Handlers like public-facing API endpoints. The Mutating Data page adds that Server Functions are reachable through direct POST requests, so you verify authentication and authorization inside every one. The guide recommends a Data Access Layer that centralizes data requests and authorization logic. Proxy is optional, and the guide says it should not be your only line of defense.

In Marmeon, every route must decide who may call it, or [the app does not start](../../../../docs/authorization.md#every-route-decides). The decision is the route's `authorize`, usually [a policy](../../../../docs/authorization.md#writing-policies), so a route you forgot cannot go live open.

### Routes and pages

Marmeon declares routes in code. Each module has [a routes file](../../../../docs/routing.md#route-files), and a route has [a name that is checked wherever you link to it](../../../../docs/routing.md#typed-route-names). Next.js derives routes from the folders and files of the app folder. In Marmeon, [a controller hands a page its props](../../../../docs/pages.md#props), and the page takes their types from the controller.

Marmeon renders [every page on the server first and streams it](../../../../docs/pages.md#server-rendering), then the browser hydrates it. You can [turn server rendering off for a page](../../../../docs/pages.md#server-rendering). In Next.js, layouts and pages are Server Components by default, and only Client Components hydrate. Marmeon moves later data into a page through [deferred props and islands](../../../../docs/deferred-props.md#introduction).

### Caching

Marmeon has [a cache that stores a value under a key](../../../../docs/cache.md#using-the-cache), and [answers of the `web` group to a signed-in user carry no-store and private by default](../../../../docs/authentication.md#signed-in-pages-are-never-cached). Since 16.4, Next.js recommends Cache Components as the best choice for every app. New apps made with create-next-app's recommended defaults have them on, and the documentation says both caching features will be enabled everywhere in the next major release, Next.js 17.

### Deployment

You run [Marmeon as one Node process or a Docker image](../../../../docs/deployment.md#roles-and-processes), with [a queue worker and a scheduler](../../../../docs/deployment.md#roles-and-processes) as processes of their own. Next.js runs the same way as a Node.js server or a Docker container, with all features. A static export supports fewer features, and the documentation lists what it leaves out, such as Server Actions, Proxy and incremental static regeneration. Adapters adapt Next.js to a platform. Vercel and Bun have verified adapters, and Cloudflare, Netlify and others offer their own integrations.

## When Marmeon is the better choice

- You want sign-in, sessions and two-factor in the framework, without choosing an authentication library. Marmeon has [sign-in](../../../../docs/authentication.md#introduction), [passkeys](../../../../docs/passkeys.md#introduction) and [two-factor authentication](../../../../docs/two-factor-authentication.md#introduction), where the Next.js documentation recommends a library and lists twelve.
- You want access rules as policies, with a check that every route decides. Marmeon writes them as [policies](../../../../docs/authorization.md#writing-policies) and [refuses to start when a route does not decide](../../../../docs/authorization.md#every-route-decides), where the Next.js documentation has you write checks in a Data Access Layer.
- You want validation with rules and messages in your users' language in the framework. Marmeon has [validation](../../../../docs/validation.md#introduction) with [messages](../../../../docs/validation.md#messages), where the Next.js documentation shows a schema library such as Zod or Valibot.
- You want a data layer with migrations in the framework. Marmeon has [a database layer](../../../../docs/database.md#introduction) and [migrations](../../../../docs/migrations.md#introduction), where the Next.js documentation shows queries with an ORM or a database client of your choice.
- You run background jobs. Marmeon has [jobs on queues](../../../../docs/queues.md#introduction) with [retries that a job sets for itself](../../../../docs/queues.md#retries-and-failures) and [unique jobs](../../../../docs/queues.md#unique-jobs), where the Next.js documentation offers after() for best-effort work and the Workflow SDK, a separate library, for a queue.
- You need scheduled tasks and mail. Next.js ships no mail layer or scheduler: its guides send mail through a helper you write and delay a step with the Workflow SDK, a separate library, and Marmeon has [a scheduler](../../../../docs/scheduling.md#introduction) and [mail](../../../../docs/mail.md#introduction) with [previews](../../../../docs/mail.md#previews).
- You want tests that assert on mail, jobs, files and the clock. Marmeon has [fakes for them](../../../../docs/fakes.md#introduction) and [a clock you can move](../../../../docs/time.md#moving-the-clock), where the Next.js documentation has setup guides for Jest, Vitest, Playwright and Cypress.

## When Next.js is the better choice

- You build a static site or a single-page app and host it as static files.
- You deploy to a platform with a verified adapter or a provider integration, such as a serverless platform.

## Using Marmeon with Next.js

A Next.js front end can keep its pages and call Marmeon as its backend, from the server. Marmeon's [API routes](../../../../docs/routing.md#api-routes) answer with [JSON](../../../../docs/responses.md#json), and a route that uses [`authenticate('api')`](../../../../docs/api-tokens.md#authenticating-requests) reads an [API token](../../../../docs/api-tokens.md#creating-tokens) from the `Authorization: Bearer` header. A request with a bad token gets a 401, and a session cookie counts for nothing there. [Abilities](../../../../docs/api-tokens.md#abilities) limit what a token may do, and [a policy can check them](../../../../docs/authorization.md#policies-and-api-tokens) on the same route.

On the Next.js side, a Server Component can fetch the data on the server, and the backend-for-frontend guide shows a Route Handler that calls a backend with a server-side token. Keep the token in an environment variable on the Next.js server and never send it to the browser.

## Moving from Next.js

- **Components.** Pages move into [a module's views folder](../../../../docs/pages.md#where-pages-live), where each file is a page. Other components stay as they are.
- **Routes.** Folders and files of the app folder become entries in [a routes file](../../../../docs/routing.md#route-files), and each page gets a controller that hands it [its props](../../../../docs/pages.md#props).
- **Server Actions.** Each action becomes [a controller with its request declared](../../../../docs/controllers.md#defining-what-a-controller-accepts), and forms post to it as [forms by controller](../../../../docs/forms.md#forms-by-controller).
- **Route Handlers.** A handler that returns JSON becomes [a controller that returns JSON](../../../../docs/responses.md#json).
- **Proxy.** Its checks become [middleware](../../../../docs/middleware.md#introduction).
- **Sign-in.** The checks of your authentication library become [`authenticate()` and the other auth middleware](../../../../docs/authentication.md#protecting-routes) and [policies](../../../../docs/authorization.md#writing-policies). Users live in [your app's users table](../../../../docs/authentication.md#the-user-type-and-where-users-come-from). If you use a service such as Auth0 or Okta, Marmeon connects it through [OpenID Connect](../../../../docs/oauth.md#openid-connect-providers). If you use Supabase for sign-in, [Marmeon vs Supabase](supabase.md) covers that move.
- **Passwords.** Marmeon checks [Argon2id and scrypt hashes](../../../../docs/hashing.md#drivers). Users whose hashes have another format set a new password through [the reset flow](../../../../docs/passwords.md#resetting-the-password).
- **Data.** [Kysely](../../../../docs/database.md#introduction) reads your tables. A database with tables but no record of migrations is refused until you run [the migrate command](../../../../docs/database.md#a-database-another-tool-manages).
- **Caching.** Cached values become [entries in the cache](../../../../docs/cache.md#using-the-cache), which you read and write by key.
- **Environment variables.** [Configuration](../../../../docs/configuration.md#reading-variables) reads them.
- **Images.** [The image component](../../../../docs/images.md#introduction) writes markup with the image's size set and loads it lazily.
- **Jobs and mail.** Whatever you use for them today moves to [queues](../../../../docs/queues.md#introduction) and [mail](../../../../docs/mail.md#introduction).

## Sources

- [Next.js 16.4](https://nextjs.org/blog/next-16-4)
- [Next.js 16.5](https://nextjs.org/blog/next-16-5)
- [Installation](https://nextjs.org/docs/app/getting-started/installation)
- [Deploying](https://nextjs.org/docs/app/getting-started/deploying)
- [How to implement authentication in Next.js](https://nextjs.org/docs/app/guides/authentication)
- [Mutating Data](https://nextjs.org/docs/app/getting-started/mutating-data)
- [Server and Client Components](https://nextjs.org/docs/app/getting-started/server-and-client-components)
- [Caching](https://nextjs.org/docs/app/getting-started/caching)
- [Fetching Data](https://nextjs.org/docs/app/getting-started/fetching-data)
- [Forms](https://nextjs.org/docs/app/guides/forms)
- [Background Jobs](https://nextjs.org/docs/app/guides/background-jobs)
- [Streaming](https://nextjs.org/docs/app/guides/streaming)
- [Testing](https://nextjs.org/docs/app/guides/testing)
- [How to use Next.js as a backend for your frontend](https://nextjs.org/docs/app/guides/backend-for-frontend)
- [Proxy](https://nextjs.org/docs/app/api-reference/file-conventions/proxy)
- [How to create a static export of your Next.js application](https://nextjs.org/docs/app/guides/static-exports)
- [next on npm](https://www.npmjs.com/package/next)
