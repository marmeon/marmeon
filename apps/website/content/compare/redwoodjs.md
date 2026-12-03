# Marmeon vs RedwoodJS

Marmeon is a TypeScript framework with [React pages](../../../../docs/pages.md#introduction) that brings the pieces of a backend as one set: [routes and controllers](../../../../docs/controllers.md#introduction), [validation](../../../../docs/validation.md#introduction), [policies](../../../../docs/authorization.md#introduction), [sign-in](../../../../docs/authentication.md#introduction), a [database](../../../../docs/database.md#introduction), [jobs](../../../../docs/queues.md#introduction), [a scheduler](../../../../docs/scheduling.md#introduction) and [mail](../../../../docs/mail.md#introduction), in one codebase. RedwoodJS is a full-stack React framework that joins a web side and an API side with GraphQL, and it now runs as Redwood GraphQL. The difference that matters most is the road a request takes and the state of the project: Redwood's makers are winding down its development, and Marmeon reaches a page through routes, controllers and props.

## What each is

Marmeon is a framework for web apps and APIs. Your routes, controllers, policies and views are TypeScript that runs [directly on Node.js 26.10 or newer](../../../../docs/installation.md#requirements), and [types run from the database column to the form error](../../../../docs/why-marmeon.md#what-it-stands-for). A module keeps its [routes in a routes file](../../../../docs/routing.md#route-files), and the app runs as [a Node process](../../../../docs/deployment.md#roles-and-processes).

RedwoodJS calls itself the full-stack web framework designed to help you grow from side project to startup, and it weaves together React, GraphQL, Prisma, TypeScript, Jest and Storybook. A Redwood app is two apps, a web side in React and an API side, with GraphQL as the glue between them. The original framework now runs as Redwood GraphQL, and its repository is named accordingly, while the documentation site still says RedwoodJS, which is the name this page uses. The release notes of version 8.9.0 say its makers are winding down development of Redwood GraphQL and ask you to migrate if you want further security updates, bug fixes and new features. They also point to a fork that others maintain.

## At a glance

| | Marmeon | RedwoodJS |
| --- | --- | --- |
| What you run | [A Node process or a Docker image](../../../../docs/deployment.md#the-docker-image) | Web assets on a CDN and the API on a serverless backend, or traditional infrastructure |
| Routing | [Routes declared in each module's routes file](../../../../docs/routing.md#route-files) | A router that lists all routes in a single file |
| Pages | [React components, rendered on the server and hydrated](../../../../docs/pages.md#server-rendering) | React in the browser, with prerendering of chosen routes at build time |
| Handling a request | [Controllers](../../../../docs/controllers.md#introduction) | GraphQL, with services as the resolvers |
| Loading data for a page | [Props from the controller](../../../../docs/pages.md#props), and [deferred props](../../../../docs/deferred-props.md#deferred-props) for slow parts | Cells, React components that run a GraphQL query and show its states |
| Database | [Kysely](../../../../docs/database.md#introduction), with SQLite, Postgres or [MySQL 8.4 or newer](../../../../docs/database.md#mysql) | Prisma, with its migrations |
| Sign-in | [Passwords](../../../../docs/authentication.md#signing-in), [remember me](../../../../docs/authentication.md#remember-me), [passkeys](../../../../docs/passkeys.md#passwordless-sign-in) and [two-factor](../../../../docs/two-factor-authentication.md#introduction) | A self-hosted provider with a session cookie and optional WebAuthn, or one of several hosted providers |
| Authorization | [Policies in TypeScript](../../../../docs/authorization.md#writing-policies), and [every route decides](../../../../docs/authorization.md#every-route-decides) | Roles, with an auth directive on each generated GraphQL schema file |
| Jobs | [Queues with workers](../../../../docs/queues.md#introduction) | Named queues with workers, stored in your database |
| Real-time | [Channels that send hints](../../../../docs/realtime.md#introduction) | GraphQL subscriptions and live queries |
| Files | [Disks, S3 and uploads](../../../../docs/storage.md#introduction) | Storage and uploads, labelled experimental |

## How they differ

### Two apps or one request path

A Redwood app has a web side and an API side. Redwood uses GraphQL as the glue between them, and it turns the idea of a GraphQL resolver into a service. A cell is a React component that runs a query and renders its loading, empty, failure and success states.

Marmeon has one request path: [a route](../../../../docs/routing.md#route-files) leads to [a controller](../../../../docs/controllers.md#introduction), and the controller hands [its props](../../../../docs/pages.md#props) to a page. Data that arrives later, the job a cell does, becomes [a deferred prop](../../../../docs/deferred-props.md#deferred-props) of the same page.

### Where pages render

Redwood's documentation says it currently supports prerendering at build time, and the page becomes dynamic once the JavaScript has loaded in the browser.

Marmeon [renders every page on the server first and streams it](../../../../docs/pages.md#server-rendering), then the browser hydrates it. A page can [turn server rendering off](../../../../docs/pages.md#server-rendering).

### Sign-in and access rules

Redwood ships a self-hosted provider that keeps the session in a cookie, with optional WebAuthn, and it integrates hosted providers such as Auth0, Clerk and Supabase. Access control is role-based, and the API side is locked down by default because each generated GraphQL schema file carries an auth directive.

Marmeon has [sign-in](../../../../docs/authentication.md#introduction) with [passkeys](../../../../docs/passkeys.md#introduction) and [two-factor authentication](../../../../docs/two-factor-authentication.md#introduction). Access rules are [policies](../../../../docs/authorization.md#writing-policies), and [every route decides](../../../../docs/authorization.md#every-route-decides) who may call it, or the app does not start.

### Jobs, schedules and files

Redwood's job system has scheduling, storage and execution, with named queues and a Prisma adapter that stores jobs in your database. For recurring jobs its documentation says native syntax will come soon, and until then a job schedules another copy of itself. Its storage and uploads are labelled experimental, with breaking changes possible in minor and patch releases, and it builds in a file system adapter and a memory adapter.

Marmeon has [jobs on queues](../../../../docs/queues.md#introduction) and [a scheduler](../../../../docs/scheduling.md#defining-tasks) that runs [tasks when they are due](../../../../docs/scheduling.md#introduction). [File storage](../../../../docs/storage.md#introduction) has [an S3 disk](../../../../docs/storage.md#s3) and [uploads](../../../../docs/storage.md#uploads).

### Live updates

Redwood's real-time support uses GraphQL subscriptions and live queries over server-sent events, which push data to the client. Its documentation says it relies on a serverful deployment to keep a long-running connection open.

Marmeon sends [hints, not data](../../../../docs/realtime.md#why-hints-not-data): a page follows a channel, and when something changes the tab reloads the props it named through the page's own route, so the route and its policies decide what the tab sees.

### Deployment

Redwood's documentation says it is designed for both serverless and traditional infrastructure deployments. On the serverless path, web assets go to a CDN and the API code to a serverless backend, and the GraphQL endpoint is itself a serverless function.

You run [Marmeon as one Node process or a Docker image](../../../../docs/deployment.md#roles-and-processes), with [a queue worker and a scheduler](../../../../docs/deployment.md#roles-and-processes) as processes of their own.

### RedwoodSDK

RedwoodSDK is the makers' new direction: their April 2025 announcement says it is the future of their framework efforts. Its documentation describes a React framework for Cloudflare that starts as a Vite plugin with server-side rendering, React Server Components, server functions, streaming responses and real-time capabilities. It is a separate framework, and this page compares the original.

## When Marmeon is the better choice

- You want a framework with a written support policy. Marmeon's [release policy](../../../../docs/releases.md#which-versions-get-fixes) says which versions get fixes and security fixes, where the release notes of Redwood GraphQL 8.9.0 say its makers are winding down development.
- You want pages rendered on the server for each request, with props from a controller. Marmeon [renders every page on the server first](../../../../docs/pages.md#server-rendering) and hands it [props from a controller](../../../../docs/controllers.md#introduction), where Redwood's documentation says it currently supports prerendering at build time.
- You want one request path instead of two apps joined by GraphQL. Marmeon goes from [a route](../../../../docs/routing.md#route-files) to [a controller](../../../../docs/controllers.md#introduction) to a page, with [deferred props](../../../../docs/deferred-props.md#deferred-props) for the parts that load later, where Redwood has cells, GraphQL schema files, services and resolvers.
- You run tasks on a schedule. Marmeon has [a scheduler](../../../../docs/scheduling.md#introduction) that also covers [several servers and long runs](../../../../docs/scheduling.md#several-servers-and-long-runs), where Redwood's documentation says its job system will soon have native syntax for recurring jobs and has a job schedule another copy of itself in the meantime.
- You want access rules as policies, with a check that every route decides. Redwood locks the API side down by default and controls access by role, where Marmeon writes them as [policies](../../../../docs/authorization.md#writing-policies) and [refuses to start when any route does not decide](../../../../docs/authorization.md#every-route-decides).
- You want file storage that is not labelled experimental. Marmeon has [file storage](../../../../docs/storage.md#introduction) with [S3](../../../../docs/storage.md#s3) and [uploads](../../../../docs/storage.md#uploads), where Redwood's documentation calls its storage and uploads experimental and says breaking changes will be made in minor and patch releases until it is stable.
- You want tests that assert on mail, jobs, files and the clock. Marmeon has [fakes for them](../../../../docs/fakes.md#introduction) and [a clock you can move](../../../../docs/time.md#moving-the-clock), where Redwood's documentation describes a test mode for mail and in-memory storage.

## When RedwoodJS is the better choice

- You keep a GraphQL API that clients depend on, such as mobile apps or partners. Redwood serves GraphQL, and Marmeon's API routes answer with JSON, so those clients change with the move.
- You need live updates that carry data. Redwood's subscriptions and live queries push data to the client, where Marmeon's streams carry hints and the tab reloads through its route.
- You deploy the API as serverless functions. Redwood's documentation describes a serverless backend for the API code, where Marmeon runs as long-lived processes.

## Moving from RedwoodJS

- **Routes.** The routes file becomes entries in [a routes file](../../../../docs/routing.md#route-files) of a module, and routes that need a signed-in user use [auth middleware](../../../../docs/authentication.md#protecting-routes).
- **Components.** Pages move into [a module's views folder](../../../../docs/pages.md#where-pages-live), where each file is a page. Other components stay as they are.
- **Cells.** A cell becomes [a controller that hands its page props](../../../../docs/controllers.md#introduction), and the parts that load later become [deferred props](../../../../docs/deferred-props.md#deferred-props).
- **Schema files and services.** A GraphQL schema file and its service become [a controller](../../../../docs/controllers.md#writing-controllers) and [queries](../../../../docs/queries.md#introduction) that read and write your tables.
- **GraphQL clients.** Clients of your GraphQL API call [API routes that answer with JSON](../../../../docs/responses.md#json) and read [an API token](../../../../docs/api-tokens.md#authenticating-requests).
- **Validation and forms.** Service validations become [a validation schema](../../../../docs/validation.md#introduction) on the route, and forms show [field errors](../../../../docs/forms.md#fields-and-errors).
- **Data.** Prisma models do not carry over as code. [Marmeon's migrations](../../../../docs/migrations.md#introduction) and [Kysely](../../../../docs/database.md#introduction) take their place. A database with tables but no record of migrations is refused until you run [the migrate command](../../../../docs/database.md#a-database-another-tool-manages), and tables it did not make stay as they are and unknown to Marmeon.
- **Seeds.** Seed scripts become [seeders](../../../../docs/seeding.md#writing-seeders).
- **Sign-in.** The self-hosted provider becomes [sign-in](../../../../docs/authentication.md#introduction) and [passkeys](../../../../docs/passkeys.md#introduction), and users live in [your app's users table](../../../../docs/authentication.md#the-user-type-and-where-users-come-from). If you use a service such as Auth0 or Okta, Marmeon connects it through [OpenID Connect](../../../../docs/oauth.md#openid-connect-providers). If you use Supabase for sign-in, [Marmeon vs Supabase](supabase.md) covers that move.
- **Passwords.** Marmeon checks [Argon2id and scrypt hashes](../../../../docs/hashing.md#drivers). Users whose hashes have another format set a new password through [the reset flow](../../../../docs/passwords.md#resetting-the-password).
- **Roles.** Role checks become [policies](../../../../docs/authorization.md#writing-policies), and [abilities for the page](../../../../docs/authorization.md#abilities-for-the-page) tell the page what the user may do.
- **Jobs.** Jobs with named queues become [jobs](../../../../docs/queues.md#writing-jobs) on [queues](../../../../docs/queues.md#introduction), and a job that sets `tries` is [retried after its `backoff`](../../../../docs/queues.md#retries-and-failures).
- **Recurring jobs.** A job that schedules its next run becomes [a task in the schedule](../../../../docs/scheduling.md#defining-tasks).
- **Mail.** Mailer handlers and renderers become [mail classes with views](../../../../docs/mail.md#writing-mails) and [previews](../../../../docs/mail.md#previews).
- **Real-time.** Subscriptions and live queries become [channels and hints](../../../../docs/realtime.md#introduction). For several processes, use [the database or Redis driver](../../../../docs/realtime.md#more-than-one-process).
- **Uploads.** Storage and uploads become [disks and uploads](../../../../docs/storage.md#uploads).
- **Tests.** Mail test mode and in-memory storage become [fakes](../../../../docs/fakes.md#introduction), and the rest moves to [the test app](../../../../docs/testing.md#introduction) and [database tests](../../../../docs/database-testing.md#introduction).

## Sources

- [Redwood GraphQL 8.9.0 release notes](https://github.com/redwoodjs/graphql/releases/tag/v8.9.0)
- [Redwood GraphQL repository](https://github.com/redwoodjs/graphql)
- [@redwoodjs/core on npm](https://www.npmjs.com/package/@redwoodjs/core)
- [Introduction](https://docs.redwoodjs.com/docs/introduction)
- [What is Redwood?](https://docs.redwoodjs.com/docs/tutorial/chapter0/what-is-redwood)
- [Router](https://docs.redwoodjs.com/docs/router)
- [Prerender](https://docs.redwoodjs.com/docs/prerender)
- [Cells](https://docs.redwoodjs.com/docs/cells)
- [Services](https://docs.redwoodjs.com/docs/services)
- [Authentication](https://docs.redwoodjs.com/docs/authentication)
- [Self-hosted authentication](https://docs.redwoodjs.com/docs/auth/dbauth)
- [Role-based access control](https://docs.redwoodjs.com/docs/how-to/role-based-access-control-rbac)
- [Background jobs](https://docs.redwoodjs.com/docs/background-jobs)
- [Mailer](https://docs.redwoodjs.com/docs/mailer)
- [Realtime](https://docs.redwoodjs.com/docs/realtime)
- [Uploads and storage](https://docs.redwoodjs.com/docs/uploads)
- [Deploy introduction](https://docs.redwoodjs.com/docs/deploy/introduction)
- [From RedwoodJS to RedwoodSDK](https://rwsdk.com/blog/redwoodjs-to-redwoodsdk)
- [What is RedwoodSDK?](https://docs.rwsdk.com)
