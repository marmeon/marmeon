# Marmeon vs Supabase

Marmeon is a TypeScript framework that brings the pieces of a backend as one set: [routes and controllers](../../../../docs/controllers.md#introduction), [policies](../../../../docs/authorization.md#introduction), [jobs](../../../../docs/queues.md#introduction), [a scheduler](../../../../docs/scheduling.md#introduction), [mail](../../../../docs/mail.md#introduction) and [sign-in](../../../../docs/authentication.md#introduction), in one codebase you write and run as your own Node process. Supabase is a hosted platform around Postgres, with sign-in, file storage and a generated data API that a front end can call directly. The difference that matters most is where your backend logic lives. The two can meet, because Marmeon [runs on Postgres](../../../../docs/database.md#postgres) and a Supabase database is a Postgres database with a standard connection string.

## What each is

Marmeon is a framework for web apps and APIs. Your routes, policies, jobs and views are TypeScript that you write, and the app runs as [a Node process](../../../../docs/deployment.md#roles-and-processes) on [Node.js 26.10 or newer](../../../../docs/installation.md#requirements), on Linux and macOS. It keeps its data through [Kysely](../../../../docs/database.md#introduction), and the types of your tables come from your migrations.

Supabase gives every project [a full Postgres database](https://supabase.com/docs/guides/database/overview) and builds services around it: an API, Auth, Storage, Realtime, Edge Functions, Cron and Queues. You can use the API [directly from the browser, or next to your own API server](https://supabase.com/docs/guides/api). You can run Supabase yourself with Docker Compose, as a single project.

## At a glance

| | Marmeon | Supabase |
| --- | --- | --- |
| Where the logic lives | [One TypeScript codebase](../../../../docs/why-marmeon.md#what-it-stands-for) | Database functions, triggers, RLS policies, Edge Functions and client code |
| What you run | Your own app as a [Node process](../../../../docs/deployment.md#roles-and-processes) | A hosted project, or a self-hosted single project |
| Database | [SQLite by default, Postgres with the pg driver](../../../../docs/database.md#configuration), or [MySQL 8.4 or newer with the mysql2 driver](../../../../docs/database.md#mysql) | Postgres in every project |
| Data access | Your routes and controllers, with [typed queries](../../../../docs/database.md#introduction) | A REST API from PostgREST, and GraphQL through pg_graphql |
| Authorization | [Policies in TypeScript](../../../../docs/authorization.md#writing-policies), and [every route decides](../../../../docs/authorization.md#every-route-decides) | Row Level Security policies in the database |
| Sign-in | [Passwords](../../../../docs/authentication.md#signing-in), [passkeys](../../../../docs/passkeys.md#introduction), [two-factor](../../../../docs/two-factor-authentication.md#introduction) and [social login](../../../../docs/oauth.md#the-built-in-providers) | Password, magic link, one-time password, phone, social login, SAML SSO and MFA; passkeys are experimental |
| Files | [Local or S3 disks](../../../../docs/storage.md#introduction), public or private | Storage with the S3 protocol, a CDN and image transformations |
| Real-time | [Hints over channels](../../../../docs/realtime.md#introduction), with data reloaded through the route | Broadcast, Presence and Postgres Changes |
| Server code | [Controllers](../../../../docs/controllers.md#introduction) and [jobs](../../../../docs/queues.md#introduction) | Edge Functions on a Deno-compatible runtime |
| Scheduled work | [A scheduler](../../../../docs/scheduling.md#introduction) | Cron, in beta |
| Queues | [Jobs with workers](../../../../docs/queues.md#introduction) | Queues, in public alpha |
| Hosting | [One Node process or a Docker image](../../../../docs/deployment.md#the-docker-image) | The Supabase platform, or Docker Compose |

## How they differ

### Where the business logic lives

In a Supabase app, the logic of the backend spreads across several places, each with its own language, deployment and way to test. [Database functions](https://supabase.com/docs/guides/database/functions) live inside the database, are written in SQL or a procedural language such as plpgsql, and are called from the app as remote procedure calls. [Triggers](https://supabase.com/docs/guides/database/postgres/triggers) run such a function automatically on table events. [Row Level Security policies](https://supabase.com/docs/guides/database/postgres/row-level-security) are rules written in SQL and attached to tables. [Edge Functions](https://supabase.com/docs/guides/functions) are TypeScript on Deno, deployed through the dashboard, the CLI or MCP. The client code calls [the data API](https://supabase.com/docs/guides/api) directly from the browser. The database code is [tested in SQL with pgTAP](https://supabase.com/docs/guides/database/testing), and Edge Functions [with Deno's test runner](https://supabase.com/docs/guides/functions/unit-test).

In Marmeon, the logic lives in one TypeScript codebase: [controllers](../../../../docs/controllers.md#introduction), [validation](../../../../docs/validation.md#introduction), [policies](../../../../docs/authorization.md#writing-policies), [jobs](../../../../docs/queues.md#writing-jobs) and [mail](../../../../docs/mail.md#writing-mails). [Types run from the database column to the form error](../../../../docs/why-marmeon.md#what-it-stands-for), and you test it all with [one test runner](../../../../docs/testing.md#introduction), with [fakes for mail, the queue, storage and the schedule](../../../../docs/fakes.md#introduction).

### Who writes the backend

With Marmeon, you write the backend. A request reaches [a route](../../../../docs/routing.md#route-files), [a controller](../../../../docs/controllers.md#introduction) and a [policy](../../../../docs/authorization.md#introduction), and your code decides what the response holds. With Supabase, the data API sits on your tables, and a front end or a mobile app can call it without a server of your own. Supabase also lets you run a server of your own next to the API.

### Where authorization lives

Marmeon keeps authorization in TypeScript. A policy is [a plain class with one method per ability](../../../../docs/authorization.md#writing-policies), and [a route that does not say who may call it does not start](../../../../docs/authorization.md#every-route-decides). Supabase keeps it in the database as Row Level Security. A table in an exposed schema without RLS is readable and writable by any role with a grant on it. The roles for requests are anon and authenticated, and the service role bypasses RLS.

### Sign-in

Marmeon brings [password sign-in](../../../../docs/authentication.md#signing-in) with [remember me](../../../../docs/authentication.md#remember-me), [passkeys](../../../../docs/passkeys.md#passwordless-sign-in), [two-factor authentication](../../../../docs/two-factor-authentication.md#introduction), [API tokens](../../../../docs/api-tokens.md#introduction) and [five built-in social providers](../../../../docs/oauth.md#the-built-in-providers). You can add [your own provider](../../../../docs/oauth.md#your-own-provider) or an [OpenID Connect provider](../../../../docs/oauth.md#openid-connect-providers). Supabase Auth lists password, magic link, one-time password, social sign-in and single sign-on, with nineteen social providers and any OAuth2 or OIDC provider. It adds phone sign-in through MessageBird, Twilio or Vonage, SAML 2.0 single sign-on, and MFA with an authenticator app or phone messages. Its passkey support is experimental, and its documentation says the API may change without notice.

### Files and real-time

Marmeon writes files to [local or S3 disks](../../../../docs/storage.md#introduction) and gives private files [signed links](../../../../docs/storage.md#public-and-private-files). Supabase Storage speaks the S3 protocol, serves files through a CDN and transforms images. For live updates, Marmeon sends [a hint](../../../../docs/realtime.md#why-hints-not-data) over a channel, and every tab that follows it reloads its data through the route and its policies. Supabase Realtime sends messages between clients, tracks presence and streams changes from the database.

### Background work

Marmeon runs [jobs on a queue](../../../../docs/queues.md#introduction) and [tasks on a schedule](../../../../docs/scheduling.md#introduction), each in a process of its own. Supabase runs short-lived Edge Functions, and its documentation advises to move heavy long-running jobs to background workers. Its Cron is built on the pg_cron extension, and its Queues on pgmq.

## When Marmeon is the better choice

- You run jobs that retry and run for a long time. Marmeon has jobs that set their own [retries and failures](../../../../docs/queues.md#retries-and-failures), [workers](../../../../docs/queues.md#running-workers) and [a scheduler](../../../../docs/scheduling.md#introduction), where Supabase Queues are in public alpha and Cron is in beta.
- You want server-rendered pages in the same app as your data. Marmeon [renders every page on the server first](../../../../docs/pages.md#server-rendering), while a Supabase project gets its pages from the front end you pick.
- You want request input checked with field errors in your users' language. Marmeon's [validation](../../../../docs/validation.md#introduction) comes with [messages](../../../../docs/validation.md#messages) you translate, where Supabase's pg_jsonschema extension checks JSON columns on stored data.
- You want access rules in TypeScript next to your routes. Marmeon writes them as [policies](../../../../docs/authorization.md#writing-policies) and [refuses to start when a route does not decide who may call it](../../../../docs/authorization.md#every-route-decides), where Supabase uses Row Level Security policies in SQL.
- You send mail from your app, with views and previews. Marmeon has [mail](../../../../docs/mail.md#introduction) with [previews](../../../../docs/mail.md#previews), where Supabase's documentation covers the emails of its Auth service.
- You want tests that assert on mail, jobs, files and the clock without real services. Marmeon has [fakes for all of them](../../../../docs/fakes.md#introduction) and [a clock you can move](../../../../docs/time.md#moving-the-clock), where the Supabase documentation covers pgTAP for the database and Deno tests for Edge Functions.
- You run the backend yourself and want everything it does to come with it. Supabase's self-hosting guide says some features of the managed platform are not available when self-hosting, and Marmeon runs as [a Node process or a Docker image](../../../../docs/deployment.md#the-docker-image) or on [one server with Compose](../../../../docs/deployment.md#one-server-with-compose).

## When Supabase is the better choice

- You want no server of your own: your front end talks to the hosted API directly, through official client libraries.
- You want managed backups, point-in-time recovery or database branching from the platform, on paid plans.
- You need SAML single sign-on for a company's identity provider.

## Using Marmeon with Supabase

You can keep the Supabase database and put Marmeon in front of it as the server.

- **The connection.** Set `DB_DRIVER=pgsql` and point `DB_URL` at the database, with [the pg driver](../../../../docs/database.md#postgres) installed. A direct connection uses IPv6 unless the project has the IPv4 add-on, and Supabase's documentation recommends a direct connection for migrations.
- **Who owns the tables.** For tables that Supabase or its CLI migrations own, set `DB_MANAGED=false` on the default connection, or `managed: false` in `defineConnection()`. Marmeon then leaves the tables as they are and its migration commands refuse to touch them, as [the docs for a database another tool manages](../../../../docs/database.md#a-database-another-tool-manages) describe. Such a connection has none of Marmeon's own tables ([jobs, sessions, cache](../../../../docs/migrations.md#the-frameworks-tables)). Define a second connection that Marmeon migrates with [`defineConnection()`](../../../../docs/database.md#more-connections), and point [`QUEUE_DATABASE_CONNECTION`](../../../../docs/queues.md#configuration) at it, and with the `database` drivers also `SESSION_CONNECTION` and `CACHE_CONNECTION`. If Marmeon makes its own tables in the Supabase database, leave the setting off.
- **Access rules.** Supabase's documentation says the postgres role has the bypassrls attribute, and that direct connections log in as that role. A Marmeon app on that role is not limited by RLS policies, so its access rules are [policies in TypeScript](../../../../docs/authorization.md#writing-policies).
- **Files.** Marmeon's S3 disk takes [an endpoint and path-style addressing](../../../../docs/storage.md#configuration) for an S3-compatible store, so it can read and write files in Supabase Storage. The Supabase documentation lists CORS among the S3 features it does not implement, and Marmeon's [direct uploads need CORS on the bucket](../../../../docs/storage.md#uploads), so try them against your bucket before you rely on them.

## Moving from Supabase

- **Database.** Keep the database and connect to it, as [Using Marmeon with Supabase](#using-marmeon-with-supabase) describes.
- **Tables.** A database with tables but no record of migrations is refused until you run [`marmeon migrate`](../../../../docs/database.md#a-database-another-tool-manages). Tables that Marmeon did not make stay as they are and unknown to it.
- **Policies.** RLS policies become [policies in TypeScript](../../../../docs/authorization.md#writing-policies), and the section above says why you do not rely on RLS for a server app.
- **Users.** Users live in Supabase Auth's own schema. In Marmeon, [your app's users table](../../../../docs/authentication.md#the-user-type-and-where-users-come-from) holds them.
- **Passwords.** Supabase stores new passwords as bcrypt hashes in the users table of its auth schema, in your own database. Marmeon checks [Argon2id and scrypt hashes](../../../../docs/hashing.md#drivers), so users set a new password through [the reset flow](../../../../docs/passwords.md#resetting-the-password).
- **Files.** Supabase Storage implements the commonly used endpoints of the S3 protocol rather than all of them, and [Using Marmeon with Supabase](#using-marmeon-with-supabase) covers the S3 disk.
- **Real-time and functions.** Realtime subscriptions become [channels and hints](../../../../docs/realtime.md#why-hints-not-data). Edge Functions become [controllers](../../../../docs/controllers.md#introduction) and [jobs](../../../../docs/queues.md#introduction).

## Sources

- [Supabase Features](https://supabase.com/docs/guides/getting-started/features)
- [Edge Functions routing](https://supabase.com/docs/guides/functions/routing)
- [Next.js quickstart](https://supabase.com/docs/guides/getting-started/quickstarts/nextjs)
- [pg_jsonschema](https://supabase.com/docs/guides/database/extensions/pg_jsonschema)
- [Auth SMTP](https://supabase.com/docs/guides/auth/auth-smtp)
- [Database overview](https://supabase.com/docs/guides/database/overview)
- [Data REST API](https://supabase.com/docs/guides/api)
- [Client Libraries](https://supabase.com/docs/guides/api/rest/client-libs)
- [Database functions](https://supabase.com/docs/guides/database/functions)
- [Postgres Triggers](https://supabase.com/docs/guides/database/postgres/triggers)
- [Testing Your Database](https://supabase.com/docs/guides/database/testing)
- [Row Level Security](https://supabase.com/docs/guides/database/postgres/row-level-security)
- [Auth](https://supabase.com/docs/guides/auth)
- [Passkey authentication](https://supabase.com/docs/guides/auth/passkeys)
- [Supabase Auth multi-factor authentication](https://supabase.com/docs/guides/auth/auth-mfa)
- [Phone sign-in](https://supabase.com/docs/guides/auth/phone-login)
- [Single Sign-On with SAML 2.0 for Projects](https://supabase.com/docs/guides/auth/sso/auth-sso-saml)
- [Migrate from Auth0 to Supabase Auth](https://supabase.com/kb/guides/migrate-from-auth0)
- [Storage](https://supabase.com/docs/guides/storage)
- [S3 Compatibility](https://supabase.com/docs/guides/storage/s3/compatibility)
- [Realtime](https://supabase.com/docs/guides/realtime)
- [Edge Functions](https://supabase.com/docs/guides/functions)
- [Testing your Edge Functions](https://supabase.com/docs/guides/functions/unit-test)
- [Cron](https://supabase.com/docs/guides/cron)
- [Supabase Queues](https://supabase.com/docs/guides/queues)
- [Branching](https://supabase.com/docs/guides/deployment/branching)
- [Database Backups](https://supabase.com/docs/guides/platform/backups)
- [Self-Hosting](https://supabase.com/docs/guides/self-hosting)
- [Connect to your database](https://supabase.com/docs/guides/database/connecting-to-postgres)
- [Supabase CLI releases](https://github.com/supabase/cli/releases)
