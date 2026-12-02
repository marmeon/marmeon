# Marmeon vs the T3 Stack

Marmeon is a TypeScript framework with [React pages](../../../../docs/pages.md#introduction) that brings the pieces of a backend as one set: [routes and controllers](../../../../docs/controllers.md#introduction), [validation](../../../../docs/validation.md#introduction), [policies](../../../../docs/authorization.md#introduction), [sign-in](../../../../docs/authentication.md#introduction), a [database](../../../../docs/database.md#introduction), [jobs](../../../../docs/queues.md#introduction), [a scheduler](../../../../docs/scheduling.md#introduction) and [mail](../../../../docs/mail.md#introduction), in one codebase. The T3 Stack is a starter: its create-t3-app command writes Next.js, tRPC, Prisma or Drizzle, NextAuth.js and Tailwind into a new app, and after that each piece is its own library with its own documentation and updates. The difference that matters most is what you maintain afterwards: with the T3 Stack the app is yours and each piece moves on its own, and Marmeon is one framework with one upgrade path.

## What each is

Marmeon is a framework for web apps and APIs. Your routes, controllers, policies and views are TypeScript that runs [directly on Node.js 26.10 or newer](../../../../docs/installation.md#requirements), and [types run from the database column to the form error](../../../../docs/why-marmeon.md#what-it-stands-for). A module keeps its [routes in a routes file](../../../../docs/routing.md#route-files), and the app runs as [a Node process](../../../../docs/deployment.md#roles-and-processes).

The T3 Stack, according to its introduction, is a web development stack focused on simplicity, modularity and full-stack typesafety, and create-t3-app is the command line tool that sets up a modular app of it. Each piece is optional, and the template is generated from your choices. The documentation calls it a scaffolding tool, not a framework: once you initialize an app, it is yours. The introduction says that it is not an all-inclusive template and that it expects you to bring your own libraries. The latest release on npm is create-t3-app 7.40.0 from 5 November 2025, and the last commit on its main branch is from 13 December 2025. A new app gets Next.js 15, and an app that includes NextAuth.js gets a beta release of it; the command line tool also offers Better Auth.

## At a glance

| | Marmeon | T3 Stack |
| --- | --- | --- |
| What it is | [One framework, upgraded with one command](../../../../docs/releases.md#how-to-upgrade) | A scaffolding tool; the generated app is yours |
| Routing | [Routes declared in each module's routes file](../../../../docs/routing.md#route-files) | File-system routing from Next.js |
| Pages | [React components, rendered on the server and hydrated](../../../../docs/pages.md#server-rendering) | Next.js pages and layouts |
| Calls from the page | [Actions typed by a route's name](../../../../docs/actions.md#introduction) | tRPC procedures with end-to-end types, when tRPC is chosen |
| Validation | [Validation rules on a route's request](../../../../docs/validation.md#introduction) | Zod checks of tRPC inputs, when tRPC is chosen |
| Database | [Kysely, with SQLite or Postgres](../../../../docs/database.md#introduction) | Prisma or Drizzle on SQLite, MySQL, PostgreSQL or PlanetScale, when chosen |
| Sign-in | [Passwords](../../../../docs/authentication.md#signing-in), [passkeys](../../../../docs/passkeys.md#passwordless-sign-in) and [two-factor](../../../../docs/two-factor-authentication.md#introduction) | NextAuth.js with a Discord provider to start, when chosen |
| Authorization | [Policies in TypeScript](../../../../docs/authorization.md#writing-policies), and [every route decides](../../../../docs/authorization.md#every-route-decides) | A procedure that requires a signed-in user |
| Jobs, schedules, mail and files | [Queues](../../../../docs/queues.md#introduction), [a scheduler](../../../../docs/scheduling.md#introduction), [mail](../../../../docs/mail.md#introduction) and [disks](../../../../docs/storage.md#introduction) | Libraries you bring |
| Deployment | [A Node process or a Docker image](../../../../docs/deployment.md#roles-and-processes) | Guides for Vercel, Netlify and Docker |

## How they differ

### A starter or a framework

The T3 Stack documentation says that create-t3-app is a scaffolding tool, not a framework, and that once you initialize an app, it is yours. Its FAQ says that there is no postinstall command line tool to help you stay up to date. Each piece has its own documentation, and the first-steps page sends you to the docs of the packages your app includes. A new app starts on Next.js 15, with Prisma 6 or Drizzle and Zod 3 when chosen, and NextAuth.js 5.0.0-beta.25 when you choose it, as the package of release 7.40.0 writes them. Each of those libraries has its own releases. For the Next.js parts, see [the Next.js comparison](nextjs.md).

Marmeon is one set of packages. [One command moves every Marmeon package](../../../../docs/releases.md#how-to-upgrade), prints what changed and regenerates the types.

### Typed calls and validation

The T3 Stack documentation presents tRPC for end-to-end typesafe APIs without code generation. A procedure checks its input with Zod, and the app formats Zod errors so the client can read field errors. The documentation says that with tRPC, calling a procedure from outside the tRPC client takes extra steps.

In Marmeon, [an action takes a route's name and is typed by it](../../../../docs/actions.md#introduction), and [forms take their fields from the route's validation schema](../../../../docs/forms.md#fields-and-errors). [Validation covers every route's request](../../../../docs/validation.md#introduction), with [messages](../../../../docs/validation.md#messages), and [a Zod schema works where a rule does](../../../../docs/validation.md#other-libraries).

### Sign-in and access rules

When you choose NextAuth.js, the T3 Stack starts you with a Discord provider and sets up the models and the session for you. The documentation shows a procedure that is protected: the caller must be signed in. A role field is shown as a change you make to the schema yourself. The NextAuth.js page notes that the newest version has migrated to Auth.js, and the Auth.js documentation now says the project is part of Better Auth.

Marmeon brings [sign-in](../../../../docs/authentication.md#introduction), [passkeys](../../../../docs/passkeys.md#introduction) and [two-factor authentication](../../../../docs/two-factor-authentication.md#introduction) in the framework, and [Discord is one of its OAuth providers](../../../../docs/oauth.md#the-built-in-providers). Access rules are [policies](../../../../docs/authorization.md#writing-policies), and [every route decides who may call it](../../../../docs/authorization.md#every-route-decides).

### Jobs, mail and files

The introduction of the T3 Stack says that it expects you to bring your own libraries, and its axioms say that it will not add everything. Its documentation covers no queue, schedule, mail or file storage. Its page of other recommendations lists libraries from individual contributors, not official endorsements.

Marmeon has [queues](../../../../docs/queues.md#introduction), [a scheduler](../../../../docs/scheduling.md#introduction), [mail](../../../../docs/mail.md#introduction) and [storage](../../../../docs/storage.md#introduction) as packages of the same framework, and you test them with [fakes](../../../../docs/fakes.md#introduction).

### Real-time

The T3 Stack's other-recommendations page suggests, for serverless WebSockets, Pusher and Soketi, and for a project focused on WebSockets a more traditional backend. Marmeon pushes [hints over Server-Sent Events](../../../../docs/realtime.md#introduction) to followers of a channel.

### Deployment

The T3 Stack documentation recommends deploying to Vercel and has guides for Netlify and Docker. You run [Marmeon as one Node process or a Docker image](../../../../docs/deployment.md#roles-and-processes), with a queue worker and a scheduler as processes of their own.

## When Marmeon is the better choice

- You want one upgrade path. The T3 Stack documentation says there is no postinstall tool to stay up to date, and Marmeon's [upgrade command](../../../../docs/releases.md#how-to-upgrade) moves every package, prints the entries of the upgrade guide and regenerates the types.
- You want jobs, schedules, mail and files in the framework. The T3 Stack introduction expects you to bring your own libraries, and Marmeon has [queues](../../../../docs/queues.md#introduction), [a scheduler](../../../../docs/scheduling.md#introduction), [mail](../../../../docs/mail.md#introduction) and [storage](../../../../docs/storage.md#introduction).
- You want access rules beyond a signed-in check. The T3 Stack documentation shows a procedure for signed-in callers and a role field you add yourself, and Marmeon has [policies](../../../../docs/authorization.md#writing-policies) and [a check that every route decides](../../../../docs/authorization.md#every-route-decides).
- You want sign-in with passwords, passkeys and two-factor in the framework. A T3 Stack app that includes NextAuth.js gets a beta release of it, with a Discord provider, and Marmeon documents [sign-in](../../../../docs/authentication.md#introduction), [passkeys](../../../../docs/passkeys.md#introduction), [two-factor authentication](../../../../docs/two-factor-authentication.md#introduction) and [OAuth providers](../../../../docs/oauth.md#introduction).
- You want validation with rules and messages in your users' language, on every route. The T3 Stack checks tRPC inputs with Zod, and Marmeon has [validation](../../../../docs/validation.md#introduction) with [messages](../../../../docs/validation.md#messages) on every route.
- You want tests that assert on mail, jobs, files and the clock. The T3 Stack documentation shows a sample Vitest test with a mocked session, and Marmeon has [fakes](../../../../docs/fakes.md#introduction) and [a clock you can move](../../../../docs/time.md#moving-the-clock).
- You want live updates without a third-party service. The T3 Stack documentation points to Pusher and Soketi for serverless WebSockets, and Marmeon has [real-time hints over Server-Sent Events](../../../../docs/realtime.md#introduction).

## When the T3 Stack is the better choice

- Your database is an engine the T3 Stack documentation lists and Marmeon does not take yet. The T3 Stack lets you choose such a database when you create the app, and Marmeon's database layer takes [SQLite or Postgres](../../../../docs/database.md#configuration), with [MySQL not yet selectable](../../../../docs/database.md#mysql).
- Your host runs functions, not long-running processes, such as a serverless platform. The T3 Stack documentation recommends one hosting platform and has guides for two more, while Marmeon [runs each role as a Node process](../../../../docs/deployment.md#roles-and-processes).

## Moving from the T3 Stack

- **tRPC routers.** Procedures become [routes](../../../../docs/routing.md#route-files) with [controllers](../../../../docs/controllers.md#introduction), and calls from the client become [actions typed by a route's name](../../../../docs/actions.md#introduction).
- **Zod inputs.** Keep the schemas, with the library's own messages: [a Zod schema works where a rule does](../../../../docs/validation.md#other-libraries), and its messages are the library's own.
- **Pages.** Pages move into [a module's views folder](../../../../docs/pages.md#where-pages-live), where each file is a page.
- **Prisma or Drizzle.** The schema becomes [migrations](../../../../docs/migrations.md#introduction) and generated table types. [A database that another tool made](../../../../docs/database.md#a-database-another-tool-manages) is refused until you run the migrate command. Marmeon takes SQLite or Postgres, so a MySQL database has no counterpart yet.
- **NextAuth.js.** A Discord sign-in becomes [the discord provider of the OAuth package](../../../../docs/oauth.md#the-built-in-providers), and users live in [your app's users table](../../../../docs/authentication.md#introduction).
- **Seed scripts.** They become [seeders and factories](../../../../docs/seeding.md#introduction).
- **Tailwind.** [Keep it](../../../../docs/styling.md#cascade-layers); the styling page names the layer order.
- **Jobs and mail.** Whatever you use for them today moves to [queues](../../../../docs/queues.md#introduction) and [mail](../../../../docs/mail.md#introduction).

## Sources

- [Introduction](https://create.t3.gg/en/introduction)
- [Why CT3A?](https://create.t3.gg/en/why)
- [Installation](https://create.t3.gg/en/installation)
- [First Steps](https://create.t3.gg/en/usage/first-steps)
- [tRPC](https://create.t3.gg/en/usage/trpc)
- [NextAuth.js](https://create.t3.gg/en/usage/next-auth)
- [Prisma](https://create.t3.gg/en/usage/prisma)
- [Drizzle](https://create.t3.gg/en/usage/drizzle)
- [Vercel](https://create.t3.gg/en/deployment/vercel)
- [Netlify](https://create.t3.gg/en/deployment/netlify)
- [Docker](https://create.t3.gg/en/deployment/docker)
- [FAQ](https://create.t3.gg/en/faq)
- [Other Recommendations](https://create.t3.gg/en/other-recs)
- [create-t3-app on npm](https://www.npmjs.com/package/create-t3-app)
- [create-t3-app 7.40.0 release](https://github.com/t3-oss/create-t3-app/releases/tag/create-t3-app%407.40.0)
- [create-t3-app repository](https://github.com/t3-oss/create-t3-app)
- [Auth.js getting started](https://authjs.dev/getting-started)
