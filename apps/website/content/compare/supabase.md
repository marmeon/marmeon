# Marmeon vs Supabase

Marmeon is a TypeScript framework: you write the backend, and it runs as your own Node process. Supabase is a hosted platform around Postgres, with sign-in, file storage and a generated data API. The two can meet, because Marmeon [runs on Postgres](../../../../docs/database.md#postgres) and a Supabase database is a Postgres database with a standard connection string.

## What each is

Marmeon is a framework for web apps and APIs. Your routes, policies, jobs and views are TypeScript that you write, and the app runs as [a Node process](../../../../docs/deployment.md#roles-and-processes) on [Node.js 26.10 or newer](../../../../docs/installation.md#requirements), on Linux and macOS. It keeps its data through [Kysely](../../../../docs/database.md#introduction), and the types of your tables come from your migrations.

Supabase gives every project [a full Postgres database](https://supabase.com/docs/guides/database/overview) and builds services around it: an API, Auth, Storage, Realtime, Edge Functions, Cron and Queues. You can use the API [directly from the browser, or next to your own API server](https://supabase.com/docs/guides/api). You can run Supabase yourself with Docker Compose, as a single project.

## At a glance

| | Marmeon | Supabase |
| --- | --- | --- |
| What you run | Your own app as a [Node process](../../../../docs/deployment.md#roles-and-processes) | A hosted project, or a self-hosted single project |
| Database | [SQLite by default, Postgres with the pg driver](../../../../docs/database.md#configuration) | Postgres in every project |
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

### Who writes the backend

With Marmeon, you write the backend. A request reaches a route, a controller and a [policy](../../../../docs/authorization.md#introduction), and your code decides what the response holds. With Supabase, the data API sits on your tables, and a front end or a mobile app can call it without a server of your own. Supabase also lets you run a server of your own next to the API.

### Where authorization lives

Marmeon keeps authorization in TypeScript. A policy is [a plain class with one method per ability](../../../../docs/authorization.md#writing-policies), and [a route that does not say who may call it does not start](../../../../docs/authorization.md#every-route-decides). Supabase keeps it in the database as Row Level Security. A table in an exposed schema without RLS is readable and writable by any role with a grant on it. The roles for requests are anon and authenticated, and the service role bypasses RLS.

### Sign-in

Marmeon brings [password sign-in](../../../../docs/authentication.md#signing-in) with [remember me](../../../../docs/authentication.md#remember-me), [passkeys](../../../../docs/passkeys.md#passwordless-sign-in), [two-factor authentication](../../../../docs/two-factor-authentication.md#introduction), [API tokens](../../../../docs/api-tokens.md#introduction) and [five built-in social providers](../../../../docs/oauth.md#the-built-in-providers). You can add [your own provider](../../../../docs/oauth.md#your-own-provider) or an [OpenID Connect provider](../../../../docs/oauth.md#openid-connect-providers). Supabase Auth lists password, magic link, one-time password, social sign-in and single sign-on, with nineteen social providers and any OAuth2 or OIDC provider. It adds phone sign-in through MessageBird, Twilio or Vonage, SAML 2.0 single sign-on, and MFA with an authenticator app or phone messages. Its passkey support is experimental, and its documentation says the API may change without notice.

### Files and real-time

Marmeon writes files to [local or S3 disks](../../../../docs/storage.md#introduction) and gives private files [signed links](../../../../docs/storage.md#public-and-private-files). Supabase Storage speaks the S3 protocol, serves files through a CDN and transforms images. For live updates, Marmeon sends [a hint](../../../../docs/realtime.md#why-hints-not-data) over a channel, and every tab that follows it reloads its data through the route and its policies. Supabase Realtime sends messages between clients, tracks presence and streams changes from the database.

### Background work

Marmeon runs [jobs on a queue](../../../../docs/queues.md#introduction) and [tasks on a schedule](../../../../docs/scheduling.md#introduction), each in a process of its own. Supabase runs short-lived Edge Functions, and its documentation advises to move heavy long-running jobs to background workers. Its Cron is built on the pg_cron extension, and its Queues on pgmq.

## When Supabase is the better choice

- You want no server of your own, and your front end or mobile app talks to the hosted API directly.
- You need one data API for several clients, and you want official client libraries in JavaScript, Dart, Swift, Python, C# and Kotlin.
- You want managed backups, point-in-time recovery or database branching from the platform. Backups and point-in-time recovery are features of paid plans.
- You need SAML single sign-on, phone sign-in, or a social provider beyond the five that Marmeon brings.
- You keep vector embeddings next to your data and want pgvector in the same database.
- Your team prefers to write authorization as SQL policies in the database.

## Moving from Supabase

- **Database.** Keep the database and point `DB_URL` at it, with `DB_DRIVER=pgsql` and [the pg driver](../../../../docs/database.md#postgres). Supabase direct connections use IPv6 unless the project has the IPv4 add-on, and its documentation recommends a direct connection for migrations.
- **Tables.** A database with tables but no record of migrations is refused until you run [`marmeon migrate`](../../../../docs/database.md#a-database-another-tool-manages). Tables that Marmeon did not make stay as they are and unknown to it. The setting `managed: false` is for a database that Supabase keeps owning.
- **Policies.** RLS policies become [policies in TypeScript](../../../../docs/authorization.md#writing-policies). Supabase's documentation says the postgres role has the bypassrls attribute and that direct connections log in as that role, so write the checks in your policies and do not rely on RLS for a server app.
- **Users.** Users live in Supabase Auth's own schema. In Marmeon, [your app's users table](../../../../docs/authentication.md#the-user-type-and-where-users-come-from) holds them.
- **Passwords.** Supabase stores new passwords as bcrypt hashes in the users table of its auth schema, in your own database. Marmeon checks [Argon2id and scrypt hashes](../../../../docs/hashing.md#drivers), so users set a new password through [the reset flow](../../../../docs/passwords.md#resetting-the-password).
- **Files.** Supabase Storage is compatible with the S3 protocol, and it implements the commonly used endpoints rather than all of them. Marmeon's S3 disk takes [an endpoint and path-style addressing](../../../../docs/storage.md#configuration) for an S3-compatible store, and [an endpoint puts the bucket into the path](../../../../docs/storage.md#s3). Try it against your bucket before you rely on it.
- **Real-time and functions.** Realtime subscriptions become [channels and hints](../../../../docs/realtime.md#why-hints-not-data). Edge Functions become [controllers](../../../../docs/controllers.md#introduction) and [jobs](../../../../docs/queues.md#introduction).

## Sources

- [Supabase Features](https://supabase.com/docs/guides/getting-started/features)
- [Database overview](https://supabase.com/docs/guides/database/overview)
- [Data REST API](https://supabase.com/docs/guides/api)
- [Client Libraries](https://supabase.com/docs/guides/api/rest/client-libs)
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
- [Cron](https://supabase.com/docs/guides/cron)
- [Supabase Queues](https://supabase.com/docs/guides/queues)
- [AI and Vectors](https://supabase.com/docs/guides/ai)
- [Branching](https://supabase.com/docs/guides/deployment/branching)
- [Database Backups](https://supabase.com/docs/guides/platform/backups)
- [Self-Hosting](https://supabase.com/docs/guides/self-hosting)
- [Connect to your database](https://supabase.com/docs/guides/database/connecting-to-postgres)
- [Supabase CLI releases](https://github.com/supabase/cli/releases)
