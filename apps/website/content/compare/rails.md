# Marmeon vs Ruby on Rails

Marmeon is a TypeScript framework with [React pages](../../../../docs/pages.md#introduction) that brings the pieces of a backend as one set: [routes and controllers](../../../../docs/controllers.md#introduction), [validation](../../../../docs/validation.md#introduction), [policies](../../../../docs/authorization.md#introduction), [sign-in](../../../../docs/authentication.md#introduction), a [database](../../../../docs/database.md#introduction), [jobs](../../../../docs/queues.md#introduction), [a scheduler](../../../../docs/scheduling.md#introduction) and [mail](../../../../docs/mail.md#introduction), in one codebase. Ruby on Rails is a full-stack framework whose guides cover most of these pieces in Ruby. The differences that matter most are the language and the front end. Rails renders pages with ERB and Hotwire, and Marmeon renders React pages that take their types from the controller, with one type from the database column to the form error.

## What each is

Marmeon is a framework for web apps and APIs. Your routes, controllers, policies and views are TypeScript that runs [directly on Node.js 26.10 or newer](../../../../docs/installation.md#requirements), and [types run from the database column to the form error](../../../../docs/why-marmeon.md#what-it-stands-for). A module keeps its [routes in a routes file](../../../../docs/routing.md#route-files), and the app runs as [a Node process](../../../../docs/deployment.md#roles-and-processes).

Ruby on Rails is a web framework written in Ruby, and its guides ask for Ruby 3.2 or newer. Its guides describe the pieces as frameworks of their own: Action View and Action Controller for requests and pages, Active Record for the data, Active Job for background jobs, Action Mailer for mail, Action Cable for WebSockets and Active Storage for files. Since version 8.0, new apps use Solid Queue as the job backend and Solid Cache as the cache store, and Rails comes with an authentication generator. Its homepage names Hotwire as the default front-end framework for Rails.

## At a glance

| | Marmeon | Rails |
| --- | --- | --- |
| Routing | [Routes declared in each module's routes file](../../../../docs/routing.md#route-files) | A router that matches requests to controller actions |
| Pages | [React components, rendered on the server and hydrated](../../../../docs/pages.md#server-rendering) | ERB templates, partials and layouts, with Hotwire on top |
| Validation | [Validation rules on a route's request](../../../../docs/validation.md#introduction) | Rules on models that run before a save |
| Sign-in | [Passwords](../../../../docs/authentication.md#signing-in), [passkeys](../../../../docs/passkeys.md#passwordless-sign-in) and [two-factor](../../../../docs/two-factor-authentication.md#introduction) | A generator for sign-in, sessions and password reset |
| Authorization | [Policies in TypeScript](../../../../docs/authorization.md#writing-policies), and [every route decides](../../../../docs/authorization.md#every-route-decides) | Checks the guides write by hand |
| Database | [Kysely](../../../../docs/database.md#introduction), with SQLite, Postgres or [MySQL 8.4 or newer](../../../../docs/database.md#mysql), and [migrations](../../../../docs/migrations.md#introduction) | Active Record and migrations, on MySQL, MariaDB, PostgreSQL, SQLite and others |
| Jobs | [Queues with a database or Redis driver](../../../../docs/queues.md#drivers) | Active Job, with Solid Queue as the default backend |
| Scheduled work | [A scheduler](../../../../docs/scheduling.md#introduction) | Recurring tasks of Solid Queue |
| Mail | [Mail classes over SMTP, Postmark or Resend, queued to a worker](../../../../docs/mail.md#sending-mails) | Action Mailer, with previews |
| Real-time | [Hints over channels](../../../../docs/realtime.md#introduction), with data reloaded through the route | Action Cable, with WebSockets |
| Files | [Local or S3 disks](../../../../docs/storage.md#introduction), public or private | Active Storage, with a local disk service and cloud services |
| Test fakes | [Fakes](../../../../docs/fakes.md#introduction) for mail, jobs and files, and [a clock you can move](../../../../docs/time.md#moving-the-clock) | Test helpers for mail, jobs, broadcasts and time |

## How they differ

### Pages and types

Rails keeps its pages in Action View, where ERB templates, partials and layouts render on the server. Its guides call Hotwire the default front-end framework, and its JavaScript guide says import maps are the default, so applications that use them do not need Node.js or Yarn. The same guide shows how to add React: as an npm package that you pin in the import map.

Marmeon has one page model. A page is [a React component in a module's views folder](../../../../docs/pages.md#introduction), a controller hands it its props, and [the page takes their types from the controller](../../../../docs/pages.md#props). [Table types](../../../../docs/queries.md#table-types), [route validation](../../../../docs/validation.md#from-schema-to-handler) and [form fields](../../../../docs/forms.md#fields-and-errors) share those types, so one set runs from the column to the form error, on the server and in the browser.

### Validation

The Active Record guide says that Active Record lets you validate the state of a model before it gets written into the database, and its validations guide shows field errors per attribute. The rules sit on the model.

Marmeon puts the rules on [a route's request](../../../../docs/validation.md#introduction), in a schema, and [the handler receives the checked input](../../../../docs/validation.md#from-schema-to-handler). A form can run the same schema [while the user types](../../../../docs/validation.md#live-validation).

### Accounts and sign-in

The Rails security guide says that, since version 8.0, Rails comes with a default authentication generator. It adds the models, controllers, views, routes and migrations for basic authentication and password reset. The guide is explicit that no code is generated that creates new user records and lets users sign up, and that you implement your own sign-up flow. The Sign Up and Settings guide builds sign-up, email change with confirmation and an admin flag by hand on top of the generator.

Marmeon brings these flows in the framework. [Email verification](../../../../docs/verification.md#introduction), [password reset](../../../../docs/passwords.md#introduction), [passkeys](../../../../docs/passkeys.md#introduction) and [two-factor authentication](../../../../docs/two-factor-authentication.md#introduction) are documented pages of the framework, and [the starter kit](../../../../docs/starter-kit.md#introduction) writes registration, password reset, address confirmation, two-factor authentication, passkeys and API tokens into a new app as source code. [Social sign-in](../../../../docs/oauth.md#the-built-in-providers) and [API tokens](../../../../docs/api-tokens.md#introduction) have pages of their own.

### Authorization

The Rails guides write access checks by hand. The Sign Up and Settings guide creates an Authorization module with a class method that restricts access to admins, and the security guide advises to query the user's access rights too. No guide names a policy layer.

Marmeon has [policies](../../../../docs/authorization.md#writing-policies), and [every route has to say who may call it](../../../../docs/authorization.md#every-route-decides): a route that does not does not start, and the check runs when the app boots, in every environment.

### Jobs, schedules and mail

Active Job declares background jobs and runs them on a queuing backend; Solid Queue, which stores jobs in the database and runs them in a separate process, is the default backend since 8.0, and it supports recurring tasks that are defined in a configuration file. Action Mailer sends mail and previews it at a special URL, and its deliver_later method is backed by Active Job.

Marmeon's queue has [a database driver, a Redis driver and a synchronous driver](../../../../docs/queues.md#drivers), and a job that sets its `tries` is [retried after its `backoff`](../../../../docs/queues.md#retries-and-failures). [A scheduler](../../../../docs/scheduling.md#introduction) runs tasks on a clock and [catches up a run it missed](../../../../docs/scheduling.md#missed-runs). A mail that a request queues [is sent by a worker](../../../../docs/mail.md#sending-mails) through the same queue, and [a mail view can be a React component](../../../../docs/mail.md#mail-views-in-react).

### Real-time

Action Cable integrates WebSockets with the rest of a Rails app, and a client can call methods of a server channel. Its default adapter in new apps is the asynchronous one; the Solid Cable adapter keeps WebSocket messages in the database, without Redis. Hotwire's Turbo Streams broadcast changes over WebSockets too.

Marmeon pushes [hints over Server-Sent Events](../../../../docs/realtime.md#introduction) to followers of a channel, with [authorization of who may follow](../../../../docs/realtime.md#who-may-follow-a-channel), and [a tab reloads its data through the route](../../../../docs/realtime.md#why-hints-not-data). A hint can travel [through a table of the app's database](../../../../docs/realtime.md#the-database-driver).

## When Marmeon is the better choice

- You want access rules as policies. The Rails guides write the checks by hand, and Marmeon has [policies](../../../../docs/authorization.md#writing-policies) and a kernel that checks that [every route decides](../../../../docs/authorization.md#every-route-decides) when the app boots.
- You want sign-up in the framework. The Rails generator covers sign-in, sessions and password reset, and the guides write sign-up by hand, while Marmeon documents [email verification](../../../../docs/verification.md#introduction) and [password reset](../../../../docs/passwords.md#introduction), with [a starter kit](../../../../docs/starter-kit.md#introduction) that writes registration into your app.
- You want passkeys and two-factor sign-in in the framework. The Rails 8.1 guides describe neither, and Marmeon ships [passkeys](../../../../docs/passkeys.md#introduction) and [two-factor authentication](../../../../docs/two-factor-authentication.md#introduction).
- You want React pages with props typed from the controller. When a Ruby server feeds a JavaScript front end, types have to cross a language boundary, by a generator or by hand. In Marmeon [the page's props are the controller's TypeScript type](../../../../docs/pages.md#props). Marmeon's own generators, such as [`marmeon db:types`](../../../../docs/queries.md#table-types), turn TypeScript into TypeScript.
- You want one type from the table column to the form error, across server and client. Marmeon's [table types](../../../../docs/queries.md#table-types), [route validation](../../../../docs/validation.md#from-schema-to-handler), [page props](../../../../docs/pages.md#props) and [form fields](../../../../docs/forms.md#fields-and-errors) share one set of types.
- You want the form to check fields while the user types. Marmeon's [live validation](../../../../docs/validation.md#live-validation) runs the same schema that checks the submit, on the server.
- You want mail views as React components. Marmeon renders [a mail view written in React](../../../../docs/mail.md#mail-views-in-react) to the mail's HTML.
- You want more in the same set. Marmeon ships [social sign-in](../../../../docs/oauth.md#introduction), [notifications across mail, the app, live updates and chat](../../../../docs/notifications.md#introduction), [full-text search](../../../../docs/full-text-search.md#introduction) and [verified webhooks](../../../../docs/webhooks.md#introduction).

## When Ruby on Rails is the better choice

- You keep a Ruby codebase or a Ruby team. Marmeon is TypeScript on Node.js, and a Rails app does not move over without a rewrite.
- You need two-way channels between browser and server. Action Cable channels have methods that a client calls, and Marmeon lists [WebSockets, presence channels and client events](../../../../docs/realtime.md#what-there-is-not) among what the framework does not have.
- You need to receive email in your app. Action Mailbox routes incoming emails to mailboxes, and Marmeon's docs have no counterpart.

## Moving from Ruby on Rails

- **Routes and controllers.** The router and controllers become [routes in each module's routes file](../../../../docs/routing.md#route-files) and [controller classes](../../../../docs/controllers.md#introduction).
- **Models and migrations.** Active Record models become [Kysely tables and repositories](../../../../docs/queries.md#repositories), migrations become [Marmeon migrations](../../../../docs/migrations.md#introduction), and seeds and fixtures become [seeders and factories](../../../../docs/seeding.md#introduction). A MySQL database can stay, and [migrations run on it](../../../../docs/migrations.md#mysql). A MariaDB database has no counterpart.
- **Validations.** Model validations and strong parameters become [validation rules](../../../../docs/validation.md#introduction) on the route's request.
- **Authentication.** The authentication generator becomes [sign-in](../../../../docs/authentication.md#introduction) and [the starter kit](../../../../docs/starter-kit.md#introduction).
- **Authorization.** Hand-written access checks become [policies](../../../../docs/authorization.md#writing-policies).
- **Views.** ERB templates and Hotwire become [React pages](../../../../docs/pages.md#introduction) and [forms](../../../../docs/forms.md#fields-and-errors).
- **Mail.** Action Mailer becomes [Marmeon mail classes](../../../../docs/mail.md#writing-mails).
- **Jobs and schedules.** Active Job jobs become [job classes](../../../../docs/queues.md#writing-jobs), and recurring tasks become [tasks in a schedule](../../../../docs/scheduling.md#defining-tasks).
- **Real-time.** Turbo Streams and one-way broadcasts become [channels and hints](../../../../docs/realtime.md#introduction). Channels that receive messages from clients, and Action Mailbox, have no counterpart.
- **Files and cache.** Active Storage becomes [disks](../../../../docs/storage.md#introduction), and Solid Cache becomes [the cache](../../../../docs/cache.md#introduction).
- **Tests.** The helpers for mail, jobs and time become [Marmeon's fakes](../../../../docs/fakes.md#introduction) and [a clock you can move](../../../../docs/time.md#moving-the-clock).

## Sources

- [Ruby on Rails](https://rubyonrails.org/)
- [Getting Started with Rails](https://guides.rubyonrails.org/getting_started.html)
- [Rails Routing from the Outside In](https://guides.rubyonrails.org/routing.html)
- [Action View Overview](https://guides.rubyonrails.org/action_view_overview.html)
- [Active Record Basics](https://guides.rubyonrails.org/active_record_basics.html)
- [Active Record Validations](https://guides.rubyonrails.org/active_record_validations.html)
- [Securing Rails Applications](https://guides.rubyonrails.org/security.html)
- [Sign Up and Settings](https://guides.rubyonrails.org/sign_up_and_settings.html)
- [Active Job Basics](https://guides.rubyonrails.org/active_job_basics.html)
- [Action Mailer Basics](https://guides.rubyonrails.org/action_mailer_basics.html)
- [Action Mailbox Basics](https://guides.rubyonrails.org/action_mailbox_basics.html)
- [Action Cable Overview](https://guides.rubyonrails.org/action_cable_overview.html)
- [Active Storage Overview](https://guides.rubyonrails.org/active_storage_overview.html)
- [Caching with Rails](https://guides.rubyonrails.org/caching_with_rails.html)
- [Working with JavaScript in Rails](https://guides.rubyonrails.org/working_with_javascript_in_rails.html)
- [Testing Rails Applications](https://guides.rubyonrails.org/testing.html)
- [Ruby on Rails 8.0 Release Notes](https://guides.rubyonrails.org/8_0_release_notes.html)
- [GitHub release v8.1.4.1](https://github.com/rails/rails/releases/tag/v8.1.4.1)
