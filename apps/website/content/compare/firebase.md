# Marmeon vs Firebase

Marmeon is a TypeScript framework that brings the pieces of a backend as one set: [routes and controllers](../../../../docs/controllers.md#introduction), [policies](../../../../docs/authorization.md#introduction), [jobs](../../../../docs/queues.md#introduction), [a scheduler](../../../../docs/scheduling.md#introduction), [mail](../../../../docs/mail.md#introduction) and [sign-in](../../../../docs/authentication.md#introduction), in one codebase you write and run as your own Node process. Firebase is Google's hosted platform for apps, with a document database, sign-in, file storage and functions, and client SDKs that let a mobile or web app reach them directly. The difference that matters most is where your backend logic lives. The two can meet, because Marmeon [runs on Postgres](../../../../docs/database.md#postgres) and Firebase SQL Connect puts a managed Postgres database behind its API.

## What each is

Marmeon is a framework for web apps and APIs. Your routes, policies, jobs and views are TypeScript that you write, and the app runs as [a Node process](../../../../docs/deployment.md#roles-and-processes) on [Node.js 26.10 or newer](../../../../docs/installation.md#requirements), on Linux and macOS. It keeps its data through [Kysely](../../../../docs/database.md#introduction), and the types of your tables come from your migrations.

Firebase groups its products under "Store data and set up server-side logic". [Cloud Firestore](https://firebase.google.com/docs/firestore) is a cloud-hosted NoSQL database that Apple, Android and web apps can access directly through native SDKs. Alongside it come Firebase Authentication, Cloud Storage for Firebase, Cloud Functions in JavaScript, TypeScript or Python, Firebase Security Rules, Hosting and App Hosting, and SQL Connect, which was called Data Connect until recently. This page compares Marmeon with the hosted platform and with version 15.38 of the Firebase CLI.

## At a glance

| | Marmeon | Firebase |
| --- | --- | --- |
| Where the logic lives | [One TypeScript codebase](../../../../docs/why-marmeon.md#what-it-stands-for) | Security Rules, Cloud Functions, SQL Connect operations and client code |
| What you run | Your own app as a [Node process](../../../../docs/deployment.md#roles-and-processes) | Google's hosted platform; the emulators are not a self-hosted version |
| Routing | [Routes declared in each module's routes file](../../../../docs/routing.md#route-files) | Each function answers at its own URL; Hosting can rewrite paths to it |
| Pages | [React components, rendered on the server and hydrated](../../../../docs/pages.md#server-rendering) | App Hosting runs a framework such as Next.js or Angular |
| Validation | [Validation rules on a route's request](../../../../docs/validation.md#introduction) | Security Rules can check the data of a client's write |
| Sign-in | [Passwords](../../../../docs/authentication.md#signing-in), [passkeys](../../../../docs/passkeys.md#introduction), [two-factor](../../../../docs/two-factor-authentication.md#introduction) and [social login](../../../../docs/oauth.md#the-built-in-providers) | Firebase Authentication: passwords, phone numbers, federated providers and anonymous sign-in |
| Authorization | [Policies in TypeScript](../../../../docs/authorization.md#writing-policies), and [every route decides](../../../../docs/authorization.md#every-route-decides) | Security Rules for Firestore, Realtime Database and Cloud Storage |
| Database | [Kysely](../../../../docs/database.md#introduction), with SQLite, Postgres or [MySQL 8.4 or newer](../../../../docs/database.md#mysql), and [migrations](../../../../docs/migrations.md#introduction) | Firestore documents without a schema; SQL Connect on Postgres |
| Jobs | [Jobs with workers](../../../../docs/queues.md#introduction) | Task queue functions on Google Cloud Tasks |
| Scheduled work | [A scheduler](../../../../docs/scheduling.md#introduction) | Scheduled functions, run by Cloud Scheduler |
| Mail | [Mail with views and previews](../../../../docs/mail.md#introduction) | Authentication sends its own emails; the Trigger Email extension sends others until March 2027 |
| Real-time | [Hints over channels](../../../../docs/realtime.md#introduction), with data reloaded through the route | Listeners that push changed documents to clients, with an offline cache |
| Files | [Local or S3 disks](../../../../docs/storage.md#introduction), public or private | Cloud Storage for Firebase, in a Google Cloud Storage bucket |
| Test fakes | [Fakes](../../../../docs/fakes.md#introduction) for mail, jobs and files, and [a clock you can move](../../../../docs/time.md#moving-the-clock) | The Local Emulator Suite, and a test SDK for functions |

## How they differ

### Where the business logic lives

In a Firebase app, the logic of the backend spreads across several places. [Security Rules](https://firebase.google.com/docs/rules) are written in a language of their own and defined outside of your app, in the Firebase console or the CLI. [Cloud Functions](https://firebase.google.com/docs/functions) run code on events such as a change to a Firestore document, an HTTP request or a schedule, and the triggers for Authentication accounts are in Preview. [Callable functions](https://firebase.google.com/docs/functions/callable) are called from client code, and the client SDKs reach Firestore directly. Rules are applied as OR statements, so if a broad rule grants access to data, a more specific rule cannot restrict it. The server client libraries [bypass all Cloud Firestore Security Rules](https://firebase.google.com/docs/firestore/security/get-started) and authenticate through Google Application Default Credentials. Firebase's [Emulator Suite](https://firebase.google.com/docs/emulator-suite) comes with a test SDK for unit tests in Node.js with mocha.

In Marmeon, the logic lives in one TypeScript codebase: [controllers](../../../../docs/controllers.md#introduction), [validation](../../../../docs/validation.md#introduction), [policies](../../../../docs/authorization.md#writing-policies), [jobs](../../../../docs/queues.md#writing-jobs) and [mail](../../../../docs/mail.md#writing-mails). [Types run from the database column to the form error](../../../../docs/why-marmeon.md#what-it-stands-for), and you test it all with [one test runner](../../../../docs/testing.md#introduction), with [fakes for mail, the queue, storage and the schedule](../../../../docs/fakes.md#introduction).

### Who writes the backend

With Marmeon, you write the backend. A request reaches [a route](../../../../docs/routing.md#route-files), [a controller](../../../../docs/controllers.md#introduction) and a [policy](../../../../docs/authorization.md#introduction), and your code decides what the response holds. With Firebase, the Firestore documentation says apps can access the database directly through native SDKs, and the Realtime Database documentation says there is no need for an application server. A mobile app of yours can call a Marmeon app too, with [API tokens](../../../../docs/api-tokens.md#introduction).

### Data

Firestore is schemaless: its documentation says you have complete freedom over what fields you put in each document. Marmeon keeps [typed tables](../../../../docs/database.md#introduction) and changes them through [migrations](../../../../docs/migrations.md#introduction). Firebase SQL Connect adds a managed PostgreSQL database powered by Cloud SQL, with schema, query and mutation management in GraphQL, and its operations are stored on the server like Cloud Functions.

### Sign-in

Marmeon brings [password sign-in](../../../../docs/authentication.md#signing-in) with [remember me](../../../../docs/authentication.md#remember-me), [passkeys](../../../../docs/passkeys.md#passwordless-sign-in), [two-factor authentication](../../../../docs/two-factor-authentication.md#introduction), [API tokens](../../../../docs/api-tokens.md#introduction) and [five built-in social providers](../../../../docs/oauth.md#the-built-in-providers). You can add [your own provider](../../../../docs/oauth.md#your-own-provider) or an [OpenID Connect provider](../../../../docs/oauth.md#openid-connect-providers). Firebase Authentication supports passwords, phone numbers, federated identity providers such as Google, Facebook and Twitter, custom authentication and anonymous sign-in, and it offers server-side session cookie management. SAML, OpenID Connect and SMS multi-factor authentication are only available in projects upgraded to Firebase Authentication with Identity Platform.

### Files and real-time

Marmeon writes files to [local or S3 disks](../../../../docs/storage.md#introduction) and gives private files [signed links](../../../../docs/storage.md#public-and-private-files). Cloud Storage for Firebase stores files in a Google Cloud Storage bucket, guarded by Security Rules. For live updates, Marmeon sends [a hint](../../../../docs/realtime.md#why-hints-not-data) over a channel, and every tab that follows it reloads its data through the route and its policies. Firestore keeps data in sync across client apps through realtime listeners.

### Background work

Marmeon runs [jobs on a queue](../../../../docs/queues.md#introduction) and [tasks on a schedule](../../../../docs/scheduling.md#introduction), each in a process of its own. Firebase runs task queue functions on Google Cloud Tasks, with retry and rate limits set in code, and scheduled functions through Cloud Scheduler.

## When Marmeon is the better choice

- You want relational data with SQL, joins and migrations in your app. Marmeon has [typed queries](../../../../docs/database.md#introduction) and [migrations](../../../../docs/migrations.md#introduction), where Firestore is schemaless and SQL Connect operations are GraphQL stored on the server.
- You want access rules in TypeScript next to your routes. Marmeon writes them as [policies](../../../../docs/authorization.md#writing-policies) and [refuses to start when a route does not decide who may call it](../../../../docs/authorization.md#every-route-decides), where Security Rules sit outside your app and the server libraries bypass them.
- You want server-rendered pages in the same app as your data. Marmeon [renders every page on the server first](../../../../docs/pages.md#server-rendering), while App Hosting runs the framework you deploy.
- You want request input checked with field errors in your users' language. Marmeon's [validation](../../../../docs/validation.md#introduction) comes with [messages](../../../../docs/validation.md#messages) you translate, where Security Rules allow or deny a client's write.
- You send mail from your app, with views and previews. Marmeon has [mail](../../../../docs/mail.md#introduction) with [previews](../../../../docs/mail.md#previews), where Firebase Authentication sends its own emails and the Trigger Email extension sends others until the Extensions service shuts down in March 2027.
- You want tests that assert on mail, jobs, files and the clock without emulators. Marmeon has [fakes for all of them](../../../../docs/fakes.md#introduction) and [a clock you can move](../../../../docs/time.md#moving-the-clock), where Firebase's documentation covers emulators and says calls in offline mode of its functions test SDK need to be stubbed.
- You want your business logic in one TypeScript app. Marmeon keeps it in [controllers](../../../../docs/controllers.md#introduction) and [jobs](../../../../docs/queues.md#introduction), where Firebase splits it between rules, triggers, callable functions and client code.
- You want to run the backend yourself. Marmeon runs as [a Node process or a Docker image](../../../../docs/deployment.md#the-docker-image) or on [one server with Compose](../../../../docs/deployment.md#one-server-with-compose), while Firebase's documentation says its emulators are not self-hosted versions of its services.

## When Firebase is the better choice

- You build a mobile app that reads and writes data offline and syncs it back. Firestore caches the data an app uses, so it can write, read, listen to and query data while the device is offline.
- You want official client SDKs for each platform that talk to the data directly. Firestore is available for Apple, Android and web apps, and in Unity and C++ SDKs, and SQL Connect has SDKs for Kotlin Android, iOS, Flutter and web.
- You want data pushed into every client as it changes. Firestore and the Realtime Database keep clients in sync with the data itself.
- You want no servers to run. Google runs Cloud Functions and Hosting for you, and its documentation says there is no need to manage and scale your own servers.
- You need SAML single sign-on for a company's identity provider. Firebase Authentication offers it in projects upgraded with Identity Platform.

## Using Marmeon with Firebase

You can keep the Postgres database behind SQL Connect and put Marmeon in front of it as the server.

- **The connection.** Firebase's documentation says you can connect to the SQL Connect-managed Cloud SQL database directly with a SQL client, which needs an IAM role for Cloud SQL clients and a PostgreSQL role that the Firebase CLI grants. In Marmeon, set `DB_DRIVER=pgsql` and point `DB_URL` at the database, with [the pg driver](../../../../docs/database.md#postgres) installed, as [the configuration](../../../../docs/database.md#configuration) describes. This page does not cover how a Marmeon process reaches the Cloud SQL instance.
- **Who migrates.** If SQL Connect migrates the tables, set `DB_MANAGED=false` on the connection. Marmeon then leaves the tables as they are and its migration commands refuse to touch them, as [the docs for a database another tool manages](../../../../docs/database.md#a-database-another-tool-manages) describe. Such a connection has none of Marmeon's own tables ([jobs, sessions, cache](../../../../docs/migrations.md#the-frameworks-tables)), so define a second connection that Marmeon migrates, as [more connections](../../../../docs/database.md#more-connections) shows, and point [`QUEUE_DATABASE_CONNECTION`](../../../../docs/queues.md#configuration) at it. With the `database` drivers for sessions and the cache, also point `SESSION_CONNECTION` and `CACHE_CONNECTION` at it. If Marmeon migrates instead, Firebase's documentation lets you decline SQL Connect's migrations for an existing database and lists the SQL migration statements for your own tooling.

## Moving from Firebase

- **Users.** The Firebase CLI exports user accounts to JSON and CSV files. Firebase hashes passwords with a modified version of the scrypt algorithm, and Marmeon checks [Argon2id and scrypt hashes in the PHC format](../../../../docs/hashing.md#drivers), so users set a new password through [the reset flow](../../../../docs/passwords.md#resetting-the-password). Accounts go into [your app's users table](../../../../docs/authentication.md#the-user-type-and-where-users-come-from).
- **Data.** Firestore has a managed export to a Cloud Storage bucket, and its documentation says an export is not an exact database snapshot. Documents have no schema, so each collection needs a table design and [a migration](../../../../docs/migrations.md#introduction), and a [seeder](../../../../docs/seeding.md#writing-seeders) or an import script fills it.
- **Rules.** Security Rules become [policies in TypeScript](../../../../docs/authorization.md#writing-policies). Server libraries already skip Rules, so server code did not rely on them.
- **Functions.** HTTP functions become [routes](../../../../docs/routing.md#route-files) and [controllers](../../../../docs/controllers.md#introduction), task queue functions become [jobs](../../../../docs/queues.md#introduction), and scheduled functions become [scheduled tasks](../../../../docs/scheduling.md#introduction). A Firestore trigger becomes [an event](../../../../docs/events.md#introduction) or a job that your code dispatches after the write.
- **Real-time.** Listeners that push documents become [channels and hints](../../../../docs/realtime.md#why-hints-not-data). The Marmeon documentation says [a stream never carries data](../../../../docs/realtime.md#what-there-is-not), and the offline cache of the client SDKs has no counterpart.
- **Files.** Objects in the bucket have to be copied to one of Marmeon's [disks](../../../../docs/storage.md#introduction).
- **Client SDKs.** Marmeon has none; a mobile app calls [routes with API tokens](../../../../docs/api-tokens.md#introduction).

## Sources

- [Firebase documentation](https://firebase.google.com/docs)
- [Cloud Firestore](https://firebase.google.com/docs/firestore)
- [Cloud Firestore data model](https://firebase.google.com/docs/firestore/data-model)
- [Get started with Cloud Firestore Security Rules](https://firebase.google.com/docs/firestore/security/get-started)
- [Writing conditions for Cloud Firestore Security Rules](https://firebase.google.com/docs/firestore/security/rules-conditions)
- [Export and import data](https://firebase.google.com/docs/firestore/manage-data/export-import)
- [Firebase Realtime Database](https://firebase.google.com/docs/database)
- [Firebase Authentication](https://firebase.google.com/docs/auth)
- [Authenticate Using SAML in web apps](https://firebase.google.com/docs/auth/web/saml)
- [Authenticate Using OpenID Connect in web apps](https://firebase.google.com/docs/auth/web/openid-connect)
- [Add multi-factor authentication to your web app](https://firebase.google.com/docs/auth/web/multi-factor)
- [Manage Session Cookies](https://firebase.google.com/docs/auth/admin/manage-cookies)
- [Generating Email Action Links](https://firebase.google.com/docs/auth/admin/email-action-links)
- [Import Users](https://firebase.google.com/docs/auth/admin/import-users)
- [Import and export user accounts using the Firebase CLI](https://firebase.google.com/docs/cli/auth)
- [Cloud Storage for Firebase](https://firebase.google.com/docs/storage)
- [Firebase Security Rules](https://firebase.google.com/docs/rules)
- [Cloud Functions for Firebase](https://firebase.google.com/docs/functions)
- [Call functions via HTTP requests](https://firebase.google.com/docs/functions/http-events)
- [Call functions from your app](https://firebase.google.com/docs/functions/callable)
- [Enqueue functions with Cloud Tasks](https://firebase.google.com/docs/functions/task-functions)
- [Schedule functions](https://firebase.google.com/docs/functions/schedule-functions)
- [Firebase Authentication triggers](https://firebase.google.com/docs/functions/auth-events)
- [Unit testing of Cloud Functions](https://firebase.google.com/docs/functions/unit-testing)
- [Serve dynamic content and host microservices with Cloud Functions](https://firebase.google.com/docs/hosting/functions)
- [Using the Trigger Email extension](https://firebase.google.com/docs/extensions/official/firestore-send-email)
- [Firebase App Hosting](https://firebase.google.com/docs/app-hosting)
- [Firebase SQL Connect](https://firebase.google.com/docs/data-connect)
- [Manage SQL Connect services and databases](https://firebase.google.com/docs/data-connect/manage-services-and-databases)
- [Firebase Local Emulator Suite](https://firebase.google.com/docs/emulator-suite)
- [Firebase CLI releases](https://github.com/firebase/firebase-tools/releases)
