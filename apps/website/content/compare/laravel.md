# Marmeon vs Laravel

Marmeon is a TypeScript framework with [React pages](../../../../docs/pages.md#introduction) that brings the pieces of a backend as one set: [routes and controllers](../../../../docs/controllers.md#introduction), [validation](../../../../docs/validation.md#introduction), [policies](../../../../docs/authorization.md#introduction), [sign-in](../../../../docs/authentication.md#introduction), a [database](../../../../docs/database.md#introduction), [jobs](../../../../docs/queues.md#introduction), [a scheduler](../../../../docs/scheduling.md#introduction) and [mail](../../../../docs/mail.md#introduction), in one codebase. Laravel PHP, the PHP framework of Laravel's makers, brings the same pieces in PHP. The difference that matters most is the language: Laravel PHP is a PHP backend that offers JavaScript front ends through Inertia, and Marmeon is TypeScript from the database column to the form error, with the page's props typed by the controller.

## What each is

Marmeon is a framework for web apps and APIs. Your routes, controllers, policies and views are TypeScript that runs [directly on Node.js 26.10 or newer](../../../../docs/installation.md#requirements), and [types run from the database column to the form error](../../../../docs/why-marmeon.md#what-it-stands-for). A module keeps its [routes in a routes file](../../../../docs/routing.md#route-files), and the web server, the queue worker and the scheduler [run as Node processes](../../../../docs/deployment.md#roles-and-processes).

Laravel PHP is a web framework written in PHP, and Laravel 13 supports PHP 8.3 to 8.5, with the current release being 13.46.0. Its docs call it a backend framework that provides the features you need to build modern web applications, and they offer two ways to build the front end: with PHP, or with JavaScript frameworks such as React, Svelte and Vue. Laravel's makers now also offer Laravel Rust and Laravel Go, two separate full-stack frameworks whose first betas came out in December 2026, and this page compares Laravel PHP.

## At a glance

| | Marmeon | Laravel |
| --- | --- | --- |
| Routing | [Routes declared in each module's routes file](../../../../docs/routing.md#route-files) | Routes that map a URI to a closure or a controller |
| Pages | [React components, rendered on the server and hydrated](../../../../docs/pages.md#server-rendering) | Blade templates, or Inertia with React, Svelte or Vue, or Livewire |
| Validation | [Validation rules on a route's request](../../../../docs/validation.md#introduction) | Rules in PHP; a redirect with errors for forms, 422 JSON for XHR requests |
| Sign-in | [Passwords](../../../../docs/authentication.md#signing-in), [passkeys](../../../../docs/passkeys.md#passwordless-sign-in) and [two-factor](../../../../docs/two-factor-authentication.md#introduction) | A session guard and Sanctum API tokens, with Fortify and two-factor in the starter kits |
| Authorization | [Policies in TypeScript](../../../../docs/authorization.md#writing-policies), and [every route decides](../../../../docs/authorization.md#every-route-decides) | Gates and policies |
| Database | [Kysely](../../../../docs/database.md#introduction), with SQLite, Postgres or [MySQL 8.4 or newer](../../../../docs/database.md#mysql), and [migrations](../../../../docs/migrations.md#introduction) | Eloquent and migrations, on MariaDB, MySQL, PostgreSQL, SQLite and SQL Server |
| Jobs | [Queues with a database or Redis driver, and workers](../../../../docs/queues.md#running-workers) | Queued jobs on database, Redis, Amazon SQS, Beanstalkd or synchronous drivers |
| Scheduled work | [A scheduler](../../../../docs/scheduling.md#introduction) | A scheduler that needs a single cron entry on the server |
| Mail | [Mail classes over SMTP, Postmark or Resend, queued to a worker](../../../../docs/mail.md#sending-mails) | Mail over SMTP, Mailgun, Postmark, Resend, Amazon SES and more |
| Real-time | [Hints over channels](../../../../docs/realtime.md#introduction), with data reloaded through the route | Broadcasting over WebSockets, with Reverb, Pusher Channels, Ably or Mercure |
| Files | [Local or S3 disks](../../../../docs/storage.md#introduction), public or private | Disks for local files, SFTP and Amazon S3 |
| Test fakes | [Fakes](../../../../docs/fakes.md#introduction) for mail, jobs and files, and [a clock you can move](../../../../docs/time.md#moving-the-clock) | Fakes for mail, queues and storage, and moving time in tests |

## How they differ

### Pages, props and types

Laravel PHP keeps its controllers in PHP, and its docs offer the front end in two ways. Livewire builds the front end in PHP, and Inertia lets a Laravel app use React, Svelte or Vue while keeping Laravel's routes and controllers. The docs present Inertia as a bridge between a Laravel application and the front end, and Livewire as a framework for building Laravel powered front ends. Laravel now lists Inertia as a product of its own, and its Inertia FAQ says that the Inertia core team maintains the official adapter for Laravel PHP. The starter kits use Inertia with React, Svelte or Vue, or Livewire. A controller hands a page its data, and the page receives it as props.

With a PHP server and a JavaScript front end, every type has to cross the language boundary, through a generator or by hand. Laravel's answer is Wayfinder: the stable version, which the starter kits use, types routes, and the Inertia TypeScript guide has you type page props by hand. The guide says that the next version of Wayfinder, in beta, generates types for shared props, page props, form requests and Eloquent models. Laravel Rust and Laravel Go, both betas, have Inertia built in, so their pages are front-end code too. However good a generator is, it is a step that exists because the server and the page are written in different languages.

Marmeon has one page model, and it is part of the framework. A page is [a React component in a module's views folder](../../../../docs/pages.md#introduction), a controller hands it its props, and [the page takes their types from the controller](../../../../docs/pages.md#props): the props are the controller's own TypeScript type, with no separate API, no adapter and no step between the two. Marmeon does have generators, but they turn TypeScript into TypeScript and cross no language boundary: [`marmeon db:types`](../../../../docs/queries.md#table-types) writes the table types from the migrations, and [`marmeon route:types`](../../../../docs/routing.md#typed-route-names) writes the route types from the route files. [Table types](../../../../docs/queries.md#table-types), [route validation](../../../../docs/validation.md#from-schema-to-handler) and [form fields](../../../../docs/forms.md#fields-and-errors) share those types, so one type runs from the table column through the controller's props to the form error.

### Validation

Laravel PHP keeps its validation rules in PHP. A form gets a redirect with its errors, and an XHR request gets a 422 JSON response. For live validation, Precognition checks fields against the server's rules without duplicating them in the front end, and its docs say that Inertia 2.3 has the support built in.

Marmeon puts the rules on [a route's request](../../../../docs/validation.md#introduction), in a schema, and [the handler receives the checked input](../../../../docs/validation.md#from-schema-to-handler). A form can run the same schema [while the user types](../../../../docs/validation.md#live-validation), and the request's [messages and attributes](../../../../docs/validation.md#messages) reach those checks too.

### Real-time

Laravel's broadcasting sends server-side events to browsers over a WebSocket connection. Its drivers are Reverb, Pusher Channels, Ably and Mercure, private and presence channels are part of it, and clients can broadcast client events to each other.

Marmeon pushes [hints over Server-Sent Events](../../../../docs/realtime.md#introduction) to followers of a channel, with [authorization of who may follow](../../../../docs/realtime.md#who-may-follow-a-channel), and [a tab reloads its data through the route](../../../../docs/realtime.md#why-hints-not-data). A hint can travel [through a table of the app's database](../../../../docs/realtime.md#the-database-driver).

## When Marmeon is the better choice

- You want one language and one type system from the server to the browser. Marmeon's [types run from the database column to the form error](../../../../docs/why-marmeon.md#what-it-stands-for) in TypeScript on [Node.js](../../../../docs/installation.md#requirements), while Laravel PHP 13 runs on PHP 8.3 to 8.5 and offers JavaScript frameworks for the front end.
- You want no step between the controller and the page's props. In Marmeon [the props are the controller's type](../../../../docs/pages.md#props), handed over by the framework, while a PHP server has to carry its types across to TypeScript, which Wayfinder does for routes and, in a beta of its next version, for page props, form requests and models.
- You want forms typed from the route's schema. Marmeon's [form fields come from the route's request schema](../../../../docs/forms.md#fields-and-errors) and its errors are keyed by their paths, while types for Laravel's form requests are part of the beta of Wayfinder's next version.
- You want every route to decide who may call it. In Marmeon, [a route that does not say so does not start](../../../../docs/authorization.md#every-route-decides), and the check runs when the app boots.
- You want mail views written as components. Marmeon renders [a mail view written in React](../../../../docs/mail.md#mail-views-in-react) to the mail's HTML, the way pages are written.

## When Laravel is the better choice

- You keep a PHP codebase or a PHP team. Laravel 13 runs on PHP, and a Laravel app does not move to Marmeon without a rewrite in TypeScript.
- You want a framework that has been in production since 2011. Laravel PHP's site says so, and its docs describe first-party packages for needs beyond the framework itself.

## Moving from Laravel

- **Routes and controllers.** Routes and controllers become [routes in each module's routes file](../../../../docs/routing.md#route-files) and [controller classes](../../../../docs/controllers.md#introduction).
- **Validation.** Form requests and validation rules become [validation rules](../../../../docs/validation.md#introduction) on the route's request, and Precognition becomes [live validation](../../../../docs/validation.md#live-validation).
- **Authentication.** Guards, Sanctum and Fortify become [sign-in](../../../../docs/authentication.md#introduction), [API tokens](../../../../docs/api-tokens.md#introduction) and [the starter kit](../../../../docs/starter-kit.md#introduction).
- **Authorization.** Gates and policies become [policies](../../../../docs/authorization.md#writing-policies).
- **Models and migrations.** Eloquent models become [Kysely tables and repositories](../../../../docs/queries.md#repositories), migrations become [Marmeon migrations](../../../../docs/migrations.md#introduction), and seeders become [seeders and factories](../../../../docs/seeding.md#introduction).
- **Views.** Inertia pages with React become [React pages](../../../../docs/pages.md#props) whose props the controller types. Blade and Livewire have no counterpart, since [pages are React components](../../../../docs/pages.md#introduction).
- **Jobs and schedules.** Queued jobs become [job classes](../../../../docs/queues.md#writing-jobs), and the scheduler becomes [tasks in a schedule](../../../../docs/scheduling.md#defining-tasks).
- **Mail and notifications.** Mailables become [Marmeon mail classes](../../../../docs/mail.md#writing-mails), and notifications become [notifications](../../../../docs/notifications.md#introduction).
- **Real-time.** Broadcast events become [channels and hints](../../../../docs/realtime.md#introduction). Presence channels and client events have no counterpart.
- **Files.** Filesystem disks become [disks](../../../../docs/storage.md#introduction).
- **Tests.** The fakes and time travel become [Marmeon's fakes](../../../../docs/fakes.md#introduction) and [a clock you can move](../../../../docs/time.md#moving-the-clock).
- **Generators.** The Artisan make commands become [the make commands of the console](../../../../docs/console.md#generators).

## Sources

- [Laravel Framework v13.46.0](https://github.com/laravel/framework/releases/tag/v13.46.0)
- [Laravel](https://laravel.com/)
- [Release Notes](https://laravel.com/php/docs/13.x/releases)
- [Routing](https://laravel.com/php/docs/13.x/routing)
- [Blade Templates](https://laravel.com/php/docs/13.x/blade)
- [Frontend](https://laravel.com/php/docs/13.x/frontend)
- [Starter Kits](https://laravel.com/php/docs/13.x/starter-kits)
- [Validation](https://laravel.com/php/docs/13.x/validation)
- [Precognition](https://laravel.com/php/docs/13.x/precognition)
- [Authentication](https://laravel.com/php/docs/13.x/authentication)
- [Laravel Sanctum](https://laravel.com/php/docs/13.x/sanctum)
- [Laravel Fortify](https://laravel.com/php/docs/13.x/fortify)
- [Authorization](https://laravel.com/php/docs/13.x/authorization)
- [Database: Getting Started](https://laravel.com/php/docs/13.x/database)
- [Eloquent: Getting Started](https://laravel.com/php/docs/13.x/eloquent)
- [Queues](https://laravel.com/php/docs/13.x/queues)
- [Task Scheduling](https://laravel.com/php/docs/13.x/scheduling)
- [Mail](https://laravel.com/php/docs/13.x/mail)
- [Broadcasting](https://laravel.com/php/docs/13.x/broadcasting)
- [File Storage](https://laravel.com/php/docs/13.x/filesystem)
- [Mocking](https://laravel.com/php/docs/13.x/mocking)
- [Inertia](https://laravel.com/inertia)
- [Inertia TypeScript](https://laravel.com/inertia/docs/typescript)
- [Introducing Laravel for Rust](https://laravel.com/blog/introducing-laravel-for-rust)
- [Introducing Laravel for Go](https://laravel.com/blog/introducing-laravel-for-go)
